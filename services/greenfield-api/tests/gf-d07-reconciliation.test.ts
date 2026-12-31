import {describe, expect, it} from 'vitest'
import {
  observationFromEnvelope,
  planAggregateReconciliation,
  planReconciliation,
  type AggregateReconciliationInput,
  type ReconciliationObservation,
} from '@modula/greenfield-federation'

/**
 * GF-D07-01 (first slice): reconciliation decision core. Pure tests, no
 * database: the planner consumes already-verified observations (D03/D05)
 * and an advertised remote head, and must never invent a tiebreak for a
 * fork, un-apply history, or repair across an authority change.
 */

const digest = (n: number) => n.toString(16).padStart(64, '0')
const obs = (
  sequence: number,
  status: ReconciliationObservation['status'] = 'applied',
  overrides: Partial<ReconciliationObservation> = {},
): ReconciliationObservation => ({
  sequence,
  eventId: `event-${sequence}`,
  digest: digest(sequence),
  status,
  ...overrides,
})

function input(overrides: {
  observations?: ReconciliationObservation[]
  headSequence?: number
  localEpoch?: number
  remoteEpoch?: number
  remoteOrigin?: string
  headDigest?: string
  tombstoneSequence?: number
  maxRepairSequences?: number
  aggregateId?: string
} = {}): AggregateReconciliationInput {
  return {
    aggregateId: overrides.aggregateId ?? 'aggregate-1',
    local: {
      originNodeId: 'gf-node:origin',
      authorityEpoch: overrides.localEpoch ?? 1,
      observations: overrides.observations ?? [],
    },
    remote: {
      originNodeId: overrides.remoteOrigin ?? 'gf-node:origin',
      authorityEpoch: overrides.remoteEpoch ?? 1,
      headSequence: overrides.headSequence ?? 0,
      ...(overrides.headDigest === undefined ? {} : {headDigest: overrides.headDigest}),
      ...(overrides.tombstoneSequence === undefined
        ? {}
        : {tombstoneSequence: overrides.tombstoneSequence}),
    },
    ...(overrides.maxRepairSequences === undefined
      ? {}
      : {maxRepairSequences: overrides.maxRepairSequences}),
  }
}

describe('GF-D07-01 reconciliation core', () => {
  it('empty and fully applied aggregates are in sync', () => {
    expect(planAggregateReconciliation(input())).toMatchObject({status: 'in_sync', action: 'none'})
    expect(
      planAggregateReconciliation(input({observations: [obs(1), obs(2)], headSequence: 2, headDigest: digest(2)})),
    ).toMatchObject({status: 'in_sync', appliedThrough: 2, nextSequence: 3, missingCount: 0})
  })

  it('requests exact missing ranges; held envelopes are not missing', () => {
    const plan = planAggregateReconciliation(
      input({observations: [obs(1), obs(4, 'held'), obs(6, 'received')], headSequence: 7}),
    )
    expect(plan).toMatchObject({
      status: 'repair_needed',
      action: 'request_missing',
      appliedThrough: 1,
      heldSequences: [4, 6],
      missingRanges: [{from: 2, to: 3}, {from: 5, to: 5}, {from: 7, to: 7}],
      missingCount: 4,
      repairTruncated: false,
    })
  })

  it('bounds one repair request and says so', () => {
    const plan = planAggregateReconciliation(input({headSequence: 10, maxRepairSequences: 3}))
    expect(plan).toMatchObject({
      missingRanges: [{from: 1, to: 3}],
      missingCount: 10,
      repairTruncated: true,
    })
  })

  it('drains held work instead of re-requesting it', () => {
    expect(
      planAggregateReconciliation(input({observations: [obs(1), obs(2, 'held')], headSequence: 2})),
    ).toMatchObject({status: 'repair_needed', action: 'drain_held', missingCount: 0})
  })

  it('identical duplicates collapse, applied state wins', () => {
    expect(
      planAggregateReconciliation(input({observations: [obs(1, 'held'), obs(1)], headSequence: 1})),
    ).toMatchObject({status: 'in_sync', appliedThrough: 1})
  })

  it('a sequence fork quarantines the aggregate, with no tiebreak', () => {
    const plan = planAggregateReconciliation(
      input({observations: [obs(1), obs(1, 'held', {eventId: 'other', digest: digest(99)})], headSequence: 1}),
    )
    expect(plan.status).toBe('conflict')
    expect(plan.action).toBe('quarantine_aggregate')
    expect(plan.issues.map((i) => i.reason)).toContain('SEQUENCE_FORK')
  })

  it('payload disagreement at one sequence is also a fork', () => {
    const plan = planAggregateReconciliation(
      input({
        observations: [obs(1, 'applied', {payloadDigest: digest(11)}), obs(1, 'held', {payloadDigest: digest(12)})],
        headSequence: 1,
      }),
    )
    expect(plan.issues.map((i) => i.reason)).toContain('SEQUENCE_FORK')
  })

  it('event fork, applied gap, origin mismatch and head digest mismatch all conflict', () => {
    const reasons = (p: ReturnType<typeof planAggregateReconciliation>) => p.issues.map((i) => i.reason)
    expect(reasons(planAggregateReconciliation(input({
      observations: [obs(1), obs(2, 'held', {eventId: 'event-1'})], headSequence: 2,
    })))).toContain('EVENT_FORK')
    expect(reasons(planAggregateReconciliation(input({
      observations: [obs(1), obs(3)], headSequence: 3,
    })))).toContain('APPLIED_GAP')
    expect(reasons(planAggregateReconciliation(input({
      remoteOrigin: 'gf-node:other', headSequence: 0,
    })))).toContain('ORIGIN_MISMATCH')
    expect(reasons(planAggregateReconciliation(input({
      observations: [obs(1)], headSequence: 1, headDigest: digest(77),
    })))).toContain('HEAD_DIGEST_MISMATCH')
  })

  it('never un-applies on a regressed or stale head', () => {
    const plan = planAggregateReconciliation(input({observations: [obs(1), obs(2)], headSequence: 1}))
    expect(plan.status).toBe('conflict')
    expect(plan.issues.map((i) => i.reason)).toContain('HEAD_REGRESSION')
    expect(plan.appliedThrough).toBe(2)
  })

  it('authority epochs gate repair before anything else', () => {
    expect(planAggregateReconciliation(input({localEpoch: 2, remoteEpoch: 1, headSequence: 9})))
      .toMatchObject({status: 'stale_authority', action: 'refetch_authority', missingCount: 0})
    expect(planAggregateReconciliation(input({localEpoch: 1, remoteEpoch: 2, headSequence: 9})))
      .toMatchObject({status: 'authority_changed', action: 'require_handoff_proof', missingCount: 0})
  })

  it('tombstone is final, locally and remotely', () => {
    expect(planAggregateReconciliation(input({
      observations: [obs(1), obs(2)], headSequence: 2, tombstoneSequence: 2,
    }))).toMatchObject({status: 'in_sync'})
    const local = planAggregateReconciliation(input({
      observations: [obs(1), obs(2), obs(3, 'held')], headSequence: 3, tombstoneSequence: 2,
    }))
    expect(local.status).toBe('conflict')
    expect(local.issues.map((i) => i.reason)).toContain('TOMBSTONE_VIOLATED')
  })

  it('invalid input is rejected, not planned around', () => {
    expect(planAggregateReconciliation(input({observations: [obs(0)], headSequence: 1})))
      .toMatchObject({status: 'invalid', action: 'reject_input'})
    expect(planAggregateReconciliation(input({headSequence: 1, headDigest: 'nope'})))
      .toMatchObject({status: 'invalid'})
    expect(planAggregateReconciliation(input({headSequence: 5, maxRepairSequences: 0})))
      .toMatchObject({status: 'invalid'})
  })

  it('an unknown runtime observation status is invalid, never held work', () => {
    const unknown = {
      ...obs(1),
      status: 'unknown' as unknown as ReconciliationObservation['status'],
    }
    const plan = planAggregateReconciliation(input({observations: [unknown], headSequence: 1}))
    expect(plan).toMatchObject({
      status: 'invalid',
      action: 'reject_input',
      missingCount: 0,
      heldSequences: [],
    })
    expect(plan.issues).toEqual([
      expect.objectContaining({reason: 'INVALID_INPUT', sequence: 1}),
    ])
    // The three valid statuses plan exactly as before.
    expect(planAggregateReconciliation(input({observations: [obs(1)], headSequence: 1})))
      .toMatchObject({status: 'in_sync', action: 'none', missingCount: 0, heldSequences: []})
    for (const status of ['held', 'received'] as const) {
      expect(planAggregateReconciliation(input({observations: [obs(1, status)], headSequence: 1})))
        .toMatchObject({
          status: 'repair_needed',
          action: 'drain_held',
          missingCount: 0,
          heldSequences: [1],
        })
    }
  })

  it('an extreme advertised head plans arithmetically, fast and bounded', () => {
    const huge = Number.MAX_SAFE_INTEGER
    const started = Date.now()
    expect(planAggregateReconciliation(input({headSequence: huge}))).toMatchObject({
      status: 'repair_needed',
      action: 'request_missing',
      missingRanges: [{from: 1, to: 500}],
      missingCount: huge,
      repairTruncated: true,
    })
    // Gaps around real observations, and a held envelope at the extreme
    // head itself: ranges come from the gaps, not from enumeration.
    expect(planAggregateReconciliation(input({
      observations: [obs(1), obs(3, 'held')], headSequence: huge, maxRepairSequences: 3,
    }))).toMatchObject({
      missingRanges: [{from: 2, to: 2}, {from: 4, to: 5}],
      missingCount: huge - 2,
      repairTruncated: true,
    })
    expect(planAggregateReconciliation(input({
      observations: [obs(1), obs(huge, 'held')], headSequence: huge, maxRepairSequences: 2,
    }))).toMatchObject({
      missingRanges: [{from: 2, to: 3}],
      missingCount: huge - 2,
      heldSequences: [huge],
      repairTruncated: true,
    })
    // Generous ceiling: enumerating the head would hang or exhaust
    // memory, arithmetic planning is milliseconds.
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('a tombstone beyond the head is rejected, never repaired toward', () => {
    const beyond = planAggregateReconciliation(input({headSequence: 5, tombstoneSequence: 10}))
    expect(beyond).toMatchObject({
      status: 'invalid', action: 'reject_input', missingCount: 0, missingRanges: [],
    })
    expect(beyond.issues.map((i) => i.reason)).toContain('INVALID_INPUT')
    expect(planAggregateReconciliation(input({headSequence: 0, tombstoneSequence: 1})))
      .toMatchObject({status: 'invalid', action: 'reject_input'})
    // Head and tombstone in agreement: repair fills up to and including it.
    expect(planAggregateReconciliation(input({
      observations: [obs(1)], headSequence: 3, tombstoneSequence: 3,
    }))).toMatchObject({
      status: 'repair_needed', missingRanges: [{from: 2, to: 3}], missingCount: 2,
    })
  })

  it('a duplicate aggregate in a batch is rejected once, others still plan', () => {
    const plans = planReconciliation([
      input({aggregateId: 'b'}),
      input({aggregateId: 'a', headSequence: 1}),
      input({aggregateId: 'a', headSequence: 2}),
    ])
    expect(plans.map((p) => p.aggregateId)).toEqual(['a', 'b'])
    expect(plans[0]).toMatchObject({status: 'invalid', action: 'reject_input', missingCount: 0})
    expect(plans[0]?.issues.map((i) => i.reason)).toEqual(['INVALID_INPUT'])
    expect(plans[1]).toMatchObject({status: 'in_sync'})
    // Identical duplicates are still two inputs for one aggregate.
    expect(planReconciliation([input({aggregateId: 'a'}), input({aggregateId: 'a'})]))
      .toHaveLength(1)
  })

  it('the same evidence in any row order is the same plan, forks included', () => {
    // A store owes no row order. Before canonical ordering, whichever
    // fork copy was read first won the reported state: this sequence
    // fork read applied-first reported appliedThrough 1, held-first
    // reported 0 -- first-write-wins for a history with no tiebreak.
    const fork = [
      obs(1, 'held'),
      obs(1, 'applied', {eventId: 'other', digest: digest(99)}),
      obs(3, 'held'),
    ]
    const expected = planAggregateReconciliation(input({observations: fork, headSequence: 3}))
    expect(expected).toMatchObject({
      status: 'conflict',
      action: 'quarantine_aggregate',
      missingRanges: [],
      missingCount: 0,
    })
    expect(expected.issues.map((i) => i.reason)).toContain('SEQUENCE_FORK')
    const permutations = [
      [fork[2]!, fork[1]!, fork[0]!],
      [fork[1]!, fork[0]!, fork[2]!],
      [fork[1]!, fork[2]!, fork[0]!],
      [fork[2]!, fork[0]!, fork[1]!],
    ]
    for (const observations of permutations) {
      expect(planAggregateReconciliation(input({observations, headSequence: 3}))).toEqual(expected)
    }
    // The caller's array is evidence, not scratch space.
    const unsorted = [fork[2]!, fork[1]!, fork[0]!]
    planAggregateReconciliation(input({observations: unsorted, headSequence: 3}))
    expect(unsorted).toEqual([fork[2], fork[1], fork[0]])

    // Event forks and multi-issue conflicts are order-free too: issue
    // order follows sequence, not arrival.
    const messy = [
      obs(5),
      obs(2, 'held', {eventId: 'event-1'}),
      obs(1),
      obs(4),
    ]
    const messyPlan = planAggregateReconciliation(input({observations: messy, headSequence: 3}))
    expect(messyPlan.status).toBe('conflict')
    expect(planAggregateReconciliation(
      input({observations: [...messy].reverse(), headSequence: 3}),
    )).toEqual(messyPlan)

    // And a clean repair plan is unchanged by row order.
    const clean = [obs(6, 'received'), obs(1), obs(4, 'held')]
    expect(planAggregateReconciliation(input({observations: clean, headSequence: 7}))).toEqual(
      planAggregateReconciliation(input({observations: [...clean].reverse(), headSequence: 7})),
    )
  })

  it('invalid observations in any row order are the same rejection', () => {
    // Canonical ordering was scoped to valid observations, so a rejected
    // input still reported its issues in arrival order: the same corrupt
    // rows read back in a different store order produced a different
    // plan object, and any caller comparing or logging plans saw row
    // order as if it were evidence. Rejection is a plan too.
    const corrupt = [
      obs(2, 'held', {eventId: ''}),
      obs(1, 'held', {digest: 'nope'}),
      obs(2, 'held', {digest: 'also-bad'}),
      obs(0),
      {...obs(3, 'held'), status: 'unknown' as unknown as ReconciliationObservation['status']},
      obs(1, 'held', {payloadDigest: 'bad'}),
    ]
    const expected = planAggregateReconciliation(input({observations: corrupt, headSequence: 3}))
    expect(expected).toMatchObject({
      status: 'invalid', action: 'reject_input', missingCount: 0, missingRanges: [],
    })
    // Every corrupt row is still reported exactly once, duplicates kept:
    // ordering the issues must not drop or merge any of them.
    expect(expected.issues).toHaveLength(corrupt.length)
    expect(expected.issues.every((i) => i.reason === 'INVALID_INPUT')).toBe(true)
    const permutations = [
      [...corrupt].reverse(),
      [corrupt[3]!, corrupt[5]!, corrupt[0]!, corrupt[4]!, corrupt[1]!, corrupt[2]!],
      [corrupt[4]!, corrupt[2]!, corrupt[5]!, corrupt[3]!, corrupt[0]!, corrupt[1]!],
    ]
    for (const observations of permutations) {
      expect(planAggregateReconciliation(input({observations, headSequence: 3}))).toEqual(expected)
    }
    // Header faults keep their fixed field order ahead of the rows, and
    // the caller's array is not mutated to get there.
    const unsorted = [...corrupt].reverse()
    const withHeader = planAggregateReconciliation(
      input({observations: unsorted, headSequence: 3, maxRepairSequences: 0}),
    )
    expect(withHeader.issues[0]?.detail).toContain('maxRepairSequences')
    expect(withHeader.issues.slice(1)).toEqual(expected.issues)
    expect(unsorted).toEqual([...corrupt].reverse())
  })

  it('batch planning is deterministic and envelope observations round-trip', () => {
    const plans = planReconciliation([
      input({aggregateId: 'b'}),
      input({aggregateId: 'a', headSequence: 1}),
    ])
    expect(plans.map((p) => p.aggregateId)).toEqual(['a', 'b'])
    expect(observationFromEnvelope({
      protocol_version: 'gf-fed-1.0',
      event_id: 'event-1',
      origin_node_id: 'gf-node:origin',
      principal_id: 'gf-principal:test',
      aggregate_id: 'aggregate-1',
      sequence_or_clock: 1,
      digest: digest(1),
      signature: 'sig',
      expiry: '2030-01-01T00:00:00.000Z',
      privacy_classification: 'public',
    }, 'held', digest(11))).toEqual({
      sequence: 1, eventId: 'event-1', digest: digest(1), payloadDigest: digest(11), status: 'held',
    })
  })
})
