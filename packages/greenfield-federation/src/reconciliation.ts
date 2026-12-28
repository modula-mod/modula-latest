import type {FederationEnvelope} from './envelope.js'

/**
 * Replication reconciliation core (GF-D07-01, first slice).
 *
 * D01 (docs/protocol/04-transport.md) requires per-aggregate ordering,
 * gaps that pause and never skip, one authoritative writer per mutable
 * aggregate, replay rejection, and "tombstones and reconciliation" — but
 * defined none of the reconciliation semantics. D03 proved the inbox
 * applier (replay.ts), D05 the delivery proof, D06 trust. This module is
 * the missing decision layer between them: given what a receiver has
 * durably observed for one aggregate and a peer's advertised head for
 * that aggregate, decide deterministically whether the receiver is in
 * sync, exactly which sequences to request, or whether the evidence is
 * a conflict that must stop application.
 *
 * Pure and I/O-free, like replay.ts. It adds no tables, no routes and no
 * transport: the signed head/cursor exchange that feeds it needs M2's
 * production migration and a real peer, and must verify signatures and
 * trust (D03/D06) BEFORE calling this planner. Unverified input must
 * never reach here as if it were evidence.
 *
 * Rules, fail-closed:
 * - Authority first. A remote head from an older authority epoch is
 *   stale and is never repaired from. A newer epoch means authority
 *   moved: repair waits for a verified handoff proof, it is not
 *   inferred from a bigger number. Same epoch, different origin node,
 *   is a conflict (one authoritative writer per aggregate).
 * - A sequence observed with two different events/digests, or an event
 *   observed at two sequences, is a fork. Forks quarantine the
 *   aggregate. There is no last-write-wins and no clock tiebreak: the
 *   signed history itself disagrees, so only an operator/handoff
 *   decision may resolve it.
 * - Applied state must be contiguous from 1 (replay.ts invariant).
 *   An applied sequence beyond a gap is local corruption, not repair
 *   input.
 * - A remote head below what is already applied is a head regression
 *   (possible rollback/restore of the origin), never a reason to
 *   un-apply. A head digest that disagrees with the local copy of that
 *   sequence is a fork.
 * - A tombstone is the final sequence of an aggregate. Anything after
 *   it, local or remote, violates it. A tombstone beyond the advertised
 *   head is a self-contradictory advertisement (a final aggregate's
 *   head IS its tombstone) and is rejected: repair never reaches for
 *   sequences the head does not advertise.
 * - Otherwise repair is exact: the missing sequences up to the remote
 *   head, as ranges, bounded per request so a far-behind receiver
 *   cannot demand an unbounded transfer. Planning work and memory
 *   depend only on the observations supplied and that bound, never on
 *   the magnitude of the head: the missing count and ranges are
 *   computed arithmetically from the sorted observations, so an
 *   extreme advertised head cannot hang or exhaust the planner. Held
 *   envelopes are not missing; when nothing is missing but held work
 *   remains, the action is to drain held work in order, not to
 *   re-request it.
 */

export const RECONCILIATION_DEFAULT_MAX_REPAIR_SEQUENCES = 500
export const RECONCILIATION_MAX_REPAIR_SEQUENCES = 5000

export type ReconciliationObservationStatus = 'applied' | 'held' | 'received'

export type ReconciliationObservation = {
  sequence: number
  eventId: string
  digest: string
  payloadDigest?: string
  status: ReconciliationObservationStatus
}

export type AggregateReconciliationInput = {
  aggregateId: string
  local: {
    originNodeId: string
    authorityEpoch: number
    observations: readonly ReconciliationObservation[]
  }
  remote: {
    originNodeId: string
    authorityEpoch: number
    /** Highest sequence the origin advertises; 0 means an empty aggregate. */
    headSequence: number
    /** Envelope digest at headSequence, when the head exchange carries it. */
    headDigest?: string
    /** Final sequence, when the aggregate is tombstoned. */
    tombstoneSequence?: number
  }
  maxRepairSequences?: number
}

export type ReconciliationIssueReason =
  | 'INVALID_INPUT'
  | 'STALE_AUTHORITY'
  | 'AUTHORITY_CHANGED'
  | 'ORIGIN_MISMATCH'
  | 'SEQUENCE_FORK'
  | 'EVENT_FORK'
  | 'APPLIED_GAP'
  | 'HEAD_REGRESSION'
  | 'HEAD_DIGEST_MISMATCH'
  | 'TOMBSTONE_VIOLATED'

export type ReconciliationIssue = {
  reason: ReconciliationIssueReason
  detail: string
  sequence?: number
}

export type SequenceRange = {from: number; to: number}

export type AggregateReconciliationPlan = {
  aggregateId: string
  status: 'in_sync' | 'repair_needed' | 'conflict' | 'stale_authority' | 'authority_changed' | 'invalid'
  action:
    | 'none'
    | 'request_missing'
    | 'drain_held'
    | 'quarantine_aggregate'
    | 'refetch_authority'
    | 'require_handoff_proof'
    | 'reject_input'
  /** Contiguous applied prefix; 0 when nothing is applied. */
  appliedThrough: number
  nextSequence: number
  heldSequences: number[]
  /** Missing ranges in this repair request (bounded; see repairTruncated). */
  missingRanges: SequenceRange[]
  /** Total missing sequences up to the remote head, before bounding. */
  missingCount: number
  repairTruncated: boolean
  issues: ReconciliationIssue[]
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/

function isSafeInt(value: number, min: number): boolean {
  return Number.isSafeInteger(value) && value >= min
}

/** Observation for an already-verified envelope (D03 verifyEnvelope / D05 frame). */
export function observationFromEnvelope(
  envelope: FederationEnvelope,
  status: ReconciliationObservationStatus,
  payloadDigest?: string,
): ReconciliationObservation {
  return {
    sequence: envelope.sequence_or_clock,
    eventId: envelope.event_id,
    digest: envelope.digest,
    ...(payloadDigest === undefined ? {} : {payloadDigest}),
    status,
  }
}

function validate(input: AggregateReconciliationInput): ReconciliationIssue[] {
  const issues: ReconciliationIssue[] = []
  const bad = (detail: string, sequence?: number) =>
    issues.push({reason: 'INVALID_INPUT', detail, ...(sequence === undefined ? {} : {sequence})})
  if (!input.aggregateId) bad('aggregateId is empty')
  if (!input.local.originNodeId) bad('local originNodeId is empty')
  if (!input.remote.originNodeId) bad('remote originNodeId is empty')
  if (!isSafeInt(input.local.authorityEpoch, 1)) bad('local authorityEpoch must be an integer >= 1')
  if (!isSafeInt(input.remote.authorityEpoch, 1)) bad('remote authorityEpoch must be an integer >= 1')
  if (!isSafeInt(input.remote.headSequence, 0)) bad('remote headSequence must be an integer >= 0')
  if (input.remote.headDigest !== undefined && !DIGEST_PATTERN.test(input.remote.headDigest)) {
    bad('remote headDigest is not a lowercase SHA-256 hex digest')
  }
  if (input.remote.headSequence === 0 && input.remote.headDigest !== undefined) {
    bad('an empty aggregate cannot advertise a headDigest')
  }
  if (input.remote.tombstoneSequence !== undefined && !isSafeInt(input.remote.tombstoneSequence, 1)) {
    bad('tombstoneSequence must be an integer >= 1')
  }
  if (
    input.remote.tombstoneSequence !== undefined &&
    isSafeInt(input.remote.tombstoneSequence, 1) &&
    isSafeInt(input.remote.headSequence, 0) &&
    input.remote.tombstoneSequence > input.remote.headSequence
  ) {
    bad(
      `tombstoneSequence ${input.remote.tombstoneSequence} is beyond headSequence ${input.remote.headSequence}; a tombstoned aggregate's head is its tombstone, and repair never reaches for sequences the head does not advertise`,
      input.remote.tombstoneSequence,
    )
  }
  const max = input.maxRepairSequences ?? RECONCILIATION_DEFAULT_MAX_REPAIR_SEQUENCES
  if (!isSafeInt(max, 1) || max > RECONCILIATION_MAX_REPAIR_SEQUENCES) {
    bad(`maxRepairSequences must be an integer in 1..${RECONCILIATION_MAX_REPAIR_SEQUENCES}`)
  }
  // Row faults are collected apart from the header faults above, whose
  // fixed field order is already deterministic, and sorted before they
  // are appended. Canonical ordering of valid observations (below) left
  // rejection itself in arrival order, so the same corrupt rows read
  // back in a different store order produced a different plan object --
  // row order presented as evidence on the one path a corrupt store is
  // most likely to take. Sorting the issues, not the observations, keeps
  // this safe for rows too malformed for the observation comparator: an
  // issue carries only a reason, a detail and maybe a sequence, so
  // sequence (missing first, relationally, exact at any safe integer)
  // then detail is a total order, and comparator 0 means identical
  // issues. Nothing is dropped or merged: every corrupt row is still
  // reported exactly once, duplicates included.
  const rowIssues: ReconciliationIssue[] = []
  const badRow = (detail: string, sequence?: number) =>
    rowIssues.push({reason: 'INVALID_INPUT', detail, ...(sequence === undefined ? {} : {sequence})})
  for (const o of input.local.observations) {
    if (!isSafeInt(o.sequence, 1)) badRow('observation sequence must be an integer >= 1')
    else if (!o.eventId) badRow('observation eventId is empty', o.sequence)
    else if (!DIGEST_PATTERN.test(o.digest)) badRow('observation digest is not a lowercase SHA-256 hex digest', o.sequence)
    else if (o.payloadDigest !== undefined && !DIGEST_PATTERN.test(o.payloadDigest)) {
      badRow('observation payloadDigest is not a lowercase SHA-256 hex digest', o.sequence)
    } else if (o.status !== 'applied' && o.status !== 'held' && o.status !== 'received') {
      badRow('observation status must be applied, held or received', o.sequence)
    }
  }
  rowIssues.sort((a, b) => {
    if (a.sequence === undefined || b.sequence === undefined) {
      if (a.sequence !== b.sequence) return a.sequence === undefined ? -1 : 1
    } else if (a.sequence !== b.sequence) {
      return a.sequence < b.sequence ? -1 : 1
    }
    return compareStrings(a.detail, b.detail)
  })
  return [...issues, ...rowIssues]
}

const STATUS_RANK: Record<ReconciliationObservationStatus, number> = {received: 0, held: 1, applied: 2}

/** Relational string order (UTF-16 code units), never locale-dependent. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Total canonical order over valid observations. A durable store does
 * not owe the planner any row order, so the order rows happen to arrive
 * in must not be evidence: before this sort, the same forked history
 * reported a different appliedThrough / heldSequences / issue order
 * depending on which copy was read first -- first-write-wins, the very
 * tiebreak this module says does not exist. Sorting is not a tiebreak
 * that picks a history: a fork still quarantines the aggregate with no
 * repair ranges, whichever copy sorts first. It only makes the plan a
 * function of the evidence set, not of its arrival order. Sequence is
 * compared relationally, not by subtraction, so it is exact at any safe
 * integer; a missing payloadDigest sorts before any present one, so a
 * payload fork is still seen against the merged digest.
 */
function compareObservations(
  a: ReconciliationObservation,
  b: ReconciliationObservation,
): number {
  if (a.sequence !== b.sequence) return a.sequence < b.sequence ? -1 : 1
  return (
    compareStrings(a.eventId, b.eventId) ||
    compareStrings(a.digest, b.digest) ||
    compareStrings(a.payloadDigest ?? '', b.payloadDigest ?? '') ||
    STATUS_RANK[b.status] - STATUS_RANK[a.status]
  )
}

export function planAggregateReconciliation(input: AggregateReconciliationInput): AggregateReconciliationPlan {
  const base = {
    aggregateId: input.aggregateId,
    appliedThrough: 0,
    nextSequence: 1,
    heldSequences: [] as number[],
    missingRanges: [] as SequenceRange[],
    missingCount: 0,
    repairTruncated: false,
  }
  const invalid = validate(input)
  if (invalid.length > 0) return {...base, status: 'invalid', action: 'reject_input', issues: invalid}

  const {local, remote} = input
  if (remote.authorityEpoch < local.authorityEpoch) {
    return {
      ...base,
      status: 'stale_authority',
      action: 'refetch_authority',
      issues: [{
        reason: 'STALE_AUTHORITY',
        detail: `remote epoch ${remote.authorityEpoch} is older than local epoch ${local.authorityEpoch}; never repair from a fenced writer`,
      }],
    }
  }
  if (remote.authorityEpoch > local.authorityEpoch) {
    return {
      ...base,
      status: 'authority_changed',
      action: 'require_handoff_proof',
      issues: [{
        reason: 'AUTHORITY_CHANGED',
        detail: `remote epoch ${remote.authorityEpoch} is newer than local epoch ${local.authorityEpoch}; a verified handoff must be applied before repair`,
      }],
    }
  }

  const issues: ReconciliationIssue[] = []
  if (remote.originNodeId !== local.originNodeId) {
    issues.push({
      reason: 'ORIGIN_MISMATCH',
      detail: `epoch ${local.authorityEpoch} has one authoritative writer (${local.originNodeId}), remote head claims ${remote.originNodeId}`,
    })
  }

  // Dedupe identical observations; flag forks. Identical copies in
  // different local states collapse to the furthest state (applied wins).
  // Processed in canonical order (compareObservations), on a copy, so
  // the caller's array is never mutated and every later walk over
  // bySequence is in sequence order too.
  const bySequence = new Map<number, ReconciliationObservation>()
  const byEvent = new Map<string, ReconciliationObservation>()
  for (const o of [...local.observations].sort(compareObservations)) {
    const priorSeq = bySequence.get(o.sequence)
    if (
      priorSeq &&
      (priorSeq.eventId !== o.eventId || priorSeq.digest !== o.digest ||
        (priorSeq.payloadDigest !== undefined && o.payloadDigest !== undefined &&
          priorSeq.payloadDigest !== o.payloadDigest))
    ) {
      issues.push({
        reason: 'SEQUENCE_FORK',
        sequence: o.sequence,
        detail: `sequence ${o.sequence} observed as both ${priorSeq.eventId} and ${o.eventId} with different digests; no tiebreak exists for a forked signed history`,
      })
      continue
    }
    const priorEvent = byEvent.get(o.eventId)
    if (priorEvent && (priorEvent.sequence !== o.sequence || priorEvent.digest !== o.digest)) {
      issues.push({
        reason: 'EVENT_FORK',
        sequence: o.sequence,
        detail: `event ${o.eventId} observed at sequences ${priorEvent.sequence} and ${o.sequence}`,
      })
      continue
    }
    const merged = priorSeq
      ? {
          ...priorSeq,
          ...(priorSeq.payloadDigest ?? o.payloadDigest
            ? {payloadDigest: priorSeq.payloadDigest ?? o.payloadDigest}
            : {}),
          status: STATUS_RANK[o.status] > STATUS_RANK[priorSeq.status] ? o.status : priorSeq.status,
        }
      : o
    bySequence.set(o.sequence, merged)
    byEvent.set(o.eventId, merged)
  }

  // Each step consumes a distinct observation, so this is bounded by
  // the observations supplied, never by the advertised head.
  let appliedThrough = 0
  while (bySequence.get(appliedThrough + 1)?.status === 'applied') appliedThrough += 1
  for (const o of bySequence.values()) {
    if (o.status === 'applied' && o.sequence > appliedThrough) {
      issues.push({
        reason: 'APPLIED_GAP',
        sequence: o.sequence,
        detail: `sequence ${o.sequence} is applied beyond the contiguous prefix ${appliedThrough}; gaps pause, never skip`,
      })
    }
  }
  if (remote.headSequence < appliedThrough) {
    issues.push({
      reason: 'HEAD_REGRESSION',
      sequence: remote.headSequence,
      detail: `remote head ${remote.headSequence} is below locally applied ${appliedThrough}; applied history is never un-applied on a peer claim`,
    })
  }
  for (const o of bySequence.values()) {
    if (o.sequence > remote.headSequence) {
      issues.push({
        reason: 'HEAD_REGRESSION',
        sequence: o.sequence,
        detail: `local sequence ${o.sequence} is beyond the advertised remote head ${remote.headSequence}; the head is stale or the origin rolled back`,
      })
    }
  }
  const localHead = remote.headSequence > 0 ? bySequence.get(remote.headSequence) : undefined
  if (localHead && remote.headDigest !== undefined && localHead.digest !== remote.headDigest) {
    issues.push({
      reason: 'HEAD_DIGEST_MISMATCH',
      sequence: remote.headSequence,
      detail: `local digest at head sequence ${remote.headSequence} disagrees with the advertised head digest`,
    })
  }
  if (remote.tombstoneSequence !== undefined) {
    if (remote.headSequence > remote.tombstoneSequence) {
      issues.push({
        reason: 'TOMBSTONE_VIOLATED',
        sequence: remote.headSequence,
        detail: `remote head ${remote.headSequence} is after tombstone ${remote.tombstoneSequence}, the final sequence`,
      })
    }
    for (const o of bySequence.values()) {
      if (o.sequence > remote.tombstoneSequence) {
        issues.push({
          reason: 'TOMBSTONE_VIOLATED',
          sequence: o.sequence,
          detail: `local sequence ${o.sequence} is after tombstone ${remote.tombstoneSequence}, the final sequence`,
        })
      }
    }
  }

  // Relational comparator, not subtraction: exact at any safe integer.
  const observedSequences = [...bySequence.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const heldSequences = observedSequences.filter((s) => bySequence.get(s)?.status !== 'applied')
  const state = {...base, appliedThrough, nextSequence: appliedThrough + 1, heldSequences}
  if (issues.length > 0) {
    return {...state, status: 'conflict', action: 'quarantine_aggregate', issues}
  }

  // Arithmetic, never enumeration. Reaching here means no issues, so
  // every observation lies in 1..headSequence and the missing count is
  // a subtraction. The bounded ranges come from the gaps between
  // sorted observations (plus the tail), stopping as soon as the
  // repair bound is spent: time and memory scale with the observations
  // supplied, so a head near Number.MAX_SAFE_INTEGER plans as fast as
  // a head of 5.
  const missingCount = remote.headSequence - bySequence.size
  const max = input.maxRepairSequences ?? RECONCILIATION_DEFAULT_MAX_REPAIR_SEQUENCES
  const missingRanges: SequenceRange[] = []
  let remaining = max
  const addGap = (from: number, to: number) => {
    if (remaining <= 0 || from > to) return
    const take = Math.min(remaining, to - from + 1)
    missingRanges.push({from, to: from + take - 1})
    remaining -= take
  }
  let previous = 0
  for (const s of observedSequences) {
    if (remaining <= 0) break
    addGap(previous + 1, s - 1)
    previous = s
  }
  if (remaining > 0) addGap(previous + 1, remote.headSequence)
  const plan = {
    ...state,
    missingRanges,
    missingCount,
    repairTruncated: missingCount > max - remaining,
    issues,
  }
  if (missingCount > 0) return {...plan, status: 'repair_needed', action: 'request_missing'}
  if (heldSequences.length > 0) return {...plan, status: 'repair_needed', action: 'drain_held'}
  return {...plan, status: 'in_sync', action: 'none'}
}

/** Deterministic batch planning: one plan per aggregate, sorted by
 * aggregateId. An aggregate supplied more than once is rejected as
 * invalid rather than planned twice or resolved by input order: two
 * heads for one aggregate are caller error or conflicting evidence,
 * and picking either silently would hide that. Other aggregates in
 * the batch still plan normally. */
export function planReconciliation(
  inputs: readonly AggregateReconciliationInput[],
): AggregateReconciliationPlan[] {
  const byAggregate = new Map<string, AggregateReconciliationInput[]>()
  for (const input of inputs) {
    const group = byAggregate.get(input.aggregateId)
    if (group) group.push(input)
    else byAggregate.set(input.aggregateId, [input])
  }
  return [...byAggregate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([aggregateId, group]) =>
      group.length === 1
        ? planAggregateReconciliation(group[0])
        : {
            aggregateId,
            status: 'invalid' as const,
            action: 'reject_input' as const,
            appliedThrough: 0,
            nextSequence: 1,
            heldSequences: [],
            missingRanges: [],
            missingCount: 0,
            repairTruncated: false,
            issues: [{
              reason: 'INVALID_INPUT' as const,
              detail: `aggregate ${aggregateId} was supplied ${group.length} times in one batch; exactly one input per aggregate is required`,
            }],
          },
    )
}
