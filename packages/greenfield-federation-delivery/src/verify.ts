import {
  resolvePeer,
  verifyDirectoryDocument,
  PeerResolutionError,
  type DirectoryDocument,
  type DirectoryRecord,
  type MasterTrustRoot,
  type NodeManifest,
} from './peer.js'

/**
 * Verification choke point (GF-D06-01, decision U12).
 *
 * The single choke point for the re-fetch-before-authority-changing-events
 * rule (D04 04-node-directory.md §6; scope §4): before an
 * authority-changing event is sent, the caller re-fetches the directory
 * FRESH (never a cached document), verifies the subject node's record
 * through the full Master → directory → manifest chain, and records the
 * decision with the fresh record's digest (audit row). The rule is
 * enforced in code here, not only in a doc.
 *
 * Authority-changing events are the D04 list, verified against the merged
 * docs (04-node-directory.md §5 permits table, §6; 05-lifecycle.md):
 * cutover, delegation acceptance, fencing — no wider set is listed.
 *
 * Fail-closed throughout: an unreachable directory, a bad Master
 * signature, an expired/suspended/revoked/retired/not-certified record,
 * or an audit row that cannot be written for an ALLOWED decision all
 * refuse the event. (For a DENIED decision the refusal itself is the
 * safety, so a failed audit write does not change the outcome — the
 * engine's dead-letter/retry record already captures the refusal.)
 *
 * Payload types follow the existing `notification.follow` convention.
 * They are new names introduced by D06: no authority-changing payload
 * type existed in code before (the D03 allowlist carries only
 * `notification.follow`; the migration engine that emits these events
 * is D09/M6 work). The choke point keys on `payload.type`.
 */

// Frozen: this map is exported from the package index, and a mutable
// reference would let any in-process holder add an ordinary payload type
// or repoint a named one, which the choke point below would then honour.
export const AUTHORITY_EVENT_PAYLOAD_TYPES = Object.freeze({
  'authority.cutover': 'cutover',
  'identity.delegation.accepted': 'delegation-acceptance',
  'authority.fencing': 'fencing',
} as const)

export type AuthorityEventKind =
  (typeof AUTHORITY_EVENT_PAYLOAD_TYPES)[keyof typeof AUTHORITY_EVENT_PAYLOAD_TYPES]

/** The payload type for an authority-changing event, or null when it is not one. */
export function authorityEventKindForPayload(payload: unknown): AuthorityEventKind | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const type = (payload as Record<string, unknown>)['type']
  if (typeof type !== 'string') return null
  // Own keys only: payload.type is supplied text, and a plain lookup
  // resolves inherited names (toString, constructor, __proto__) through
  // Object.prototype, which would classify an ordinary payload as an
  // authority event with a non-string kind.
  if (!Object.prototype.hasOwnProperty.call(AUTHORITY_EVENT_PAYLOAD_TYPES, type)) return null
  return AUTHORITY_EVENT_PAYLOAD_TYPES[type as keyof typeof AUTHORITY_EVENT_PAYLOAD_TYPES]
}

export type FreshDirectoryInput = {
  document: DirectoryDocument
  manifests: Map<string, NodeManifest> | Record<string, NodeManifest>
  trustRoots: MasterTrustRoot[]
}

export type AuthorityAuditEntry = {
  eventKind: AuthorityEventKind
  eventId: string
  subjectNodeId: string
  decision: 'allowed' | 'denied'
  /** Refusal reason; null when allowed. */
  reason: string | null
  /** The fresh record's digest (its manifest_digest); null when no fresh record was established. */
  recordDigest: string | null
  /** The fresh directory document's digest; null when no fresh document was established. */
  directoryDigest: string | null
  checkedAt: Date
}

export type AuthorityEventVerification =
  | {
      allowed: true
      eventKind: AuthorityEventKind
      eventId: string
      subjectNodeId: string
      recordDigest: string
      directoryDigest: string
      checkedAt: Date
    }
  | {
      allowed: false
      eventKind: AuthorityEventKind
      eventId: string
      subjectNodeId: string
      reason: string
      detail: string
      checkedAt: Date
    }

export type VerifyBeforeAuthorityEventInput = {
  eventKind: AuthorityEventKind
  eventId: string
  /** The node whose authority the event relies on (the destination peer). */
  subjectNodeId: string
  /** Fresh directory fetch — called on EVERY authority event, never a cached document. */
  fetchFreshDirectory: () => FreshDirectoryInput | Promise<FreshDirectoryInput>
  /** Audit sink for the decision (the fresh record's digest is logged with it). */
  audit?: (entry: AuthorityAuditEntry) => Promise<void> | void
  now?: Date
}

/**
 * Verify an authority-changing event against a freshly fetched directory.
 * Returns the decision; the caller (the delivery engine) refuses or
 * sends on it. Never throws for a verification failure — only for a
 * programming error (a missing fetcher); directory and audit failures
 * are decisions, not exceptions.
 */
export async function verifyBeforeAuthorityEvent(
  input: VerifyBeforeAuthorityEventInput,
): Promise<AuthorityEventVerification> {
  const now = input.now ?? new Date()
  const audit = input.audit
  const denied = async (
    reason: string,
    detail: string,
    recordDigest: string | null = null,
    directoryDigest: string | null = null,
  ): Promise<AuthorityEventVerification> => {
    if (audit) {
      try {
        await audit({
          eventKind: input.eventKind,
          eventId: input.eventId,
          subjectNodeId: input.subjectNodeId,
          decision: 'denied',
          reason,
          recordDigest,
          directoryDigest,
          checkedAt: now,
        })
      } catch {
        // The refusal stands with or without its audit row.
      }
    }
    return {
      allowed: false,
      eventKind: input.eventKind,
      eventId: input.eventId,
      subjectNodeId: input.subjectNodeId,
      reason,
      detail,
      checkedAt: now,
    }
  }

  // 1. Fresh fetch. Any failure is an unreachable directory: fail closed.
  let fresh: FreshDirectoryInput
  try {
    fresh = await input.fetchFreshDirectory()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return denied('DIRECTORY_UNREACHABLE', `Fresh directory fetch failed: ${detail}`)
  }

  // 2. The fresh document must verify wholesale (bad Master signature
  // rejects the whole document — never partially trusted).
  const documentVerification = verifyDirectoryDocument(fresh.document, fresh.trustRoots, now)
  if (!documentVerification.valid) {
    return denied(documentVerification.reason, documentVerification.detail)
  }
  const document = documentVerification.document

  // 3. The subject node's fresh record must resolve through the full
  // chain (record → manifest digest → manifest). Any failure refuses.
  let resolved
  try {
    resolved = resolvePeer(input.subjectNodeId, document, fresh.manifests, fresh.trustRoots, {now})
  } catch (error) {
    if (error instanceof PeerResolutionError) {
      return denied(error.reason, error.message, null, document.digest)
    }
    return denied('PEER_RESOLUTION_FAILED', error instanceof Error ? error.message : String(error))
  }

  // 4. The fresh record's digest is logged with the decision (audit row).
  // An audit row that cannot be written fails the event closed: an
  // authority-changing event must never go out without its proof of
  // re-fetch.
  const recordDigest = resolved.directoryRecord.manifest_digest
  const directoryDigest = document.digest
  if (audit) {
    try {
      await audit({
        eventKind: input.eventKind,
        eventId: input.eventId,
        subjectNodeId: input.subjectNodeId,
        decision: 'allowed',
        reason: null,
        recordDigest,
        directoryDigest,
        checkedAt: now,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        allowed: false,
        eventKind: input.eventKind,
        eventId: input.eventId,
        subjectNodeId: input.subjectNodeId,
        reason: 'AUDIT_FAILED',
        detail: `Authority decision audit row could not be written: ${detail}`,
        checkedAt: now,
      }
    }
  }
  return {
    allowed: true,
    eventKind: input.eventKind,
    eventId: input.eventId,
    subjectNodeId: input.subjectNodeId,
    recordDigest,
    directoryDigest,
    checkedAt: now,
  }
}

/**
 * Read rule (scope §4): a cached directory record may serve reads
 * within its TTL; past expiry, reads of that node's data must stop
 * (the node may have been revoked). Expiry is the rule — status is
 * enforced by the directory refusing to serve the record on re-fetch,
 * not by the cached copy.
 */
export function checkCachedRecordForRead(
  record: DirectoryRecord | null,
  now: Date = new Date(),
): {usable: boolean; reason?: string; detail: string} {
  if (!record) {
    return {usable: false, reason: 'RECORD_MISSING', detail: 'No cached directory record for the node'}
  }
  const expiresAt = new Date(record.record_expires_at).getTime()
  if (Number.isNaN(expiresAt)) {
    return {usable: false, reason: 'RECORD_MISSING', detail: 'Cached record has no parseable record_expires_at'}
  }
  if (expiresAt <= now.getTime()) {
    return {
      usable: false,
      reason: 'RECORD_EXPIRED',
      detail: `Cached record expired at ${record.record_expires_at}; reads of this node's data must stop until a fresh record is fetched`,
    }
  }
  return {usable: true, detail: `Cached record is within its TTL (expires ${record.record_expires_at})`}
}
