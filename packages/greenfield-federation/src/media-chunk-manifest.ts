import {createHash, timingSafeEqual} from 'node:crypto'
import type {SealedMediaBlob} from './media-blob.js'

/**
 * Sealed-blob chunk manifest (companion to media-blob.ts).
 *
 * media-blob.ts seals one blob per chunk, every chunk bound to the same
 * transfer context, but on its own a sealed blob says nothing about where
 * it belongs in a larger transfer: nothing bound chunk order, count or
 * completeness, so a relay (or an attacker who can drop, duplicate or
 * reorder blobs in transit) could hand the recipient a set of perfectly
 * valid sealed blobs that is not the set the sender sealed, in the order
 * the sender sealed it. This module is that binding, and nothing more:
 *
 * - a manifest is an ordered list of chunk entries, one per sealed blob,
 *   each entry carrying only the blob id and the SHA-256 of its
 *   ciphertext (exactly the digest the blob's signed header already
 *   declares - no new digest of anything, and no plaintext digest, for
 *   the same confirmation-oracle reason media-blob.ts gives);
 * - the manifest carries the total chunk count and the ONE transfer
 *   context every chunk must belong to;
 * - build refuses a set of blobs that is not already one coherent
 *   transfer (mixed contexts, duplicate blob ids, a header digest that
 *   does not match the actual ciphertext);
 * - verify refuses a presented set that is reordered, duplicated,
 *   missing a chunk, carries an extra chunk, contains a chunk sealed
 *   for a different transfer context, or whose ciphertext does not
 *   match the manifest entry.
 *
 * Pure and in-memory only, like media-blob.ts: no new crypto (SHA-256
 * over ciphertext is the digest media-blob.ts already uses), no
 * storage, no routes, no peers. The manifest itself is not signed here:
 * it travels inside the (separately encrypted) transfer manifest /
 * handoff contract that media-blob.ts already assumes, and signing it
 * with a node key would be a new use of that key this slice does not
 * take. Publishing and rotating node encryption keys in the signed
 * directory remains required before any runtime use of sealed blobs,
 * manifest or not (see media-blob.ts).
 */

export const MEDIA_CHUNK_MANIFEST_VERSION = 'gf-media-chunks-1.0' as const

export type MediaChunkManifestEntry = {
  blob_id: string
  ciphertext_sha256: string
}

export type MediaChunkManifest = {
  version: typeof MEDIA_CHUNK_MANIFEST_VERSION
  /** The one transfer / sharing context every chunk is bound to. */
  context_id: string
  /** Total number of chunks; always `chunks.length`, carried explicitly so a truncated entry list is malformed on its face. */
  chunk_count: number
  /** Ordered: entry i is chunk i of the transfer. */
  chunks: MediaChunkManifestEntry[]
}

export type MediaChunkManifestRejectionReason =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'CONTEXT_MISMATCH'
  | 'DUPLICATE_CHUNK'
  | 'MISSING_CHUNK'
  | 'EXTRA_CHUNK'
  | 'CHUNK_OUT_OF_ORDER'
  | 'CIPHERTEXT_MISMATCH'

export class MediaChunkManifestError extends Error {
  constructor(
    readonly reason: MediaChunkManifestRejectionReason,
    message: string,
  ) {
    super(message)
    this.name = 'MediaChunkManifestError'
  }
}

export type VerifyMediaChunkManifestResult =
  | {valid: true; manifest: MediaChunkManifest; chunks: SealedMediaBlob[]}
  | {valid: false; reason: MediaChunkManifestRejectionReason; detail: string}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/
const MANIFEST_FIELDS = ['version', 'context_id', 'chunk_count', 'chunks'] as const
const ENTRY_FIELDS = ['blob_id', 'ciphertext_sha256'] as const

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function digestEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Shape-check one presented chunk and return the header fields the
 * manifest binds, or null. This does NOT open or authenticate the blob -
 * that stays openMediaBlob's job, with the recipient key and sender
 * directory; the manifest binds a set of blobs, it does not replace
 * per-blob verification.
 */
function chunkShape(value: unknown): {blob_id: string; context_id: string; ciphertext_sha256: string; ciphertext: Uint8Array} | null {
  if (typeof value !== 'object' || value === null) return null
  const blob = value as {header?: unknown; ciphertext?: unknown}
  if (typeof blob.header !== 'object' || blob.header === null || Array.isArray(blob.header)) return null
  const header = blob.header as Record<string, unknown>
  if (typeof header.blob_id !== 'string' || header.blob_id.length === 0) return null
  if (typeof header.context_id !== 'string' || header.context_id.length === 0) return null
  if (typeof header.ciphertext_sha256 !== 'string' || !DIGEST_PATTERN.test(header.ciphertext_sha256)) return null
  if (!(blob.ciphertext instanceof Uint8Array)) return null
  if (typeof header.ciphertext_bytes === 'number' && header.ciphertext_bytes !== blob.ciphertext.length) return null
  return {
    blob_id: header.blob_id,
    context_id: header.context_id,
    ciphertext_sha256: header.ciphertext_sha256,
    ciphertext: blob.ciphertext,
  }
}

/**
 * Build the manifest for one transfer from its sealed chunks, in order.
 * Throws MediaChunkManifestError on any incoherence; it never returns a
 * manifest for a set that verify would refuse.
 */
export function buildMediaChunkManifest(chunks: readonly SealedMediaBlob[]): MediaChunkManifest {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    throw new MediaChunkManifestError('MALFORMED', 'A chunk manifest needs at least one sealed chunk')
  }
  const shapes = chunks.map((chunk, index) => {
    const shape = chunkShape(chunk)
    if (shape === null) {
      throw new MediaChunkManifestError('MALFORMED', `Chunk ${index} is not a sealed media blob with a valid header digest`)
    }
    return shape
  })
  const contextId = shapes[0].context_id
  const seenBlobIds = new Set<string>()
  for (const [index, shape] of shapes.entries()) {
    if (shape.context_id !== contextId) {
      throw new MediaChunkManifestError(
        'CONTEXT_MISMATCH',
        `Chunk ${index} (blob ${shape.blob_id}) is sealed for context ${shape.context_id}, not the transfer context ${contextId}`,
      )
    }
    if (seenBlobIds.has(shape.blob_id)) {
      throw new MediaChunkManifestError('DUPLICATE_CHUNK', `Blob id ${shape.blob_id} appears more than once in the transfer`)
    }
    seenBlobIds.add(shape.blob_id)
    if (!digestEquals(sha256Hex(shape.ciphertext), shape.ciphertext_sha256)) {
      throw new MediaChunkManifestError(
        'CIPHERTEXT_MISMATCH',
        `Chunk ${index} (blob ${shape.blob_id}) ciphertext does not match the digest in its signed header`,
      )
    }
  }
  return {
    version: MEDIA_CHUNK_MANIFEST_VERSION,
    context_id: contextId,
    chunk_count: shapes.length,
    chunks: shapes.map(shape => ({blob_id: shape.blob_id, ciphertext_sha256: shape.ciphertext_sha256})),
  }
}

function parseManifest(value: unknown): MediaChunkManifest | {reason: MediaChunkManifestRejectionReason; detail: string} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {reason: 'MALFORMED', detail: 'Manifest must be an object'}
  }
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== MANIFEST_FIELDS.length) {
    return {reason: 'MALFORMED', detail: 'Manifest must have exactly the gf-media-chunks-1.0 fields'}
  }
  for (const field of MANIFEST_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) {
      return {reason: 'MALFORMED', detail: `Manifest is missing field ${field}`}
    }
  }
  if (record.version !== MEDIA_CHUNK_MANIFEST_VERSION) {
    return {
      reason: 'UNSUPPORTED_VERSION',
      detail: `version ${String(record.version)} is not supported; this implementation speaks ${MEDIA_CHUNK_MANIFEST_VERSION}`,
    }
  }
  if (typeof record.context_id !== 'string' || record.context_id.length === 0) {
    return {reason: 'MALFORMED', detail: 'Manifest context_id must be a non-empty string'}
  }
  if (!Number.isSafeInteger(record.chunk_count) || (record.chunk_count as number) < 1) {
    return {reason: 'MALFORMED', detail: 'Manifest chunk_count must be a safe integer >= 1'}
  }
  if (!Array.isArray(record.chunks) || record.chunks.length !== record.chunk_count) {
    return {
      reason: 'MALFORMED',
      detail: `Manifest chunk_count ${String(record.chunk_count)} does not match its entry list`,
    }
  }
  const seenBlobIds = new Set<string>()
  for (const [index, entry] of record.chunks.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return {reason: 'MALFORMED', detail: `Manifest entry ${index} must be an object`}
    }
    const entryRecord = entry as Record<string, unknown>
    if (Object.keys(entryRecord).length !== ENTRY_FIELDS.length) {
      return {reason: 'MALFORMED', detail: `Manifest entry ${index} must have exactly blob_id and ciphertext_sha256`}
    }
    if (typeof entryRecord.blob_id !== 'string' || entryRecord.blob_id.length === 0) {
      return {reason: 'MALFORMED', detail: `Manifest entry ${index} blob_id must be a non-empty string`}
    }
    if (typeof entryRecord.ciphertext_sha256 !== 'string' || !DIGEST_PATTERN.test(entryRecord.ciphertext_sha256)) {
      return {reason: 'MALFORMED', detail: `Manifest entry ${index} ciphertext_sha256 must be a lowercase SHA-256 hex digest`}
    }
    if (seenBlobIds.has(entryRecord.blob_id)) {
      return {reason: 'DUPLICATE_CHUNK', detail: `Manifest lists blob id ${entryRecord.blob_id} more than once`}
    }
    seenBlobIds.add(entryRecord.blob_id)
  }
  return record as unknown as MediaChunkManifest
}

function reject(reason: MediaChunkManifestRejectionReason, detail: string): VerifyMediaChunkManifestResult {
  return {valid: false, reason, detail}
}

/**
 * Verify a presented set of sealed chunks against a manifest. Fail-closed
 * and never throws on hostile input. On success the returned chunks are
 * the presented blobs in manifest order, ready to be opened one by one
 * with openMediaBlob (per-blob authentication stays that function's job)
 * and reassembled in order. Refusals, in check order: manifest shape and
 * version, presented chunk shape, count (missing before extra), duplicate
 * blob ids, then per position - transfer context, order, header digest,
 * and the actual ciphertext digest.
 */
export function verifyMediaChunkManifest(
  manifestValue: unknown,
  chunks: readonly SealedMediaBlob[],
): VerifyMediaChunkManifestResult {
  const parsed = parseManifest(manifestValue)
  if (!('version' in parsed)) return reject(parsed.reason, parsed.detail)
  const manifest = parsed
  if (!Array.isArray(chunks)) return reject('MALFORMED', 'Chunks must be an array of sealed media blobs')
  const shapes: Array<NonNullable<ReturnType<typeof chunkShape>>> = []
  for (const [index, chunk] of chunks.entries()) {
    const shape = chunkShape(chunk)
    if (shape === null) return reject('MALFORMED', `Chunk ${index} is not a sealed media blob with a valid header digest`)
    shapes.push(shape)
  }
  if (shapes.length < manifest.chunk_count) {
    return reject(
      'MISSING_CHUNK',
      `Manifest binds ${manifest.chunk_count} chunks but only ${shapes.length} were presented`,
    )
  }
  if (shapes.length > manifest.chunk_count) {
    return reject(
      'EXTRA_CHUNK',
      `Manifest binds ${manifest.chunk_count} chunks but ${shapes.length} were presented`,
    )
  }
  const seenBlobIds = new Set<string>()
  for (const shape of shapes) {
    if (seenBlobIds.has(shape.blob_id)) {
      return reject('DUPLICATE_CHUNK', `Blob id ${shape.blob_id} was presented more than once`)
    }
    seenBlobIds.add(shape.blob_id)
  }
  for (const [index, shape] of shapes.entries()) {
    const entry = manifest.chunks[index]
    if (shape.context_id !== manifest.context_id) {
      return reject(
        'CONTEXT_MISMATCH',
        `Chunk ${index} (blob ${shape.blob_id}) is sealed for context ${shape.context_id}, not the manifest context ${manifest.context_id}`,
      )
    }
    if (shape.blob_id !== entry.blob_id) {
      return reject(
        'CHUNK_OUT_OF_ORDER',
        `Chunk ${index} is blob ${shape.blob_id} but the manifest binds blob ${entry.blob_id} at that position`,
      )
    }
    if (!digestEquals(shape.ciphertext_sha256, entry.ciphertext_sha256)) {
      return reject(
        'CIPHERTEXT_MISMATCH',
        `Chunk ${index} (blob ${shape.blob_id}) header digest does not match the manifest entry`,
      )
    }
    if (!digestEquals(sha256Hex(shape.ciphertext), entry.ciphertext_sha256)) {
      return reject(
        'CIPHERTEXT_MISMATCH',
        `Chunk ${index} (blob ${shape.blob_id}) ciphertext does not match the manifest digest`,
      )
    }
  }
  return {valid: true, manifest, chunks: [...chunks]}
}
