import type {KeyObject} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import {
  DELIVERY_MAX_ATTEMPTS,
  payloadDigest,
  signPayloadBinding,
  type DeliveryFrame,
} from '@modula/greenfield-federation-delivery'
import type {FederationEnvelope} from '@modula/greenfield-federation'
import type {GreenfieldKeyDescriptor} from '@modula/greenfield-identity'
import type {ModulaDb} from '../database/client.js'
import type {Database} from '../database/types.js'

/**
 * Database-backed delivery state (GF-D05-01).
 *
 * Owns the sender-side tables from sql/002_federation_delivery.sql:
 * federation_delivery_state and federation_dead_letters. The envelope
 * rows themselves live in D03's federation_outbox_envelopes; this store
 * only adds the payload binding columns (D05-2) and the delivery state.
 *
 * Nothing in production calls this store yet — M2 wires it into the real
 * outbox path with the production migration. D05 proves the mechanism on
 * disposable databases.
 */

/**
 * H3: how long a claimed envelope may stay in `delivering` before the
 * reaper concludes the claiming worker died mid-delivery. Mirrors the
 * lease pattern PR #383 established for worker event deliveries
 * (claim stamps a lease expiry; a reaper requeues or dead-letters stale
 * claims). Without it, a crash between claim and ack/retry/dead wedged
 * the envelope — and, by first-per-aggregate ordering, its whole
 * aggregate — forever.
 */
export const FEDERATION_DELIVERY_LEASE_MS = 5 * 60_000

export type ClaimedEnvelope = {
  eventId: string
  outboxEventId: string
  originNodeId: string
  principalId: string
  aggregateId: string
  sequence: number
  envelope: FederationEnvelope
  payload: unknown
  payloadDigest: string | null
  payloadSignature: string | null
  attempts: number
}

export type DeadLetterRow = {
  event_id: string
  origin_node_id: string
  aggregate_id: string
  reason: string
  detail: string
  original_frame: unknown
  attempts: number
  created_at: Date
}

type EnvelopeRow = {
  event_id: string
  outbox_event_id: string
  origin_node_id: string
  principal_id: string
  aggregate_id: string
  sequence: number
  digest: string
  signature: string
  key_id: string
  expiry: Date
  privacy_classification: string
  payload_digest: string | null
  payload_signature: string | null
  payload: unknown
  event_type: string
  attempts: number
}

export function envelopeFromRow(row: {
  event_id: string
  origin_node_id: string
  principal_id: string
  aggregate_id: string
  sequence: number
  digest: string
  signature: string
  expiry: Date | string
  privacy_classification: string
}): FederationEnvelope {
  return {
    protocol_version: 'gf-fed-1.0',
    event_id: row.event_id,
    origin_node_id: row.origin_node_id,
    principal_id: row.principal_id,
    aggregate_id: row.aggregate_id,
    sequence_or_clock: row.sequence,
    digest: row.digest,
    signature: row.signature,
    expiry: row.expiry instanceof Date ? row.expiry.toISOString() : row.expiry,
    privacy_classification: row.privacy_classification as FederationEnvelope['privacy_classification'],
  }
}

export class FederationDeliveryStore {
  /**
   * Bind a payload to an already-signed envelope (D05-2). Runs in the
   * caller's transaction, at signing time, when the origin private key is
   * present — the delivery worker never holds a private key. Also creates
   * the delivery-state row (pending) so the engine can claim the envelope.
   */
  async bindPayload(
    trx: Transaction<Database>,
    eventId: string,
    payload: unknown,
    privateKey: KeyObject,
    keyDescriptor: GreenfieldKeyDescriptor,
  ): Promise<{payloadDigest: string; payloadSignature: string}> {
    const digest = payloadDigest(payload)
    const signature = signPayloadBinding(eventId, digest, privateKey, keyDescriptor)
    const updated = await sql`
      UPDATE federation_outbox_envelopes
      SET payload_digest = ${digest}, payload_signature = ${signature}
      WHERE event_id = ${eventId}
    `.execute(trx)
    if (updated.numAffectedRows !== 1n) {
      throw new Error(`No signed envelope row for event ${eventId}; signAndStore must run first`)
    }
    await sql`
      INSERT INTO federation_delivery_state (event_id, status)
      VALUES (${eventId}, 'pending')
      ON CONFLICT (event_id) DO NOTHING
    `.execute(trx)
    return {payloadDigest: digest, payloadSignature: signature}
  }

  /**
   * Claim the next batch for delivery: the lowest-sequence pending, due
   * envelope per aggregate (per-aggregate order is preserved end to end;
   * a later envelope waits while its predecessor is unacked). The claim
   * is atomic (UPDATE ... WHERE status='pending' ... RETURNING), so two
   * workers cannot claim the same envelope.
   *
   * A row is claimable only when no earlier envelope row in its aggregate
   * is unacked or missing delivery state (explicit NULL handling, so a
   * signed-but-unbound predecessor blocks too). The blocker predicate is
   * repeated in the claiming UPDATE, which narrows races between the two
   * statements but does not make the claim race-free: concurrent
   * transactions not yet visible to the UPDATE snapshot remain possible.
   * Terminal states are final (see markAcked), so an acked predecessor
   * cannot be regressed by a late or racing worker.
   * Missing envelope rows are not detected; contiguity is not enforced.
   */
  async claimDue(db: ModulaDb, limit: number, now: Date): Promise<ClaimedEnvelope[]> {
    const candidates = await sql<EnvelopeRow>`
      SELECT e.event_id, e.outbox_event_id, e.origin_node_id, e.principal_id,
        e.aggregate_id, e.sequence, e.digest, e.signature, e.key_id, e.expiry,
        e.privacy_classification, e.payload_digest, e.payload_signature,
        o.payload, o.event_type, s.attempts
      FROM federation_outbox_envelopes e
      JOIN outbox_events o ON o.id = e.outbox_event_id
      JOIN federation_delivery_state s ON s.event_id = e.event_id
      WHERE s.status = 'pending' AND s.next_attempt_at <= ${now}
        AND NOT EXISTS (
          SELECT 1
          FROM federation_outbox_envelopes earlier
          LEFT JOIN federation_delivery_state earlier_state
            ON earlier_state.event_id = earlier.event_id
          WHERE earlier.aggregate_id = e.aggregate_id
            AND earlier.sequence < e.sequence
            AND (earlier_state.event_id IS NULL OR earlier_state.status <> 'acked')
        )
      ORDER BY e.aggregate_id, e.sequence
      LIMIT ${limit * 10}
    `.execute(db)
    const firstPerAggregate = new Map<string, EnvelopeRow>()
    for (const row of candidates.rows) {
      if (!firstPerAggregate.has(row.aggregate_id)) firstPerAggregate.set(row.aggregate_id, row)
      if (firstPerAggregate.size >= limit) break
    }
    const chosen = [...firstPerAggregate.values()]
    if (chosen.length === 0) return []
    const leaseExpiresAt = new Date(now.getTime() + FEDERATION_DELIVERY_LEASE_MS)
    const claimed = await sql<{event_id: string}>`
      UPDATE federation_delivery_state s
      SET status = 'delivering', lease_expires_at = ${leaseExpiresAt}, updated_at = ${now}
      FROM federation_outbox_envelopes e
      WHERE e.event_id = s.event_id
        AND s.event_id IN (${sql.join(chosen.map(row => sql`${row.event_id}`))})
        AND s.status = 'pending' AND s.next_attempt_at <= ${now}
        AND NOT EXISTS (
          SELECT 1
          FROM federation_outbox_envelopes earlier
          LEFT JOIN federation_delivery_state earlier_state
            ON earlier_state.event_id = earlier.event_id
          WHERE earlier.aggregate_id = e.aggregate_id
            AND earlier.sequence < e.sequence
            AND (earlier_state.event_id IS NULL OR earlier_state.status <> 'acked')
        )
      RETURNING s.event_id
    `.execute(db)
    const claimedIds = new Set(claimed.rows.map(row => row.event_id))
    return chosen
      .filter(row => claimedIds.has(row.event_id))
      .map(row => ({
        eventId: row.event_id,
        outboxEventId: row.outbox_event_id,
        originNodeId: row.origin_node_id,
        principalId: row.principal_id,
        aggregateId: row.aggregate_id,
        sequence: row.sequence,
        envelope: envelopeFromRow(row),
        payload: row.payload,
        payloadDigest: row.payload_digest,
        payloadSignature: row.payload_signature,
        attempts: row.attempts,
      }))
  }

  /**
   * Terminal states are final: acked and dead rows accept no further
   * transition. Every state change below is guarded to the non-terminal
   * statuses, so a late or racing worker cannot regress an acked
   * predecessor (whose successors may already have been claimed) or
   * revive a dead envelope. A guarded-out call is a no-op. The ack,
   * retry and dead-letter transitions report whether this call made
   * the transition, so callers never report an outcome that did not
   * happen (a row already terminal, or absent, reports false).
   */
  async markAcked(db: ModulaDb, eventId: string, now: Date): Promise<boolean> {
    const updated = await sql`
      UPDATE federation_delivery_state
      SET status = 'acked', lease_expires_at = NULL, last_error = NULL, updated_at = ${now}
      WHERE event_id = ${eventId} AND status IN ('pending', 'delivering')
    `.execute(db)
    return Number(updated.numAffectedRows ?? 0) === 1
  }

  /**
   * H3 reaper: reclaim envelopes whose delivery lease has expired (the
   * claiming worker crashed, was deployed over, or hung). A stale claim
   * with attempts remaining returns to `pending` for an immediate retry
   * with the attempt counted and the reason recorded; a stale claim that
   * has exhausted DELIVERY_MAX_ATTEMPTS is dead-lettered (with the
   * aggregate cascade, since later envelopes can never apply past it)
   * instead of being reaped and reclaimed forever. Returns the ids
   * requeued and dead-lettered.
   */
  async reapStaleDeliveries(
    db: ModulaDb,
    now: Date,
  ): Promise<{requeued: string[]; deadLettered: string[]}> {
    const stale = await sql<EnvelopeRow>`
      SELECT e.event_id, e.outbox_event_id, e.origin_node_id, e.principal_id,
        e.aggregate_id, e.sequence, e.digest, e.signature, e.key_id, e.expiry,
        e.privacy_classification, e.payload_digest, e.payload_signature,
        o.payload, o.event_type, s.attempts
      FROM federation_outbox_envelopes e
      JOIN outbox_events o ON o.id = e.outbox_event_id
      JOIN federation_delivery_state s ON s.event_id = e.event_id
      WHERE s.status = 'delivering'
        AND ((s.lease_expires_at IS NOT NULL AND s.lease_expires_at <= ${now})
          OR (s.lease_expires_at IS NULL AND s.updated_at <= ${new Date(now.getTime() - FEDERATION_DELIVERY_LEASE_MS)}))
      ORDER BY e.aggregate_id, e.sequence
    `.execute(db)
    const requeued: string[] = []
    const deadLettered: string[] = []
    for (const row of stale.rows) {
      const attempts = row.attempts + 1
      if (attempts >= DELIVERY_MAX_ATTEMPTS) {
        const item: ClaimedEnvelope = {
          eventId: row.event_id,
          outboxEventId: row.outbox_event_id,
          originNodeId: row.origin_node_id,
          principalId: row.principal_id,
          aggregateId: row.aggregate_id,
          sequence: row.sequence,
          envelope: envelopeFromRow(row),
          payload: row.payload,
          payloadDigest: row.payload_digest,
          payloadSignature: row.payload_signature,
          attempts,
        }
        const frame = {
          protocol_version: 'gf-fed-1.0' as const,
          envelope: item.envelope,
          payload: item.payload,
          payload_digest: item.payloadDigest ?? '',
          payload_signature: item.payloadSignature ?? '',
          transport_nonce: null,
        }
        // Only cascade and report on a real transition: a predecessor
        // acked between the stale select and deadLetter stays acked, and
        // its successors must not be dead-lettered past a gap that
        // never opened.
        const transitioned = await this.deadLetter(db, item, 'LEASE_EXPIRED', 'Delivery lease expired and maximum attempts were exhausted', frame, now)
        if (transitioned) {
          await this.cascadeDeadLetterSameAggregate(
            db,
            item.aggregateId,
            item.sequence,
            'Predecessor ' + item.eventId + ' dead-lettered (LEASE_EXPIRED); later envelopes can never apply past the gap',
            now,
          )
          deadLettered.push(item.eventId)
        }
        continue
      }
      const updated = await sql`
        UPDATE federation_delivery_state
        SET status = 'pending', attempts = ${attempts}, next_attempt_at = ${now},
          lease_expires_at = NULL, last_error = 'LEASE_EXPIRED', updated_at = ${now}
        WHERE event_id = ${row.event_id} AND status = 'delivering'
      `.execute(db)
      if (Number(updated.numAffectedRows ?? 0) === 1) requeued.push(row.event_id)
    }
    return {requeued, deadLettered}
  }

  async markRetry(
    db: ModulaDb,
    eventId: string,
    error: string,
    nextAttemptAt: Date,
    now: Date,
  ): Promise<boolean> {
    const updated = await sql`
      UPDATE federation_delivery_state
      SET status = 'pending', attempts = attempts + 1, next_attempt_at = ${nextAttemptAt},
        lease_expires_at = NULL, last_error = ${error}, updated_at = ${now}
      WHERE event_id = ${eventId} AND status IN ('pending', 'delivering')
    `.execute(db)
    return Number(updated.numAffectedRows ?? 0) === 1
  }

  /** Returns whether this call made the transition, like markAcked,
   * markRetry and deadLetter: a row already terminal, or absent, is a
   * guarded no-op and must not read as a death this caller caused. */
  async markDead(db: ModulaDb, eventId: string, error: string, now: Date): Promise<boolean> {
    const updated = await sql`
      UPDATE federation_delivery_state
      SET status = 'dead', attempts = attempts + 1, lease_expires_at = NULL, last_error = ${error}, updated_at = ${now}
      WHERE event_id = ${eventId} AND status IN ('pending', 'delivering')
    `.execute(db)
    return Number(updated.numAffectedRows ?? 0) === 1
  }

  /** Terminal failure: mark the state dead and record the dead letter.
   * `item.attempts` must already be the final attempt count. A row that
   * is already terminal (acked or dead), or absent, is left untouched
   * and no letter is recorded. Returns whether this call made the
   * transition, so callers only cascade and report a dead-letter that
   * actually happened. */
  async deadLetter(
    db: ModulaDb,
    item: ClaimedEnvelope,
    reason: string,
    detail: string,
    originalFrame: DeliveryFrame | Record<string, unknown>,
    now: Date,
  ): Promise<boolean> {
    return db.transaction().execute(async trx => {
      const updated = await sql`
        UPDATE federation_delivery_state
        SET status = 'dead', attempts = ${item.attempts}, last_error = ${detail}, updated_at = ${now}
        WHERE event_id = ${item.eventId} AND status IN ('pending', 'delivering')
      `.execute(trx)
      if (Number(updated.numAffectedRows ?? 0) !== 1) return false
      await sql`
        INSERT INTO federation_dead_letters
          (event_id, origin_node_id, aggregate_id, reason, detail, original_frame, attempts, created_at)
        VALUES (${item.eventId}, ${item.originNodeId}, ${item.aggregateId}, ${reason}, ${detail},
          ${JSON.stringify(originalFrame)}::jsonb, ${item.attempts}, ${now})
        ON CONFLICT (event_id) DO NOTHING
      `.execute(trx)
      return true
    })
  }

  /**
   * A dead-lettered envelope blocks its aggregate forever: later pending
   * envelopes can never apply past the gap, so they are dead-lettered too
   * with SEQUENCE_GAP_BLOCKED instead of retrying forever.
   */
  async cascadeDeadLetterSameAggregate(
    db: ModulaDb,
    aggregateId: string,
    afterSequence: number,
    detail: string,
    now: Date,
  ): Promise<string[]> {
    const later = await sql<EnvelopeRow>`
      SELECT e.event_id, e.outbox_event_id, e.origin_node_id, e.principal_id,
        e.aggregate_id, e.sequence, e.digest, e.signature, e.key_id, e.expiry,
        e.privacy_classification, e.payload_digest, e.payload_signature,
        o.payload, o.event_type, s.attempts
      FROM federation_outbox_envelopes e
      JOIN outbox_events o ON o.id = e.outbox_event_id
      JOIN federation_delivery_state s ON s.event_id = e.event_id
      WHERE e.aggregate_id = ${aggregateId} AND e.sequence > ${afterSequence}
        AND s.status IN ('pending', 'delivering')
      ORDER BY e.sequence
    `.execute(db)
    const deadIds: string[] = []
    for (const row of later.rows) {
      const item: ClaimedEnvelope = {
        eventId: row.event_id,
        outboxEventId: row.outbox_event_id,
        originNodeId: row.origin_node_id,
        principalId: row.principal_id,
        aggregateId: row.aggregate_id,
        sequence: row.sequence,
        envelope: envelopeFromRow(row),
        payload: row.payload,
        payloadDigest: row.payload_digest,
        payloadSignature: row.payload_signature,
        attempts: row.attempts,
      }
      const frame = {
        protocol_version: 'gf-fed-1.0' as const,
        envelope: item.envelope,
        payload: item.payload,
        payload_digest: item.payloadDigest ?? '',
        payload_signature: item.payloadSignature ?? '',
        transport_nonce: null,
      }
      // A successor acked between the select and deadLetter is not
      // dead and must not be reported as cascaded.
      if (await this.deadLetter(db, item, 'SEQUENCE_GAP_BLOCKED', detail, frame, now)) {
        deadIds.push(item.eventId)
      }
    }
    return deadIds
  }

  async listDeadLetters(db: ModulaDb, limit = 100): Promise<DeadLetterRow[]> {
    const result = await sql<DeadLetterRow>`
      SELECT event_id, origin_node_id, aggregate_id, reason, detail, original_frame, attempts, created_at
      FROM federation_dead_letters
      ORDER BY created_at DESC
      LIMIT ${limit}
    `.execute(db)
    return result.rows
  }

  /** Retention is 30 days (D05-11); returns the number of rows pruned. */
  async pruneDeadLetters(db: ModulaDb, now: Date, retentionDays = 30): Promise<number> {
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000)
    const result = await sql`
      DELETE FROM federation_dead_letters WHERE created_at < ${cutoff}
    `.execute(db)
    return Number(result.numAffectedRows ?? 0)
  }

  async getDeliveryState(
    db: ModulaDb,
    eventId: string,
  ): Promise<{status: string; attempts: number; last_error: string | null} | null> {
    const result = await sql<{status: string; attempts: number; last_error: string | null}>`
      SELECT status, attempts, last_error FROM federation_delivery_state WHERE event_id = ${eventId}
    `.execute(db)
    return result.rows[0] ?? null
  }
}
