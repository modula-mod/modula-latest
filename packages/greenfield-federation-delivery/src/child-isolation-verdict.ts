/**
 * Two-Child isolation verdict (two communicating Children in
 * isolation).
 *
 * PURE, clock-free decision logic only. Two-Child isolation is
 * otherwise proven only by a database integration test
 * (gf-two-child-isolation.integration.test.ts in the API tests):
 * two Children, each with its own database, exchange
 * envelopes over loopback and the test inspects what each applied.
 * There was no pure verdict over that evidence — nothing a harness,
 * an operator report or a future runtime check could call with two
 * Children's observed state and get one deterministic answer. This
 * module is that verdict.
 *
 * The inputs are observations, not live state: for each Child, the
 * event ids it applied, the transport nonces it recorded, and the
 * per-aggregate sequences it applied. This module performs no I/O,
 * opens no database and mounts no runtime; whoever assembles the
 * observations is responsible for their provenance, exactly as the
 * reconciliation planner requires verified inputs.
 *
 * Verdict rules — `isolated` only when every one holds:
 * - The two Children are distinct nodes (a verdict over one Child
 *   observed twice proves nothing and is malformed input, not a
 *   verdict).
 * - The applied event id sets are disjoint: an event applied by
 *   both Children crossed the boundary.
 * - The recorded transport nonce sets are disjoint: a nonce seen by
 *   both Children was replayed across the boundary (transport
 *   nonces are unique per POST, D05-6).
 * - Each Child's per-aggregate applied sequences are contiguous
 *   from 1 with no duplicates — the replay.ts invariant. A hole or
 *   a repeated sequence means that Child's own evidence is
 *   incoherent, so isolation cannot be certified from it.
 * - No aggregate appears in both Children: one aggregate has one
 *   authoritative writer, so an aggregate applied on both sides is
 *   dual authority.
 *
 * Any violation makes the verdict `contaminated`, with every
 * offence named — the exact event id, nonce, aggregate or sequence
 * responsible — rather than a bare boolean. Malformed observations
 * (non-object input, empty identifiers, a sequence that is not a
 * safe integer >= 1, a non-array evidence field) throw
 * `ChildIsolationVerdictError`: there is no verdict for evidence
 * that cannot even be read. An empty observation (a Child that
 * applied nothing) is coherent evidence and can be `isolated`.
 */

export type ChildIsolationVerdictStatus = 'isolated' | 'contaminated'

export type ChildIsolationOffenceReason =
  | 'SHARED_EVENT'
  | 'SHARED_NONCE'
  | 'DUAL_AUTHORITY'
  | 'SEQUENCE_GAP'
  | 'DUPLICATE_EVENT'
  | 'DUPLICATE_NONCE'
  | 'DUPLICATE_SEQUENCE'

export type ChildIsolationOffence = {
  reason: ChildIsolationOffenceReason
  detail: string
  /** The offending event id or transport nonce, when the offence names one. */
  identifier?: string
  /** The Child whose evidence is incoherent, for within-Child offences. */
  childNodeId?: string
  /** The aggregate involved, for sequence and authority offences. */
  aggregateId?: string
  /** The first missing or duplicated sequence, for sequence offences. */
  sequence?: number
}

export type ChildAggregateObservation = {
  aggregateId: string
  /** Sequences this Child applied for the aggregate, in any order. */
  sequences: readonly number[]
}

export type ChildIsolationObservation = {
  childNodeId: string
  appliedEventIds: readonly string[]
  transportNonces: readonly string[]
  aggregates: readonly ChildAggregateObservation[]
}

export type ChildIsolationVerdict = {
  status: ChildIsolationVerdictStatus
  childNodeIds: [string, string]
  offences: ChildIsolationOffence[]
  checked: {
    appliedEventsPerChild: [number, number]
    transportNoncesPerChild: [number, number]
    aggregatesPerChild: [number, number]
  }
}

export class ChildIsolationVerdictError extends Error {
  constructor(
    readonly reason: 'MALFORMED_INPUT',
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'ChildIsolationVerdictError'
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): ChildIsolationVerdictError {
  return new ChildIsolationVerdictError('MALFORMED_INPUT', message)
}

function requireStringList(value: unknown, field: string, childNodeId: string): string[] {
  if (!Array.isArray(value)) {
    throw malformed(`${field} for child ${childNodeId} must be an array of strings`)
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw malformed(`${field} for child ${childNodeId} must contain only non-empty strings`)
    }
  }
  return value as string[]
}

function validateObservation(value: unknown, label: string): ChildIsolationObservation {
  if (!isPlainRecord(value)) {
    throw malformed(`${label} observation must be an object`)
  }
  if (typeof value.childNodeId !== 'string' || value.childNodeId.length === 0) {
    throw malformed(`${label} observation childNodeId must be a non-empty string`)
  }
  const childNodeId = value.childNodeId
  const appliedEventIds = requireStringList(value.appliedEventIds, 'appliedEventIds', childNodeId)
  const transportNonces = requireStringList(value.transportNonces, 'transportNonces', childNodeId)
  if (!Array.isArray(value.aggregates)) {
    throw malformed(`aggregates for child ${childNodeId} must be an array`)
  }
  const seenAggregateIds = new Set<string>()
  const aggregates: ChildAggregateObservation[] = value.aggregates.map(entry => {
    if (!isPlainRecord(entry)) {
      throw malformed(`each aggregate observation for child ${childNodeId} must be an object`)
    }
    if (typeof entry.aggregateId !== 'string' || entry.aggregateId.length === 0) {
      throw malformed(`aggregateId for child ${childNodeId} must be a non-empty string`)
    }
    if (seenAggregateIds.has(entry.aggregateId)) {
      throw malformed(
        `aggregate ${entry.aggregateId} is listed twice in child ${childNodeId}'s observation`,
      )
    }
    seenAggregateIds.add(entry.aggregateId)
    if (!Array.isArray(entry.sequences)) {
      throw malformed(
        `sequences for aggregate ${entry.aggregateId} on child ${childNodeId} must be an array`,
      )
    }
    for (const sequence of entry.sequences) {
      if (!Number.isSafeInteger(sequence) || (sequence as number) < 1) {
        throw malformed(
          `sequence ${sequence} for aggregate ${entry.aggregateId} on child ${childNodeId} is not a safe integer >= 1`,
        )
      }
    }
    return {aggregateId: entry.aggregateId, sequences: entry.sequences as number[]}
  })
  return {childNodeId, appliedEventIds, transportNonces, aggregates}
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) repeated.add(value)
    seen.add(value)
  }
  return [...repeated].sort()
}

function shared(a: readonly string[], b: readonly string[]): string[] {
  const bSet = new Set(b)
  return [...new Set(a.filter(value => bSet.has(value)))].sort()
}

/**
 * Decide whether two Children stayed isolated, from their observed
 * applied event ids, transport nonces and per-aggregate sequences.
 *
 * Returns `isolated` only when the evidence is disjoint and each
 * Child's sequences are contiguous from 1 per aggregate; otherwise
 * `contaminated` with every offence named. Malformed observations
 * throw `ChildIsolationVerdictError` (fail closed).
 */
export function decideChildIsolation(input: {
  childA: ChildIsolationObservation
  childB: ChildIsolationObservation
}): ChildIsolationVerdict {
  if (!isPlainRecord(input)) {
    throw malformed('child isolation input must be an object')
  }
  const a = validateObservation(input.childA, 'childA')
  const b = validateObservation(input.childB, 'childB')
  if (a.childNodeId === b.childNodeId) {
    throw malformed(
      `both observations are for child ${a.childNodeId}; a verdict needs two distinct Children`,
    )
  }

  const offences: ChildIsolationOffence[] = []

  for (const eventId of shared(a.appliedEventIds, b.appliedEventIds)) {
    offences.push({
      reason: 'SHARED_EVENT',
      identifier: eventId,
      detail: `event ${eventId} was applied by both ${a.childNodeId} and ${b.childNodeId}`,
    })
  }
  for (const nonce of shared(a.transportNonces, b.transportNonces)) {
    offences.push({
      reason: 'SHARED_NONCE',
      identifier: nonce,
      detail: `transport nonce ${nonce} was recorded by both ${a.childNodeId} and ${b.childNodeId}`,
    })
  }

  const aggregateIdsA = new Set(a.aggregates.map(entry => entry.aggregateId))
  const dualAuthority = [...new Set(b.aggregates.map(entry => entry.aggregateId))]
    .filter(aggregateId => aggregateIdsA.has(aggregateId))
    .sort()
  for (const aggregateId of dualAuthority) {
    offences.push({
      reason: 'DUAL_AUTHORITY',
      aggregateId,
      detail: `aggregate ${aggregateId} was applied by both ${a.childNodeId} and ${b.childNodeId}; one aggregate has one authoritative writer`,
    })
  }

  for (const child of [a, b]) {
    for (const eventId of duplicates(child.appliedEventIds)) {
      offences.push({
        reason: 'DUPLICATE_EVENT',
        identifier: eventId,
        childNodeId: child.childNodeId,
        detail: `event ${eventId} appears more than once in ${child.childNodeId}'s applied set`,
      })
    }
    for (const nonce of duplicates(child.transportNonces)) {
      offences.push({
        reason: 'DUPLICATE_NONCE',
        identifier: nonce,
        childNodeId: child.childNodeId,
        detail: `transport nonce ${nonce} appears more than once in ${child.childNodeId}'s recorded set`,
      })
    }
    for (const aggregate of child.aggregates) {
      const sorted = [...aggregate.sequences].sort((x, y) => x - y)
      for (let i = 0; i < sorted.length; i += 1) {
        const sequence = sorted[i] as number
        if (sequence === i + 1) continue
        if (i > 0 && sequence === sorted[i - 1]) {
          offences.push({
            reason: 'DUPLICATE_SEQUENCE',
            aggregateId: aggregate.aggregateId,
            childNodeId: child.childNodeId,
            sequence,
            detail: `sequence ${sequence} for aggregate ${aggregate.aggregateId} was applied more than once by ${child.childNodeId}`,
          })
        } else {
          offences.push({
            reason: 'SEQUENCE_GAP',
            aggregateId: aggregate.aggregateId,
            childNodeId: child.childNodeId,
            sequence: i + 1,
            detail: `aggregate ${aggregate.aggregateId} on ${child.childNodeId} is missing sequence ${i + 1}; applied sequences must be contiguous from 1`,
          })
        }
        break
      }
    }
  }

  return {
    status: offences.length === 0 ? 'isolated' : 'contaminated',
    childNodeIds: [a.childNodeId, b.childNodeId],
    offences,
    checked: {
      appliedEventsPerChild: [a.appliedEventIds.length, b.appliedEventIds.length],
      transportNoncesPerChild: [a.transportNonces.length, b.transportNonces.length],
      aggregatesPerChild: [a.aggregates.length, b.aggregates.length],
    },
  }
}
