import {MANIFEST_MAX_LIFETIME_MS, manifestDigest, type NodeManifest} from './peer.js'

/**
 * Manifest renewal decision (identity, slice S3).
 *
 * PURE decision logic only. Given a node manifest's issue/expiry fields
 * (the shape verified by peer.ts / loaded by node-identity.ts), an
 * injected clock and a renewal window, this module answers exactly one
 * question: is this manifest still current, due for renewal, or expired
 * and to be refused? It also returns the hash-chain inputs a FUTURE
 * re-issue would need, so a later issuance slice can chain a renewal
 * candidate to the manifest it replaces without re-deriving the rules.
 *
 * This module deliberately does NOT sign anything, read or generate any
 * key, write or issue any manifest, or verify a manifest signature —
 * verification stays with `verifyManifest` in peer.ts and loading stays
 * with node-identity.ts. Everything here is decision data.
 *
 * Fail-closed rules, all deliberate:
 * - Malformed inputs throw `ManifestRenewalError`; there is no guessed
 *   decision for a manifest whose dates cannot be parsed, whose expiry
 *   is not after its issue time, whose lifetime exceeds the D04 maximum
 *   (`MANIFEST_MAX_LIFETIME_MS`, 7 days), whose `previous_manifest_hash`
 *   is neither null nor a SHA-256 hex string, or for a clock / renewal
 *   window that is not a sane value.
 * - A manifest whose `issued_at` is in the future relative to the
 *   injected `now` throws instead of being called current.
 * - Expiry is a refusal, not a grace period: at or after `expires_at`
 *   the status is `expired-refuse` (peer.ts uses the same boundary:
 *   `expiresAt <= now` is EXPIRED).
 * - The renewal window edge is inclusive: a manifest expiring exactly
 *   one window from `now` is already `renewal-due`.
 * - Hash-chain coherence: a first manifest carries
 *   `previous_manifest_hash: null`. A renewal candidate MUST carry the
 *   hash of the manifest it replaces; an absent or mismatched candidate
 *   hash is refused, never assumed intact (the same rule peer.ts step 9
 *   applies at verification time).
 */

export type ManifestRenewalStatus = 'current' | 'renewal-due' | 'expired-refuse'

export type ManifestRenewalReason = 'MALFORMED_INPUT' | 'NOT_YET_VALID' | 'BROKEN_CHAIN'

export class ManifestRenewalError extends Error {
  constructor(
    readonly reason: ManifestRenewalReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'ManifestRenewalError'
  }
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

/**
 * The hash-chain inputs a future re-issue needs, derived from the
 * manifest being decided on. `nextPreviousManifestHash` is the value a
 * renewal candidate for this node must set as its own
 * `previous_manifest_hash`: the full-manifest hash (payload + signature,
 * D04 §1) of the manifest it replaces, exactly as `manifestDigest`
 * computes it in peer.ts.
 */
export type ManifestRenewalChainInputs = {
  /** True when this manifest is a first manifest (no previous hash). */
  isFirstManifest: boolean
  /** The `previous_manifest_hash` this manifest itself carries. */
  previousManifestHash: string | null
  /** Full-manifest hash of this manifest. */
  currentManifestHash: string
  /** The `previous_manifest_hash` a renewal candidate must carry. */
  nextPreviousManifestHash: string
}

export type ManifestRenewalDecision = {
  status: ManifestRenewalStatus
  nodeId: string
  issuedAt: string
  expiresAt: string
  now: string
  /** Milliseconds from `now` to `expires_at`; negative once expired. */
  msUntilExpiry: number
  renewalWindowMs: number
  /** ISO timestamp at which this manifest enters its renewal window. */
  renewalDueAt: string
  chain: ManifestRenewalChainInputs
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): ManifestRenewalError {
  return new ManifestRenewalError('MALFORMED_INPUT', message)
}

/**
 * Validate the previous-hash field of one manifest and derive the chain
 * inputs for it. Exported so a future issuance slice reuses exactly the
 * coherence rules the decision applies, instead of re-implementing them.
 */
export function renewalChainInputs(manifest: NodeManifest): ManifestRenewalChainInputs {
  if (!isPlainRecord(manifest)) {
    throw malformed('manifest must be an object')
  }
  const previous = manifest.previous_manifest_hash
  if (previous !== null && (typeof previous !== 'string' || !SHA256_HEX_PATTERN.test(previous))) {
    throw malformed('previous_manifest_hash must be null or a SHA-256 hex string')
  }
  const currentManifestHash = manifestDigest(manifest)
  return {
    isFirstManifest: previous === null,
    previousManifestHash: previous,
    currentManifestHash,
    nextPreviousManifestHash: currentManifestHash,
  }
}

/**
 * Check a renewal candidate's `previous_manifest_hash` against the
 * manifest it would replace. Pass `currentManifestHash: null` when there
 * is no current manifest (first issuance): the candidate must then carry
 * no previous hash at all. Returns the coherent previous hash on success
 * and throws `ManifestRenewalError` otherwise — an absent, malformed or
 * mismatched hash is a refusal, never a silent pass.
 */
export function checkRenewalCandidateChain(input: {
  currentManifestHash: string | null
  candidatePreviousManifestHash: string | null
}): {previousManifestHash: string | null} {
  if (!isPlainRecord(input)) {
    throw malformed('chain check input must be an object')
  }
  const {currentManifestHash, candidatePreviousManifestHash} = input
  if (
    currentManifestHash !== null &&
    (typeof currentManifestHash !== 'string' || !SHA256_HEX_PATTERN.test(currentManifestHash))
  ) {
    throw malformed('currentManifestHash must be null or a SHA-256 hex string')
  }
  if (candidatePreviousManifestHash === undefined) {
    throw malformed('candidatePreviousManifestHash is required (null for a first manifest)')
  }
  if (
    candidatePreviousManifestHash !== null &&
    (typeof candidatePreviousManifestHash !== 'string' ||
      !SHA256_HEX_PATTERN.test(candidatePreviousManifestHash))
  ) {
    throw malformed('candidatePreviousManifestHash must be null or a SHA-256 hex string')
  }
  if (currentManifestHash === null) {
    if (candidatePreviousManifestHash !== null) {
      throw new ManifestRenewalError(
        'BROKEN_CHAIN',
        'candidate carries a previous_manifest_hash but there is no current manifest; a first manifest must have no previous hash',
      )
    }
    return {previousManifestHash: null}
  }
  if (candidatePreviousManifestHash === null) {
    throw new ManifestRenewalError(
      'BROKEN_CHAIN',
      'renewal candidate carries no previous_manifest_hash; a renewal must chain to the current manifest hash',
    )
  }
  if (candidatePreviousManifestHash !== currentManifestHash) {
    throw new ManifestRenewalError(
      'BROKEN_CHAIN',
      'renewal candidate previous_manifest_hash does not match the current manifest hash',
    )
  }
  return {previousManifestHash: candidatePreviousManifestHash}
}

/**
 * Decide the renewal state of one manifest at an injected instant.
 *
 * Boundaries: `now >= expires_at` is `expired-refuse`;
 * `expires_at - now <= renewalWindowMs` is `renewal-due`; anything
 * earlier is `current`. Malformed input and a not-yet-valid manifest
 * throw `ManifestRenewalError` (fail closed) rather than returning a
 * status a caller could mistake for permission to keep using it.
 */
export function decideManifestRenewal(input: {
  manifest: NodeManifest
  now: Date
  renewalWindowMs: number
}): ManifestRenewalDecision {
  if (!isPlainRecord(input)) {
    throw malformed('renewal decision input must be an object')
  }
  const {manifest, now, renewalWindowMs} = input
  if (!isPlainRecord(manifest)) {
    throw malformed('manifest must be an object')
  }
  if (typeof manifest.node_id !== 'string' || manifest.node_id.length === 0) {
    throw malformed('manifest node_id must be a non-empty string')
  }
  if (typeof manifest.issued_at !== 'string' || typeof manifest.expires_at !== 'string') {
    throw malformed('manifest issued_at/expires_at must be ISO 8601 timestamp strings')
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw malformed('now must be a valid Date')
  }
  if (!Number.isSafeInteger(renewalWindowMs) || renewalWindowMs < 0) {
    throw malformed('renewalWindowMs must be a non-negative safe integer number of milliseconds')
  }
  const issuedMs = new Date(manifest.issued_at).getTime()
  const expiresMs = new Date(manifest.expires_at).getTime()
  if (Number.isNaN(issuedMs) || Number.isNaN(expiresMs)) {
    throw malformed('manifest issued_at/expires_at must be ISO 8601 timestamps')
  }
  if (expiresMs <= issuedMs) {
    throw malformed('manifest expires_at must be after issued_at')
  }
  if (expiresMs - issuedMs > MANIFEST_MAX_LIFETIME_MS) {
    throw malformed(
      `manifest lifetime ${expiresMs - issuedMs}ms exceeds the maximum ${MANIFEST_MAX_LIFETIME_MS}ms`,
    )
  }
  if (issuedMs > now.getTime()) {
    throw new ManifestRenewalError(
      'NOT_YET_VALID',
      `manifest issued_at ${manifest.issued_at} is in the future at ${now.toISOString()}`,
    )
  }
  const chain = renewalChainInputs(manifest)
  const msUntilExpiry = expiresMs - now.getTime()
  const status: ManifestRenewalStatus =
    msUntilExpiry <= 0 ? 'expired-refuse' : msUntilExpiry <= renewalWindowMs ? 'renewal-due' : 'current'
  return {
    status,
    nodeId: manifest.node_id,
    issuedAt: manifest.issued_at,
    expiresAt: manifest.expires_at,
    now: now.toISOString(),
    msUntilExpiry,
    renewalWindowMs,
    renewalDueAt: new Date(expiresMs - renewalWindowMs).toISOString(),
    chain,
  }
}
