import {describe, expect, it} from 'vitest'
import {
  HELD_DRAIN_DEFAULT_MAX_SEQUENCES,
  HELD_DRAIN_MAX_SEQUENCES,
  planHeldDrain,
  HeldDrainError,
  type HeldEnvelopeRef,
} from '../../../packages/greenfield-federation/src/held-drain.js'

/**
 * Held-envelope drain planner: pure planning over one aggregate's
 * held set and its next expected sequence. No applier, no state, no
 * I/O — the held sets here are plain fixtures and only their
 * sequences and event ids are exercised.
 */

const AGGREGATE = 'agg-fixture-1'

function held(...sequences: number[]): HeldEnvelopeRef[] {
  return sequences.map(sequence => ({sequence, eventId: `event-${sequence}`}))
}

function expectError(fn: () => unknown, reason: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(HeldDrainError)
    expect((error as HeldDrainError).reason).toBe(reason)
    return
  }
  throw new Error(`expected HeldDrainError (${reason}), but nothing was thrown`)
}

describe('planHeldDrain planning', () => {
  it('reports nothing_held for an empty held set', () => {
    const plan = planHeldDrain({aggregateId: AGGREGATE, nextExpectedSequence: 4, held: []})
    expect(plan.status).toBe('nothing_held')
    expect(plan.drain).toEqual([])
    expect(plan.remainingHeld).toEqual([])
    expect(plan.missingRanges).toEqual([])
    expect(plan.nextExpectedAfterDrain).toBe(4)
  })

  it('drains a full contiguous run in order, regardless of input order', () => {
    const plan = planHeldDrain({
      aggregateId: AGGREGATE,
      nextExpectedSequence: 2,
      held: held(4, 2, 3),
    })
    expect(plan.status).toBe('drained')
    expect(plan.drain).toEqual(held(2, 3, 4))
    expect(plan.remainingHeld).toEqual([])
    expect(plan.missingRanges).toEqual([])
    expect(plan.nextExpectedAfterDrain).toBe(5)
  })

  it('drains the contiguous prefix and reports the gap before the rest', () => {
    const plan = planHeldDrain({
      aggregateId: AGGREGATE,
      nextExpectedSequence: 1,
      held: held(1, 2, 5, 6, 9),
    })
    expect(plan.status).toBe('partially_drained')
    expect(plan.drain).toEqual(held(1, 2))
    expect(plan.remainingHeld).toEqual(held(5, 6, 9))
    expect(plan.missingRanges).toEqual([
      {from: 3, to: 4},
      {from: 7, to: 8},
    ])
    expect(plan.nextExpectedAfterDrain).toBe(3)
  })

  it('is blocked when the next expected sequence is not held', () => {
    const plan = planHeldDrain({
      aggregateId: AGGREGATE,
      nextExpectedSequence: 3,
      held: held(5),
    })
    expect(plan.status).toBe('blocked')
    expect(plan.drain).toEqual([])
    expect(plan.remainingHeld).toEqual(held(5))
    expect(plan.missingRanges).toEqual([{from: 3, to: 4}])
    expect(plan.nextExpectedAfterDrain).toBe(3)
  })

  it('bounds the drain at maxDrainSequences and keeps the rest held', () => {
    const plan = planHeldDrain({
      aggregateId: AGGREGATE,
      nextExpectedSequence: 1,
      held: held(1, 2, 3, 4),
      maxDrainSequences: 2,
    })
    expect(plan.status).toBe('partially_drained')
    expect(plan.drain).toEqual(held(1, 2))
    expect(plan.remainingHeld).toEqual(held(3, 4))
    expect(plan.missingRanges).toEqual([])
    expect(plan.nextExpectedAfterDrain).toBe(3)
    expect(plan.maxDrainSequences).toBe(2)
  })

  it('defaults the drain bound to HELD_DRAIN_DEFAULT_MAX_SEQUENCES', () => {
    const plan = planHeldDrain({aggregateId: AGGREGATE, nextExpectedSequence: 1, held: held(1)})
    expect(plan.maxDrainSequences).toBe(HELD_DRAIN_DEFAULT_MAX_SEQUENCES)
  })

  it('reports a far-ahead gap as one arithmetic range, not an enumeration', () => {
    const plan = planHeldDrain({
      aggregateId: AGGREGATE,
      nextExpectedSequence: 1,
      held: held(1_000_000),
    })
    expect(plan.status).toBe('blocked')
    expect(plan.missingRanges).toEqual([{from: 1, to: 999_999}])
  })
})

describe('planHeldDrain fail-closed inputs', () => {
  it('throws on a duplicate sequence held by two different events', () => {
    expectError(
      () =>
        planHeldDrain({
          aggregateId: AGGREGATE,
          nextExpectedSequence: 1,
          held: [
            {sequence: 2, eventId: 'event-a'},
            {sequence: 2, eventId: 'event-b'},
          ],
        }),
      'DUPLICATE_SEQUENCE',
    )
  })

  it('throws when the same envelope is held twice', () => {
    expectError(
      () =>
        planHeldDrain({
          aggregateId: AGGREGATE,
          nextExpectedSequence: 1,
          held: [
            {sequence: 2, eventId: 'event-a'},
            {sequence: 2, eventId: 'event-a'},
          ],
        }),
      'DUPLICATE_SEQUENCE',
    )
  })

  it('throws when one event is held at two sequences', () => {
    expectError(
      () =>
        planHeldDrain({
          aggregateId: AGGREGATE,
          nextExpectedSequence: 1,
          held: [
            {sequence: 2, eventId: 'event-a'},
            {sequence: 3, eventId: 'event-a'},
          ],
        }),
      'DUPLICATE_EVENT',
    )
  })

  it('throws on a held sequence below the next expected one', () => {
    expectError(
      () => planHeldDrain({aggregateId: AGGREGATE, nextExpectedSequence: 5, held: held(4, 5)}),
      'SEQUENCE_BELOW_EXPECTED',
    )
  })

  it('throws on malformed input', () => {
    expectError(
      () => planHeldDrain({aggregateId: '', nextExpectedSequence: 1, held: []}),
      'INVALID_INPUT',
    )
    expectError(
      () => planHeldDrain({aggregateId: AGGREGATE, nextExpectedSequence: 0, held: []}),
      'INVALID_INPUT',
    )
    expectError(
      () => planHeldDrain({aggregateId: AGGREGATE, nextExpectedSequence: 1.5, held: []}),
      'INVALID_INPUT',
    )
    expectError(
      () =>
        planHeldDrain({
          aggregateId: AGGREGATE,
          nextExpectedSequence: 1,
          held: [{sequence: 0, eventId: 'event-0'}],
        }),
      'INVALID_INPUT',
    )
    expectError(
      () =>
        planHeldDrain({
          aggregateId: AGGREGATE,
          nextExpectedSequence: 1,
          held: [{sequence: 1, eventId: ''}],
        }),
      'INVALID_INPUT',
    )
    expectError(
      () =>
        planHeldDrain({
          aggregateId: AGGREGATE,
          nextExpectedSequence: 1,
          held: [],
          maxDrainSequences: 0,
        }),
      'INVALID_INPUT',
    )
    expectError(
      () =>
        planHeldDrain({
          aggregateId: AGGREGATE,
          nextExpectedSequence: 1,
          held: [],
          maxDrainSequences: HELD_DRAIN_MAX_SEQUENCES + 1,
        }),
      'INVALID_INPUT',
    )
  })
})
