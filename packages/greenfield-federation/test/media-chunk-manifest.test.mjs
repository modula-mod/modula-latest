import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync} from 'node:crypto'
import {
  MediaChunkManifestError,
  buildMediaChunkManifest,
  openMediaBlob,
  sealMediaBlob,
  verifyMediaChunkManifest,
} from '../dist/index.js'
import {publicKeyDerBase64, uuidv7} from '@modula/greenfield-identity'

// Sealed-blob chunk manifest: a manifest over existing sealed blobs must
// bind chunk order, count, completeness and the one transfer context -
// and nothing else. Fixtures seal real blobs with sealMediaBlob (fresh
// sender Ed25519 identity key + recipient X25519 encryption key, fixed
// clock), exactly like the GF-D08 fixtures in the API test suite.

const NOW = new Date('2026-12-15T00:00:00.000Z')
const SOURCE_NODE_ID = 'node-source-1'
const RECIPIENT_NODE_ID = 'node-recipient-1'
const PRINCIPAL_ID = 'principal-1'
const CONTEXT_ID = 'migration-1'
const OTHER_CONTEXT_ID = 'migration-2'

function senderKey() {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey,
    descriptor: {
      keyId: 'node-key-1',
      purpose: 'NODE_IDENTITY',
      algorithm: 'Ed25519',
      publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: null,
      state: 'ACTIVE',
      rotatedFromKeyId: null,
      rotatedAt: null,
    },
  }
}

function recipientKey() {
  const pair = generateKeyPairSync('x25519')
  return {
    privateKey: pair.privateKey,
    descriptor: {
      nodeId: RECIPIENT_NODE_ID,
      keyId: 'enc-key-1',
      purpose: 'NODE_ENCRYPTION',
      algorithm: 'X25519',
      publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: null,
      state: 'ACTIVE',
    },
  }
}

const sender = senderKey()
const recipient = recipientKey()
let blobCounter = 0

function sealChunk(text, contextId = CONTEXT_ID) {
  blobCounter += 1
  return sealMediaBlob(
    {
      plaintext: Buffer.from(text),
      blobId: `blob-${blobCounter}-${uuidv7(NOW.getTime() + blobCounter)}`,
      contextId,
      principalId: PRINCIPAL_ID,
      sourceNodeId: SOURCE_NODE_ID,
      recipientKey: recipient.descriptor,
      now: NOW,
    },
    sender.privateKey,
    sender.descriptor,
  )
}

function sealTransfer(texts, contextId = CONTEXT_ID) {
  return texts.map(text => sealChunk(text, contextId))
}

function openChunk(chunk) {
  return openMediaBlob({
    header: chunk.header,
    ciphertext: chunk.ciphertext,
    senderDirectory: {nodeId: SOURCE_NODE_ID, keys: [sender.descriptor]},
    recipientKey: recipient.descriptor,
    recipientPrivateKey: recipient.privateKey,
    expectedContextId: CONTEXT_ID,
    observedAt: NOW,
  })
}

function refusal(result) {
  assert.equal(result.valid, false, `expected refusal, got ${JSON.stringify(result)}`)
  return result.reason
}

describe('media chunk manifest', () => {
  it('round-trips: build, verify, and reassemble the plaintext in order', () => {
    const parts = ['first chunk of the photo, ', 'second chunk of the photo, ', 'third and last chunk.']
    const chunks = sealTransfer(parts)
    const manifest = buildMediaChunkManifest(chunks)
    assert.equal(manifest.version, 'gf-media-chunks-1.0')
    assert.equal(manifest.context_id, CONTEXT_ID)
    assert.equal(manifest.chunk_count, 3)
    assert.deepEqual(
      manifest.chunks.map(entry => entry.blob_id),
      chunks.map(chunk => chunk.header.blob_id),
    )
    assert.deepEqual(
      manifest.chunks.map(entry => entry.ciphertext_sha256),
      chunks.map(chunk => chunk.header.ciphertext_sha256),
    )
    const verified = verifyMediaChunkManifest(manifest, chunks)
    assert.equal(verified.valid, true)
    const reassembled = verified.chunks.map(chunk => {
      const opened = openChunk(chunk)
      assert.equal(opened.valid, true)
      return opened.plaintext.toString('utf8')
    })
    assert.equal(reassembled.join(''), parts.join(''))
    // A manifest survives a JSON round-trip (it is a wire object).
    const revived = verifyMediaChunkManifest(JSON.parse(JSON.stringify(manifest)), chunks)
    assert.equal(revived.valid, true)
  })

  it('refuses reordered chunks', () => {
    const chunks = sealTransfer(['a', 'b', 'c'])
    const manifest = buildMediaChunkManifest(chunks)
    const reordered = [chunks[1], chunks[0], chunks[2]]
    assert.equal(refusal(verifyMediaChunkManifest(manifest, reordered)), 'CHUNK_OUT_OF_ORDER')
  })

  it('refuses a duplicated chunk', () => {
    const chunks = sealTransfer(['a', 'b', 'c'])
    const manifest = buildMediaChunkManifest(chunks)
    const duplicated = [chunks[0], chunks[1], chunks[1]]
    assert.equal(refusal(verifyMediaChunkManifest(manifest, duplicated)), 'DUPLICATE_CHUNK')
  })

  it('refuses a dropped (missing) chunk', () => {
    const chunks = sealTransfer(['a', 'b', 'c'])
    const manifest = buildMediaChunkManifest(chunks)
    assert.equal(refusal(verifyMediaChunkManifest(manifest, chunks.slice(0, 2))), 'MISSING_CHUNK')
  })

  it('refuses an extra chunk', () => {
    const chunks = sealTransfer(['a', 'b', 'c'])
    const manifest = buildMediaChunkManifest(chunks)
    const withExtra = [...chunks, sealChunk('d')]
    assert.equal(refusal(verifyMediaChunkManifest(manifest, withExtra)), 'EXTRA_CHUNK')
  })

  it('refuses a chunk substituted from another transfer context', () => {
    const chunks = sealTransfer(['a', 'b', 'c'])
    const manifest = buildMediaChunkManifest(chunks)
    const foreign = sealChunk('b-but-from-another-transfer', OTHER_CONTEXT_ID)
    const substituted = [chunks[0], foreign, chunks[2]]
    assert.equal(refusal(verifyMediaChunkManifest(manifest, substituted)), 'CONTEXT_MISMATCH')
  })

  it('refuses tampered ciphertext even under the right blob id', () => {
    const chunks = sealTransfer(['a', 'b', 'c'])
    const manifest = buildMediaChunkManifest(chunks)
    const tamperedCiphertext = Buffer.from(chunks[1].ciphertext)
    tamperedCiphertext[0] ^= 0xff
    const tampered = {header: chunks[1].header, ciphertext: tamperedCiphertext}
    assert.equal(
      refusal(verifyMediaChunkManifest(manifest, [chunks[0], tampered, chunks[2]])),
      'CIPHERTEXT_MISMATCH',
    )
  })

  it('build refuses mixed contexts and duplicate blob ids, and verify refuses a malformed manifest', () => {
    const mixed = [...sealTransfer(['a', 'b']), sealChunk('c', OTHER_CONTEXT_ID)]
    assert.throws(
      () => buildMediaChunkManifest(mixed),
      error => error instanceof MediaChunkManifestError && error.reason === 'CONTEXT_MISMATCH',
    )
    const chunks = sealTransfer(['a', 'b'])
    assert.throws(
      () => buildMediaChunkManifest([chunks[0], chunks[0]]),
      error => error instanceof MediaChunkManifestError && error.reason === 'DUPLICATE_CHUNK',
    )
    assert.throws(
      () => buildMediaChunkManifest([]),
      error => error instanceof MediaChunkManifestError && error.reason === 'MALFORMED',
    )
    const manifest = buildMediaChunkManifest(chunks)
    assert.equal(refusal(verifyMediaChunkManifest({...manifest, chunk_count: 3}, chunks)), 'MALFORMED')
    assert.equal(
      refusal(verifyMediaChunkManifest({...manifest, version: 'gf-media-chunks-9.9'}, chunks)),
      'UNSUPPORTED_VERSION',
    )
    assert.equal(refusal(verifyMediaChunkManifest(null, chunks)), 'MALFORMED')
  })
})
