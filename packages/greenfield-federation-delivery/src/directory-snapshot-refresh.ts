import type {DirectorySnapshot} from './directory-snapshot.js'
import type {DirectoryRecord} from './peer.js'

/**
 * Directory snapshot refresh decision (GF node runtime seam).
 *
 * parseDirectorySnapshot (directory-snapshot.ts) verifies ONE snapshot
 * wholesale -- Master signature, digest, expiry, TTL -- but says nothing
 * about whether a verified candidate should REPLACE the snapshot this
 * node is already running on. That replacement decision is what this
 * module makes, and it is deliberately pure: no I/O, no fetch, and no
 * real clock. The caller injects `now`; the snapshots arrive already
 * parsed and verified by the existing code.
 *
 * The decision fails closed. Anything malformed refuses, an expired or
 * already-stale candidate refuses, and a candidate whose expiry does not
 * move strictly forwards refuses: a refresh that buys no extra lifetime
 * is not a refresh. One refusal is subtler. The signed document is what
 * names each node's manifest digest, so the own node's record digest --
 * or the digest of the own manifest the snapshot carries -- changing
 * while the document itself (its digest) is unchanged means the
 * candidate's parts do not agree with each other; a signature over the
 * document cannot vouch for a manifest the document never named. The
 * same digest change WITH a changed document is the ordinary rotation
 * path and accepts, provided every other rule passes.
 */

export type DirectorySnapshotRefreshReason =
  | 'ACCEPTED'
  | 'MALFORMED'
  | 'CANDIDATE_NOT_YET_VALID'
  | 'CANDIDATE_EXPIRED'
  | 'CANDIDATE_STALE'
  | 'EXPIRY_REGRESSED'
  | 'OWN_NODE_DIGEST_CHANGED_WITHOUT_DOCUMENT_CHANGE'
  | 'NOT_FRESHER'

export type DirectorySnapshotRefreshDecision = {
  accepted: boolean
  reason: DirectorySnapshotRefreshReason
}

export type DirectorySnapshotRefreshInput = {
  /** The snapshot in use, or null when the node has none yet. */
  current: DirectorySnapshot | null
  /** The already parsed/verified replacement under consideration. */
  candidate: DirectorySnapshot
  /** This node's own node_id; its record is the one pinned by the rule above. */
  ownNodeId: string
  /** Injected decision time. The real clock is never read here. */
  now: Date
}

function refuse(reason: DirectorySnapshotRefreshReason): DirectorySnapshotRefreshDecision {
  return {accepted: false, reason}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

type SnapshotShape = {
  expiresAtMs: number
  documentExpiresAtMs: number
  effectiveExpiresAtMs: number
  documentIssuedAtMs: number
  documentDigest: string
  ownRecord: DirectoryRecord | null
  ownManifestDigest: string | null
}

/**
 * Read the fields the decision needs out of one snapshot, or return null
 * when the snapshot is not shaped like the DirectorySnapshot that
 * parseDirectorySnapshot produces. The two expiry fields are read
 * separately on purpose: expiresAt is copied from the document's
 * expires_at at parse time, so a candidate whose copies disagree has
 * been handled outside the parser, and the decision below treats the
 * earlier of the two as binding rather than trusting either blindly.
 */
function readSnapshotShape(snapshot: unknown, ownNodeId: string): SnapshotShape | null {
  if (!isPlainRecord(snapshot)) return null
  const document: unknown = snapshot.document
  if (!isPlainRecord(document)) return null
  if (!Array.isArray(document.records)) return null
  if (typeof document.digest !== 'string' || document.digest.length === 0) return null
  const expiresAtMs = parseTimeMs(snapshot.expiresAt)
  const documentExpiresAtMs = parseTimeMs(document.expires_at)
  const documentIssuedAtMs = parseTimeMs(document.issued_at)
  if (expiresAtMs === null || documentExpiresAtMs === null || documentIssuedAtMs === null) return null
  if (!(snapshot.manifests instanceof Map)) return null
  let ownRecord: DirectoryRecord | null = null
  for (const record of document.records as unknown[]) {
    if (!isPlainRecord(record)) return null
    if (typeof record.node_id !== 'string') return null
    if (typeof record.manifest_digest !== 'string' || record.manifest_digest.length === 0) return null
    if (record.node_id === ownNodeId) {
      if (ownRecord !== null) return null
      ownRecord = record as unknown as DirectoryRecord
    }
  }
  const ownManifest: unknown = snapshot.manifests.get(ownNodeId)
  let ownManifestDigest: string | null = null
  if (ownManifest !== undefined) {
    if (!isPlainRecord(ownManifest)) return null
    if (typeof ownManifest.digest !== 'string' || ownManifest.digest.length === 0) return null
    ownManifestDigest = ownManifest.digest
  }
  return {
    expiresAtMs,
    documentExpiresAtMs,
    // The earlier of the two copies is binding: freshness and regression
    // comparisons must use this, never either copy on its own, or a
    // candidate could move one copy backwards while advancing the other.
    effectiveExpiresAtMs: Math.min(expiresAtMs, documentExpiresAtMs),
    documentIssuedAtMs,
    documentDigest: document.digest,
    ownRecord,
    ownManifestDigest,
  }
}

/**
 * Decide whether `candidate` may replace `current`. See the module
 * header for the rules; the checks below run in an order that reports
 * the most specific refusal (a digest change smuggled in under an
 * unchanged document is named even when the candidate also buys no
 * extra lifetime, while an expiry that moved backwards is named before
 * either).
 */
export function decideDirectorySnapshotRefresh(
  input: DirectorySnapshotRefreshInput,
): DirectorySnapshotRefreshDecision {
  if (!isPlainRecord(input)) return refuse('MALFORMED')
  const {current, candidate, ownNodeId, now} = input
  if (typeof ownNodeId !== 'string' || ownNodeId.length === 0) return refuse('MALFORMED')
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return refuse('MALFORMED')
  const nowMs = now.getTime()

  const candidateShape = readSnapshotShape(candidate, ownNodeId)
  if (candidateShape === null) return refuse('MALFORMED')
  const currentShape = current === null ? null : readSnapshotShape(current, ownNodeId)
  if (current !== null && currentShape === null) return refuse('MALFORMED')

  // The candidate must be usable at decision time. At its expiry instant
  // it is already over: a document is usable strictly before expires_at.
  // Both expiry copies are checked, so the candidate is refused when
  // EITHER copy has passed -- equivalently, when its effective (earlier)
  // expiry has passed -- with the distinct codes naming which copy lapsed.
  if (candidateShape.documentIssuedAtMs > nowMs) return refuse('CANDIDATE_NOT_YET_VALID')
  if (candidateShape.documentExpiresAtMs <= nowMs) return refuse('CANDIDATE_EXPIRED')
  if (candidateShape.expiresAtMs <= nowMs) return refuse('CANDIDATE_STALE')

  if (currentShape === null) return {accepted: true, reason: 'ACCEPTED'}

  if (candidateShape.effectiveExpiresAtMs < currentShape.effectiveExpiresAtMs) {
    return refuse('EXPIRY_REGRESSED')
  }

  // Own-node pinning: under an unchanged document, neither the own
  // record's manifest digest nor the own manifest the snapshot carries
  // may change. A missing own record on either side is a change too --
  // the document stopped (or started) naming this node without itself
  // changing, which a genuinely re-issued document cannot do.
  if (candidateShape.documentDigest === currentShape.documentDigest) {
    const currentRecordDigest = currentShape.ownRecord?.manifest_digest ?? null
    const candidateRecordDigest = candidateShape.ownRecord?.manifest_digest ?? null
    if (currentRecordDigest !== candidateRecordDigest) {
      return refuse('OWN_NODE_DIGEST_CHANGED_WITHOUT_DOCUMENT_CHANGE')
    }
    if (currentShape.ownManifestDigest !== candidateShape.ownManifestDigest) {
      return refuse('OWN_NODE_DIGEST_CHANGED_WITHOUT_DOCUMENT_CHANGE')
    }
  }

  // Strictly fresher only: equal effective expiry buys nothing and refuses.
  if (candidateShape.effectiveExpiresAtMs <= currentShape.effectiveExpiresAtMs) {
    return refuse('NOT_FRESHER')
  }

  return {accepted: true, reason: 'ACCEPTED'}
}
