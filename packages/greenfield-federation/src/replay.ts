import {mustExcludeFromPublicStreams} from '@modula/greenfield-protocol'
import type {GreenfieldKeyDirectory} from '@modula/greenfield-identity'
import {
  verifyEnvelope,
  type FederationEnvelope,
  type FederationEnvelopeRejectionReason,
} from './envelope.js'

/**
 * Idempotent application of federation envelopes (D01 steps 7-8, D03 AC4).
 *
 * Pure state machine: no I/O, so D05 can reuse it for the real inbox and
 * the DB-backed applier (services/greenfield-api/src/federation/outbox-store.ts)
 * can reuse it with database-loaded state.
 *
 * Rules:
 * - An envelope applies exactly once per (event_id): a second copy is a
 *   duplicate (EVENT_REPLAY).
 * - Sequences are per-aggregate, from 1, +1. A sequence below the expected
 *   one is a duplicate (SEQUENCE_REPLAY); a sequence above it is held
 *   (SEQUENCE_GAP) — never skipped, never applied out of order.
 * - A held envelope applies once the gap fills: the caller re-offers it
 *   and it applies in order.
 * - Verification runs first (D01 steps 1-6); a rejected envelope never
 *   touches state.
 * - On a public channel, private/system envelopes are rejected
 *   (BAD_PRIVACY, D01 step 8).
 */

export type ReplayState = {
  appliedEventIds: Set<string>
  nextSequenceByAggregate: Map<string, number>
}

export function createReplayState(): ReplayState {
  return {appliedEventIds: new Set(), nextSequenceByAggregate: new Map()}
}

export type ApplyEnvelopeOutcome =
  | {outcome: 'applied'; envelope: FederationEnvelope}
  | {outcome: 'duplicate'; reason: Extract<FederationEnvelopeRejectionReason, 'EVENT_REPLAY' | 'SEQUENCE_REPLAY'>; detail: string}
  | {outcome: 'held'; reason: 'SEQUENCE_GAP'; expectedSequence: number; detail: string}
  | {outcome: 'rejected'; reason: FederationEnvelopeRejectionReason; detail: string}

export function applyEnvelope(
  state: ReplayState,
  value: unknown,
  keyDirectory: GreenfieldKeyDirectory,
  observedAt: Date = new Date(),
  channel: 'public' | 'private' = 'public',
): ApplyEnvelopeOutcome {
  const verification = verifyEnvelope(value, keyDirectory, observedAt)
  if (!verification.valid) {
    return {outcome: 'rejected', reason: verification.reason, detail: verification.detail}
  }
  const envelope = verification.envelope
  if (channel === 'public' && mustExcludeFromPublicStreams(envelope.privacy_classification)) {
    return {
      outcome: 'rejected',
      reason: 'BAD_PRIVACY',
      detail: `privacy_classification ${envelope.privacy_classification} must not appear on a public channel`,
    }
  }
  if (state.appliedEventIds.has(envelope.event_id)) {
    return {
      outcome: 'duplicate',
      reason: 'EVENT_REPLAY',
      detail: `event_id ${envelope.event_id} was already applied`,
    }
  }
  const expectedSequence = state.nextSequenceByAggregate.get(envelope.aggregate_id) ?? 1
  // Loaded state is an input, not a given: a sequence starts at 1 and
  // advances by 1, so anything else (NaN included, whose comparisons are
  // both false and would let any sequence apply) fails closed untouched.
  if (!Number.isSafeInteger(expectedSequence) || expectedSequence < 1) {
    return {
      outcome: 'rejected',
      reason: 'MALFORMED',
      detail: `loaded expected sequence ${expectedSequence} for aggregate ${envelope.aggregate_id} is not a safe integer >= 1`,
    }
  }
  if (envelope.sequence_or_clock < expectedSequence) {
    return {
      outcome: 'duplicate',
      reason: 'SEQUENCE_REPLAY',
      detail: `sequence ${envelope.sequence_or_clock} for aggregate ${envelope.aggregate_id} is below the expected ${expectedSequence}`,
    }
  }
  if (envelope.sequence_or_clock > expectedSequence) {
    return {
      outcome: 'held',
      reason: 'SEQUENCE_GAP',
      expectedSequence,
      detail: `sequence ${envelope.sequence_or_clock} for aggregate ${envelope.aggregate_id} is ahead of the expected ${expectedSequence}; held, not skipped`,
    }
  }
  state.appliedEventIds.add(envelope.event_id)
  state.nextSequenceByAggregate.set(envelope.aggregate_id, expectedSequence + 1)
  return {outcome: 'applied', envelope}
}
