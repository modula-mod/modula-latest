import type {SequenceRange} from './reconciliation.js'

/**
 * Held-envelope drain planner (two Children / inbox ordering).
 *
 * PURE planning logic only. `replay.ts` holds an envelope whose
 * sequence is ahead of the next expected one (`SEQUENCE_GAP`) and
 * relies on the caller re-offering it once the gap fills; nothing
 * planned the drain itself. Given one aggregate's held set and the
 * next expected sequence, this module answers exactly: which held
 * envelopes can now be offered, in which exact order; which remain
 * held; and which sequences are still missing before the rest can
 * move.
 *
 * This module deliberately does NOT verify envelopes, mutate replay
 * state, or perform any I/O. Verification stays with
 * `verifyEnvelope` / `applyEnvelope` in replay.ts: the caller offers
 * the planned envelopes back through the applier, in the planned
 * order, and the applier remains the authority on each one.
 *
 * Fail-closed rules, all deliberate:
 * - Malformed input throws `HeldDrainError`: a non-object input, an
 *   empty aggregate id, a next-expected sequence that is not a safe
 *   integer >= 1 (the same loaded-state rule replay.ts applies), a
 *   held entry that is not an object with a safe-integer sequence
 *   >= 1 and a non-empty event id, or a drain bound outside
 *   1..HELD_DRAIN_MAX_SEQUENCES.
 * - A duplicate sequence inside the held set throws: two different
 *   envelopes claiming one sequence is a fork, and the same envelope
 *   held twice is a caller bug — neither is planned around.
 * - The same event id at two different sequences throws: one event
 *   cannot occupy two positions in one aggregate's history.
 * - A held sequence below the next expected one throws: that
 *   envelope is a replay/duplicate (replay.ts would answer
 *   SEQUENCE_REPLAY), never drainable work, and its presence means
 *   the held set was assembled from state the planner cannot trust.
 * - Output is bounded: the drain list never exceeds
 *   `maxDrainSequences` (default HELD_DRAIN_DEFAULT_MAX_SEQUENCES),
 *   and missing sequences are reported as arithmetic ranges, never
 *   enumerated — the same discipline reconciliation.ts applies, so a
 *   far-ahead held envelope cannot make the planner enumerate a huge
 *   gap.
 */

export const HELD_DRAIN_DEFAULT_MAX_SEQUENCES = 500
export const HELD_DRAIN_MAX_SEQUENCES = 5000

export type HeldDrainErrorReason =
  | 'INVALID_INPUT'
  | 'DUPLICATE_SEQUENCE'
  | 'DUPLICATE_EVENT'
  | 'SEQUENCE_BELOW_EXPECTED'

export class HeldDrainError extends Error {
  constructor(
    readonly reason: HeldDrainErrorReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'HeldDrainError'
  }
}

/** One held envelope, identified the way replay.ts identifies it. */
export type HeldEnvelopeRef = {
  sequence: number
  eventId: string
}

export type HeldDrainStatus = 'nothing_held' | 'drained' | 'partially_drained' | 'blocked'

export type HeldDrainPlan = {
  aggregateId: string
  status: HeldDrainStatus
  /** The next expected sequence the plan was computed against. */
  nextExpectedSequence: number
  /**
   * The exact in-order envelopes to re-offer, starting at
   * `nextExpectedSequence` with no gaps, at most `maxDrainSequences`
   * of them.
   */
  drain: HeldEnvelopeRef[]
  /** Everything still held after the drain, ascending by sequence. */
  remainingHeld: HeldEnvelopeRef[]
  /**
   * Sequences still missing before the remaining held envelopes can
   * drain, as arithmetic ranges (inclusive), ascending. Empty when
   * nothing remains held.
   */
  missingRanges: SequenceRange[]
  /** The next expected sequence once the planned drain has applied. */
  nextExpectedAfterDrain: number
  maxDrainSequences: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(message: string): HeldDrainError {
  return new HeldDrainError('INVALID_INPUT', message)
}

/**
 * Plan the drain of one aggregate's held set.
 *
 * The plan is exact: `drain` is the maximal gap-free run starting at
 * `nextExpectedSequence`, truncated at `maxDrainSequences`;
 * `missingRanges` covers every gap between `nextExpectedAfterDrain`
 * and the last remaining held sequence. Anything incoherent in the
 * held set throws `HeldDrainError` (fail closed) rather than
 * producing a partial plan a caller could apply from.
 */
export function planHeldDrain(input: {
  aggregateId: string
  nextExpectedSequence: number
  held: readonly HeldEnvelopeRef[]
  maxDrainSequences?: number
}): HeldDrainPlan {
  if (!isPlainRecord(input)) {
    throw invalid('held drain input must be an object')
  }
  const {aggregateId, nextExpectedSequence, held} = input
  if (typeof aggregateId !== 'string' || aggregateId.length === 0) {
    throw invalid('aggregateId must be a non-empty string')
  }
  if (!Number.isSafeInteger(nextExpectedSequence) || nextExpectedSequence < 1) {
    throw invalid(
      `nextExpectedSequence ${nextExpectedSequence} for aggregate ${aggregateId} is not a safe integer >= 1`,
    )
  }
  const maxDrainSequences = input.maxDrainSequences ?? HELD_DRAIN_DEFAULT_MAX_SEQUENCES
  if (
    !Number.isSafeInteger(maxDrainSequences) ||
    maxDrainSequences < 1 ||
    maxDrainSequences > HELD_DRAIN_MAX_SEQUENCES
  ) {
    throw invalid(
      `maxDrainSequences must be a safe integer between 1 and ${HELD_DRAIN_MAX_SEQUENCES}`,
    )
  }
  if (!Array.isArray(held)) {
    throw invalid('held must be an array of held envelope references')
  }
  const bySequence = new Map<number, string>()
  const sequenceByEventId = new Map<string, number>()
  for (const entry of held) {
    if (!isPlainRecord(entry)) {
      throw invalid('each held entry must be an object')
    }
    const sequence = entry.sequence
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
      throw invalid(
        `held sequence ${String(sequence)} for aggregate ${aggregateId} is not a safe integer >= 1`,
      )
    }
    const eventId = entry.eventId
    if (typeof eventId !== 'string' || eventId.length === 0) {
      throw invalid('each held entry eventId must be a non-empty string')
    }
    const existingEventId = bySequence.get(sequence)
    if (existingEventId !== undefined) {
      throw new HeldDrainError(
        'DUPLICATE_SEQUENCE',
        existingEventId === eventId
          ? `event ${eventId} is held twice at sequence ${sequence} for aggregate ${aggregateId}`
          : `sequence ${sequence} for aggregate ${aggregateId} is held by two events: ${existingEventId} and ${eventId}`,
      )
    }
    const existingSequence = sequenceByEventId.get(eventId)
    if (existingSequence !== undefined) {
      throw new HeldDrainError(
        'DUPLICATE_EVENT',
        `event ${eventId} is held at two sequences for aggregate ${aggregateId}: ${existingSequence} and ${sequence}`,
      )
    }
    if (sequence < nextExpectedSequence) {
      throw new HeldDrainError(
        'SEQUENCE_BELOW_EXPECTED',
        `held sequence ${sequence} (event ${eventId}) for aggregate ${aggregateId} is below the next expected ${nextExpectedSequence}; it is a replay, not drainable work`,
      )
    }
    bySequence.set(sequence, eventId)
    sequenceByEventId.set(eventId, sequence)
  }

  const sortedSequences = [...bySequence.keys()].sort((a, b) => a - b)
  const drain: HeldEnvelopeRef[] = []
  let cursor = nextExpectedSequence
  let index = 0
  while (index < sortedSequences.length && drain.length < maxDrainSequences) {
    const sequence = sortedSequences[index] as number
    if (sequence !== cursor) break
    drain.push({sequence, eventId: bySequence.get(sequence) as string})
    cursor += 1
    index += 1
  }
  const remainingHeld: HeldEnvelopeRef[] = sortedSequences
    .slice(index)
    .map(sequence => ({sequence, eventId: bySequence.get(sequence) as string}))

  const missingRanges: SequenceRange[] = []
  let gapStart = cursor
  for (const ref of remainingHeld) {
    if (ref.sequence > gapStart) {
      missingRanges.push({from: gapStart, to: ref.sequence - 1})
    }
    gapStart = ref.sequence + 1
  }

  const status: HeldDrainStatus =
    held.length === 0
      ? 'nothing_held'
      : remainingHeld.length === 0
        ? 'drained'
        : drain.length > 0
          ? 'partially_drained'
          : 'blocked'

  return {
    aggregateId,
    status,
    nextExpectedSequence,
    drain,
    remainingHeld,
    missingRanges,
    nextExpectedAfterDrain: cursor,
    maxDrainSequences,
  }
}
