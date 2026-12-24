import {createHash} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {
  ed25519Verify,
  rotationGraceUntil,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'

/**
 * Peer resolution and trust gating (GF-D05-01, decision D05-8).
 *
 * Implements the D04 verification chains in TypeScript (D04 itself ships
 * them as a spec plus a bootstrap CLI; there is no importable D04 runtime):
 *
 * - Manifest: D04 03-node-manifest.md §5, steps 1–8 and 10, in order.
 *   Step 9 (hash chain) runs when the previous manifest is supplied; when
 *   `previous_manifest_hash` is non-null and no previous manifest is
 *   supplied, the chain cannot be checked and the manifest is rejected as
 *   BROKEN_CHAIN — a chain that cannot be checked is not assumed intact.
 *   Step 10 (local proof) is reported, not a crypto rejection: a valid
 *   local-proof manifest verifies, with `localProof: true`.
 * - Directory document: D04 04-node-directory.md §1 — the record set as a
 *   Master-signed document. Bad Master signature rejects wholesale.
 * - Discovery record: D04 04-node-directory.md §3 — the Master's signed
 *   answer to "which node is authoritative for this principal?".
 *
 * Trust rule (load-bearing, D04 §5 caller rule): a bare manifest proves
 * nothing — an attacker can always issue a self-consistent manifest under
 * its own keys. A peer is trusted only through the chain Master trust root
 * → signed directory record naming the manifest digest → manifest whose
 * signature verifies under the key directory it carries.
 *
 * Signer binding: a directory document or discovery record carries
 * `signer_key_id`, inside its signed digest, naming exactly one pinned
 * Master root; verification runs only under that root. A document signed
 * by root A but claiming root B, or naming an unpinned key id, refuses.
 *
 * The directory document envelope itself is D05's definition (D04 defines
 * the record format and that the set is Master-signed, but no document
 * envelope fields): protocol_version `greenfield-directory-document/1.0`,
 * records, issued_at, expires_at (≤ 24h), digest, signature. D06 may
 * formalise it; the shape is versioned so a change is detectable.
 */

export const NODE_MANIFEST_PROTOCOL_VERSION = 'greenfield-node-manifest/1.0' as const
export const DIRECTORY_DOCUMENT_PROTOCOL_VERSION = 'greenfield-directory-document/1.0' as const
export const DISCOVERY_RECORD_PROTOCOL_VERSION = 'greenfield-discovery-record/1.0' as const

export const DIRECTORY_RECORD_TTL_MS = 24 * 60 * 60 * 1000
export const MANIFEST_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
export const DISCOVERY_RECORD_TTL_MS = 24 * 60 * 60 * 1000

export type NodeCapabilities = {
  protocol_versions: string[]
  domains: string[]
  max_envelope_bytes: number
  relay_supported: boolean
  mailbox: boolean
  live_streaming: boolean
}

export type NodeManifest = {
  protocol_version: typeof NODE_MANIFEST_PROTOCOL_VERSION
  node_id: string
  short_name: string
  key_id: string
  operator: {name: string; contact: string}
  api_base_url: string
  tls_fingerprint: string | null
  key_directory: GreenfieldKeyDirectory
  capabilities: NodeCapabilities
  release_sha: string
  issued_at: string
  expires_at: string
  previous_manifest_hash: string | null
  local_proof: boolean
  digest: string
  signature: string
}

export type DirectoryRecordStatus = 'pending' | 'certified' | 'suspended' | 'revoked' | 'retired'
export type DirectoryTrustLevel = 'unverified' | 'certified'

export type DirectoryRecord = {
  node_id: string
  short_name: string
  manifest_digest: string
  manifest_expires_at: string
  status: DirectoryRecordStatus
  trust_level: DirectoryTrustLevel
  operator: {name: string; contact: string}
  api_base_url: string
  capabilities: NodeCapabilities
  registered_at: string
  certified_at: string | null
  suspended_at: string | null
  suspension_reason: string | null
  revoked_at: string | null
  revocation_reason: string | null
  retired_at: string | null
  record_expires_at: string
}

export type DirectoryDocument = {
  protocol_version: typeof DIRECTORY_DOCUMENT_PROTOCOL_VERSION
  records: DirectoryRecord[]
  issued_at: string
  expires_at: string
  signer_key_id: string
  digest: string
  signature: string
}

export type DiscoveryRecord = {
  protocol_version: typeof DISCOVERY_RECORD_PROTOCOL_VERSION
  signer_key_id: string
  principal_id: string
  home_node_id: string
  authority_epoch: number
  node_api_base_url: string
  node_manifest_digest: string
  capabilities: NodeCapabilities
  issued_at: string
  expires_at: string
  digest: string
  signature: string
}

export type MasterTrustRoot = {
  keyId: string
  publicKeyDerBase64: string
}

export type ResolvedPeer = {
  nodeId: string
  apiBaseUrl: string
  keyDirectory: GreenfieldKeyDirectory
  capabilities: NodeCapabilities
  maxEnvelopeBytes: number
  localProof: boolean
  manifest: NodeManifest
  directoryRecord: DirectoryRecord
}

export type PeerResolutionReason =
  | 'MALFORMED'
  | 'BAD_MASTER_SIGNATURE'
  | 'DIGEST_MISMATCH'
  | 'EXPIRED'
  | 'TTL_EXCEEDED'
  | 'UNKNOWN_MASTER_KEY'
  | 'UNKNOWN_PEER'
  | 'PEER_MANIFEST_MISSING'
  | 'DIRECTORY_RECORD_EXPIRED'
  | 'PEER_NOT_TRUSTED'
  | 'PEER_SUSPENDED'
  | 'PEER_REVOKED'
  | 'PEER_RETIRED'
  | 'MANIFEST_DIGEST_MISMATCH'
  | 'MANIFEST_MISMATCH'
  | 'HOME_NODE_MISMATCH'
  | 'NODE_MISMATCH'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_SUPERSEDED'
  | 'KEY_ROTATED_EXPIRED'
  | 'BAD_SIGNATURE'
  | 'NOT_YET_VALID'
  | 'BROKEN_CHAIN'

export class PeerResolutionError extends Error {
  constructor(
    readonly reason: PeerResolutionReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'PeerResolutionError'
  }
}

const NODE_ID_PATTERN = /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
const RELEASE_SHA_PATTERN = /^[0-9a-f]{40}$/
const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const SHORT_NAME_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/
const RESERVED_SHORT_NAMES = new Set(['modula', 'master', 'greenfield', 'system', 'relay', 'test'])

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Digest of a full manifest (all 15 fields, canonical JSON) — the hash the
 * directory record's manifest_digest names (`sha256:<hex>`) and the hash
 * previous_manifest_hash links. This is the FULL-manifest hash (payload +
 * signature), as D04 §1 requires; the #331 fix corrected the discovery
 * record to this form.
 */
export function manifestDigest(manifest: NodeManifest): string {
  return sha256Hex(canonicalJsonStringify(manifest))
}

function manifestPayload(manifest: NodeManifest): Record<string, unknown> {
  const {digest: _digest, signature: _signature, ...payload} = manifest as unknown as Record<string, unknown>
  return payload
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidApiBaseUrl(url: string, localProof: boolean): boolean {
  try {
    const parsed = new URL(url)
    if (localProof) {
      return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    }
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export type ManifestVerification =
  | {valid: true; manifest: NodeManifest; localProof: boolean}
  | {valid: false; reason: PeerResolutionReason; detail: string}

function reject(reason: PeerResolutionReason, detail: string): ManifestVerification {
  return {valid: false, reason, detail}
}

/**
 * Verify a node manifest (D04 §5 steps 1–8, 9, 10 in order; first failure
 * wins; no "valid with warnings"). The key directory is the one embedded
 * in the manifest — safe only because resolvePeer() first chains it to a
 * Master-signed directory record; callers must not trust a bare manifest.
 */
export function verifyManifest(
  value: unknown,
  opts: {previousManifest?: NodeManifest | null; now?: Date} = {},
): ManifestVerification {
  const now = opts.now ?? new Date()
  if (!isPlainRecord(value)) return reject('MALFORMED', 'Manifest must be an object')
  const manifest = value as unknown as NodeManifest
  // 1. Shape.
  if (manifest.protocol_version !== NODE_MANIFEST_PROTOCOL_VERSION) {
    return reject('MALFORMED', `protocol_version must be ${NODE_MANIFEST_PROTOCOL_VERSION}`)
  }
  if (typeof manifest.node_id !== 'string' || !NODE_ID_PATTERN.test(manifest.node_id)) {
    return reject('MALFORMED', 'node_id must be gf-node:<uuidv7>')
  }
  if (
    typeof manifest.short_name !== 'string' ||
    manifest.short_name.length < 3 ||
    manifest.short_name.length > 30 ||
    !SHORT_NAME_PATTERN.test(manifest.short_name) ||
    RESERVED_SHORT_NAMES.has(manifest.short_name)
  ) {
    return reject('MALFORMED', 'short_name must pass the handle rule (3–30 chars, not reserved)')
  }
  const localProof = manifest.local_proof === true
  if (typeof manifest.local_proof !== 'boolean') return reject('MALFORMED', 'local_proof must be a boolean')
  if (!isValidApiBaseUrl(manifest.api_base_url, localProof)) {
    return reject('MALFORMED', 'api_base_url must be HTTPS unless local_proof (loopback http only)')
  }
  if (localProof) {
    if (manifest.tls_fingerprint !== null) {
      return reject('MALFORMED', 'tls_fingerprint must be null for a local_proof manifest')
    }
  } else if (typeof manifest.tls_fingerprint !== 'string' || !SHA256_HEX_PATTERN.test(manifest.tls_fingerprint)) {
    return reject('MALFORMED', 'tls_fingerprint must be a SHA-256 hex string for a production manifest')
  }
  if (
    manifest.previous_manifest_hash !== null &&
    (typeof manifest.previous_manifest_hash !== 'string' || !SHA256_HEX_PATTERN.test(manifest.previous_manifest_hash))
  ) {
    return reject('MALFORMED', 'previous_manifest_hash must be null or a SHA-256 hex string')
  }
  if (typeof manifest.signature !== 'string' || manifest.signature.length === 0) {
    return reject('MALFORMED', 'signature must be non-empty')
  }
  if (typeof manifest.digest !== 'string' || !SHA256_HEX_PATTERN.test(manifest.digest)) {
    return reject('MALFORMED', 'digest must be a SHA-256 hex string')
  }
  if (typeof manifest.key_id !== 'string' || manifest.key_id.length === 0) {
    return reject('MALFORMED', 'key_id must be non-empty')
  }
  if (
    !isPlainRecord(manifest.operator) ||
    typeof manifest.operator.name !== 'string' ||
    typeof manifest.operator.contact !== 'string'
  ) {
    return reject('MALFORMED', 'operator must be {name, contact} strings')
  }
  if (
    !isPlainRecord(manifest.capabilities) ||
    !Array.isArray(manifest.capabilities.protocol_versions) ||
    !Array.isArray(manifest.capabilities.domains) ||
    typeof manifest.capabilities.max_envelope_bytes !== 'number' ||
    !Number.isInteger(manifest.capabilities.max_envelope_bytes) ||
    manifest.capabilities.max_envelope_bytes < 1
  ) {
    return reject('MALFORMED', 'capabilities must carry protocol_versions, domains and a positive max_envelope_bytes')
  }
  if (typeof manifest.release_sha !== 'string' || !RELEASE_SHA_PATTERN.test(manifest.release_sha)) {
    return reject('MALFORMED', 'release_sha must be 40 hex chars')
  }
  const issuedAt = new Date(manifest.issued_at).getTime()
  const expiresAt = new Date(manifest.expires_at).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) {
    return reject('MALFORMED', 'issued_at/expires_at must be ISO 8601 timestamps')
  }
  if (!isPlainRecord(manifest.key_directory) || typeof manifest.key_directory.nodeId !== 'string') {
    return reject('MALFORMED', 'key_directory must be a GreenfieldKeyDirectory')
  }
  // 2. Node match.
  if (manifest.key_directory.nodeId !== manifest.node_id) {
    return reject('NODE_MISMATCH', 'key_directory.nodeId does not equal node_id')
  }
  // 3. Key resolution.
  const key: GreenfieldKeyDescriptor | null =
    (manifest.key_directory.keys ?? []).find(item => item.keyId === manifest.key_id) ?? null
  if (key === null) return reject('UNKNOWN_KEY', `key_id ${manifest.key_id} is not in the key directory`)
  // 4. Purpose — checked BEFORE the signature.
  if (key.purpose !== 'NODE_IDENTITY') {
    return reject('WRONG_KEY_PURPOSE', `Key ${key.keyId} has purpose ${key.purpose}; only NODE_IDENTITY may sign a manifest`)
  }
  // 5. Key state.
  if (key.state === 'REVOKED') return reject('KEY_REVOKED', `Key ${key.keyId} is REVOKED`)
  if (key.state === 'ROTATED') {
    const rotatedMs = key.rotatedAt ? new Date(key.rotatedAt).getTime() : Number.NaN
    if (Number.isNaN(rotatedMs) || Number.isNaN(issuedAt)) {
      return reject('KEY_ROTATED_EXPIRED', 'ROTATED key without a rotation time cannot establish a grace window')
    }
    if (issuedAt >= rotatedMs) return reject('KEY_SUPERSEDED', 'Manifest was issued after the key rotated')
    if (now.getTime() > rotatedMs + 7 * 24 * 60 * 60 * 1000) {
      return reject('KEY_ROTATED_EXPIRED', 'Manifest was observed past the 7-day rotation grace window')
    }
  }
  // 6. Signature (D04 order: signature before digest).
  const canonical = canonicalJsonStringify(manifestPayload(manifest))
  try {
    const ok = ed25519Verify(key.publicKeyDerBase64, Buffer.from(canonical, 'utf8'), manifest.signature)
    if (!ok) return reject('BAD_SIGNATURE', 'Ed25519 manifest signature does not verify')
  } catch {
    return reject('BAD_SIGNATURE', 'Ed25519 manifest signature verification threw')
  }
  // 7. Digest.
  if (sha256Hex(canonical) !== manifest.digest) {
    return reject('DIGEST_MISMATCH', 'Recomputed manifest digest does not match the recorded digest')
  }
  // 8. Time.
  if (issuedAt > now.getTime()) return reject('NOT_YET_VALID', 'Manifest issued_at is in the future')
  if (expiresAt <= now.getTime()) return reject('EXPIRED', `Manifest expired at ${manifest.expires_at}`)
  if (expiresAt - issuedAt > MANIFEST_MAX_LIFETIME_MS) {
    return reject('TTL_EXCEEDED', 'Manifest lifetime exceeds the 7-day maximum')
  }
  // 9. Hash chain.
  if (manifest.previous_manifest_hash !== null) {
    if (!opts.previousManifest) {
      return reject('BROKEN_CHAIN', 'previous_manifest_hash is set but no previous manifest was supplied to check it against')
    }
    if (manifestDigest(opts.previousManifest) !== manifest.previous_manifest_hash) {
      return reject('BROKEN_CHAIN', 'previous_manifest_hash does not match the supplied previous manifest')
    }
  }
  // 10. Local proof — reported, not a rejection.
  return {valid: true, manifest, localProof}
}

function documentPayload(doc: DirectoryDocument): Record<string, unknown> {
  const {digest: _digest, signature: _signature, ...payload} = doc as unknown as Record<string, unknown>
  return payload
}

/**
 * Resolve the ONE pinned Master root a signed payload binds itself to via
 * its signer_key_id. The key id is part of the signed payload (it is inside
 * the digest), so a signer cannot rebind a document to another root after
 * signing. An id that names no pinned root — or, defensively, more than
 * one — refuses as UNKNOWN_MASTER_KEY; verification then runs ONLY under
 * the named root, never under "any pinned root".
 */
function boundMasterRoot(
  signerKeyId: unknown,
  trustRoots: MasterTrustRoot[],
): {root: MasterTrustRoot} | {reason: PeerResolutionReason; detail: string} {
  if (trustRoots.length === 0) {
    return {reason: 'UNKNOWN_MASTER_KEY', detail: 'No Master trust roots were supplied'}
  }
  if (typeof signerKeyId !== 'string' || signerKeyId.length === 0) {
    return {
      reason: 'UNKNOWN_MASTER_KEY',
      detail: 'signer_key_id is missing or empty; the signer must name exactly one pinned Master root',
    }
  }
  const matching = trustRoots.filter(root => root.keyId === signerKeyId)
  if (matching.length !== 1) {
    return {
      reason: 'UNKNOWN_MASTER_KEY',
      detail:
        matching.length === 0
          ? 'signer_key_id ' + signerKeyId + ' does not name a pinned Master trust root'
          : 'signer_key_id ' + signerKeyId + ' names more than one pinned Master trust root',
    }
  }
  return {root: matching[0]!}
}

export type DirectoryDocumentVerification =
  | {valid: true; document: DirectoryDocument}
  | {valid: false; reason: PeerResolutionReason; detail: string}

/**
 * Verify a Master-signed directory document. A bad Master signature
 * rejects the whole document — never partially trusted.
 */
export function verifyDirectoryDocument(
  value: unknown,
  trustRoots: MasterTrustRoot[],
  now: Date = new Date(),
): DirectoryDocumentVerification {
  if (!isPlainRecord(value)) return {valid: false, reason: 'MALFORMED', detail: 'Directory document must be an object'}
  const doc = value as unknown as DirectoryDocument
  if (doc.protocol_version !== DIRECTORY_DOCUMENT_PROTOCOL_VERSION) {
    return {valid: false, reason: 'MALFORMED', detail: `protocol_version must be ${DIRECTORY_DOCUMENT_PROTOCOL_VERSION}`}
  }
  if (!Array.isArray(doc.records)) {
    return {valid: false, reason: 'MALFORMED', detail: 'records must be an array'}
  }
  const issuedAt = new Date(doc.issued_at).getTime()
  const expiresAt = new Date(doc.expires_at).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) {
    return {valid: false, reason: 'MALFORMED', detail: 'issued_at/expires_at must be ISO 8601 timestamps'}
  }
  if (typeof doc.signature !== 'string' || !SIGNATURE_PATTERN.test(doc.signature)) {
    return {valid: false, reason: 'MALFORMED', detail: 'signature must be a base64 Ed25519 signature'}
  }
  if (typeof doc.digest !== 'string' || !SHA256_HEX_PATTERN.test(doc.digest)) {
    return {valid: false, reason: 'MALFORMED', detail: 'digest must be a SHA-256 hex string'}
  }
  const canonical = canonicalJsonStringify(documentPayload(doc))
  if (sha256Hex(canonical) !== doc.digest) {
    return {valid: false, reason: 'DIGEST_MISMATCH', detail: 'Recomputed directory digest does not match the recorded digest'}
  }
  const bound = boundMasterRoot(doc.signer_key_id, trustRoots)
  if ('reason' in bound) return {valid: false, reason: bound.reason, detail: bound.detail}
  let verified = false
  try {
    verified = ed25519Verify(bound.root.publicKeyDerBase64, Buffer.from(canonical, 'utf8'), doc.signature)
  } catch {
    verified = false
  }
  if (!verified) {
    return {
      valid: false,
      reason: 'BAD_MASTER_SIGNATURE',
      detail: 'Directory signature does not verify under the pinned Master root named by signer_key_id (' + bound.root.keyId + ')',
    }
  }
  if (issuedAt > now.getTime()) {
    return {valid: false, reason: 'NOT_YET_VALID', detail: 'Directory document issued_at is in the future'}
  }
  if (expiresAt <= now.getTime()) {
    return {valid: false, reason: 'EXPIRED', detail: `Directory document expired at ${doc.expires_at}`}
  }
  if (expiresAt - issuedAt > DIRECTORY_RECORD_TTL_MS) {
    return {valid: false, reason: 'TTL_EXCEEDED', detail: 'Directory document lifetime exceeds the 24h maximum'}
  }
  return {valid: true, document: doc}
}

function discoveryPayload(record: DiscoveryRecord): Record<string, unknown> {
  const {digest: _digest, signature: _signature, ...payload} = record as unknown as Record<string, unknown>
  return payload
}

export type DiscoveryRecordVerification =
  | {valid: true; record: DiscoveryRecord}
  | {valid: false; reason: PeerResolutionReason; detail: string}

/**
 * Verify a discovery record (D04 §3): version → shape → digest → Master
 * signature → expiry → home-node and manifest-digest agreement with the
 * directory record (when one is supplied).
 */
export function verifyDiscoveryRecord(
  value: unknown,
  trustRoots: MasterTrustRoot[],
  directoryRecord: DirectoryRecord | null,
  now: Date = new Date(),
): DiscoveryRecordVerification {
  if (!isPlainRecord(value)) return {valid: false, reason: 'MALFORMED', detail: 'Discovery record must be an object'}
  const record = value as unknown as DiscoveryRecord
  if (record.protocol_version !== DISCOVERY_RECORD_PROTOCOL_VERSION) {
    return {valid: false, reason: 'MALFORMED', detail: `protocol_version must be ${DISCOVERY_RECORD_PROTOCOL_VERSION}`}
  }
  if (typeof record.principal_id !== 'string' || !record.principal_id.startsWith('gf-principal:')) {
    return {valid: false, reason: 'MALFORMED', detail: 'principal_id must be gf-principal:<uuidv7>'}
  }
  if (typeof record.home_node_id !== 'string' || !NODE_ID_PATTERN.test(record.home_node_id)) {
    return {valid: false, reason: 'MALFORMED', detail: 'home_node_id must be gf-node:<uuidv7>'}
  }
  if (!Number.isInteger(record.authority_epoch) || record.authority_epoch < 1) {
    return {valid: false, reason: 'MALFORMED', detail: 'authority_epoch must be an integer >= 1'}
  }
  const issuedAt = new Date(record.issued_at).getTime()
  const expiresAt = new Date(record.expires_at).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) {
    return {valid: false, reason: 'MALFORMED', detail: 'issued_at/expires_at must be ISO 8601 timestamps'}
  }
  if (typeof record.signature !== 'string' || !SIGNATURE_PATTERN.test(record.signature)) {
    return {valid: false, reason: 'MALFORMED', detail: 'signature must be a base64 Ed25519 signature'}
  }
  if (typeof record.digest !== 'string' || !SHA256_HEX_PATTERN.test(record.digest)) {
    return {valid: false, reason: 'MALFORMED', detail: 'digest must be a SHA-256 hex string'}
  }
  const canonical = canonicalJsonStringify(discoveryPayload(record))
  if (sha256Hex(canonical) !== record.digest) {
    return {valid: false, reason: 'DIGEST_MISMATCH', detail: 'Recomputed discovery digest does not match the recorded digest'}
  }
  const bound = boundMasterRoot(record.signer_key_id, trustRoots)
  if ('reason' in bound) return {valid: false, reason: bound.reason, detail: bound.detail}
  let verified = false
  try {
    verified = ed25519Verify(bound.root.publicKeyDerBase64, Buffer.from(canonical, 'utf8'), record.signature)
  } catch {
    verified = false
  }
  if (!verified) {
    return {
      valid: false,
      reason: 'BAD_MASTER_SIGNATURE',
      detail: 'Discovery signature does not verify under the pinned Master root named by signer_key_id (' + bound.root.keyId + ')',
    }
  }
  if (issuedAt > now.getTime()) {
    return {valid: false, reason: 'NOT_YET_VALID', detail: 'Discovery record issued_at is in the future'}
  }
  if (expiresAt <= now.getTime()) {
    return {valid: false, reason: 'EXPIRED', detail: `Discovery record expired at ${record.expires_at}`}
  }
  if (expiresAt - issuedAt > DISCOVERY_RECORD_TTL_MS) {
    return {valid: false, reason: 'TTL_EXCEEDED', detail: 'Discovery record lifetime exceeds the 24h maximum'}
  }
  if (directoryRecord !== null) {
    if (record.home_node_id !== directoryRecord.node_id) {
      return {valid: false, reason: 'HOME_NODE_MISMATCH', detail: 'Discovery home_node_id does not match the directory record'}
    }
    if (record.node_manifest_digest !== directoryRecord.manifest_digest) {
      return {
        valid: false,
        reason: 'MANIFEST_DIGEST_MISMATCH',
        detail: 'Discovery node_manifest_digest does not match the directory record',
      }
    }
  }
  return {valid: true, record}
}

/**
 * Resolve a peer for delivery: Master-signed directory document → record
 * trust gate → manifest digest agreement → manifest verification.
 * Throws PeerResolutionError (fail-closed) on any failure. A certified
 * directory record with trust_level `certified` is the only gate that
 * opens writes; `pending`/`unverified` peers are refused, as are
 * suspended, revoked and retired peers, and records past their 24h expiry.
 */
export function resolvePeer(
  peerNodeId: string,
  directoryDocument: unknown,
  manifestsByNodeId: Map<string, NodeManifest> | Record<string, NodeManifest>,
  trustRoots: MasterTrustRoot[],
  opts: {previousManifests?: Map<string, NodeManifest> | Record<string, NodeManifest>; now?: Date} = {},
): ResolvedPeer {
  const now = opts.now ?? new Date()
  const docVerification = verifyDirectoryDocument(directoryDocument, trustRoots, now)
  if (!docVerification.valid) {
    throw new PeerResolutionError(docVerification.reason, docVerification.detail)
  }
  const document = docVerification.document
  const record = document.records.find(item => item.node_id === peerNodeId)
  if (!record) {
    throw new PeerResolutionError('UNKNOWN_PEER', `No directory record for node ${peerNodeId}`)
  }
  if (new Date(record.record_expires_at).getTime() <= now.getTime()) {
    throw new PeerResolutionError(
      'DIRECTORY_RECORD_EXPIRED',
      `Directory record for node ${peerNodeId} expired at ${record.record_expires_at}; re-fetch before writing`,
    )
  }
  if (record.status === 'suspended') {
    throw new PeerResolutionError('PEER_SUSPENDED', `Node ${peerNodeId} is suspended (${record.suspension_reason ?? 'no reason given'})`)
  }
  if (record.status === 'revoked') {
    throw new PeerResolutionError('PEER_REVOKED', `Node ${peerNodeId} is revoked (${record.revocation_reason ?? 'no reason given'})`)
  }
  if (record.status === 'retired') {
    throw new PeerResolutionError('PEER_RETIRED', `Node ${peerNodeId} is retired`)
  }
  if (record.status !== 'certified' || record.trust_level !== 'certified') {
    throw new PeerResolutionError(
      'PEER_NOT_TRUSTED',
      `Node ${peerNodeId} is ${record.status}/${record.trust_level}; only certified peers accept delivery`,
    )
  }
  const manifest =
    manifestsByNodeId instanceof Map ? manifestsByNodeId.get(peerNodeId) : manifestsByNodeId[peerNodeId]
  if (!manifest) {
    // Distinct from UNKNOWN_PEER on purpose: the signed record names a
    // certified peer, so a missing manifest is the supplied snapshot's
    // incompleteness, not a standing refusal about the peer.
    throw new PeerResolutionError('PEER_MANIFEST_MISSING', `No manifest supplied for node ${peerNodeId}`)
  }
  if (record.manifest_digest !== `sha256:${manifestDigest(manifest)}`) {
    throw new PeerResolutionError(
      'MANIFEST_DIGEST_MISMATCH',
      'Directory record manifest_digest does not match the supplied manifest',
    )
  }
  if (record.api_base_url !== manifest.api_base_url) {
    throw new PeerResolutionError('MANIFEST_MISMATCH', 'Directory record api_base_url does not match the manifest')
  }
  const previous =
    opts.previousManifests instanceof Map
      ? opts.previousManifests.get(peerNodeId)
      : opts.previousManifests?.[peerNodeId]
  const manifestVerification = verifyManifest(manifest, {previousManifest: previous ?? null, now})
  if (!manifestVerification.valid) {
    throw new PeerResolutionError(manifestVerification.reason, manifestVerification.detail)
  }
  return {
    nodeId: peerNodeId,
    apiBaseUrl: manifest.api_base_url,
    keyDirectory: manifest.key_directory,
    capabilities: manifest.capabilities,
    maxEnvelopeBytes: manifest.capabilities.max_envelope_bytes,
    localProof: manifestVerification.localProof,
    manifest,
    directoryRecord: record,
  }
}
