import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {createHash, generateKeyPairSync, verify} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  FEDERATION_PROTOCOL_VERSION,
  buildEnvelope,
  verifyEnvelope,
} from '@modula/greenfield-federation'
import {
  canonicalJsonStringify,
  mustExcludeFromPublicStreams,
} from '@modula/greenfield-protocol'
import {
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  uuidv7,
} from '@modula/greenfield-identity'
import {
  generateTransportNonce,
  payloadDigest,
  signPayloadBinding,
  verifyDeliveryFrame,
} from '../dist/index.js'

// GF-D06-01 Child C — envelope v1.1 decision executed as UNCHANGED
// (U5, AC6). Pure tests (node --test, NOT run by CI — same as the D05
// package vectors). Proves the D01 envelope is unchanged: the envelope
// fields are exactly the D01 ten, and the D01 vectors verify as before.
// Reads the committed D01 vectors file; does not rewrite any D01 vector.

const NOW = new Date('2026-12-04T00:00:00.000Z')
const HERE = dirname(fileURLToPath(import.meta.url))
const VECTORS_PATH = join(HERE, '..', '..', '..', 'docs', 'protocol', 'vectors', 'd01-vectors.json')

const D01_ENVELOPE_FIELDS = [
  'protocol_version',
  'event_id',
  'origin_node_id',
  'principal_id',
  'aggregate_id',
  'sequence_or_clock',
  'digest',
  'signature',
  'expiry',
  'privacy_classification',
]

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeKey(keyId, purpose = 'NODE_IDENTITY', state = 'ACTIVE', rotatedAt = null) {
  const pair = generateKeyPairSync('ed25519')
  const descriptor = {
    keyId,
    purpose,
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state,
    rotatedFromKeyId: null,
    rotatedAt,
  }
  return {pair, descriptor}
}

function directoryFor(nodeId, keys) {
  return {nodeId, keys}
}

function makeEnvelope(nodeId, key) {
  return buildEnvelope(
    {
      eventId: uuidv7(),
      originNodeId: nodeId,
      principalId: mintPrincipalId(),
      aggregateId: uuidv7(),
      sequence: 1,
      privacyClassification: 'public',
      expiry: '2030-01-01T00:00:00.000Z',
      now: NOW,
    },
    key.pair.privateKey,
    key.descriptor,
  )
}

/** The eight signed fields of a D01 vector envelope (no digest, no signature, no recorded canonicalJson). */
function unsignedVectorEnvelope(vectorEnvelope) {
  const copy = {...vectorEnvelope}
  delete copy.digest
  delete copy.signature
  delete copy.canonicalJson
  return copy
}

/** Recompute canonical JSON / digest / signature for one D01 vector envelope, as verify-d01-vectors.mjs does. */
function checkVectorEnvelope(vector, publicKeyPem, now) {
  const envelope = vector.value
  const canonical = canonicalJsonStringify(unsignedVectorEnvelope(envelope))
  const digest = sha256Hex(canonical)
  let signatureOk = false
  try {
    signatureOk = verify(null, Buffer.from(canonical, 'utf8'), publicKeyPem, Buffer.from(envelope.signature, 'base64'))
  } catch {
    signatureOk = false
  }
  return {
    canonicalMatches: canonical === envelope.canonicalJson,
    digestMatches: digest === envelope.digest,
    signatureOk,
    expired: new Date(envelope.expiry).getTime() <= now.getTime(),
  }
}

describe('D06-VEC- envelope v1.1 decision: gf-fed-1.0 UNCHANGED (U5, AC6)', () => {
  it('a freshly built envelope has exactly the ten D01 fields — no payload_digest, no issued_at', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const envelope = makeEnvelope(nodeId, key)
    assert.equal(envelope.protocol_version, 'gf-fed-1.0')
    assert.equal(FEDERATION_PROTOCOL_VERSION, 'gf-fed-1.0')
    assert.deepEqual(Object.keys(envelope).sort(), [...D01_ENVELOPE_FIELDS].sort())
    assert.equal('payload_digest' in envelope, false)
    assert.equal('issued_at' in envelope, false)
    const result = verifyEnvelope(envelope, directoryFor(nodeId, [key.descriptor]), NOW)
    assert.equal(result.valid, true)
    assert.equal(result.keyId, 'node-key-1')
  })

  it('an eleventh field is MALFORMED — folding payload_digest or adding issued_at would be a breaking change', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const envelope = makeEnvelope(nodeId, key)
    const withPayloadDigest = {...envelope, payload_digest: payloadDigest({type: 'x'})}
    assert.equal(verifyEnvelope(withPayloadDigest, directoryFor(nodeId, [key.descriptor]), NOW).reason, 'MALFORMED')
    const withIssuedAt = {...envelope, issued_at: '2026-12-04T00:00:00.000Z'}
    assert.equal(verifyEnvelope(withIssuedAt, directoryFor(nodeId, [key.descriptor]), NOW).reason, 'MALFORMED')
    // The D01 schema agrees: additionalProperties false, exactly the ten required fields.
    const schema = JSON.parse(
      readFileSync(join(HERE, '..', '..', '..', 'docs', 'protocol', 'schemas', 'federation-envelope.schema.json'), 'utf8'),
    )
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual([...schema.required].sort(), [...D01_ENVELOPE_FIELDS].sort())
    assert.equal(schema.properties.protocol_version.const, 'gf-fed-1.0')
  })

  it('the payload binding stays detached in the frame (D05-2): the frame verifies while the envelope carries no binding', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const envelope = makeEnvelope(nodeId, key)
    const payload = {type: 'notification.follow', actor: 'alice', target: 'bob'}
    const digest = payloadDigest(payload)
    const frame = {
      protocol_version: 'gf-fed-1.0',
      envelope,
      payload,
      payload_digest: digest,
      payload_signature: signPayloadBinding(envelope.event_id, digest, key.pair.privateKey, key.descriptor),
      transport_nonce: generateTransportNonce(),
    }
    const ok = verifyDeliveryFrame(frame, directoryFor(nodeId, [key.descriptor]), NOW)
    assert.equal(ok.valid, true)
    assert.equal('payload_digest' in frame.envelope, false)
    assert.equal('payload_signature' in frame.envelope, false)
  })
})

describe('D06-VEC- the D01 vectors verify as before (AC6)', () => {
  it('every D01 envelope vector recomputes exactly per its expected outcome', () => {
    const doc = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))
    const vectors = doc.vectors.filter(vector => vector.name.startsWith('envelope-'))
    // The committed 1.0 reference set: five envelope vectors, unchanged.
    assert.deepEqual(
      vectors.map(vector => vector.name).sort(),
      ['envelope-expired', 'envelope-key-order', 'envelope-minimal', 'envelope-private', 'envelope-tampered'],
    )
    const byName = new Map(vectors.map(vector => [vector.name, vector]))
    const minimal = checkVectorEnvelope(byName.get('envelope-minimal'), doc.test_public_key_pem, NOW)
    assert.equal(minimal.canonicalMatches, true)
    assert.equal(minimal.digestMatches, true)
    assert.equal(minimal.signatureOk, true)
    assert.equal(minimal.expired, false)
    // Key order is irrelevant: same logical envelope, byte-identical canonical JSON, digest and signature.
    const keyOrder = byName.get('envelope-key-order')
    assert.equal(keyOrder.value.canonicalJson, byName.get('envelope-minimal').value.canonicalJson)
    assert.equal(keyOrder.value.digest, byName.get('envelope-minimal').value.digest)
    assert.equal(keyOrder.value.signature, byName.get('envelope-minimal').value.signature)
    const keyOrderCheck = checkVectorEnvelope(keyOrder, doc.test_public_key_pem, NOW)
    assert.equal(keyOrderCheck.canonicalMatches, true)
    assert.equal(keyOrderCheck.digestMatches, true)
    assert.equal(keyOrderCheck.signatureOk, true)
    // Private-classified envelope verifies identically and must be excluded from public streams.
    const privateCheck = checkVectorEnvelope(byName.get('envelope-private'), doc.test_public_key_pem, NOW)
    assert.equal(privateCheck.canonicalMatches, true)
    assert.equal(privateCheck.digestMatches, true)
    assert.equal(privateCheck.signatureOk, true)
    assert.equal(privateCheck.expired, false)
    assert.equal(byName.get('envelope-private').expected, 'valid-private')
    assert.equal(mustExcludeFromPublicStreams(byName.get('envelope-private').value.privacy_classification), true)
    // Expired: digest and signature recompute, but expiry is in the past — the verifier must detect it.
    const expiredCheck = checkVectorEnvelope(byName.get('envelope-expired'), doc.test_public_key_pem, NOW)
    assert.equal(expiredCheck.canonicalMatches, true)
    assert.equal(expiredCheck.digestMatches, true)
    assert.equal(expiredCheck.signatureOk, true)
    assert.equal(expiredCheck.expired, true)
    // Tampered: sequence changed after signing — recomputed digest/signature differ from the recorded ones.
    const tamperedCheck = checkVectorEnvelope(byName.get('envelope-tampered'), doc.test_public_key_pem, NOW)
    assert.equal(tamperedCheck.canonicalMatches, false)
    assert.equal(tamperedCheck.digestMatches, false)
    assert.equal(tamperedCheck.signatureOk, false)
  })

  it('the live verifier accepts the D01 envelope-minimal vector under its TEST-ONLY key', () => {
    const doc = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))
    const minimal = doc.vectors.find(vector => vector.name === 'envelope-minimal').value
    // The recorded SPKI PEM holds the DER bytes; publicKeyDerBase64 is that DER, base64.
    const derBase64 = doc.test_public_key_pem
      .replace('-----BEGIN PUBLIC KEY-----', '')
      .replace('-----END PUBLIC KEY-----', '')
      .replace(/\s+/g, '')
    const descriptor = {
      keyId: 'd01-test-key',
      purpose: 'NODE_IDENTITY',
      algorithm: 'Ed25519',
      publicKeyDerBase64: derBase64,
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: null,
      state: 'ACTIVE',
      rotatedFromKeyId: null,
      rotatedAt: null,
    }
    const {canonicalJson, ...envelope} = minimal
    assert.equal(canonicalJson, '{"aggregate_id":"0196a1b2-0000-7000-8000-000000000002","event_id":"0196a1b2-0000-7000-8000-000000000001","expiry":"2030-01-01T00:00:00.000Z","origin_node_id":"test-node-a","principal_id":"principal-test-0001","privacy_classification":"public","protocol_version":"gf-fed-1.0","sequence_or_clock":1}')
    const result = verifyEnvelope(envelope, directoryFor('test-node-a', [descriptor]), NOW)
    assert.equal(result.valid, true)
  })
})
