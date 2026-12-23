import {describe, expect, it} from 'vitest'
import {
  decideChildIsolation,
  ChildIsolationVerdictError,
  type ChildIsolationObservation,
} from '../../../packages/greenfield-federation-delivery/src/child-isolation-verdict.js'

/**
 * Two-Child isolation verdict: pure, clock-free decision over two
 * Children's observed applied event ids, transport nonces and
 * per-aggregate sequences. No database, no runtime, no I/O — the
 * observations here are plain fixtures shaped like the evidence the
 * two-child isolation integration proof produces.
 */

const CHILD_A = 'gf-node:child-a'
const CHILD_B = 'gf-node:child-b'

function makeChild(
  overrides: Partial<ChildIsolationObservation> = {},
): ChildIsolationObservation {
  return {
    childNodeId: overrides.childNodeId ?? CHILD_A,
    appliedEventIds: overrides.appliedEventIds ?? ['event-a-1', 'event-a-2'],
    transportNonces: overrides.transportNonces ?? ['nonce-a-1', 'nonce-a-2'],
    aggregates: overrides.aggregates ?? [
      {aggregateId: 'agg-a', sequences: [1, 2]},
      {aggregateId: 'agg-shared-shape', sequences: [1]},
    ],
  }
}

function makeOtherChild(): ChildIsolationObservation {
  return makeChild({
    childNodeId: CHILD_B,
    appliedEventIds: ['event-b-1'],
    transportNonces: ['nonce-b-1'],
    aggregates: [{aggregateId: 'agg-b', sequences: [1]}],
  })
}

function expectMalformed(fn: () => unknown) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ChildIsolationVerdictError)
    expect((error as ChildIsolationVerdictError).reason).toBe('MALFORMED_INPUT')
    return
  }
  throw new Error('expected ChildIsolationVerdictError (MALFORMED_INPUT), but nothing was thrown')
}

describe('decideChildIsolation verdicts', () => {
  it('is isolated when the evidence is disjoint and contiguous', () => {
    const verdict = decideChildIsolation({childA: makeChild(), childB: makeOtherChild()})
    expect(verdict.status).toBe('isolated')
    expect(verdict.offences).toEqual([])
    expect(verdict.childNodeIds).toEqual([CHILD_A, CHILD_B])
    expect(verdict.checked).toEqual({
      appliedEventsPerChild: [2, 1],
      transportNoncesPerChild: [2, 1],
      aggregatesPerChild: [2, 1],
    })
  })

  it('is isolated for two empty observations (nothing crossed, nothing to cross)', () => {
    const empty = (childNodeId: string): ChildIsolationObservation => ({
      childNodeId,
      appliedEventIds: [],
      transportNonces: [],
      aggregates: [],
    })
    const verdict = decideChildIsolation({childA: empty(CHILD_A), childB: empty(CHILD_B)})
    expect(verdict.status).toBe('isolated')
  })

  it('accepts sequences listed out of order when they are contiguous from 1', () => {
    const childB = makeOtherChild()
    childB.aggregates = [{aggregateId: 'agg-b', sequences: [3, 1, 2]}]
    expect(decideChildIsolation({childA: makeChild(), childB}).status).toBe('isolated')
  })

  it('is contaminated by a shared event id, named exactly', () => {
    const childB = makeOtherChild()
    childB.appliedEventIds = ['event-b-1', 'event-a-2']
    const verdict = decideChildIsolation({childA: makeChild(), childB})
    expect(verdict.status).toBe('contaminated')
    expect(verdict.offences).toContainEqual(
      expect.objectContaining({reason: 'SHARED_EVENT', identifier: 'event-a-2'}),
    )
  })

  it('is contaminated by a shared transport nonce, named exactly', () => {
    const childB = makeOtherChild()
    childB.transportNonces = ['nonce-a-1']
    const verdict = decideChildIsolation({childA: makeChild(), childB})
    expect(verdict.status).toBe('contaminated')
    expect(verdict.offences).toContainEqual(
      expect.objectContaining({reason: 'SHARED_NONCE', identifier: 'nonce-a-1'}),
    )
  })

  it('is contaminated when both Children applied the same aggregate (dual authority)', () => {
    const childB = makeOtherChild()
    childB.aggregates = [{aggregateId: 'agg-a', sequences: [1]}]
    const verdict = decideChildIsolation({childA: makeChild(), childB})
    expect(verdict.status).toBe('contaminated')
    expect(verdict.offences).toContainEqual(
      expect.objectContaining({reason: 'DUAL_AUTHORITY', aggregateId: 'agg-a'}),
    )
  })

  it('is contaminated by a sequence gap in one Child, naming the missing sequence', () => {
    const childB = makeOtherChild()
    childB.aggregates = [{aggregateId: 'agg-b', sequences: [1, 3]}]
    const verdict = decideChildIsolation({childA: makeChild(), childB})
    expect(verdict.status).toBe('contaminated')
    expect(verdict.offences).toContainEqual(
      expect.objectContaining({
        reason: 'SEQUENCE_GAP',
        aggregateId: 'agg-b',
        childNodeId: CHILD_B,
        sequence: 2,
      }),
    )
  })

  it('is contaminated when a Child does not start at sequence 1', () => {
    const childB = makeOtherChild()
    childB.aggregates = [{aggregateId: 'agg-b', sequences: [2]}]
    const verdict = decideChildIsolation({childA: makeChild(), childB})
    expect(verdict.offences).toContainEqual(
      expect.objectContaining({reason: 'SEQUENCE_GAP', aggregateId: 'agg-b', sequence: 1}),
    )
  })

  it('is contaminated by duplicated evidence within one Child', () => {
    const childB = makeOtherChild()
    childB.appliedEventIds = ['event-b-1', 'event-b-1']
    childB.transportNonces = ['nonce-b-1', 'nonce-b-1']
    childB.aggregates = [{aggregateId: 'agg-b', sequences: [1, 1]}]
    const verdict = decideChildIsolation({childA: makeChild(), childB})
    expect(verdict.status).toBe('contaminated')
    expect(verdict.offences.map(offence => offence.reason)).toEqual(
      expect.arrayContaining(['DUPLICATE_EVENT', 'DUPLICATE_NONCE', 'DUPLICATE_SEQUENCE']),
    )
  })

  it('names every offence when several rules are broken at once', () => {
    const childB = makeOtherChild()
    childB.appliedEventIds = ['event-a-1']
    childB.transportNonces = ['nonce-a-2']
    childB.aggregates = [{aggregateId: 'agg-a', sequences: [2]}]
    const verdict = decideChildIsolation({childA: makeChild(), childB})
    expect(verdict.status).toBe('contaminated')
    expect(verdict.offences.map(offence => offence.reason)).toEqual(
      expect.arrayContaining(['SHARED_EVENT', 'SHARED_NONCE', 'DUAL_AUTHORITY', 'SEQUENCE_GAP']),
    )
  })
})

describe('decideChildIsolation fail-closed inputs', () => {
  it('throws when both observations are for the same Child', () => {
    expectMalformed(() => decideChildIsolation({childA: makeChild(), childB: makeChild()}))
  })

  it('throws on malformed observations', () => {
    expectMalformed(() =>
      decideChildIsolation({childA: makeChild({childNodeId: ''}), childB: makeOtherChild()}),
    )
    expectMalformed(() =>
      decideChildIsolation({
        childA: makeChild({appliedEventIds: ['']}),
        childB: makeOtherChild(),
      }),
    )
    expectMalformed(() =>
      decideChildIsolation({
        childA: makeChild({aggregates: [{aggregateId: 'agg-a', sequences: [0]}]}),
        childB: makeOtherChild(),
      }),
    )
    expectMalformed(() =>
      decideChildIsolation({
        childA: makeChild({aggregates: [{aggregateId: 'agg-a', sequences: [1.5]}]}),
        childB: makeOtherChild(),
      }),
    )
    expectMalformed(() =>
      decideChildIsolation({
        childA: makeChild({
          aggregates: [
            {aggregateId: 'agg-a', sequences: [1]},
            {aggregateId: 'agg-a', sequences: [1]},
          ],
        }),
        childB: makeOtherChild(),
      }),
    )
  })
})
