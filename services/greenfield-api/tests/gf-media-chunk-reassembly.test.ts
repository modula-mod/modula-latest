import {describe, expect, it} from 'vitest'
import {
  MEDIA_CHUNK_MANIFEST_VERSION,
  type MediaChunkManifest,
} from '../../../packages/greenfield-federation/src/media-chunk-manifest.js'
import {
  MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS,
  MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED,
  planMediaChunkReassembly,
  MediaChunkReassemblyError,
  type ReceivedMediaChunkRef,
} from '../../../packages/greenfield-federation/src/media-chunk-reassembly.js'

/**
 * Media chunk reassembly planner: pure planning over a chunk
 * manifest's expected entries and the header fields (blob id +
 * declared ciphertext digest) of the chunks received so far. No
 * sealed blobs, no keys, no decryption, no store — the manifests and
 * received refs here are plain fixtures carrying only the fields the
 * planner reads.
 */

const CONTEXT = 'gf-media-transfer:123e4567-e89b-77d3-a456-426614174000'
const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const DIGEST_C = 'c'.repeat(64)
const DIGEST_D = 'd'.repeat(64)
const DIGEST_X = 'e'.repeat(64)

function entry(blobId: string, digest: string): ReceivedMediaChunkRef {
  return {blob_id: blobId, ciphertext_sha256: digest}
}

function makeManifest(entries: ReceivedMediaChunkRef[], overrides: Partial<MediaChunkManifest> = {}): MediaChunkManifest {
  return {
    version: MEDIA_CHUNK_MANIFEST_VERSION,
    context_id: CONTEXT,
    chunk_count: entries.length,
    chunks: entries.map(e => ({...e})),
    ...overrides,
  }
}

const THREE = makeManifest([
  entry('blob-0', DIGEST_A),
  entry('blob-1', DIGEST_B),
  entry('blob-2', DIGEST_C),
])

function expectError(fn: () => unknown, reason: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(MediaChunkReassemblyError)
    expect((error as MediaChunkReassemblyError).reason).toBe(reason)
    return
  }
  throw new Error(`expected MediaChunkReassemblyError (${reason}), but nothing was thrown`)
}

describe('planMediaChunkReassembly complete', () => {
  it('completes when every chunk arrives exactly once, in order', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_A), entry('blob-1', DIGEST_B), entry('blob-2', DIGEST_C)],
    })
    expect(plan.status).toBe('complete')
    expect(plan.contextId).toBe(CONTEXT)
    expect(plan.version).toBe(MEDIA_CHUNK_MANIFEST_VERSION)
    expect(plan.chunkCount).toBe(3)
    expect(plan.receivedCount).toBe(3)
    expect(plan.reassemblyOrder).toEqual([
      {index: 0, blob_id: 'blob-0', ciphertext_sha256: DIGEST_A},
      {index: 1, blob_id: 'blob-1', ciphertext_sha256: DIGEST_B},
      {index: 2, blob_id: 'blob-2', ciphertext_sha256: DIGEST_C},
    ])
    expect(plan.missingIndices).toEqual([])
    expect(plan.duplicateBlobIds).toEqual([])
    expect(plan.mismatches).toEqual([])
    expect(plan.unexpected).toEqual([])
  })

  it('completes with the reassembly list in manifest order when chunks arrive out of order', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-2', DIGEST_C), entry('blob-0', DIGEST_A), entry('blob-1', DIGEST_B)],
    })
    expect(plan.status).toBe('complete')
    expect(plan.reassemblyOrder.map(step => step.blob_id)).toEqual(['blob-0', 'blob-1', 'blob-2'])
    expect(plan.reassemblyOrder.map(step => step.index)).toEqual([0, 1, 2])
  })

  it('completes a single-chunk transfer', () => {
    const plan = planMediaChunkReassembly({
      manifest: makeManifest([entry('only', DIGEST_A)]),
      received: [entry('only', DIGEST_A)],
    })
    expect(plan.status).toBe('complete')
    expect(plan.reassemblyOrder).toEqual([{index: 0, blob_id: 'only', ciphertext_sha256: DIGEST_A}])
  })

  it('completes an empty manifest with nothing received, with an empty reassembly list', () => {
    const plan = planMediaChunkReassembly({manifest: makeManifest([]), received: []})
    expect(plan.status).toBe('complete')
    expect(plan.chunkCount).toBe(0)
    expect(plan.receivedCount).toBe(0)
    expect(plan.reassemblyOrder).toEqual([])
    expect(plan.missingIndices).toEqual([])
  })
})

describe('planMediaChunkReassembly incomplete', () => {
  it('reports the exact missing indices when nothing has arrived', () => {
    const plan = planMediaChunkReassembly({manifest: THREE, received: []})
    expect(plan.status).toBe('incomplete')
    expect(plan.missingIndices).toEqual([0, 1, 2])
    expect(plan.missingBlobIds).toEqual(['blob-0', 'blob-1', 'blob-2'])
    expect(plan.reassemblyOrder).toEqual([])
  })

  it('reports exactly the one missing index when all but one chunk arrived', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_A), entry('blob-2', DIGEST_C)],
    })
    expect(plan.status).toBe('incomplete')
    expect(plan.missingIndices).toEqual([1])
    expect(plan.missingBlobIds).toEqual(['blob-1'])
    expect(plan.reassemblyOrder).toEqual([])
  })

  it('reports a single-chunk transfer with nothing received as incomplete at index 0', () => {
    const plan = planMediaChunkReassembly({manifest: makeManifest([entry('only', DIGEST_A)]), received: []})
    expect(plan.status).toBe('incomplete')
    expect(plan.missingIndices).toEqual([0])
  })
})

describe('planMediaChunkReassembly duplicate-received', () => {
  it('reports a duplicate received with the same digest', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [
        entry('blob-0', DIGEST_A),
        entry('blob-1', DIGEST_B),
        entry('blob-2', DIGEST_C),
        entry('blob-1', DIGEST_B),
      ],
    })
    expect(plan.status).toBe('duplicate-received')
    expect(plan.duplicateBlobIds).toEqual(['blob-1'])
    expect(plan.receivedCount).toBe(4)
    expect(plan.mismatches).toEqual([])
    expect(plan.missingIndices).toEqual([])
    expect(plan.reassemblyOrder).toEqual([])
  })

  it('reports a duplicate received with a different digest as duplicate, and records the mismatch too', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [
        entry('blob-0', DIGEST_A),
        entry('blob-1', DIGEST_B),
        entry('blob-2', DIGEST_C),
        entry('blob-1', DIGEST_X),
      ],
    })
    expect(plan.status).toBe('duplicate-received')
    expect(plan.duplicateBlobIds).toEqual(['blob-1'])
    expect(plan.mismatches).toEqual([
      {index: 1, blobId: 'blob-1', expectedCiphertextSha256: DIGEST_B, receivedCiphertextSha256: DIGEST_X},
    ])
    expect(plan.reassemblyOrder).toEqual([])
  })

  it('outranks incompleteness: a duplicate plus a missing chunk is duplicate-received with the missing index still reported', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_A), entry('blob-0', DIGEST_A)],
    })
    expect(plan.status).toBe('duplicate-received')
    expect(plan.missingIndices).toEqual([1, 2])
  })
})

describe('planMediaChunkReassembly digest-mismatch', () => {
  it('reports a received chunk whose digest differs from the manifest entry', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_A), entry('blob-1', DIGEST_X), entry('blob-2', DIGEST_C)],
    })
    expect(plan.status).toBe('digest-mismatch')
    expect(plan.mismatches).toEqual([
      {index: 1, blobId: 'blob-1', expectedCiphertextSha256: DIGEST_B, receivedCiphertextSha256: DIGEST_X},
    ])
    expect(plan.missingIndices).toEqual([])
    expect(plan.reassemblyOrder).toEqual([])
  })

  it('reports every mismatched chunk, not just the first', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_X), entry('blob-1', DIGEST_B), entry('blob-2', DIGEST_D)],
    })
    expect(plan.status).toBe('digest-mismatch')
    expect(plan.mismatches.map(m => m.index)).toEqual([0, 2])
  })

  it('does not count a mismatched chunk as missing', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_X)],
    })
    expect(plan.status).toBe('digest-mismatch')
    expect(plan.missingIndices).toEqual([1, 2])
  })
})

describe('planMediaChunkReassembly unexpected-chunk', () => {
  it('reports a received chunk the manifest does not bind', () => {
    const plan = planMediaChunkReassembly({
      manifest: THREE,
      received: [
        entry('blob-0', DIGEST_A),
        entry('blob-1', DIGEST_B),
        entry('blob-2', DIGEST_C),
        entry('blob-extra', DIGEST_D),
      ],
    })
    expect(plan.status).toBe('unexpected-chunk')
    expect(plan.unexpected).toEqual([{receivedIndex: 3, blobId: 'blob-extra', ciphertextSha256: DIGEST_D}])
    expect(plan.missingIndices).toEqual([])
    expect(plan.reassemblyOrder).toEqual([])
  })

  it('reports any received chunk against an empty manifest as unexpected', () => {
    const plan = planMediaChunkReassembly({manifest: makeManifest([]), received: [entry('blob-0', DIGEST_A)]})
    expect(plan.status).toBe('unexpected-chunk')
    expect(plan.unexpected).toEqual([{receivedIndex: 0, blobId: 'blob-0', ciphertextSha256: DIGEST_A}])
  })

  it('outranks incompleteness but not a digest mismatch', () => {
    const withMissing = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_A), entry('blob-extra', DIGEST_D)],
    })
    expect(withMissing.status).toBe('unexpected-chunk')
    expect(withMissing.missingIndices).toEqual([1, 2])
    const withMismatch = planMediaChunkReassembly({
      manifest: THREE,
      received: [entry('blob-0', DIGEST_X), entry('blob-extra', DIGEST_D)],
    })
    expect(withMismatch.status).toBe('digest-mismatch')
    expect(withMismatch.unexpected).toHaveLength(1)
  })
})

describe('planMediaChunkReassembly fail-closed inputs', () => {
  it('throws on a non-object input or a non-object manifest', () => {
    expectError(() => planMediaChunkReassembly(null as never), 'MALFORMED_INPUT')
    expectError(() => planMediaChunkReassembly({manifest: null as never, received: []}), 'MALFORMED_INPUT')
    expectError(() => planMediaChunkReassembly({manifest: [] as never, received: []}), 'MALFORMED_INPUT')
  })

  it('throws on a received list that is not an array', () => {
    expectError(() => planMediaChunkReassembly({manifest: THREE, received: null as never}), 'MALFORMED_INPUT')
    expectError(() => planMediaChunkReassembly({manifest: THREE, received: undefined as never}), 'MALFORMED_INPUT')
  })

  it('throws on a received entry with an empty blob id or a malformed digest', () => {
    for (const bad of [
      entry('', DIGEST_A),
      entry('blob-0', 'not-a-digest'),
      entry('blob-0', DIGEST_A.toUpperCase()),
      entry('blob-0', DIGEST_A.slice(0, 63)),
      {blob_id: 42, ciphertext_sha256: DIGEST_A},
      null,
      'blob-0',
    ]) {
      expectError(
        () => planMediaChunkReassembly({manifest: THREE, received: [bad as ReceivedMediaChunkRef]}),
        'MALFORMED_INPUT',
      )
    }
  })

  it('throws on a received list above the bound', () => {
    const received = Array.from({length: MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED + 1}, (_, i) =>
      entry(`blob-${i}`, DIGEST_A),
    )
    expectError(() => planMediaChunkReassembly({manifest: THREE, received}), 'MALFORMED_INPUT')
  })

  it('throws on an unsupported manifest version', () => {
    const manifest = makeManifest([entry('blob-0', DIGEST_A)], {
      version: 'gf-media-chunks-9.9' as typeof MEDIA_CHUNK_MANIFEST_VERSION,
    })
    expectError(() => planMediaChunkReassembly({manifest, received: []}), 'INCOHERENT_MANIFEST')
  })

  it('throws on an empty manifest context id', () => {
    const manifest = makeManifest([entry('blob-0', DIGEST_A)], {context_id: ''})
    expectError(() => planMediaChunkReassembly({manifest, received: []}), 'INCOHERENT_MANIFEST')
  })

  it('throws when chunk_count does not match the entry list', () => {
    for (const chunkCount of [0, 2, 4, -1, 1.5]) {
      const manifest = makeManifest([entry('blob-0', DIGEST_A), entry('blob-1', DIGEST_B), entry('blob-2', DIGEST_C)], {
        chunk_count: chunkCount,
      })
      expectError(() => planMediaChunkReassembly({manifest, received: []}), 'INCOHERENT_MANIFEST')
    }
  })

  it('throws on a manifest entry with an empty blob id or a malformed digest', () => {
    expectError(
      () => planMediaChunkReassembly({manifest: makeManifest([entry('', DIGEST_A)]), received: []}),
      'INCOHERENT_MANIFEST',
    )
    expectError(
      () => planMediaChunkReassembly({manifest: makeManifest([entry('blob-0', 'XYZ')]), received: []}),
      'INCOHERENT_MANIFEST',
    )
    expectError(
      () => planMediaChunkReassembly({manifest: makeManifest([null as never]), received: []}),
      'INCOHERENT_MANIFEST',
    )
  })

  it('throws on a manifest that binds the same blob id twice', () => {
    const manifest = makeManifest([entry('blob-0', DIGEST_A), entry('blob-0', DIGEST_B)])
    expectError(
      () => planMediaChunkReassembly({manifest, received: [entry('blob-0', DIGEST_A)]}),
      'INCOHERENT_MANIFEST',
    )
  })

  it('throws on a manifest above the chunk bound', () => {
    const entries = Array.from({length: MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS + 1}, (_, i) =>
      entry(`blob-${i}`, DIGEST_A),
    )
    expectError(() => planMediaChunkReassembly({manifest: makeManifest(entries), received: []}), 'INCOHERENT_MANIFEST')
  })

  it('throws on a manifest whose chunks field is not an array', () => {
    const manifest = makeManifest([entry('blob-0', DIGEST_A)], {chunks: null as never, chunk_count: 1})
    expectError(() => planMediaChunkReassembly({manifest, received: []}), 'INCOHERENT_MANIFEST')
  })

  it('bounds are echoed on the plan', () => {
    const plan = planMediaChunkReassembly({manifest: THREE, received: []})
    expect(plan.maxChunks).toBe(MEDIA_CHUNK_REASSEMBLY_MAX_CHUNKS)
    expect(plan.maxReceived).toBe(MEDIA_CHUNK_REASSEMBLY_MAX_RECEIVED)
  })
})
