import {
  MEDIA_CHUNK_MANIFEST_VERSION,
  type MediaChunkManifest,
  type MediaChunkManifestEntry,
} from './media-chunk-manifest.js'

/**
 * Sealed media chunk reassembly planner (encrypted media).
 *
 * PURE planning logic only. media-chunk-manifest.ts binds one
 * transfer: an ordered list of chunk entries, each carrying only a
 * blob id and the SHA-256 of that chunk's ciphertext, plus the one
 * transfer context every chunk belongs to, and
 * verifyMediaChunkManifest checks a presented set of sealed blobs
 * against that binding. But verification needs the sealed blobs
 * themselves, in hand, and answers only valid / not valid. Nothing
 * answered the recipient's earlier, lighter question: given only the
 * manifest's expected entries and the header fields of what has
 * actually arrived (blob id + declared ciphertext digest, nothing
 * else), can the transfer be reassembled yet, and if not, exactly
 * what is missing, duplicated, mismatched or unexpected? This module
 * is that planner: a caller can drive re-requests for the missing
 * indices, drop duplicates, or refuse a transfer whose chunks do not
 * match the manifest, before any blob is opened.
 *
 * This module deliberately does NOT open, authenticate or decrypt
 * any blob, verify any signature, recompute any ciphertext digest,
 * read or write any store, or perform any I/O. It never sees
 * ciphertext or plaintext at all: the received side is header fields
 * only (blob id and the digest the header declares, exactly the two
 * fields a manifest entry carries). Per-blob authentication stays
 * with openMediaBlob and set-level verification with
 * verifyMediaChunkManifest; a complete plan here means the received
 * header fields line up with the manifest, not that the blobs are
 * authentic.
 *
 * Fail-closed rules, all deliberate:
 * - Malformed input throws MediaChunkReassemblyError with reason
 *   MALFORMED_INPUT: a non-object input, a manifest that is not an
 *   object, a received list that is not an array, or a received
 *   entry whose blob id is not a non-empty string or whose digest
 *   is not a lowercase SHA-256 hex digest (the exact pattern
 *   media-chunk-manifest.ts binds).
 * - An incoherent manifest throws with reason INCOHERENT_MANIFEST:
 *   an unsupported version, an empty context id, a chunk_count that
 *   is not a safe integer equal to the entry list length, an entry
 *   with an empty blob id or a malformed digest, the same blob id
 *   bound at two positions, or a manifest above
 *   MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS. A manifest that contradicts
 *   itself was not built by buildMediaChunkManifest, and no plan
 *   may be derived from it.
 * - A received list above MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED is
 *   malformed, not planned around: output stays bounded no matter
 *   what arrives.
 * - An empty manifest (chunk_count 0, no entries) is coherent as an
 *   empty transfer: with nothing received the plan is complete with
 *   an empty reassembly list; with anything received the plan is
 *   unexpected-chunk. buildMediaChunkManifest never builds one (a
 *   real transfer has at least one chunk), but the planner does not
 *   throw on a shape it can plan exactly.
 *
 * Outcome precedence, deliberate and total: when the received set
 * has several problems at once the status is the first that applies
 * in the order duplicate-received, digest-mismatch,
 * unexpected-chunk, incomplete, complete. A duplicated blob id makes
 * the received mapping ambiguous, so it outranks everything else; a
 * digest mismatch means a named chunk is not the chunk the manifest
 * binds, which outranks the merely unexpected or missing. Whatever
 * the status, the decision still reports every problem found
 * (duplicates, mismatches, unexpected entries and missing indices),
 * so a caller sees the whole picture in one plan; only the
 * reassembly list is status-gated, and it is non-empty only on
 * complete.
 */

export const MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS = 4096
export const MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED = 8192

export type MediaChunkReassemblyStatus =
  | 'complete'
  | 'incomplete'
  | 'duplicate-received'
  | 'digest-mismatch'
  | 'unexpected-chunk'

export type MediaChunkReassemblyErrorReason = 'MALFORMED_INPUT' | 'INCOHERENT_MANIFEST'

export class MediaChunkReassemblyError extends Error {
  constructor(
    readonly reason: MediaChunkReassemblyErrorReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'MediaChunkReassemblyError'
  }
}

/**
 * One received chunk, header fields only: exactly the two fields a
 * manifest entry carries (MediaChunkManifestEntry), so a received
 * ref and an expected entry are directly comparable.
 */
export type ReceivedMediaChunkRef = MediaChunkManifestEntry

/** One chunk placed in the reassembly order, with its manifest index. */
export type MediaChunkReassemblyStep = {
  index: number
  blob_id: string
  ciphertext_sha256: string
}

/** One received entry whose digest differs from the manifest entry for its blob id. */
export type MediaChunkDigestMismatch = {
  /** The manifest index the received blob id is bound to. */
  index: number
  blobId: string
  expectedCiphertextSha256: string
  receivedCiphertextSha256: string
}

/** One received entry whose blob id the manifest does not bind at any index. */
export type MediaChunkUnexpectedRef = {
  /** The entry's position in the received list as presented. */
  receivedIndex: number
  blobId: string
  ciphertextSha256: string
}

export type MediaChunkReassemblyPlan = {
  status: MediaChunkReassemblyStatus
  /** The manifest's transfer context, echoed from the input. */
  contextId: string
  version: typeof MEDIA_CHUNK_MANIFEST_VERSION
  /** The manifest's chunk count (its entry list length). */
  chunkCount: number
  /** How many chunk refs were presented, duplicates included. */
  receivedCount: number
  /**
   * The exact ordered reassembly list, in manifest order. Non-empty
   * only on complete (an empty manifest completes with an empty
   * list); empty on every other status.
   */
  reassemblyOrder: MediaChunkReassemblyStep[]
  /** Manifest indices with no received entry at all, ascending. */
  missingIndices: number[]
  /** The blob ids bound at missingIndices, in manifest order. */
  missingBlobIds: string[]
  /** Blob ids presented more than once, in first-presentation order. */
  duplicateBlobIds: string[]
  /** Every received entry whose digest differs from its manifest entry. */
  mismatches: MediaChunkDigestMismatch[]
  /** Every received entry the manifest does not bind. */
  unexpected: MediaChunkUnexpectedRef[]
  maxChunks: number
  maxReceived: number
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): MediaChunkReassemblyError {
  return new MediaChunkReassemblyError('MALFORMED_INPUT', message)
}

function incoherent(message: string): MediaChunkReassemblyError {
  return new MediaChunkReassemblyError('INCOHERENT_MANIFEST', message)
}

function validateManifest(manifest: unknown): MediaChunkManifest {
  if (!isPlainRecord(manifest)) {
    throw malformed('manifest must be an object')
  }
  if (manifest.version !== MEDIA_CHUNK_MANIFEST_VERSION) {
    throw incoherent(
      `manifest version ${String(manifest.version)} is not supported; this implementation speaks ${MEDIA_CHUNK_MANIFEST_VERSION}`,
    )
  }
  if (typeof manifest.context_id !== 'string' || manifest.context_id.length === 0) {
    throw incoherent('manifest context_id must be a non-empty string')
  }
  if (!Array.isArray(manifest.chunks)) {
    throw incoherent('manifest chunks must be an array of entries')
  }
  if (!Number.isSafeInteger(manifest.chunk_count) || (manifest.chunk_count as number) < 0) {
    throw incoherent('manifest chunk_count must be a non-negative safe integer')
  }
  if (manifest.chunk_count !== manifest.chunks.length) {
    throw incoherent(
      `manifest chunk_count ${String(manifest.chunk_count)} does not match its entry list length ${manifest.chunks.length}`,
    )
  }
  if (manifest.chunks.length > MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS) {
    throw incoherent(
      `manifest binds ${manifest.chunks.length} chunks, above the maximum ${MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS}`,
    )
  }
  const seenBlobIds = new Set<string>()
  for (const [index, entry] of manifest.chunks.entries()) {
    if (!isPlainRecord(entry)) {
      throw incoherent(`manifest entry ${index} must be an object`)
    }
    if (typeof entry.blob_id !== 'string' || entry.blob_id.length === 0) {
      throw incoherent(`manifest entry ${index} blob_id must be a non-empty string`)
    }
    if (typeof entry.ciphertext_sha256 !== 'string' || !DIGEST_PATTERN.test(entry.ciphertext_sha256)) {
      throw incoherent(`manifest entry ${index} ciphertext_sha256 must be a lowercase SHA-256 hex digest`)
    }
    if (seenBlobIds.has(entry.blob_id)) {
      throw incoherent(`manifest lists blob id ${entry.blob_id} more than once`)
    }
    seenBlobIds.add(entry.blob_id)
  }
  return manifest as unknown as MediaChunkManifest
}

function validateReceived(received: unknown): ReceivedMediaChunkRef[] {
  if (!Array.isArray(received)) {
    throw malformed('received must be an array of chunk refs')
  }
  if (received.length > MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED) {
    throw malformed(
      `received list has ${received.length} entries, above the maximum ${MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED}`,
    )
  }
  for (const [index, entry] of received.entries()) {
    if (!isPlainRecord(entry)) {
      throw malformed(`received entry ${index} must be an object`)
    }
    if (typeof entry.blob_id !== 'string' || entry.blob_id.length === 0) {
      throw malformed(`received entry ${index} blob_id must be a non-empty string`)
    }
    if (typeof entry.ciphertext_sha256 !== 'string' || !DIGEST_PATTERN.test(entry.ciphertext_sha256)) {
      throw malformed(`received entry ${index} ciphertext_sha256 must be a lowercase SHA-256 hex digest`)
    }
  }
  return received as ReceivedMediaChunkRef[]
}

/**
 * Plan the reassembly of one transfer from its chunk manifest and
 * the header fields of the chunks received so far.
 *
 * Boundaries: every expected chunk received exactly once, each with
 * the digest the manifest binds, and nothing else received, is
 * complete, and the reassembly list is the manifest order regardless
 * of the order chunks arrived in. Any expected index with no
 * received entry is reported in missingIndices. Malformed input and
 * incoherent manifests throw MediaChunkReassemblyError (fail closed)
 * rather than returning a plan a caller could mistake for a safe
 * reassembly.
 */
export function planMediaChunkReassembly(input: {
  manifest: MediaChunkManifest
  received: readonly ReceivedMediaChunkRef[]
}): MediaChunkReassemblyPlan {
  if (!isPlainRecord(input)) {
    throw malformed('media chunk reassembly input must be an object')
  }
  const manifest = validateManifest(input.manifest)
  const received = validateReceived(input.received)

  const expectedIndexByBlobId = new Map<string, number>()
  for (const [index, entry] of manifest.chunks.entries()) {
    expectedIndexByBlobId.set(entry.blob_id, index)
  }

  const receivedCountByBlobId = new Map<string, number>()
  for (const entry of received) {
    receivedCountByBlobId.set(entry.blob_id, (receivedCountByBlobId.get(entry.blob_id) ?? 0) + 1)
  }
  const duplicateBlobIds: string[] = []
  const seenDuplicate = new Set<string>()
  for (const entry of received) {
    if ((receivedCountByBlobId.get(entry.blob_id) ?? 0) > 1 && !seenDuplicate.has(entry.blob_id)) {
      seenDuplicate.add(entry.blob_id)
      duplicateBlobIds.push(entry.blob_id)
    }
  }

  const mismatches: MediaChunkDigestMismatch[] = []
  const unexpected: MediaChunkUnexpectedRef[] = []
  const presentIndices = new Set<number>()
  for (const [receivedIndex, entry] of received.entries()) {
    const index = expectedIndexByBlobId.get(entry.blob_id)
    if (index === undefined) {
      unexpected.push({
        receivedIndex,
        blobId: entry.blob_id,
        ciphertextSha256: entry.ciphertext_sha256,
      })
      continue
    }
    presentIndices.add(index)
    const expected = manifest.chunks[index]
    if (entry.ciphertext_sha256 !== expected.ciphertext_sha256) {
      mismatches.push({
        index,
        blobId: entry.blob_id,
        expectedCiphertextSha256: expected.ciphertext_sha256,
        receivedCiphertextSha256: entry.ciphertext_sha256,
      })
    }
  }

  const missingIndices: number[] = []
  const missingBlobIds: string[] = []
  for (const [index, entry] of manifest.chunks.entries()) {
    if (!presentIndices.has(index)) {
      missingIndices.push(index)
      missingBlobIds.push(entry.blob_id)
    }
  }

  const status: MediaChunkReassemblyStatus =
    duplicateBlobIds.length > 0
      ? 'duplicate-received'
      : mismatches.length > 0
        ? 'digest-mismatch'
        : unexpected.length > 0
          ? 'unexpected-chunk'
          : missingIndices.length > 0
            ? 'incomplete'
            : 'complete'

  return {
    status,
    contextId: manifest.context_id,
    version: manifest.version,
    chunkCount: manifest.chunk_count,
    receivedCount: received.length,
    reassemblyOrder:
      status === 'complete'
        ? manifest.chunks.map((entry, index) => ({
            index,
            blob_id: entry.blob_id,
            ciphertext_sha256: entry.ciphertext_sha256,
          }))
        : [],
    missingIndices,
    missingBlobIds,
    duplicateBlobIds,
    mismatches,
    unexpected,
    maxChunks: MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS,
    maxReceived: MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED,
  }
}
