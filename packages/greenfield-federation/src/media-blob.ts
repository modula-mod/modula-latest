import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {
  canonicalSignableBytes,
  ed25519Sign,
  ed25519Verify,
  rotationGraceUntil,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'

/**
 * Encrypted media blobs (GF-D08-01, first slice).
 *
 * What existed before this: D01-D07 have exactly one asymmetric primitive,
 * Ed25519 signatures (packages/greenfield-identity/src/crypto.ts), plus the
 * historical canonical JSON and SHA-256 digests. Ed25519 cannot encrypt or
 * agree a key, and converting a node identity key to a curve25519
 * agreement key would reuse one long-term key for two purposes - exactly
 * what the D02 key-separation table forbids. So this slice keeps the
 * existing protocol crypto for what it does (the source node's
 * NODE_IDENTITY Ed25519 key signs the blob header, canonical JSON, SHA-256)
 * and adds ONE new, purpose-separated key type for confidentiality: a
 * recipient node X25519 encryption key. That key is NOT in the D02/D06
 * directory yet. Callers must supply a descriptor they have already pinned
 * and verified out of band / through the directory once it carries
 * encryption keys; this module never fetches, trusts or invents a key.
 * Publishing and rotating node encryption keys in the signed directory is
 * required before any runtime use, and is deliberately not faked here.
 *
 * Construction (all Node built-in crypto, nothing hand-rolled):
 * - a fresh random 256-bit data key per blob, never reused, never stored;
 * - AES-256-GCM for the content, random 96-bit nonce, 128-bit tag;
 * - a fresh ephemeral X25519 key pair per blob, ECDH with the recipient
 *   node's encryption key, HKDF-SHA256 (salt = blob id, info binds version,
 *   source, recipient, recipient key id and transfer context) to a
 *   key-encryption key that wraps the data key with AES-256-GCM;
 * - associated data for both GCM operations is the canonical JSON of the
 *   core header, so ciphertext cannot be moved to another blob, principal,
 *   node pair, key or transfer without failing authentication;
 * - the full header (including the wrapped key, nonces and the SHA-256 of
 *   the ciphertext) is signed by the source node identity key.
 *
 * The header carries no plaintext digest, file name, content type or size
 * of the plaintext: a plaintext hash would be a confirmation oracle for
 * anyone holding the sealed blob, and descriptive metadata belongs in the
 * (separately encrypted) transfer manifest, not on every blob. The
 * ciphertext length is unavoidably visible.
 *
 * Master/relay posture: a sealed blob is safe to store or relay by a party
 * that holds neither the recipient private key nor the data key - but that
 * is a property of this format, not permission for Master to hold private
 * Child data or proxy normal traffic. Normal media stays on the home Child;
 * this format exists for consented handoff (D09) and explicit cross-node
 * sharing, addressed node to node.
 *
 * Limits, stated plainly: in-memory only, capped at
 * MEDIA_BLOB_MAX_PLAINTEXT_BYTES. Resumable chunked transfer of large media
 * (doc 05 step 5) is not built; a chunk is expected to be one sealed blob
 * bound to the same transfer context, and media-chunk-manifest.ts now
 * binds a set of such chunks - order, total count, completeness and the
 * one transfer context - into a single transfer manifest; resumable
 * transfer itself is still not built.
 * No routes, tables, storage or peers. Forward secrecy is per blob against
 * the source, not against later compromise of the recipient's long-term
 * encryption key - rotating that key bounds the window, which is why
 * expiry is short and enforced.
 */

export const MEDIA_BLOB_VERSION = 'gf-media-1.0' as const
export const MEDIA_BLOB_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
export const MEDIA_BLOB_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MEDIA_BLOB_MAX_PLAINTEXT_BYTES = 32 * 1024 * 1024
/** How far an issued_at may sit in the future before it is rejected. */
export const MEDIA_BLOB_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000

/**
 * A recipient node's encryption key, purpose-separated from every D02
 * signing purpose. `state` mirrors the D02 lifecycle words so the directory
 * can adopt this descriptor without a translation layer.
 */
export type NodeEncryptionKeyDescriptor = {
  nodeId: string
  keyId: string
  purpose: 'NODE_ENCRYPTION'
  algorithm: 'X25519'
  /** Public key, SPKI DER, base64. */
  publicKeyDerBase64: string
  validFrom: string
  validUntil: string | null
  state: 'ACTIVE' | 'ROTATED' | 'REVOKED'
}

/** The signed header. Field names are wire names, like the D01 envelope. */
export type SealedMediaBlobHeader = {
  version: typeof MEDIA_BLOB_VERSION
  blob_id: string
  /** Transfer / sharing context this blob is bound to (e.g. a migration id). */
  context_id: string
  principal_id: string
  source_node_id: string
  recipient_node_id: string
  recipient_key_id: string
  sender_key_id: string
  /** Ephemeral X25519 public key, SPKI DER, base64. Fresh per blob. */
  ephemeral_public_key: string
  wrapped_key_nonce: string
  /** AES-256-GCM(wrap key, data key) with the 16-byte tag appended, base64. */
  wrapped_key: string
  content_nonce: string
  ciphertext_sha256: string
  ciphertext_bytes: number
  issued_at: string
  expires_at: string
  /** Base64 Ed25519 signature over the canonical JSON of this header without `signature`. */
  signature: string
}

export type SealedMediaBlob = {
  header: SealedMediaBlobHeader
  /** AES-256-GCM ciphertext with the 16-byte tag appended. */
  ciphertext: Buffer
}

export type MediaBlobRejectionReason =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'NODE_MISMATCH'
  | 'CONTEXT_MISMATCH'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_NOT_USABLE'
  | 'BAD_SIGNATURE'
  | 'CIPHERTEXT_MISMATCH'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'DECRYPTION_FAILED'
  | 'REPLAY'
  | 'BLOB_CONFLICT'
  | 'TOO_LARGE'

export class MediaBlobError extends Error {
  constructor(
    readonly reason: MediaBlobRejectionReason,
    message: string,
  ) {
    super(message)
    this.name = 'MediaBlobError'
  }
}

export type OpenMediaBlobResult =
  | {valid: true; plaintext: Buffer; header: SealedMediaBlobHeader}
  | {valid: false; reason: MediaBlobRejectionReason; detail: string}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const GCM_TAG_BYTES = 16
const GCM_NONCE_BYTES = 12
const DATA_KEY_BYTES = 32

const HEADER_FIELDS = [
  'version',
  'blob_id',
  'context_id',
  'principal_id',
  'source_node_id',
  'recipient_node_id',
  'recipient_key_id',
  'sender_key_id',
  'ephemeral_public_key',
  'wrapped_key_nonce',
  'wrapped_key',
  'content_nonce',
  'ciphertext_sha256',
  'ciphertext_bytes',
  'issued_at',
  'expires_at',
  'signature',
] as const

type CoreHeader = Pick<
  SealedMediaBlobHeader,
  | 'version'
  | 'blob_id'
  | 'context_id'
  | 'principal_id'
  | 'source_node_id'
  | 'recipient_node_id'
  | 'recipient_key_id'
  | 'sender_key_id'
  | 'issued_at'
  | 'expires_at'
>

function coreOf(header: CoreHeader): CoreHeader {
  return {
    version: header.version,
    blob_id: header.blob_id,
    context_id: header.context_id,
    principal_id: header.principal_id,
    source_node_id: header.source_node_id,
    recipient_node_id: header.recipient_node_id,
    recipient_key_id: header.recipient_key_id,
    sender_key_id: header.sender_key_id,
    issued_at: header.issued_at,
    expires_at: header.expires_at,
  }
}

function associatedData(core: CoreHeader, use: 'content' | 'wrapped-key'): Buffer {
  // Canonical JSON, not a separator join: ids carry no charset constraint,
  // so no crafted id can make two different headers share associated data.
  return Buffer.from(canonicalJsonStringify({core: coreOf(core), use}), 'utf8')
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function gcmEncrypt(key: Buffer, nonce: Buffer, aad: Buffer, plaintext: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonce, {authTagLength: GCM_TAG_BYTES})
  cipher.setAAD(aad)
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}

function gcmDecrypt(key: Buffer, nonce: Buffer, aad: Buffer, sealed: Buffer): Buffer {
  if (sealed.length < GCM_TAG_BYTES) throw new MediaBlobError('DECRYPTION_FAILED', 'sealed bytes shorter than the GCM tag')
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, {authTagLength: GCM_TAG_BYTES})
  decipher.setAAD(aad)
  decipher.setAuthTag(sealed.subarray(sealed.length - GCM_TAG_BYTES))
  return Buffer.concat([
    decipher.update(sealed.subarray(0, sealed.length - GCM_TAG_BYTES)),
    decipher.final(),
  ])
}

function deriveWrapKey(sharedSecret: Buffer, core: CoreHeader): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(core.blob_id, 'utf8'),
      Buffer.from(
        canonicalJsonStringify({
          version: MEDIA_BLOB_VERSION,
          use: 'wrapped-data-key',
          source_node_id: core.source_node_id,
          recipient_node_id: core.recipient_node_id,
          recipient_key_id: core.recipient_key_id,
          context_id: core.context_id,
        }),
        'utf8',
      ),
      DATA_KEY_BYTES,
    ),
  )
}

function parseX25519PublicKey(derBase64: string): KeyObject | null {
  try {
    const key = createPublicKey({
      key: Buffer.from(derBase64, 'base64'),
      format: 'der',
      type: 'spki',
    })
    return key.asymmetricKeyType === 'x25519' ? key : null
  } catch {
    return null
  }
}

function usableAt(
  validFrom: string,
  validUntil: string | null,
  atMs: number,
): boolean {
  // Negated comparisons, so an unparseable date fails closed too.
  if (!(new Date(validFrom).getTime() <= atMs)) return false
  if (validUntil !== null && !(atMs <= new Date(validUntil).getTime())) return false
  return true
}

export type SealMediaBlobInput = {
  plaintext: Uint8Array
  /** Unique per blob. Reusing an id for different bytes is a conflict at the receiver. */
  blobId: string
  contextId: string
  principalId: string
  sourceNodeId: string
  /** Pinned, already-verified recipient encryption key. Never fetched here. */
  recipientKey: NodeEncryptionKeyDescriptor
  now?: Date
  expiresAt?: string
}

/**
 * Seal one blob for one recipient node. Throws MediaBlobError on any policy
 * or shape failure; it never returns a partially sealed blob. The sender
 * key must be the source node's ACTIVE NODE_IDENTITY key inside its
 * validity window - a delegation, release or settlement key can never
 * sign a blob header (D02 separation).
 * Sealing to a ROTATED or REVOKED recipient key is refused: rotation grace
 * exists so old blobs can still be opened, not so new ones keep arriving.
 */
export function sealMediaBlob(
  input: SealMediaBlobInput,
  senderPrivateKey: KeyObject,
  senderKey: GreenfieldKeyDescriptor,
): SealedMediaBlob {
  const now = input.now ?? new Date()
  if (senderKey.purpose !== 'NODE_IDENTITY' || senderKey.state !== 'ACTIVE') {
    throw new MediaBlobError(
      'WRONG_KEY_PURPOSE',
      `Key ${senderKey.keyId} (purpose ${senderKey.purpose}, state ${senderKey.state}) may not sign media blobs; only an ACTIVE NODE_IDENTITY key may`,
    )
  }
  if (!usableAt(senderKey.validFrom, senderKey.validUntil, now.getTime())) {
    throw new MediaBlobError('KEY_NOT_USABLE', `Sender identity key ${senderKey.keyId} is outside its validity window`)
  }
  const recipient = input.recipientKey
  if (recipient.purpose !== 'NODE_ENCRYPTION' || recipient.algorithm !== 'X25519') {
    throw new MediaBlobError('WRONG_KEY_PURPOSE', 'Recipient key is not an X25519 NODE_ENCRYPTION key')
  }
  if (recipient.state !== 'ACTIVE') {
    throw new MediaBlobError(
      recipient.state === 'REVOKED' ? 'KEY_REVOKED' : 'KEY_NOT_USABLE',
      `Recipient encryption key ${recipient.keyId} is ${recipient.state}; new blobs go only to an ACTIVE key`,
    )
  }
  if (!usableAt(recipient.validFrom, recipient.validUntil, now.getTime())) {
    throw new MediaBlobError('KEY_NOT_USABLE', `Recipient encryption key ${recipient.keyId} is outside its validity window`)
  }
  for (const [name, value] of [
    ['blob_id', input.blobId],
    ['context_id', input.contextId],
    ['principal_id', input.principalId],
    ['source_node_id', input.sourceNodeId],
    ['recipient_node_id', recipient.nodeId],
    ['sender_key_id', senderKey.keyId],
    ['recipient_key_id', recipient.keyId],
  ] as const) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new MediaBlobError('MALFORMED', `${name} must be a non-empty string`)
    }
  }
  if (input.sourceNodeId === recipient.nodeId) {
    throw new MediaBlobError('MALFORMED', 'A node does not seal media blobs to itself')
  }
  if (input.plaintext.length > MEDIA_BLOB_MAX_PLAINTEXT_BYTES) {
    throw new MediaBlobError(
      'TOO_LARGE',
      `Plaintext is ${input.plaintext.length} bytes; this in-memory slice caps a blob at ${MEDIA_BLOB_MAX_PLAINTEXT_BYTES} and chunked transfer is not built`,
    )
  }
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + MEDIA_BLOB_DEFAULT_TTL_MS).toISOString()
  const expiresMs = new Date(expiresAt).getTime()
  if (!(expiresMs > now.getTime()) || expiresMs - now.getTime() > MEDIA_BLOB_MAX_TTL_MS) {
    throw new MediaBlobError('MALFORMED', 'expires_at must be in the future and at most 7 days out')
  }
  const recipientPublicKey = parseX25519PublicKey(recipient.publicKeyDerBase64)
  if (recipientPublicKey === null) {
    throw new MediaBlobError('MALFORMED', 'Recipient encryption key is not a valid X25519 SPKI key')
  }

  const core: CoreHeader = {
    version: MEDIA_BLOB_VERSION,
    blob_id: input.blobId,
    context_id: input.contextId,
    principal_id: input.principalId,
    source_node_id: input.sourceNodeId,
    recipient_node_id: recipient.nodeId,
    recipient_key_id: recipient.keyId,
    sender_key_id: senderKey.keyId,
    issued_at: now.toISOString(),
    expires_at: expiresAt,
  }
  const dataKey = randomBytes(DATA_KEY_BYTES)
  const ephemeral = generateKeyPairSync('x25519')
  try {
    const sharedSecret = diffieHellman({privateKey: ephemeral.privateKey, publicKey: recipientPublicKey})
    const wrapKey = deriveWrapKey(sharedSecret, core)
    const contentNonce = randomBytes(GCM_NONCE_BYTES)
    const wrappedKeyNonce = randomBytes(GCM_NONCE_BYTES)
    const ciphertext = gcmEncrypt(dataKey, contentNonce, associatedData(core, 'content'), input.plaintext)
    const unsigned = {
      ...core,
      ephemeral_public_key: ephemeral.publicKey.export({format: 'der', type: 'spki'}).toString('base64'),
      wrapped_key_nonce: wrappedKeyNonce.toString('base64'),
      wrapped_key: gcmEncrypt(wrapKey, wrappedKeyNonce, associatedData(core, 'wrapped-key'), dataKey).toString('base64'),
      content_nonce: contentNonce.toString('base64'),
      ciphertext_sha256: sha256Hex(ciphertext),
      ciphertext_bytes: ciphertext.length,
    }
    return {
      header: {...unsigned, signature: ed25519Sign(senderPrivateKey, canonicalSignableBytes(unsigned))},
      ciphertext,
    }
  } finally {
    dataKey.fill(0)
  }
}

function reject(reason: MediaBlobRejectionReason, detail: string): OpenMediaBlobResult {
  return {valid: false, reason, detail}
}

function parseHeader(value: unknown): SealedMediaBlobHeader | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== HEADER_FIELDS.length) return null
  for (const field of HEADER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) return null
  }
  const strings = [
    'version', 'blob_id', 'context_id', 'principal_id', 'source_node_id',
    'recipient_node_id', 'recipient_key_id', 'sender_key_id',
    'ephemeral_public_key', 'wrapped_key_nonce', 'wrapped_key',
    'content_nonce', 'issued_at', 'expires_at',
  ] as const
  for (const field of strings) {
    if (typeof record[field] !== 'string' || (record[field] as string).length === 0) return null
  }
  if (typeof record.ciphertext_sha256 !== 'string' || !DIGEST_PATTERN.test(record.ciphertext_sha256)) return null
  if (typeof record.signature !== 'string' || !BASE64_PATTERN.test(record.signature)) return null
  if (
    typeof record.ciphertext_bytes !== 'number' ||
    !Number.isSafeInteger(record.ciphertext_bytes) ||
    record.ciphertext_bytes < GCM_TAG_BYTES
  ) return null
  if (Number.isNaN(Date.parse(record.issued_at as string))) return null
  if (Number.isNaN(Date.parse(record.expires_at as string))) return null
  for (const field of ['ephemeral_public_key', 'wrapped_key_nonce', 'wrapped_key', 'content_nonce'] as const) {
    if (!BASE64_PATTERN.test(record[field] as string)) return null
  }
  if (Buffer.from(record.content_nonce as string, 'base64').length !== GCM_NONCE_BYTES) return null
  if (Buffer.from(record.wrapped_key_nonce as string, 'base64').length !== GCM_NONCE_BYTES) return null
  if (Buffer.from(record.wrapped_key as string, 'base64').length !== DATA_KEY_BYTES + GCM_TAG_BYTES) return null
  return record as unknown as SealedMediaBlobHeader
}

export type OpenMediaBlobInput = {
  header: unknown
  ciphertext: Uint8Array
  /** The source node's D02 key directory, already trust-checked (D06). */
  senderDirectory: GreenfieldKeyDirectory
  /** This node's encryption key descriptor; the header must name exactly it. */
  recipientKey: NodeEncryptionKeyDescriptor
  recipientPrivateKey: KeyObject
  /** When set, a blob sealed for another transfer/sharing context is refused. */
  expectedContextId?: string
  observedAt?: Date
}

/**
 * Verify and open one sealed blob. Fail-closed and never throws on hostile
 * input: shape, version, addressing, sender key policy, signature, expiry,
 * ciphertext digest, then decryption - in that order, so nothing is
 * decrypted for an unauthenticated or expired header. A REVOKED recipient
 * key opens nothing; a ROTATED one may open blobs issued inside its
 * validity window (that is what rotation grace is for).
 */
export function openMediaBlob(input: OpenMediaBlobInput): OpenMediaBlobResult {
  const observedAt = input.observedAt ?? new Date()
  // An invalid Date resolves to NaN, and every skew/expiry comparison
  // against NaN is false - refuse the caller clock before anything else,
  // so a blob a valid clock would refuse can never slip through on it.
  // Runtime callers are not bound by the Date type, so refuse non-Dates
  // rather than throw on them, and read the underlying time once through
  // Date.prototype: an overridden getTime must not move the clock between
  // this guard and the comparisons below.
  let observedMs: number
  try {
    observedMs = Date.prototype.getTime.call(observedAt)
  } catch {
    return reject('MALFORMED', 'Caller observedAt clock must be a valid date')
  }
  if (!Number.isFinite(observedMs)) {
    return reject('MALFORMED', 'Caller observedAt clock must be a valid date')
  }
  const header = parseHeader(input.header)
  if (header === null) return reject('MALFORMED', 'Header must have exactly the gf-media-1.0 fields with valid types')
  if (header.version !== MEDIA_BLOB_VERSION) {
    return reject('UNSUPPORTED_VERSION', `version ${header.version} is not supported; this implementation speaks ${MEDIA_BLOB_VERSION}`)
  }
  if (header.ciphertext_bytes > MEDIA_BLOB_MAX_PLAINTEXT_BYTES + GCM_TAG_BYTES) {
    return reject('TOO_LARGE', 'Declared ciphertext exceeds the blob cap')
  }
  if (input.expectedContextId !== undefined && header.context_id !== input.expectedContextId) {
    return reject('CONTEXT_MISMATCH', 'Blob was sealed for a different transfer or sharing context')
  }
  if (input.senderDirectory.nodeId !== header.source_node_id) {
    return reject('NODE_MISMATCH', 'Sender directory is for a different node than the blob source')
  }
  const recipient = input.recipientKey
  if (header.recipient_node_id !== recipient.nodeId || header.recipient_key_id !== recipient.keyId) {
    return reject('NODE_MISMATCH', 'Blob is addressed to a different node or encryption key')
  }
  if (recipient.purpose !== 'NODE_ENCRYPTION' || recipient.algorithm !== 'X25519') {
    return reject('WRONG_KEY_PURPOSE', 'Recipient key is not an X25519 NODE_ENCRYPTION key')
  }
  if (recipient.state === 'REVOKED') return reject('KEY_REVOKED', 'The recipient encryption key is revoked')
  if (recipient.state === 'ROTATED' && recipient.validUntil === null) {
    // Rotation without a validity end would let the old key open blobs
    // issued at any time; the directory must record the end, and until it
    // does this fails closed.
    return reject('KEY_NOT_USABLE', 'A rotated recipient encryption key must carry a validity end')
  }
  if (!usableAt(recipient.validFrom, recipient.validUntil, new Date(header.issued_at).getTime())) {
    return reject('KEY_NOT_USABLE', 'Blob was issued outside the recipient key validity window')
  }
  const senderKey = input.senderDirectory.keys.find(key => key.keyId === header.sender_key_id)
  if (!senderKey) return reject('UNKNOWN_KEY', `Sender key ${header.sender_key_id} is not in the source directory`)
  if (senderKey.purpose !== 'NODE_IDENTITY') {
    return reject('WRONG_KEY_PURPOSE', `Sender key purpose is ${senderKey.purpose}; only NODE_IDENTITY may sign media blobs`)
  }
  if (senderKey.state === 'REVOKED') return reject('KEY_REVOKED', 'The source node identity key is revoked')
  if (senderKey.state === 'ROTATED') {
    const graceUntil = rotationGraceUntil(senderKey)
    if (graceUntil === null || !(new Date(graceUntil).getTime() > observedMs)) {
      return reject('KEY_NOT_USABLE', 'The source node identity key rotated past the grace window')
    }
  }
  if (!usableAt(senderKey.validFrom, senderKey.validUntil, new Date(header.issued_at).getTime())) {
    return reject('KEY_NOT_USABLE', 'Blob was issued outside the sender key validity window')
  }
  const {signature, ...unsigned} = header
  if (!ed25519Verify(senderKey.publicKeyDerBase64, canonicalSignableBytes(unsigned), signature)) {
    return reject('BAD_SIGNATURE', 'Ed25519 header signature does not verify under the source node identity key')
  }
  const issuedMs = new Date(header.issued_at).getTime()
  const expiresMs = new Date(header.expires_at).getTime()
  if (issuedMs - observedMs > MEDIA_BLOB_MAX_CLOCK_SKEW_MS) {
    return reject('NOT_YET_VALID', 'Blob issued_at is too far in the future')
  }
  if (!(expiresMs > issuedMs) || expiresMs - issuedMs > MEDIA_BLOB_MAX_TTL_MS) {
    return reject('MALFORMED', 'Blob lifetime must be positive and at most 7 days')
  }
  if (expiresMs <= observedMs) return reject('EXPIRED', `Blob expired at ${header.expires_at}`)
  // Length before copying: the declared size is already capped above, so
  // a hostile oversized buffer is refused without being duplicated.
  if (input.ciphertext.length !== header.ciphertext_bytes) {
    return reject('CIPHERTEXT_MISMATCH', 'Ciphertext length does not match the signed header')
  }
  const ciphertext = Buffer.from(input.ciphertext)
  const actual = Buffer.from(sha256Hex(ciphertext), 'utf8')
  const declared = Buffer.from(header.ciphertext_sha256, 'utf8')
  if (actual.length !== declared.length || !timingSafeEqual(actual, declared)) {
    return reject('CIPHERTEXT_MISMATCH', 'Ciphertext SHA-256 does not match the signed header')
  }
  const ephemeralPublicKey = parseX25519PublicKey(header.ephemeral_public_key)
  if (ephemeralPublicKey === null) return reject('MALFORMED', 'Ephemeral public key is not a valid X25519 SPKI key')
  if (input.recipientPrivateKey.asymmetricKeyType !== 'x25519') {
    return reject('WRONG_KEY_PURPOSE', 'Recipient private key is not X25519')
  }
  const core = coreOf(header)
  let dataKey: Buffer | null = null
  try {
    const sharedSecret = diffieHellman({privateKey: input.recipientPrivateKey, publicKey: ephemeralPublicKey})
    dataKey = gcmDecrypt(
      deriveWrapKey(sharedSecret, core),
      Buffer.from(header.wrapped_key_nonce, 'base64'),
      associatedData(core, 'wrapped-key'),
      Buffer.from(header.wrapped_key, 'base64'),
    )
    if (dataKey.length !== DATA_KEY_BYTES) return reject('DECRYPTION_FAILED', 'Unwrapped data key has the wrong length')
    const plaintext = gcmDecrypt(
      dataKey,
      Buffer.from(header.content_nonce, 'base64'),
      associatedData(core, 'content'),
      ciphertext,
    )
    return {valid: true, plaintext, header}
  } catch {
    // One reason for wrong key, tampered wrap and tampered content alike:
    // the caller learns nothing about which check inside decryption failed.
    return reject('DECRYPTION_FAILED', 'Blob does not decrypt under the recipient key')
  } finally {
    dataKey?.fill(0)
  }
}

/**
 * Receiver-side replay state, in the style of replay.ts: the durable store
 * (later, with M2 tables) must persist exactly this mapping in the same
 * transaction that stages the plaintext, or replay protection is only as
 * strong as the process lifetime. Keyed by the canonical JSON of
 * [context id, blob id], so crafted ids cannot collide across contexts.
 */
export type MediaBlobReplayState = {
  acceptedCiphertextSha256ByBlob: Map<string, string>
}

export function createMediaBlobReplayState(): MediaBlobReplayState {
  return {acceptedCiphertextSha256ByBlob: new Map()}
}

export type AcceptMediaBlobOutcome =
  | {outcome: 'accepted'; plaintext: Buffer; header: SealedMediaBlobHeader}
  | {outcome: 'duplicate'; reason: 'REPLAY'; detail: string}
  | {outcome: 'rejected'; reason: MediaBlobRejectionReason; detail: string}

/**
 * Open and accept a blob exactly once. The same blob again is a duplicate;
 * the same blob id with different ciphertext is a conflict and is rejected,
 * never overwritten - a resend must be byte-identical or use a new id under
 * a manifest that says so. State changes only on a fully verified blob.
 */
export function acceptMediaBlob(
  state: MediaBlobReplayState,
  input: OpenMediaBlobInput,
): AcceptMediaBlobOutcome {
  const opened = openMediaBlob(input)
  if (!opened.valid) return {outcome: 'rejected', reason: opened.reason, detail: opened.detail}
  const key = canonicalJsonStringify([opened.header.context_id, opened.header.blob_id])
  const seen = state.acceptedCiphertextSha256ByBlob.get(key)
  if (seen !== undefined) {
    return seen === opened.header.ciphertext_sha256
      ? {outcome: 'duplicate', reason: 'REPLAY', detail: `blob ${opened.header.blob_id} was already accepted in this context`}
      : {outcome: 'rejected', reason: 'BLOB_CONFLICT', detail: `blob ${opened.header.blob_id} was already accepted with different ciphertext`}
  }
  state.acceptedCiphertextSha256ByBlob.set(key, opened.header.ciphertext_sha256)
  return {outcome: 'accepted', plaintext: opened.plaintext, header: opened.header}
}
