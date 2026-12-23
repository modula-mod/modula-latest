import {DELIVERY_BURST, DELIVERY_RATE_PER_SECOND} from './quota.js'

/**
 * Durable multi-process quota store (GF-D06-01, decisions U9/U10).
 *
 * Replaces the in-process receiver buckets in `quota.ts` (which that file
 * keeps for its constants and its single-process TokenBucket — this module
 * does not rewrite it). One bucket row per (scope, peer node id) in
 * `federation_quota_buckets` (proof DDL
 * `sql/003_federation_quota_store.sql`; D03-5 pattern, no production
 * migration).
 *
 * - Atomic claim: a single conditional INSERT ... ON CONFLICT DO UPDATE
 *   ... WHERE ... RETURNING statement. The token-bucket refill is computed
 *   in SQL from `last_refill_at`, and the update only fires when at least
 *   one refilled token is available — so two processes (or two restarts)
 *   claiming concurrently can never double-spend the budget. No
 *   SELECT-then-UPDATE anywhere in the claim path.
 * - Fail closed: any store error surfaces as QuotaStoreUnavailableError.
 *   Callers refuse delivery on it; a down store never lets a flooding
 *   peer through.
 * - Retention bounded: buckets expire after 24h of inactivity and are
 *   swept by a reaper in the nonce-store pattern (the same inline sweep
 *   `FederationInboxStore` runs for transport nonces). Transport nonces
 *   stay in `federation_transport_nonces` (48h retention) — they are NOT
 *   moved into this store (U10).
 * - Scopes: `sender` (the delivery engine's per-peer send budget) and
 *   `receiver` (the inbox's per-peer receive budget) are separate rows,
 *   so the two sides never share a budget.
 *
 * The store is DB-driver agnostic: it takes a minimal executor
 * `(text, parameters) => Promise<{rows}>` (pg's `Pool.query` shape).
 * The delivery package takes no database dependency; the API wires the
 * executor (see `FederationDeliveryEngine`'s `senderQuotaStore` option
 * and the D06 proof's receiver handler, which claims before calling
 * `FederationInboxStore.receive`).
 */

export const FEDERATION_QUOTA_BUCKET_RETENTION_MS = 24 * 60 * 60 * 1000

export const QUOTA_SCOPE_SENDER = 'sender' as const
export const QUOTA_SCOPE_RECEIVER = 'receiver' as const
export type QuotaScope = typeof QUOTA_SCOPE_SENDER | typeof QUOTA_SCOPE_RECEIVER

/** Minimal query executor (pg `Pool.query` shape). Rows are plain objects. */
export type QuotaQueryExecutor = (
  text: string,
  parameters: unknown[],
) => Promise<{rows: Array<Record<string, unknown>>}>

export class QuotaStoreUnavailableError extends Error {
  constructor(message: string, options?: {cause?: unknown}) {
    super(message)
    this.name = 'QuotaStoreUnavailableError'
    if (options?.cause !== undefined) this.cause = options.cause
  }
}

export type QuotaClaim = {
  scope: QuotaScope
  peerNodeId: string
  allowed: boolean
  /** Tokens left after this claim (0 when refused; null when unknown). */
  tokensRemaining: number | null
}

export type QuotaBucketState = {
  scope: QuotaScope
  peerNodeId: string
  tokens: number
  capacity: number
  refillPerSecond: number
  lastRefillAt: Date
  lastSeenAt: Date
  createdAt: Date
  updatedAt: Date
}

export type DurableQuotaStoreOptions = {
  /** Token-bucket capacity (default: the D05 proposed burst, 20). */
  capacity?: number
  /** Refill per second (default: the D05 proposed rate, 10/s). */
  refillPerSecond?: number
}

/**
 * Refill expression, shared by the INSERT and UPDATE paths: the tokens
 * available right now, capped at capacity, never below zero (a clock
 * that runs backwards must not drain a bucket).
 */
const REFILLED_TOKENS = `LEAST(
    federation_quota_buckets.capacity,
    federation_quota_buckets.tokens
      + GREATEST(0, EXTRACT(EPOCH FROM ($5::timestamptz - federation_quota_buckets.last_refill_at)))
        * federation_quota_buckets.refill_per_second
  )`

/**
 * Single conditional statement: insert a fresh bucket (one token spent)
 * or, on conflict, spend one refilled token — but only when at least one
 * is available. Zero rows returned means refused.
 *
 * The refill and last-seen marks never move backwards, matching the
 * in-process TokenBucket: clamping the refill interval at zero is not
 * enough on its own, because a wall-clock step backwards that also
 * rewound last_refill_at would pay the same interval out a second time
 * when the clock returned, and a rewound last_seen_at could let the
 * reaper sweep a bucket that was just used. Tokens already present may
 * still spend during the step. updated_at is diagnostics only, but it
 * takes the same guard so it never rewinds either.
 */
const CLAIM_SQL = `
  INSERT INTO federation_quota_buckets
    (scope, peer_node_id, tokens, capacity, refill_per_second, last_refill_at, last_seen_at, created_at, updated_at)
  VALUES ($1, $2, $3 - 1, $3, $4, $5, $5, $5, $5)
  ON CONFLICT (scope, peer_node_id) DO UPDATE SET
    tokens = ${REFILLED_TOKENS} - 1,
    last_refill_at = GREATEST(federation_quota_buckets.last_refill_at, $5::timestamptz),
    last_seen_at = GREATEST(federation_quota_buckets.last_seen_at, $5::timestamptz),
    updated_at = GREATEST(federation_quota_buckets.updated_at, $5::timestamptz)
  WHERE ${REFILLED_TOKENS} >= 1
  RETURNING tokens
`

const REAP_SQL = `DELETE FROM federation_quota_buckets WHERE last_seen_at < $1::timestamptz RETURNING peer_node_id`

const STATE_SQL = `
  SELECT scope, peer_node_id, tokens, capacity, refill_per_second,
    last_refill_at, last_seen_at, created_at, updated_at
  FROM federation_quota_buckets
  WHERE scope = $1 AND peer_node_id = $2
`

export class DurableQuotaStore {
  private readonly capacity: number
  private readonly refillPerSecond: number

  constructor(
    private readonly query: QuotaQueryExecutor,
    options: DurableQuotaStoreOptions = {},
  ) {
    this.capacity = options.capacity ?? DELIVERY_BURST
    this.refillPerSecond = options.refillPerSecond ?? DELIVERY_RATE_PER_SECOND
  }

  /**
   * Claim one token for a peer. Returns `allowed: false` when the bucket
   * is empty (refused, cheaply, before any signature verification).
   * Throws QuotaStoreUnavailableError when the store is down — callers
   * fail closed on it. Runs the 24h reaper first (nonce-store pattern).
   */
  async tryConsume(
    scope: QuotaScope,
    peerNodeId: string,
    now: Date = new Date(),
    options: DurableQuotaStoreOptions = {},
  ): Promise<QuotaClaim> {
    const capacity = options.capacity ?? this.capacity
    const refillPerSecond = options.refillPerSecond ?? this.refillPerSecond
    try {
      await this.query(REAP_SQL, [new Date(now.getTime() - FEDERATION_QUOTA_BUCKET_RETENTION_MS)])
      const result = await this.query(CLAIM_SQL, [scope, peerNodeId, capacity, refillPerSecond, now])
      const row = result.rows[0]
      if (!row) return {scope, peerNodeId, allowed: false, tokensRemaining: 0}
      return {scope, peerNodeId, allowed: true, tokensRemaining: Number(row['tokens'])}
    } catch (error) {
      if (error instanceof QuotaStoreUnavailableError) throw error
      throw new QuotaStoreUnavailableError(
        `Durable quota store unavailable for ${scope}:${peerNodeId}`,
        {cause: error},
      )
    }
  }

  /** Delete buckets idle longer than the 24h retention. Returns rows swept. */
  async reapExpired(now: Date = new Date()): Promise<number> {
    try {
      const result = await this.query(REAP_SQL, [
        new Date(now.getTime() - FEDERATION_QUOTA_BUCKET_RETENTION_MS),
      ])
      return result.rows.length
    } catch (error) {
      throw new QuotaStoreUnavailableError('Durable quota store unavailable for reaping', {
        cause: error,
      })
    }
  }

  /** Read a bucket's stored state (proof/diagnostics), or null when absent. */
  async getState(scope: QuotaScope, peerNodeId: string): Promise<QuotaBucketState | null> {
    try {
      const result = await this.query(STATE_SQL, [scope, peerNodeId])
      const row = result.rows[0]
      if (!row) return null
      return {
        scope: row['scope'] as QuotaScope,
        peerNodeId: row['peer_node_id'] as string,
        tokens: Number(row['tokens']),
        capacity: Number(row['capacity']),
        refillPerSecond: Number(row['refill_per_second']),
        lastRefillAt: new Date(row['last_refill_at'] as string),
        lastSeenAt: new Date(row['last_seen_at'] as string),
        createdAt: new Date(row['created_at'] as string),
        updatedAt: new Date(row['updated_at'] as string),
      }
    } catch (error) {
      throw new QuotaStoreUnavailableError(
        `Durable quota store unavailable for reading ${scope}:${peerNodeId}`,
        {cause: error},
      )
    }
  }
}
