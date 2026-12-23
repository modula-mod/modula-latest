import type {KeyObject} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import {
  applyEnvelope,
  buildEnvelope,
  createReplayState,
  federationEligibility,
  verifyEnvelope,
  type ApplyEnvelopeOutcome,
  type FederationEnvelope,
  type FederationEnvelopeRejectionReason,
  type FederationPrivacyClassification,
} from '@modula/greenfield-federation'
import {
  keyMaySignFederationEnvelope,
  uuidv7,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'
import type {ModulaDb} from '../database/client.js'
import type {Database} from '../database/types.js'

/**
 * Database-backed federation outbox store (GF-D03-01 proof).
 *
 * Nothing in production calls this store yet — M2 wires it into the real
 * outbox path with the production migration. D03 proves the mechanism on
 * a disposable database (see tests/gf-d03-outbox-proof.integration.test.ts):
 * the proof DDL (packages/greenfield-federation/sql/) is applied by the
 * test, not by any production migration.
 *
 * Two operations:
 * - signAndStore: sign an outbox event and store its envelope atomically
 *   in the caller's transaction (AC1/AC3/AC6/AC7).
 * - apply: verify and apply a received envelope idempotently (AC4/AC5).
 */

export class FederationOutboxError extends Error {
  constructor(
    readonly reason: FederationEnvelopeRejectionReason,
    message: string,
  ) {
    super(message)
    this.name = 'FederationOutboxError'
  }
}

export type FederationSignAndStoreInput = {
  outboxEventId: string
  eventType: string
  aggregateId: string
  principalId: string
  originNodeId: string
  privacyClassification: FederationPrivacyClassification
  privateKey: KeyObject
  keyDescriptor: GreenfieldKeyDescriptor
  expiry?: string
}

export class FederationOutboxStore {
  /**
   * Sign an outbox event and store its envelope atomically in the caller's
   * transaction. The caller inserts the outbox row in the same transaction:
   * commit stores both rows, rollback stores neither (AC1 — no silent
   * writes). Sequence is allocated per aggregate inside the transaction
   * (AC3); eligibility and key purpose are enforced before signing (AC7,
   * D03-1).
   */
  async signAndStore(
    trx: Transaction<Database>,
    input: FederationSignAndStoreInput,
  ): Promise<FederationEnvelope> {
    const eligibility = federationEligibility(input.eventType, input.privacyClassification)
    if (!eligibility.eligible) {
      throw new FederationOutboxError(eligibility.reason, eligibility.detail)
    }
    if (!keyMaySignFederationEnvelope(input.keyDescriptor)) {
      throw new FederationOutboxError(
        'WRONG_KEY_PURPOSE',
        `Key ${input.keyDescriptor.keyId} (purpose ${input.keyDescriptor.purpose}, state ${input.keyDescriptor.state}) may not sign federation envelopes; only an ACTIVE NODE_IDENTITY key may`,
      )
    }
    const sequence = await this.allocateSequence(trx, input.aggregateId)
    const envelope = buildEnvelope(
      {
        eventId: uuidv7(),
        originNodeId: input.originNodeId,
        principalId: input.principalId,
        aggregateId: input.aggregateId,
        sequence,
        privacyClassification: input.privacyClassification,
        expiry: input.expiry,
      },
      input.privateKey,
      input.keyDescriptor,
    )
    await sql`
      INSERT INTO federation_outbox_envelopes
        (event_id, outbox_event_id, origin_node_id, principal_id, aggregate_id, sequence, digest, signature, key_id, expiry, privacy_classification)
      VALUES (${envelope.event_id}, ${input.outboxEventId}, ${envelope.origin_node_id}, ${envelope.principal_id}, ${envelope.aggregate_id}, ${envelope.sequence_or_clock}, ${envelope.digest}, ${envelope.signature}, ${input.keyDescriptor.keyId}, ${envelope.expiry}, ${envelope.privacy_classification})
    `.execute(trx)
    return envelope
  }

  private async allocateSequence(trx: Transaction<Database>, aggregateId: string): Promise<number> {
    const result = await sql<{sequence: number}>`
      INSERT INTO federation_outbox_sequences (aggregate_id, next_sequence)
      VALUES (${aggregateId}, 2)
      ON CONFLICT (aggregate_id) DO UPDATE
        SET next_sequence = federation_outbox_sequences.next_sequence + 1
      RETURNING next_sequence - 1 AS sequence
    `.execute(trx)
    const row = result.rows[0]
    if (!row) {
      throw new Error(`Failed to allocate a federation sequence for aggregate ${aggregateId}`)
    }
    return row.sequence
  }

  /**
   * Verify and apply a received envelope, idempotently (AC4/AC5).
   * Verification runs first (pure, no DB); application is serialised per
   * aggregate with a transaction-scoped advisory lock so concurrent
   * applies cannot both claim the same sequence. The pure applier decides;
   * the insert persists that decision, with ON CONFLICT DO NOTHING as the
   * backstop against a concurrent insert of the same event.
   */
  async apply(
    db: ModulaDb,
    value: unknown,
    keyDirectory: GreenfieldKeyDirectory,
    observedAt: Date = new Date(),
    channel: 'public' | 'private' = 'public',
  ): Promise<ApplyEnvelopeOutcome> {
    const verification = verifyEnvelope(value, keyDirectory, observedAt)
    if (!verification.valid) {
      return {outcome: 'rejected', reason: verification.reason, detail: verification.detail}
    }
    const envelope = verification.envelope
    return db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${envelope.aggregate_id}))`.execute(trx)
      const applied = await sql<{event_id: string; sequence: number}>`
        SELECT event_id, sequence FROM federation_inbox_applied WHERE aggregate_id = ${envelope.aggregate_id}
      `.execute(trx)
      const state = createReplayState()
      const appliedSequences = new Set<number>()
      for (const row of applied.rows) {
        state.appliedEventIds.add(row.event_id)
        appliedSequences.add(row.sequence)
      }
      // The next sequence ends the contiguous applied prefix, never
      // max(applied) + 1: if the stored rows ever contain a gap, max + 1
      // would refuse the missing envelope as a replay when it arrives and
      // let later work carry on past the hole. Each step consumes a
      // distinct row, so this is bounded by the rows loaded.
      let appliedThrough = 0
      while (appliedSequences.has(appliedThrough + 1)) appliedThrough += 1
      state.nextSequenceByAggregate.set(envelope.aggregate_id, appliedThrough + 1)
      const outcome = applyEnvelope(state, envelope, keyDirectory, observedAt, channel)
      if (outcome.outcome !== 'applied') return outcome
      const inserted = await sql<{event_id: string}>`
        INSERT INTO federation_inbox_applied (event_id, aggregate_id, sequence)
        VALUES (${envelope.event_id}, ${envelope.aggregate_id}, ${envelope.sequence_or_clock})
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
      `.execute(trx)
      if (inserted.rows.length === 0) {
        const duplicate: ApplyEnvelopeOutcome = {
          outcome: 'duplicate',
          reason: 'EVENT_REPLAY',
          detail: `event_id ${envelope.event_id} was already applied`,
        }
        return duplicate
      }
      return outcome
    })
  }
}
