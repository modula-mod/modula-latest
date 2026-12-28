import {createHash} from 'node:crypto'
import {
  DIRECTORY_DOCUMENT_PROTOCOL_VERSION,
  verifyDirectoryDocument,
  type DirectoryDocument,
  type DirectoryRecord,
  type MasterTrustRoot,
} from '@modula/greenfield-federation-delivery'
import {canonicalSignableBytes, ed25519Verify} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {DirectoryError} from './errors.js'
import type {
  MasterRolloverStatement,
  MasterSigner,
  StoredDirectoryRecord,
  TrustRootDocument,
  TrustRootRow,
} from './types.js'
import {MASTER_ROLLOVER_PROTOCOL_VERSION, TRUST_ROOT_DOCUMENT_PROTOCOL_VERSION, toPublicRecord} from './types.js'

export const DIRECTORY_DOCUMENT_TTL_MS = 24 * 60 * 60 * 1000
export const TRUST_ROOT_DOCUMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MASTER_ROTATION_GRACE_MS = 7 * 24 * 60 * 60 * 1000

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Which records the published record set carries (D04 §1 + §5, U6).
 *
 * Served: pending (listed), certified, revoked (peers must learn the
 * revocation), retired (last-known record, fail-closed answer).
 * NOT served for new discovery: suspended and quarantined — they are
 * excluded from the published set. The difference between the two is in
 * direct fetch: a suspended record IS still returned by GET-by-node_id
 * (an explicit "suspended" answer for a re-checking peer; D04's "stops
 * serving its records for new discovery" is the set exclusion, and the
 * draft's "last-known records still served" is the direct fetch), while
 * a quarantined record is not returned at all (404 — active containment,
 * U6). Expired manifests are never served (D04 §1).
 */
export function isServableForDiscovery(record: StoredDirectoryRecord, now: Date): boolean {
  if (record.status === 'suspended' || record.status === 'quarantined') return false
  // Fail closed on time itself: an unparseable manifest expiry or an
  // invalid caller clock compares false against everything, which used
  // to read as "not expired" and serve the record anyway.
  const manifestExpiresMs = new Date(record.manifest_expires_at).getTime()
  if (!Number.isFinite(manifestExpiresMs) || !Number.isFinite(now.getTime())) return false
  if (manifestExpiresMs <= now.getTime()) return false
  return true
}

export function isServableForDirectFetch(record: StoredDirectoryRecord): boolean {
  // Direct fetch returns every status except quarantined (404) — a
  // suspended record is an explicit answer, not a silent failure.
  return record.status !== 'quarantined'
}

/**
 * Build the Master-signed record-set document (D04 §1, D05 D05-8, U2
 * formalised as-is: `greenfield-directory-document/1.0`, records,
 * issued_at, expires_at ≤ 24h, digest, signature). Records are sorted by
 * node_id so publication is deterministic. The payload stamps
 * `signer_key_id` with the signing key's id, inside the signed digest, so
 * verifiers check the signature only under that one pinned Master root.
 */
export function buildRecordSetDocument(
  records: StoredDirectoryRecord[],
  signer: MasterSigner,
  now: Date = new Date(),
): DirectoryDocument {
  const servable = records
    .filter(record => isServableForDiscovery(record, now))
    .sort((a, b) => a.node_id.localeCompare(b.node_id))
  const publicRecords: DirectoryRecord[] = servable.map(toPublicRecord)
  const documentExpiresMs = now.getTime() + DIRECTORY_DOCUMENT_TTL_MS
  for (const record of publicRecords) {
    // A record never outlives the manifest it names (D04 section 1: the
    // directory must not serve a record whose manifest is expired).
    // Stamping a flat now+24h let a record signed one hour before its
    // manifest expired claim a further 23 hours, and cached-record read
    // checks trust record_expires_at alone. Servable records have a
    // parseable, still-future manifest expiry by the filter above.
    record.record_expires_at = new Date(
      Math.min(documentExpiresMs, new Date(record.manifest_expires_at).getTime()),
    ).toISOString()
  }
  const payload = {
    protocol_version: DIRECTORY_DOCUMENT_PROTOCOL_VERSION,
    records: publicRecords,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + DIRECTORY_DOCUMENT_TTL_MS).toISOString(),
    signer_key_id: signer.keyId,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = signer.sign(canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

/** Verify a published record-set document. A bad Master signature rejects wholesale — never partially trusted (D04 §1). */
export function verifyRecordSetDocument(
  value: unknown,
  trustRoots: MasterTrustRoot[],
  now: Date = new Date(),
): {valid: true; document: DirectoryDocument} | {valid: false; reason: string; detail: string} {
  const result = verifyDirectoryDocument(value, trustRoots, now)
  if (result.valid) return {valid: true, document: result.document}
  return {valid: false, reason: result.reason, detail: result.detail}
}

function trustRootDocumentPayload(doc: TrustRootDocument): Record<string, unknown> {
  const {digest: _digest, signature: _signature, ...payload} = doc as unknown as Record<string, unknown>
  return payload
}

/** Build the published trust-root document (U7). Lifetime ≤ 7 days, matching the rotation grace. */
export function buildTrustRootDocument(
  roots: TrustRootRow[],
  signer: MasterSigner,
  now: Date = new Date(),
): TrustRootDocument {
  const payload = {
    protocol_version: TRUST_ROOT_DOCUMENT_PROTOCOL_VERSION,
    roots: roots
      .slice()
      .sort((a, b) => a.key_id.localeCompare(b.key_id))
      .map(root => ({
        keyId: root.key_id,
        publicKeyDerBase64: root.public_key_der_base64,
        state: root.state,
        validFrom: root.valid_from,
        validUntil: root.valid_until,
      })),
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + TRUST_ROOT_DOCUMENT_TTL_MS).toISOString(),
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = signer.sign(canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

export type TrustRootDocumentVerification =
  | {valid: true; document: TrustRootDocument}
  | {valid: false; reason: string; detail: string}

/**
 * Verify a trust-root document against trust roots the verifier already
 * holds (out-of-band first roots, U14). The document's own root list is
 * never self-authenticating: the signature must verify under a root the
 * caller trusts, otherwise the document is rejected.
 */
export function verifyTrustRootDocument(
  value: unknown,
  trustedRoots: MasterTrustRoot[],
  now: Date = new Date(),
): TrustRootDocumentVerification {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {valid: false, reason: 'MALFORMED', detail: 'Trust-root document must be an object'}
  }
  const doc = value as unknown as TrustRootDocument
  if (doc.protocol_version !== TRUST_ROOT_DOCUMENT_PROTOCOL_VERSION) {
    return {
      valid: false,
      reason: 'MALFORMED',
      detail: `protocol_version must be ${TRUST_ROOT_DOCUMENT_PROTOCOL_VERSION}`,
    }
  }
  if (!Array.isArray(doc.roots) || doc.roots.length === 0) {
    return {valid: false, reason: 'MALFORMED', detail: 'roots must be a non-empty array'}
  }
  const issuedAt = new Date(doc.issued_at).getTime()
  const expiresAt = new Date(doc.expires_at).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) {
    return {valid: false, reason: 'MALFORMED', detail: 'issued_at/expires_at must be ISO 8601 timestamps'}
  }
  if (typeof doc.digest !== 'string' || !/^[0-9a-f]{64}$/.test(doc.digest)) {
    return {valid: false, reason: 'MALFORMED', detail: 'digest must be a SHA-256 hex string'}
  }
  if (typeof doc.signature !== 'string' || doc.signature.length === 0) {
    return {valid: false, reason: 'MALFORMED', detail: 'signature must be non-empty'}
  }
  const canonicalPayload = canonicalJsonStringify(trustRootDocumentPayload(doc))
  if (sha256Hex(canonicalPayload) !== doc.digest) {
    return {valid: false, reason: 'DIGEST_MISMATCH', detail: 'Recomputed trust-root digest does not match'}
  }
  if (trustedRoots.length === 0) {
    return {valid: false, reason: 'UNKNOWN_MASTER_KEY', detail: 'No Master trust roots were supplied'}
  }
  const verified = trustedRoots.some(root =>
    ed25519Verify(root.publicKeyDerBase64, Buffer.from(canonicalPayload, 'utf8'), doc.signature),
  )
  if (!verified) {
    return {valid: false, reason: 'BAD_MASTER_SIGNATURE', detail: 'Trust-root signature does not verify under any trusted root'}
  }
  if (expiresAt <= now.getTime()) {
    return {valid: false, reason: 'EXPIRED', detail: `Trust-root document expired at ${doc.expires_at}`}
  }
  if (expiresAt - issuedAt > TRUST_ROOT_DOCUMENT_TTL_MS) {
    return {valid: false, reason: 'TTL_EXCEEDED', detail: 'Trust-root document lifetime exceeds the 7-day maximum'}
  }
  return {valid: true, document: doc}
}

function rolloverPayload(statement: MasterRolloverStatement): Record<string, unknown> {
  const {signature: _signature, ...payload} = statement as unknown as Record<string, unknown>
  return payload
}

/** Build the rollover statement (U7): signed by the OLD Master key, naming the new key. */
export function buildRolloverStatement(
  oldSigner: MasterSigner,
  newKeyId: string,
  newPublicKeyDerBase64: string,
  effectiveAt: Date = new Date(),
): MasterRolloverStatement {
  const payload = {
    protocol_version: MASTER_ROLLOVER_PROTOCOL_VERSION,
    oldKeyId: oldSigner.keyId,
    newKeyId,
    newPublicKeyDerBase64,
    effectiveAt: effectiveAt.toISOString(),
  }
  const signature = oldSigner.sign(canonicalSignableBytes(payload))
  return {...payload, signature}
}

export type RolloverVerification =
  | {valid: true; statement: MasterRolloverStatement}
  | {valid: false; reason: string; detail: string}

/** Verify a rollover statement against the OLD root it claims to rotate from. */
export function verifyRolloverStatement(
  value: unknown,
  oldRoot: MasterTrustRoot,
): RolloverVerification {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {valid: false, reason: 'MALFORMED', detail: 'Rollover statement must be an object'}
  }
  const statement = value as unknown as MasterRolloverStatement
  if (statement.protocol_version !== MASTER_ROLLOVER_PROTOCOL_VERSION) {
    return {
      valid: false,
      reason: 'MALFORMED',
      detail: `protocol_version must be ${MASTER_ROLLOVER_PROTOCOL_VERSION}`,
    }
  }
  if (statement.oldKeyId !== oldRoot.keyId) {
    return {valid: false, reason: 'ROLLOVER_INVALID', detail: 'Rollover oldKeyId does not match the supplied old root'}
  }
  if (typeof statement.newKeyId !== 'string' || statement.newKeyId.length === 0) {
    return {valid: false, reason: 'MALFORMED', detail: 'newKeyId must be non-empty'}
  }
  if (statement.newKeyId === statement.oldKeyId) {
    return {valid: false, reason: 'ROLLOVER_INVALID', detail: 'Rollover must name a different key'}
  }
  if (typeof statement.newPublicKeyDerBase64 !== 'string' || statement.newPublicKeyDerBase64.length === 0) {
    return {valid: false, reason: 'MALFORMED', detail: 'newPublicKeyDerBase64 must be non-empty'}
  }
  if (Number.isNaN(new Date(statement.effectiveAt).getTime())) {
    return {valid: false, reason: 'MALFORMED', detail: 'effectiveAt must be an ISO 8601 timestamp'}
  }
  const canonicalPayload = canonicalJsonStringify(rolloverPayload(statement))
  const ok = ed25519Verify(oldRoot.publicKeyDerBase64, Buffer.from(canonicalPayload, 'utf8'), statement.signature)
  if (!ok) {
    return {valid: false, reason: 'ROLLOVER_INVALID', detail: 'Rollover signature does not verify under the old Master key'}
  }
  return {valid: true, statement}
}

/** The roots a peer may verify against right now: active roots, plus retired roots inside the 7-day grace window (U7, AC9). */
export function verifiableTrustRoots(roots: TrustRootRow[], now: Date): MasterTrustRoot[] {
  const nowMs = now.getTime()
  return roots
    .filter(root => {
      if (root.state === 'active') return true
      if (root.state === 'retired' && root.valid_until !== null) {
        return new Date(root.valid_until).getTime() > nowMs
      }
      return false
    })
    .map(root => ({keyId: root.key_id, publicKeyDerBase64: root.public_key_der_base64}))
}

export function assertValidRecordSetDocument(
  value: unknown,
  trustRoots: MasterTrustRoot[],
  now: Date = new Date(),
): DirectoryDocument {
  const result = verifyRecordSetDocument(value, trustRoots, now)
  if (!result.valid) {
    const reason = result.reason as 'BAD_MASTER_SIGNATURE' | 'DIGEST_MISMATCH' | 'EXPIRED' | 'TTL_EXCEEDED' | 'MALFORMED' | 'UNKNOWN_MASTER_KEY'
    throw new DirectoryError(
      reason === 'BAD_MASTER_SIGNATURE' ? 'BAD_MASTER_SIGNATURE'
      : reason === 'DIGEST_MISMATCH' ? 'DIGEST_MISMATCH'
      : reason === 'EXPIRED' ? 'EXPIRED'
      : reason === 'TTL_EXCEEDED' ? 'TTL_EXCEEDED'
      : reason === 'UNKNOWN_MASTER_KEY' ? 'UNKNOWN_MASTER_KEY'
      : 'MALFORMED',
      result.detail,
    )
  }
  return result.document
}
