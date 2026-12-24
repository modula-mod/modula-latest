import {createHash, timingSafeEqual} from 'node:crypto'

/**
 * Sealed-blob frame chunking / reassembly (byte level, companion to
 * media-blob.ts and media-chunk-manifest.ts - and distinct from both).
 *
 * media-blob.ts seals ONE blob; media-chunk-manifest.ts binds a SET of
 * whole sealed blobs into one transfer, describing each chunk only by
 * blob id and the SHA-256 of its ciphertext. Neither splits bytes: a
 * sealed blob that exceeds a transport's frame cap has nowhere to go,
 * because the manifest's entries point at whole blobs, not at byte
 * ranges of one blob. This module is that missing byte-level layer, and
 * nothing more:
 *
 * - splitMediaFrames cuts one opaque byte payload (in practice the
 *   bytes of one sealed blob, treated here as opaque - this module
 *   never opens, decrypts or inspects a blob) into frames no larger
 *   than a caller cap, each frame carrying its index, the total frame
 *   count, the total payload length and the SHA-256 of the WHOLE
 *   payload;
 * - reassembleMediaFrames refuses a presented set that is duplicated,
 *   missing a frame, carries an extra frame, is reordered / carries a
 *   wrong index, disagrees about the transfer it belongs to, exceeds
 *   the hard payload ceiling, or whose concatenated bytes do not hash
 *   to the digest every frame declares - and only then returns the
 *   reassembled bytes.
 *
 * The digest is over the payload as presented to this layer. When the
 * payload is a sealed blob's bytes, that is a ciphertext digest, the
 * same kind media-blob.ts and the manifest already publish - never a
 * plaintext digest (see media-blob.ts on confirmation oracles).
 *
 * No new crypto: SHA-256 via node:crypto, exactly the digest helper
 * shape the sibling modules use. No signing: frames are not
 * authenticated here; authenticity stays with the sealed blob's signed
 * header and the manifest that binds the blob into a transfer. No
 * storage, no network, no routes, no resumable-transfer state - pure
 * and in-memory only, like its siblings.
 */

export const MEDIA_FRAME_CHUNKING_VERSION = 'gf-media-frames-1.0' as const

/** Default per-frame cap: 1 MiB, the protocol frame cap. */
export const MEDIA_FRAME_DEFAULT_MAX_FRAME_BYTES = 1024 * 1024

/**
 * Hard ceiling for one payload handled by this layer: 16 MiB, mirroring
 * the runtime frame seam. A caller cap may be smaller, never larger,
 * and a payload above this is refused at split and at reassembly
 * regardless of the cap in force.
 */
export const MEDIA_FRAME_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024

export type MediaFrame = {
  version: typeof MEDIA_FRAME_CHUNKING_VERSION
  /** Zero-based position of this frame in the payload. */
  index: number
  /** Total number of frames; the same on every frame of one payload. */
  frame_count: number
  /** Total payload length in bytes; the same on every frame. */
  payload_bytes: number
  /** SHA-256 (lowercase hex) of the whole payload; the same on every frame. */
  payload_sha256: string
  /** This frame's slice of the payload. Never longer than the split cap. */
  data: Buffer
}

export type MediaFrameChunkingRejectionReason =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'FRAME_TOO_LARGE'
  | 'PAYLOAD_TOO_LARGE'
  | 'DUPLICATE_FRAME'
  | 'MISSING_FRAME'
  | 'EXTRA_FRAME'
  | 'FRAME_OUT_OF_ORDER'
  | 'DIGEST_MISMATCH'

export class MediaFrameChunkingError extends Error {
  constructor(
    readonly reason: MediaFrameChunkingRejectionReason,
    message: string,
  ) {
    super(message)
    this.name = 'MediaFrameChunkingError'
  }
}

export type ReassembleMediaFramesResult =
  | {valid: true; payload: Buffer}
  | {valid: false; reason: MediaFrameChunkingRejectionReason; detail: string}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function digestEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

export type SplitMediaFramesOptions = {
  /** Per-frame cap in bytes. Defaults to MEDIA_FRAME_DEFAULT_MAX_FRAME_BYTES. */
  maxFrameBytes?: number
}

/**
 * Split one opaque payload into frames under the caller's cap.
 * Throws MediaFrameChunkingError; it never returns frames for a payload
 * or cap this layer refuses.
 *
 * Empty payload, defined: exactly one frame (index 0, frame_count 1,
 * payload_bytes 0, empty data, digest of the empty input). An empty
 * payload is a real payload here, not an error - it round-trips.
 */
export function splitMediaFrames(
  payload: Uint8Array,
  options: SplitMediaFramesOptions = {},
): MediaFrame[] {
  if (!(payload instanceof Uint8Array)) {
    throw new MediaFrameChunkingError('MALFORMED', 'Payload must be a Uint8Array')
  }
  const maxFrameBytes = options.maxFrameBytes ?? MEDIA_FRAME_DEFAULT_MAX_FRAME_BYTES
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) {
    throw new MediaFrameChunkingError(
      'MALFORMED',
      `maxFrameBytes must be a safe integer >= 1, got ${String(maxFrameBytes)}`,
    )
  }
  if (maxFrameBytes > MEDIA_FRAME_MAX_PAYLOAD_BYTES) {
    throw new MediaFrameChunkingError(
      'FRAME_TOO_LARGE',
      `maxFrameBytes ${maxFrameBytes} exceeds the hard ceiling of ${MEDIA_FRAME_MAX_PAYLOAD_BYTES} bytes`,
    )
  }
  if (payload.length > MEDIA_FRAME_MAX_PAYLOAD_BYTES) {
    throw new MediaFrameChunkingError(
      'PAYLOAD_TOO_LARGE',
      `Payload is ${payload.length} bytes; this layer caps one payload at ${MEDIA_FRAME_MAX_PAYLOAD_BYTES} bytes`,
    )
  }
  const payloadSha256 = sha256Hex(payload)
  const frameCount = Math.max(1, Math.ceil(payload.length / maxFrameBytes))
  const frames: MediaFrame[] = []
  for (let index = 0; index < frameCount; index++) {
    const start = index * maxFrameBytes
    frames.push({
      version: MEDIA_FRAME_CHUNKING_VERSION,
      index,
      frame_count: frameCount,
      payload_bytes: payload.length,
      payload_sha256: payloadSha256,
      // Copy, so a frame never aliases (or is mutated through) the caller's buffer.
      data: Buffer.from(payload.subarray(start, Math.min(start + maxFrameBytes, payload.length))),
    })
  }
  return frames
}

type FrameShape = {
  index: number
  frame_count: number
  payload_bytes: number
  payload_sha256: string
  data: Uint8Array
}

/**
 * Shape-check one presented frame, or return the refusal detail. This
 * checks the frame's own fields only; cross-frame agreement is checked
 * by the caller.
 */
function frameShape(
  value: unknown,
): FrameShape | {reason: MediaFrameChunkingRejectionReason; detail: string} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {reason: 'MALFORMED', detail: 'Frame must be an object'}
  }
  const frame = value as Record<string, unknown>
  if (frame.version !== MEDIA_FRAME_CHUNKING_VERSION) {
    return {
      reason: 'UNSUPPORTED_VERSION',
      detail: `version ${String(frame.version)} is not supported; this implementation speaks ${MEDIA_FRAME_CHUNKING_VERSION}`,
    }
  }
  if (!Number.isSafeInteger(frame.index) || (frame.index as number) < 0) {
    return {reason: 'MALFORMED', detail: 'Frame index must be a safe integer >= 0'}
  }
  if (!Number.isSafeInteger(frame.frame_count) || (frame.frame_count as number) < 1) {
    return {reason: 'MALFORMED', detail: 'Frame frame_count must be a safe integer >= 1'}
  }
  if ((frame.index as number) >= (frame.frame_count as number)) {
    return {
      reason: 'MALFORMED',
      detail: `Frame index ${String(frame.index)} is outside its frame_count ${String(frame.frame_count)}`,
    }
  }
  if (!Number.isSafeInteger(frame.payload_bytes) || (frame.payload_bytes as number) < 0) {
    return {reason: 'MALFORMED', detail: 'Frame payload_bytes must be a safe integer >= 0'}
  }
  if (typeof frame.payload_sha256 !== 'string' || !DIGEST_PATTERN.test(frame.payload_sha256)) {
    return {reason: 'MALFORMED', detail: 'Frame payload_sha256 must be a lowercase SHA-256 hex digest'}
  }
  if (!(frame.data instanceof Uint8Array)) {
    return {reason: 'MALFORMED', detail: 'Frame data must be a Uint8Array'}
  }
  return {
    index: frame.index as number,
    frame_count: frame.frame_count as number,
    payload_bytes: frame.payload_bytes as number,
    payload_sha256: frame.payload_sha256,
    data: frame.data,
  }
}

function reject(reason: MediaFrameChunkingRejectionReason, detail: string): ReassembleMediaFramesResult {
  return {valid: false, reason, detail}
}

/**
 * Reassemble frames produced by splitMediaFrames. Fail-closed and never
 * throws on hostile input. Refusals, in check order: frame shape and
 * version; cross-frame agreement (count, total length, digest - frames
 * that disagree are not one payload); the hard payload ceiling (from
 * the declared total, before any bytes are joined); missing before
 * extra; duplicate indices; presentation order (the frame at position
 * i must carry index i - a reordered set is refused, never silently
 * sorted, matching the manifest's stance on chunk order); frame data
 * lengths summing to the declared total; and finally the SHA-256 of
 * the joined bytes against the declared digest.
 */
export function reassembleMediaFrames(frames: readonly MediaFrame[]): ReassembleMediaFramesResult {
  if (!Array.isArray(frames) || frames.length === 0) {
    return reject('MALFORMED', 'Frames must be a non-empty array')
  }
  const shapes: FrameShape[] = []
  for (const [position, frame] of frames.entries()) {
    const shape = frameShape(frame)
    if ('detail' in shape) {
      return reject(shape.reason, `Frame ${position}: ${shape.detail}`)
    }
    shapes.push(shape)
  }
  const first = shapes[0]
  for (const [position, shape] of shapes.entries()) {
    if (
      shape.frame_count !== first.frame_count ||
      shape.payload_bytes !== first.payload_bytes ||
      shape.payload_sha256 !== first.payload_sha256
    ) {
      return reject(
        'MALFORMED',
        `Frame ${position} disagrees with frame 0 about frame_count, payload_bytes or payload_sha256; the set is not one payload`,
      )
    }
  }
  if (first.payload_bytes > MEDIA_FRAME_MAX_PAYLOAD_BYTES) {
    return reject(
      'PAYLOAD_TOO_LARGE',
      `Declared payload is ${first.payload_bytes} bytes; this layer caps one payload at ${MEDIA_FRAME_MAX_PAYLOAD_BYTES} bytes`,
    )
  }
  if (shapes.length < first.frame_count) {
    return reject(
      'MISSING_FRAME',
      `Payload binds ${first.frame_count} frames but only ${shapes.length} were presented`,
    )
  }
  if (shapes.length > first.frame_count) {
    return reject(
      'EXTRA_FRAME',
      `Payload binds ${first.frame_count} frames but ${shapes.length} were presented`,
    )
  }
  const seenIndices = new Set<number>()
  for (const shape of shapes) {
    if (seenIndices.has(shape.index)) {
      return reject('DUPLICATE_FRAME', `Frame index ${shape.index} was presented more than once`)
    }
    seenIndices.add(shape.index)
  }
  for (const [position, shape] of shapes.entries()) {
    if (shape.index !== position) {
      return reject(
        'FRAME_OUT_OF_ORDER',
        `Frame at position ${position} carries index ${shape.index}; frames must be presented in index order`,
      )
    }
  }
  // Lengths only, before joining anything: a hostile set cannot make
  // this layer allocate more than the declared (already capped) total.
  let total = 0
  for (const shape of shapes) total += shape.data.length
  if (total !== first.payload_bytes) {
    return reject(
      'DIGEST_MISMATCH',
      `Frame data totals ${total} bytes but the frames declare a ${first.payload_bytes}-byte payload`,
    )
  }
  const payload = Buffer.concat(shapes.map(shape => Buffer.from(shape.data)))
  if (!digestEquals(sha256Hex(payload), first.payload_sha256)) {
    return reject('DIGEST_MISMATCH', 'Reassembled bytes do not match the SHA-256 the frames declare for the payload')
  }
  return {valid: true, payload}
}
