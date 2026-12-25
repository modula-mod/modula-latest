import type {DirectoryRecord, DirectoryRecordStatus, DirectoryTrustLevel} from './peer.js'

/**
 * Directory peer selection verdict (directory peer selection, GF nodes
 * slice N8).
 *
 * PURE decision logic only. peer.ts resolvePeer resolves ONE peer by
 * node id from a verified directory document: Master signature,
 * manifest digest agreement and manifest verification, gated on the
 * record being certified / certified-trust and unexpired. It answers
 * nothing about the prior question a caller faces when it knows only
 * a short name: given the candidate directory record set claiming
 * that name, is there exactly one peer that may be selected for it?
 * This module is that verdict: given a short name, the candidate
 * records (header fields only) and an injected clock, it answers
 * exactly one question -- which single node, if any, is authoritative
 * for the name?
 *
 * This module deliberately does NOT verify a directory document or
 * its Master signature, load or parse a snapshot, verify a manifest
 * or its digest, open a socket, or resolve the selected peer for
 * delivery. Signature and manifest verification stay with peer.ts
 * (verifyDirectoryDocument / resolvePeer); snapshot loading stays
 * with directory-snapshot.ts. A selected verdict says only that the
 * record set names one eligible authority; the caller must still run
 * resolvePeer before writing to it. Everything here is decision data
 * over record header fields.
 *
 * Fail-closed rules, all deliberate:
 * - A malformed claim (empty or non-string short name, a records
 *   field that is not an array, a non-Date or invalid-Date clock)
 *   throws PeerSelectionError with reason MALFORMED_INPUT; there is
 *   no guessed verdict for a claim that cannot even be stated.
 * - A malformed or incoherent record throws with reason
 *   INCOHERENT_RECORD instead of producing a verdict: a record that
 *   is not an object, an empty node id or short name, an empty
 *   manifest digest, an unknown status or trust level, an unparsable
 *   registered_at / record_expires_at / manifest_expires_at, a
 *   record expiry at or before its registration (expiry before
 *   issuance), a status timestamp (certified_at, suspended_at,
 *   revoked_at, retired_at) that is unparsable or before
 *   registration, a certified / suspended / revoked / retired record
 *   missing the timestamp that status requires, a pending record
 *   carrying a certified_at, or the same node id appearing twice in
 *   the candidate set. A directory that yields such a record is
 *   corrupt or was written by something else; neither selecting nor
 *   refusing on its basis is safe, and one bad record poisons the
 *   whole set rather than being quietly skipped.
 * - Eligibility mirrors the resolvePeer trust gate exactly: status
 *   certified AND trust_level certified, record not expired, and
 *   manifest not expired. The expiry boundary matches resolvePeer:
 *   at now >= record_expires_at the record is expired (a record
 *   expiring exactly at now is NOT eligible); the same boundary
 *   applies to manifest_expires_at.
 * - Exactly one eligible record is selected. Two or more eligible
 *   records for one name is dual authority -- one name has one
 *   authoritative writer -- and produces a dual-authority verdict
 *   naming every offending node id, with nothing selected; it never
 *   picks a winner by order, recency or any other tiebreak.
 * - No eligible record produces a no-peer verdict carrying the exact
 *   per-record refusal reasons for every candidate, in input order,
 *   so a caller can see why each record was refused instead of a
 *   bare absence. A record registered in the future relative to the
 *   injected clock is refused as not yet valid, not selected early.
 */

export type PeerSelectionStatus = 'selected' | 'no-peer' | 'dual-authority'

export type PeerSelectionRefusalReason =
  | 'SHORT_NAME_MISMATCH'
  | 'RECORD_NOT_YET_VALID'
  | 'RECORD_EXPIRED'
  | 'MANIFEST_EXPIRED'
  | 'PEER_SUSPENDED'
  | 'PEER_REVOKED'
  | 'PEER_RETIRED'
  | 'PEER_NOT_CERTIFIED'
  | 'PEER_NOT_TRUSTED'

export type PeerSelectionErrorReason = 'MALFORMED_INPUT' | 'INCOHERENT_RECORD'

export class PeerSelectionError extends Error {
  constructor(
    readonly reason: PeerSelectionErrorReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'PeerSelectionError'
  }
}

export type PeerSelectionRefusal = {
  nodeId: string
  shortName: string
  reasons: PeerSelectionRefusalReason[]
}

export type PeerSelectionVerdict = {
  status: PeerSelectionStatus
  /** The short name claimed, echoed from the input. */
  shortName: string
  /** The injected decision instant, as an ISO string. */
  now: string
  /** Number of candidate records examined. */
  candidateCount: number
  /**
   * The single eligible node id on a selected verdict; null on
   * no-peer and dual-authority, where nothing may be selected.
   */
  selectedNodeId: string | null
  /** The selected record manifest digest; null unless selected. */
  selectedManifestDigest: string | null
  /** The selected record api_base_url; null unless selected. */
  selectedApiBaseUrl: string | null
  /** The selected record record_expires_at; null unless selected. */
  selectedRecordExpiresAt: string | null
  /** The selected record manifest_expires_at; null unless selected. */
  selectedManifestExpiresAt: string | null
  /** Every eligible node id, sorted; more than one means dual authority. */
  eligibleNodeIds: string[]
  /**
   * On dual-authority, the offending eligible node ids (the same set
   * as eligibleNodeIds), sorted; empty on any other status.
   */
  conflictingNodeIds: string[]
  /**
   * One entry per ineligible candidate, in input order, with every
   * refusal reason that applies to it. Eligible records never appear
   * here, so on a selected verdict this still explains the records
   * that were passed over.
   */
  refusals: PeerSelectionRefusal[]
}

const DIRECTORY_RECORD_STATUSES: readonly DirectoryRecordStatus[] = [
  'pending',
  'certified',
  'suspended',
  'revoked',
  'retired',
]

const DIRECTORY_TRUST_LEVELS: readonly DirectoryTrustLevel[] = ['unverified', 'certified']

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): PeerSelectionError {
  return new PeerSelectionError('MALFORMED_INPUT', message)
}

function incoherent(message: string): PeerSelectionError {
  return new PeerSelectionError('INCOHERENT_RECORD', message)
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime())
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

type ValidatedRecord = {
  record: DirectoryRecord
  registeredAtMs: number
  recordExpiresAtMs: number
  manifestExpiresAtMs: number
}

/**
 * Validate one candidate record's header fields, throwing
 * INCOHERENT_RECORD on anything malformed or incoherent. Returns the
 * parsed timestamps the eligibility checks need so they are parsed
 * exactly once.
 */
function validateRecord(value: unknown, index: number): ValidatedRecord {
  const label = `candidate record at index ${index}`
  if (!isPlainRecord(value)) {
    throw incoherent(`${label} must be an object`)
  }
  const record = value as unknown as DirectoryRecord
  if (typeof record.node_id !== 'string' || record.node_id.length === 0) {
    throw incoherent(`${label} node_id must be a non-empty string`)
  }
  const nodeLabel = `candidate record for node ${record.node_id}`
  if (typeof record.short_name !== 'string' || record.short_name.length === 0) {
    throw incoherent(`${nodeLabel} short_name must be a non-empty string`)
  }
  if (typeof record.manifest_digest !== 'string' || record.manifest_digest.length === 0) {
    throw incoherent(`${nodeLabel} manifest_digest must be a non-empty string`)
  }
  if (typeof record.api_base_url !== 'string' || record.api_base_url.length === 0) {
    throw incoherent(`${nodeLabel} api_base_url must be a non-empty string`)
  }
  if (!DIRECTORY_RECORD_STATUSES.includes(record.status)) {
    throw incoherent(`${nodeLabel} has unknown status ${String(record.status)}`)
  }
  if (!DIRECTORY_TRUST_LEVELS.includes(record.trust_level)) {
    throw incoherent(`${nodeLabel} has unknown trust_level ${String(record.trust_level)}`)
  }
  const registeredAtMs = parseTimeMs(record.registered_at)
  if (registeredAtMs === null) {
    throw incoherent(`${nodeLabel} registered_at must be an ISO 8601 timestamp`)
  }
  const recordExpiresAtMs = parseTimeMs(record.record_expires_at)
  if (recordExpiresAtMs === null) {
    throw incoherent(`${nodeLabel} record_expires_at must be an ISO 8601 timestamp`)
  }
  if (recordExpiresAtMs <= registeredAtMs) {
    throw incoherent(
      `${nodeLabel} record_expires_at ${record.record_expires_at} is not after registered_at ${record.registered_at} (expiry before issuance)`,
    )
  }
  const manifestExpiresAtMs = parseTimeMs(record.manifest_expires_at)
  if (manifestExpiresAtMs === null) {
    throw incoherent(`${nodeLabel} manifest_expires_at must be an ISO 8601 timestamp`)
  }
  const statusTimestamps: [string, string | null][] = [
    ['certified_at', record.certified_at],
    ['suspended_at', record.suspended_at],
    ['revoked_at', record.revoked_at],
    ['retired_at', record.retired_at],
  ]
  for (const [field, timestamp] of statusTimestamps) {
    if (timestamp === null) continue
    const ms = parseTimeMs(timestamp)
    if (ms === null) {
      throw incoherent(`${nodeLabel} ${field} must be an ISO 8601 timestamp or null`)
    }
    if (ms < registeredAtMs) {
      throw incoherent(
        `${nodeLabel} ${field} ${timestamp} is before registered_at ${record.registered_at}`,
      )
    }
  }
  if (record.status === 'certified' && record.certified_at === null) {
    throw incoherent(`${nodeLabel} is certified but carries no certified_at`)
  }
  if (record.status === 'suspended' && record.suspended_at === null) {
    throw incoherent(`${nodeLabel} is suspended but carries no suspended_at`)
  }
  if (record.status === 'revoked' && record.revoked_at === null) {
    throw incoherent(`${nodeLabel} is revoked but carries no revoked_at`)
  }
  if (record.status === 'retired' && record.retired_at === null) {
    throw incoherent(`${nodeLabel} is retired but carries no retired_at`)
  }
  if (record.status === 'pending' && record.certified_at !== null) {
    throw incoherent(`${nodeLabel} is pending but carries a certified_at`)
  }
  return {record, registeredAtMs, recordExpiresAtMs, manifestExpiresAtMs}
}

/**
 * Every refusal reason that applies to one validated record, in a
 * fixed order: name, validity window, record expiry, manifest
 * expiry, status, then trust. An empty list means the record is
 * eligible.
 */
function refusalReasonsFor(
  validated: ValidatedRecord,
  shortName: string,
  nowMs: number,
): PeerSelectionRefusalReason[] {
  const {record} = validated
  const reasons: PeerSelectionRefusalReason[] = []
  if (record.short_name !== shortName) reasons.push('SHORT_NAME_MISMATCH')
  if (validated.registeredAtMs > nowMs) reasons.push('RECORD_NOT_YET_VALID')
  if (validated.recordExpiresAtMs <= nowMs) reasons.push('RECORD_EXPIRED')
  if (validated.manifestExpiresAtMs <= nowMs) reasons.push('MANIFEST_EXPIRED')
  if (record.status === 'suspended') reasons.push('PEER_SUSPENDED')
  if (record.status === 'revoked') reasons.push('PEER_REVOKED')
  if (record.status === 'retired') reasons.push('PEER_RETIRED')
  if (record.status === 'pending') reasons.push('PEER_NOT_CERTIFIED')
  if (record.trust_level !== 'certified') reasons.push('PEER_NOT_TRUSTED')
  return reasons
}

/**
 * Decide which single peer, if any, is authoritative for a short
 * name, given the candidate directory records claiming it and an
 * injected clock.
 *
 * Boundaries: exactly one eligible record is selected; two or more
 * is dual-authority with every offending node id named and nothing
 * selected; none is no-peer with the exact per-record refusal
 * reasons. Malformed claims and malformed or incoherent records
 * throw PeerSelectionError (fail closed) rather than returning a
 * status a caller could mistake for permission to select.
 */
export function decidePeerSelection(input: {
  shortName: string
  records: DirectoryRecord[]
  now: Date
}): PeerSelectionVerdict {
  if (!isPlainRecord(input)) {
    throw malformed('peer selection input must be an object')
  }
  const {shortName, records, now} = input
  if (typeof shortName !== 'string' || shortName.length === 0) {
    throw malformed('shortName must be a non-empty string')
  }
  if (!Array.isArray(records)) {
    throw malformed('records must be an array of directory records')
  }
  if (!isValidDate(now)) {
    throw malformed('now must be a valid Date')
  }
  const nowMs = now.getTime()
  const validated = records.map((record, index) => validateRecord(record, index))
  const seenNodeIds = new Set<string>()
  for (const {record} of validated) {
    if (seenNodeIds.has(record.node_id)) {
      throw incoherent(
        `node ${record.node_id} appears more than once in the candidate set for short name ${shortName}`,
      )
    }
    seenNodeIds.add(record.node_id)
  }
  const eligible: ValidatedRecord[] = []
  const refusals: PeerSelectionRefusal[] = []
  for (const entry of validated) {
    const reasons = refusalReasonsFor(entry, shortName, nowMs)
    if (reasons.length === 0) {
      eligible.push(entry)
    } else {
      refusals.push({nodeId: entry.record.node_id, shortName: entry.record.short_name, reasons})
    }
  }
  const eligibleNodeIds = eligible.map(entry => entry.record.node_id).sort()
  const base = {
    shortName,
    now: now.toISOString(),
    candidateCount: validated.length,
    eligibleNodeIds,
    refusals,
  }
  if (eligible.length === 1) {
    const selected = (eligible[0] as ValidatedRecord).record
    return {
      ...base,
      status: 'selected',
      selectedNodeId: selected.node_id,
      selectedManifestDigest: selected.manifest_digest,
      selectedApiBaseUrl: selected.api_base_url,
      selectedRecordExpiresAt: selected.record_expires_at,
      selectedManifestExpiresAt: selected.manifest_expires_at,
      conflictingNodeIds: [],
    }
  }
  if (eligible.length > 1) {
    return {
      ...base,
      status: 'dual-authority',
      selectedNodeId: null,
      selectedManifestDigest: null,
      selectedApiBaseUrl: null,
      selectedRecordExpiresAt: null,
      selectedManifestExpiresAt: null,
      conflictingNodeIds: [...eligibleNodeIds],
    }
  }
  return {
    ...base,
    status: 'no-peer',
    selectedNodeId: null,
    selectedManifestDigest: null,
    selectedApiBaseUrl: null,
    selectedRecordExpiresAt: null,
    selectedManifestExpiresAt: null,
    conflictingNodeIds: [],
  }
}
