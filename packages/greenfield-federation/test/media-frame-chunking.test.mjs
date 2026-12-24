import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {
  MEDIA_FRAME_CHUNKING_VERSION,
  MEDIA_FRAME_DEFAULT_MAX_FRAME_BYTES,
  MEDIA_FRAME_MAX_PAYLOAD_BYTES,
  MediaFrameChunkingError,
  reassembleMediaFrames,
  splitMediaFrames,
} from '../dist/media-frame-chunking.js'

// Sealed-blob frame chunking: byte-level splitting / reassembly of one
// opaque payload, BELOW the chunk manifest (which binds whole sealed
// blobs by id + ciphertext digest and never splits bytes). Fixtures
// are deterministic byte patterns; the payload is opaque to this layer,
// exactly as a sealed blob's bytes would be.

function patternBytes(length, seed = 7) {
  const bytes = Buffer.alloc(length)
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + seed) % 256
  return bytes
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function cloneFrames(frames) {
  return frames.map(frame => ({...frame, data: Buffer.from(frame.data)}))
}

describe('splitMediaFrames / reassembleMediaFrames round-trip', () => {
  it('round-trips a multi-frame payload under the default 1 MiB cap', () => {
    const payload = patternBytes(2 * 1024 * 1024 + 12345)
    const frames = splitMediaFrames(payload)
    assert.equal(frames.length, 3)
    for (const [index, frame] of frames.entries()) {
      assert.equal(frame.version, MEDIA_FRAME_CHUNKING_VERSION)
      assert.equal(frame.index, index)
      assert.equal(frame.frame_count, 3)
      assert.equal(frame.payload_bytes, payload.length)
      assert.equal(frame.payload_sha256, sha256Hex(payload))
      assert.ok(frame.data.length <= MEDIA_FRAME_DEFAULT_MAX_FRAME_BYTES)
    }
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, true)
    assert.deepEqual(result.payload, payload)
  })

  it('round-trips a single-frame payload', () => {
    const payload = patternBytes(999)
    const frames = splitMediaFrames(payload)
    assert.equal(frames.length, 1)
    assert.equal(frames[0].index, 0)
    assert.equal(frames[0].frame_count, 1)
    assert.deepEqual(frames[0].data, payload)
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, true)
    assert.deepEqual(result.payload, payload)
  })

  it('pins the empty payload: exactly one empty frame, round-tripping to empty', () => {
    const frames = splitMediaFrames(Buffer.alloc(0))
    assert.equal(frames.length, 1)
    assert.equal(frames[0].index, 0)
    assert.equal(frames[0].frame_count, 1)
    assert.equal(frames[0].payload_bytes, 0)
    assert.equal(frames[0].data.length, 0)
    // SHA-256 of the empty input.
    assert.equal(
      frames[0].payload_sha256,
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, true)
    assert.equal(result.payload.length, 0)
  })

  it('does not alias the caller buffer', () => {
    const payload = patternBytes(64)
    const frames = splitMediaFrames(payload)
    payload[0] = (payload[0] + 1) % 256
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, true)
    assert.notEqual(result.payload[0], payload[0])
  })
})

describe('cap enforcement', () => {
  it('never emits a frame larger than a caller cap', () => {
    const payload = patternBytes(10000)
    const frames = splitMediaFrames(payload, {maxFrameBytes: 1024})
    assert.equal(frames.length, 10)
    for (const frame of frames) assert.ok(frame.data.length <= 1024)
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, true)
    assert.deepEqual(result.payload, payload)
  })

  it('refuses a zero or non-integer cap at split', () => {
    for (const maxFrameBytes of [0, -1, 1.5, Number.NaN]) {
      assert.throws(
        () => splitMediaFrames(patternBytes(10), {maxFrameBytes}),
        error => error instanceof MediaFrameChunkingError && error.reason === 'MALFORMED',
      )
    }
  })

  it('refuses a cap above the 16 MiB hard ceiling at split', () => {
    assert.throws(
      () => splitMediaFrames(patternBytes(10), {maxFrameBytes: MEDIA_FRAME_MAX_PAYLOAD_BYTES + 1}),
      error => error instanceof MediaFrameChunkingError && error.reason === 'FRAME_TOO_LARGE',
    )
  })

  it('refuses an oversize payload at split', () => {
    const payload = Buffer.alloc(MEDIA_FRAME_MAX_PAYLOAD_BYTES + 1)
    assert.throws(
      () => splitMediaFrames(payload),
      error => error instanceof MediaFrameChunkingError && error.reason === 'PAYLOAD_TOO_LARGE',
    )
  })

  it('refuses an oversize declared total at reassembly, before joining bytes', () => {
    const frame = {
      version: MEDIA_FRAME_CHUNKING_VERSION,
      index: 0,
      frame_count: 1,
      payload_bytes: MEDIA_FRAME_MAX_PAYLOAD_BYTES + 1,
      payload_sha256: sha256Hex(Buffer.alloc(0)),
      data: Buffer.alloc(0),
    }
    const result = reassembleMediaFrames([frame])
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'PAYLOAD_TOO_LARGE')
  })
})

describe('reassembleMediaFrames refusals', () => {
  const payload = patternBytes(5000)
  const split = () => splitMediaFrames(payload, {maxFrameBytes: 1024})

  it('refuses a duplicate frame', () => {
    const frames = cloneFrames(split())
    frames[1] = {...frames[0], data: Buffer.from(frames[0].data)}
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'DUPLICATE_FRAME')
  })

  it('refuses a missing frame', () => {
    const frames = cloneFrames(split()).slice(0, -1)
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'MISSING_FRAME')
  })

  it('refuses an extra frame', () => {
    const frames = cloneFrames(split())
    frames.push({...frames[0], data: Buffer.from(frames[0].data)})
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'EXTRA_FRAME')
  })

  it('refuses reordered frames instead of silently sorting them', () => {
    const frames = cloneFrames(split())
    const first = frames[0]
    frames[0] = frames[1]
    frames[1] = first
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'FRAME_OUT_OF_ORDER')
  })

  it('refuses a frame whose index was rewritten', () => {
    const frames = cloneFrames(split())
    frames[2] = {...frames[2], index: 3}
    frames[3] = {...frames[3], index: 2}
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'FRAME_OUT_OF_ORDER')
  })

  it('refuses a payload whose bytes were tampered with (digest mismatch)', () => {
    const frames = cloneFrames(split())
    frames[1].data[0] = (frames[1].data[0] + 1) % 256
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'DIGEST_MISMATCH')
  })

  it('refuses a frame whose data was truncated (lengths no longer total the declared payload)', () => {
    const frames = cloneFrames(split())
    frames[0] = {...frames[0], data: frames[0].data.subarray(0, frames[0].data.length - 1)}
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'DIGEST_MISMATCH')
  })

  it('refuses frames that disagree about the payload they belong to', () => {
    const frames = cloneFrames(split())
    frames[1] = {...frames[1], payload_sha256: sha256Hex(patternBytes(5000, 99))}
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'MALFORMED')
  })

  it('refuses an empty frame list and a non-array', () => {
    for (const bad of [[], null, 'frames']) {
      const result = reassembleMediaFrames(bad)
      assert.equal(result.valid, false)
      assert.equal(result.reason, 'MALFORMED')
    }
  })

  it('refuses an unsupported frame version', () => {
    const frames = cloneFrames(split())
    frames[0] = {...frames[0], version: 'gf-media-frames-9.9'}
    const result = reassembleMediaFrames(frames)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'UNSUPPORTED_VERSION')
  })
})
