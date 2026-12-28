import {sql} from 'kysely'
import {
  FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
  FEDERATION_NODE_MAX_ENVELOPE_BYTES,
  TRANSPORT_NONCE_RETENTION_MS,
  TokenBucket,
  buildAck,
  verifyDeliveryFrame,
  type DeliveryFrame,
  type FederationAck,
} from '@modula/greenfield-federation-delivery'
import type {
  ApplyEnvelopeOutcome,
  FederationEnvelopeRejectionReason,
} from '@modula/greenfield-federation'
import type {GreenfieldKeyDirectory} from '@modula/greenfield-identity'
import {FederationOutboxStore} from './outbox-store.js'
import type {ModulaDb} from '../database/client.js'

/**
 * Database-backed federation inbox (GF-D05-01).
 *
 * The peer-facing receive path, without a production route: M2 wires
 * this into a Fastify route. The handler is a pure function of its
 * inputs so the two-node proof can drive it over plain HTTP servers.
 *
 * Pipeline order is load-bearing (AC6): frame size, then per-peer quota,
 * then transport nonce, then payload binding, then envelope verification
 * + application. A refused request never runs signature verification —
 * proved by the proof test (a bad-signature frame receives OVERSIZED /
 * QUOTA_EXCEEDED, not BAD_SIGNATURE).
 *
 * A rejected frame causes NO receiver state change (D01). Only received
 * frames are persisted (federation_inbox_received), and the ack is signed
 * after the frame is durably stored. The ack is receipt only — it never
 * claims the envelope was applied.
 */

export type InboxRejectionReason =
  | 'OVERSIZED'
  | 'QUOTA_EXCEEDED'
  | 'TRANSPORT_NONCE_REPLAY'
  | 'MALFORMED'
  | FederationEnvelopeRejectionReason
  | 'PAYLOAD_DIGEST_MISMATCH'
  | 'PAYLOAD_SIGNATURE_INVALID'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_ROTATED_EXPIRED'

export type InboxReceiveResult =
  | {
      outcome: 'acked'
      status: 200
      ack: FederationAck
      applyOutcome: ApplyEnvelopeOutcome['outcome']
      applyReason?: string
    }
  | {outcome: 'rejected'; status: 400 | 413 | 429; reason: InboxRejectionReason; detail: string}

export type InboxStoreOptions = {
  /** Max frame bytes (default: the peer's advertised max_envelope_bytes). */
  maxEnvelopeBytes?: number
  /** Signs the ack for a received event. Injected: the receiver holds its own NODE_IDENTITY key. */
  ackSigner: (input: {eventId: string; transportNonce: string; receivedAt: Date}) => FederationAck
  /** Clock for tests (defaults to wall time). */
  now?: () => Date
  /** Per-peer token bucket factory (defaults to 10/s, burst 20). */
  quotaBucket?: (peerNodeId: string) => TokenBucket
  channel?: 'public' | 'private'
}

export class FederationInboxStore {
  private readonly db: ModulaDb
  private readonly outboxStore: FederationOutboxStore
  private readonly maxEnvelopeBytes: number
  private readonly ackSigner: InboxStoreOptions['ackSigner']
  private readonly now: () => Date
  private readonly quotaBucket: (peerNodeId: string) => TokenBucket
  private readonly channel: 'public' | 'private'
  private readonly buckets = new Map<string, TokenBucket>()

  constructor(db: ModulaDb, outboxStore: FederationOutboxStore, options: InboxStoreOptions) {
    this.db = db
    this.outboxStore = outboxStore
    this.maxEnvelopeBytes = options.maxEnvelopeBytes ?? FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES
    // Same bound as the HTTP edge and the manifest loader: a NaN cap would
    // make every length comparison false and silently disable the size
    // check, and a larger cap would buffer frames this node may not
    // advertise. Refuse the store rather than clamp a caller's mistake.
    if (
      !Number.isSafeInteger(this.maxEnvelopeBytes) ||
      this.maxEnvelopeBytes <= 0 ||
      this.maxEnvelopeBytes > FEDERATION_NODE_MAX_ENVELOPE_BYTES
    ) {
      throw new RangeError(
        `maxEnvelopeBytes must be a positive integer no greater than ${FEDERATION_NODE_MAX_ENVELOPE_BYTES}`,
      )
    }
    this.ackSigner = options.ackSigner
    this.now = options.now ?? (() => new Date())
    this.channel = options.channel ?? 'public'
    this.quotaBucket =
      options.quotaBucket ??
      (peerNodeId => {
        let bucket = this.buckets.get(peerNodeId)
        if (!bucket) {
          bucket = new TokenBucket(20, 10)
          this.buckets.set(peerNodeId, bucket)
        }
        return bucket
      })
  }

  async receive(input: {
    rawBody: Buffer
    peerNodeId: string
    keyDirectory: GreenfieldKeyDirectory
  }): Promise<InboxReceiveResult> {
    const now = this.now()
    // 1. Frame size — before any parsing or verification.
    if (input.rawBody.length > this.maxEnvelopeBytes) {
      return {
        outcome: 'rejected',
        status: 413,
        reason: 'OVERSIZED',
        detail: `Frame is ${input.rawBody.length} bytes; the advertised maximum is ${this.maxEnvelopeBytes}`,
      }
    }
    // 2. Per-peer quota — before any expensive work.
    if (!this.quotaBucket(input.peerNodeId).tryConsume(now.getTime())) {
      return {
        outcome: 'rejected',
        status: 429,
        reason: 'QUOTA_EXCEEDED',
        detail: `Per-peer delivery quota exceeded for ${input.peerNodeId}`,
      }
    }
    // 3. Parse.
    let parsed: unknown
    try {
      parsed = JSON.parse(input.rawBody.toString('utf8'))
    } catch {
      return {outcome: 'rejected', status: 400, reason: 'MALFORMED', detail: 'Frame body is not valid JSON'}
    }
    const frame = parsed as Partial<DeliveryFrame>
    if (typeof frame.transport_nonce !== 'string' || frame.transport_nonce.length === 0) {
      return {outcome: 'rejected', status: 400, reason: 'MALFORMED', detail: 'Frame transport_nonce is missing'}
    }
    // 4. Transport nonce — durable, before verification. A reuse is a replay.
    await sql`
      DELETE FROM federation_transport_nonces WHERE expires_at <= ${now}
    `.execute(this.db)
    const nonceInserted = await sql<{nonce: string}>`
      INSERT INTO federation_transport_nonces (nonce, peer_node_id, received_at, expires_at)
      VALUES (${frame.transport_nonce}, ${input.peerNodeId}, ${now}, ${new Date(now.getTime() + TRANSPORT_NONCE_RETENTION_MS)})
      ON CONFLICT (nonce) DO NOTHING
      RETURNING nonce
    `.execute(this.db)
    if (nonceInserted.rows.length === 0) {
      return {
        outcome: 'rejected',
        status: 400,
        reason: 'TRANSPORT_NONCE_REPLAY',
        detail: `Transport nonce ${frame.transport_nonce} was already used`,
      }
    }
    // 5. Payload binding (D05-2) — before envelope verification.
    const frameVerification = verifyDeliveryFrame(parsed, input.keyDirectory, now)
    if (!frameVerification.valid) {
      return {
        outcome: 'rejected',
        status: 400,
        reason: frameVerification.reason,
        detail: frameVerification.detail,
      }
    }
    const verifiedFrame = frameVerification.frame
    // 6. Envelope verification + idempotent application (D03 applyEnvelope,
    //    via the DB-backed applier: verify, privacy, replay, gap, apply).
    const outcome = await this.outboxStore.apply(
      this.db,
      verifiedFrame.envelope,
      input.keyDirectory,
      now,
      this.channel,
    )
    if (outcome.outcome === 'rejected') {
      return {outcome: 'rejected', status: 400, reason: outcome.reason, detail: outcome.detail}
    }
    // 7. Durable receipt, then ack. The ack is signed after the store —
    //    a crash before the ack means the sender retries and gets a
    //    duplicate ack, never a lost envelope.
    const receivedStatus = outcome.outcome === 'applied' ? 'applied' : outcome.outcome === 'held' ? 'held' : 'received'
    await sql`
      INSERT INTO federation_inbox_received
        (event_id, origin_node_id, aggregate_id, sequence, envelope, payload, payload_digest, status, received_at)
      VALUES (${verifiedFrame.envelope.event_id}, ${verifiedFrame.envelope.origin_node_id},
        ${verifiedFrame.envelope.aggregate_id}, ${verifiedFrame.envelope.sequence_or_clock},
        ${JSON.stringify(verifiedFrame.envelope)}::jsonb, ${JSON.stringify(verifiedFrame.payload)}::jsonb,
        ${verifiedFrame.payload_digest}, ${receivedStatus}, ${now})
      ON CONFLICT (event_id) DO NOTHING
    `.execute(this.db)
    if (outcome.outcome === 'applied') {
      await this.drainHeld(verifiedFrame.envelope.aggregate_id, input.keyDirectory, now)
    }
    const ack = this.ackSigner({
      eventId: verifiedFrame.envelope.event_id,
      transportNonce: verifiedFrame.transport_nonce,
      receivedAt: now,
    })
    return {
      outcome: 'acked',
      status: 200,
      ack,
      applyOutcome: outcome.outcome,
      applyReason: outcome.outcome === 'duplicate' ? outcome.reason : undefined,
    }
  }

  /**
   * Re-offer held envelopes for an aggregate, in sequence order, after a
   * gap filled. Stops at the first envelope that is still held (the gap
   * is not filled yet). Returns the event ids newly applied.
   */
  async drainHeld(aggregateId: string, keyDirectory: GreenfieldKeyDirectory, now: Date): Promise<string[]> {
    const applied: string[] = []
    const held = await sql<{event_id: string; envelope: unknown}>`
      SELECT event_id, envelope FROM federation_inbox_received
      WHERE aggregate_id = ${aggregateId} AND status = 'held'
      ORDER BY sequence ASC
    `.execute(this.db)
    for (const row of held.rows) {
      const outcome = await this.outboxStore.apply(this.db, row.envelope, keyDirectory, now, this.channel)
      if (outcome.outcome === 'applied' || outcome.outcome === 'duplicate') {
        await sql`
          UPDATE federation_inbox_received SET status = 'applied' WHERE event_id = ${row.event_id}
        `.execute(this.db)
        applied.push(row.event_id)
        continue
      }
      break
    }
    return applied
  }

  async getReceived(
    eventId: string,
  ): Promise<{status: string; sequence: number; aggregate_id: string} | null> {
    const result = await sql<{status: string; sequence: number; aggregate_id: string}>`
      SELECT status, sequence, aggregate_id FROM federation_inbox_received WHERE event_id = ${eventId}
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  async listReceived(aggregateId: string): Promise<{event_id: string; status: string; sequence: number}[]> {
    const result = await sql<{event_id: string; status: string; sequence: number}>`
      SELECT event_id, status, sequence FROM federation_inbox_received
      WHERE aggregate_id = ${aggregateId} ORDER BY sequence ASC
    `.execute(this.db)
    return result.rows
  }
}

export {buildAck}
