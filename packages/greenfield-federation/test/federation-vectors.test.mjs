import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {createHash, createPublicKey, generateKeyPairSync} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {
  applyEnvelope,
  buildEnvelope,
  createReplayState,
  envelopeCanonicalJson,
  envelopeDigest,
  federationEligibility,
  verifyEnvelope,
} from '../dist/index.js'
import {
  canonicalSignableBytes,
  ed25519Sign,
  keyMaySignFederationEnvelope,
  mintNodeId,
  mintPrincipalId,
  uuidv7,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify, mustExcludeFromPublicStreams} from '@modula/greenfield-protocol'

// D01 reference vectors (docs/protocol/vectors/d01-vectors.json), built by
// GF-D01-01. The D03 verifier must accept the D01 reference envelopes.
const d01Vectors = JSON.parse(
  readFileSync(new URL('../../../docs/protocol/vectors/d01-vectors.json', import.meta.url), 'utf8'),
)
// The D01 vectors carry the expected canonical JSON as an 11th field
// (`canonicalJson`) inside `value` — a test artifact, not part of the
// envelope. The envelope itself has exactly the ten D01 fields (schema:
// additionalProperties false), so the verifier rightly rejects the raw
// vector object as MALFORMED; strip the artifact before verifying.
function vectorEnvelope(name) {
  const vector = d01Vectors.vectors.find(entry => entry.name === name)
  const {canonicalJson: _canonicalJson, ...envelope} = vector.value
  return envelope
}
const d01VectorByName = new Map(d01Vectors.vectors.map(vector => [vector.name, vectorEnvelope(vector.name)]))
const d01TestKeyDerBase64 = createPublicKey(d01Vectors.test_public_key_pem)
  .export({format: 'der', type: 'spki'})
  .toString('base64')
const d01Directory = {
  nodeId: 'test-node-a',
  keys: [
    {
      keyId: 'd01-test-node-key',
      purpose: 'NODE_IDENTITY',
      algorithm: 'Ed25519',
      publicKeyDerBase64: d01TestKeyDerBase64,
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: null,
      state: 'ACTIVE',
      rotatedFromKeyId: null,
      rotatedAt: null,
    },
  ],
}

function makeNodeKeyPair(keyId = 'node-key-1') {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = publicKey.export({format: 'der', type: 'spki'}).toString('base64')
  return {privateKey, publicKeyDerBase64, keyId}
}

function nodeKeyDescriptor(pair, state = 'ACTIVE', rotatedAt = null) {
  return {
    keyId: pair.keyId,
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: pair.publicKeyDerBase64,
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state,
    rotatedFromKeyId: null,
    rotatedAt,
  }
}

function makeDirectory(nodeId, keys) {
  return {nodeId, keys}
}

function makeEnvelopeInput(nodeId, principalId, aggregateId, sequence, privacy = 'public') {
  return {
    eventId: uuidv7(),
    originNodeId: nodeId,
    principalId,
    aggregateId,
    sequence,
    privacyClassification: privacy,
    expiry: '2030-01-01T00:00:00.000Z',
  }
}

describe('D03 federation envelope (GF-D01-01 reference vectors)', () => {
  it('D03-VEC-01 envelope-minimal verifies', () => {
    // Cross-check: my canonicaliser reproduces D01's recorded canonical JSON exactly.
    const minimalVector = d01Vectors.vectors.find(vector => vector.name === 'envelope-minimal')
    const {digest: _digest, signature: _signature, ...unsigned} = d01VectorByName.get('envelope-minimal')
    assert.equal(envelopeCanonicalJson(unsigned), minimalVector.value.canonicalJson)
    const result = verifyEnvelope(d01VectorByName.get('envelope-minimal'), d01Directory)
    assert.equal(result.valid, true)
    assert.equal(result.keyId, 'd01-test-node-key')
  })

  it('D03-VEC-02 envelope-key-order verifies with the same digest as envelope-minimal', () => {
    const minimal = d01VectorByName.get('envelope-minimal')
    const keyOrder = d01VectorByName.get('envelope-key-order')
    assert.equal(keyOrder.digest, minimal.digest)
    assert.equal(keyOrder.signature, minimal.signature)
    assert.equal(verifyEnvelope(keyOrder, d01Directory).valid, true)
  })

  it('D03-VEC-03 envelope-private verifies, and private is excluded from public streams', () => {
    assert.equal(verifyEnvelope(d01VectorByName.get('envelope-private'), d01Directory).valid, true)
    assert.equal(mustExcludeFromPublicStreams('private'), true)
    assert.equal(mustExcludeFromPublicStreams('public'), false)
  })

  it('D03-VEC-04 envelope-expired is rejected EXPIRED', () => {
    const result = verifyEnvelope(d01VectorByName.get('envelope-expired'), d01Directory)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'EXPIRED')
  })

  it('D03-VEC-05 envelope-tampered is rejected DIGEST_MISMATCH', () => {
    const result = verifyEnvelope(d01VectorByName.get('envelope-tampered'), d01Directory)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'DIGEST_MISMATCH')
  })

  it('D03-VEC-06 transfer-contract-minimal is not an envelope, but its canonical form hashes per D01', () => {
    // transfer-contract-minimal is a transfer-contract object, not an
    // envelope: the verifier must reject it (MALFORMED), never accept a
    // contract as an envelope. The D03-relevant check is the shared
    // canonicaliser: it must reproduce D01's recorded canonical JSON and
    // SHA-256 for this object exactly.
    const vector = d01Vectors.vectors.find(entry => entry.name === 'transfer-contract-minimal')
    const contract = d01VectorByName.get('transfer-contract-minimal')
    assert.equal(verifyEnvelope(contract, d01Directory).reason, 'MALFORMED')
    assert.equal(canonicalJsonStringify(contract), vector.canonicalJson)
    assert.equal(
      createHash('sha256').update(Buffer.from(vector.canonicalJson, 'utf8')).digest('hex'),
      vector.sha256Hex,
    )
  })
})

describe('D03 build / verify round-trip', () => {
  it('D03-VEC-07 buildEnvelope signs and verifyEnvelope accepts; digest and signature are deterministic', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const first = buildEnvelope(input, pair.privateKey, nodeKeyDescriptor(pair))
    const second = buildEnvelope(input, pair.privateKey, nodeKeyDescriptor(pair))
    assert.equal(first.digest, second.digest)
    assert.equal(first.signature, second.signature)
    const {digest: _digest, signature: _signature, ...unsigned} = first
    assert.equal(first.digest, envelopeDigest(unsigned))
    assert.ok(!('key_id' in first), 'the D01 envelope carries no key id')
    const result = verifyEnvelope(first, directory)
    assert.equal(result.valid, true)
    assert.equal(result.keyId, pair.keyId)
  })

  it('D03-VEC-08 buildEnvelope refuses a delegation key (WRONG_KEY_PURPOSE)', () => {
    const nodeId = mintNodeId()
    const delegation = makeNodeKeyPair('delegation-key-1')
    const delegationDescriptor = {
      ...nodeKeyDescriptor(delegation),
      purpose: 'IDENTITY_DELEGATION',
      keyId: 'delegation-key-1',
    }
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    assert.throws(
      () => buildEnvelope(input, delegation.privateKey, delegationDescriptor),
      error => error.reason === 'WRONG_KEY_PURPOSE',
    )
  })

  it('D03-VEC-09 a signature made by a delegation key verifies as WRONG_KEY_PURPOSE, not BAD_SIGNATURE', () => {
    const nodeId = mintNodeId()
    const nodePair = makeNodeKeyPair()
    const delegationPair = makeNodeKeyPair('delegation-key-1')
    const directory = makeDirectory(nodeId, [
      nodeKeyDescriptor(nodePair),
      {
        ...nodeKeyDescriptor(delegationPair),
        purpose: 'IDENTITY_DELEGATION',
        keyId: 'delegation-key-1',
      },
    ])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const nodeEnvelope = buildEnvelope(input, nodePair.privateKey, nodeKeyDescriptor(nodePair))
    const {digest: _digest, signature: _signature, ...unsigned} = nodeEnvelope
    const envelope = {
      ...unsigned,
      digest: envelopeDigest(unsigned),
      signature: ed25519Sign(delegationPair.privateKey, canonicalSignableBytes(unsigned)),
    }
    const result = verifyEnvelope(envelope, directory)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'WRONG_KEY_PURPOSE')
  })

  it('D03-VEC-10 a tampered signature is BAD_SIGNATURE; a tampered field is DIGEST_MISMATCH', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const envelope = buildEnvelope(input, pair.privateKey, nodeKeyDescriptor(pair))
    // Flip the first character (a data character, never padding): the
    // base64 shape stays valid, so this must fail as BAD_SIGNATURE, not
    // MALFORMED. (Flipping a trailing '=' would only test the shape check.)
    const badSignature = {
      ...envelope,
      signature: `${envelope.signature[0] === 'A' ? 'B' : 'A'}${envelope.signature.slice(1)}`,
    }
    assert.equal(verifyEnvelope(badSignature, directory).reason, 'BAD_SIGNATURE')
    const badField = {...envelope, sequence_or_clock: 2}
    assert.equal(verifyEnvelope(badField, directory).reason, 'DIGEST_MISMATCH')
  })

  it('D03-VEC-11 wrong version is UNSUPPORTED_VERSION; wrong node is NODE_MISMATCH; no identity key is UNKNOWN_KEY', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const envelope = buildEnvelope(input, pair.privateKey, nodeKeyDescriptor(pair))
    assert.equal(
      verifyEnvelope({...envelope, protocol_version: 'gf-fed-0.9'}, directory).reason,
      'UNSUPPORTED_VERSION',
    )
    assert.equal(
      verifyEnvelope(envelope, makeDirectory(mintNodeId(), [nodeKeyDescriptor(pair)])).reason,
      'NODE_MISMATCH',
    )
    assert.equal(
      verifyEnvelope(envelope, makeDirectory(nodeId, [])).reason,
      'UNKNOWN_KEY',
    )
  })

  it('D03-VEC-12 malformed envelopes are MALFORMED (missing field, extra field, bad uuid, sequence 0)', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const envelope = buildEnvelope(input, pair.privateKey, nodeKeyDescriptor(pair))
    const {signature: _signature, ...missingSignature} = envelope
    assert.equal(verifyEnvelope(missingSignature, directory).reason, 'MALFORMED')
    assert.equal(verifyEnvelope({...envelope, extra: 'no'}, directory).reason, 'MALFORMED')
    assert.equal(verifyEnvelope({...envelope, event_id: 'not-a-uuid'}, directory).reason, 'MALFORMED')
    assert.equal(verifyEnvelope({...envelope, sequence_or_clock: 0}, directory).reason, 'MALFORMED')
    assert.equal(verifyEnvelope('not an envelope', directory).reason, 'MALFORMED')
  })

  it('D03-VEC-12b sequences beyond the safe-integer range are MALFORMED at build and on the wire', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const aggregateId = uuidv7()
    const unsafeSequence = Number.MAX_SAFE_INTEGER + 1
    const unsafeInput = makeEnvelopeInput(nodeId, mintPrincipalId(), aggregateId, unsafeSequence)
    assert.throws(
      () => buildEnvelope(unsafeInput, pair.privateKey, nodeKeyDescriptor(pair)),
      error => error.reason === 'MALFORMED',
    )
    const envelope = buildEnvelope(
      makeEnvelopeInput(nodeId, mintPrincipalId(), aggregateId, 1),
      pair.privateKey,
      nodeKeyDescriptor(pair),
    )
    assert.equal(
      verifyEnvelope({...envelope, sequence_or_clock: unsafeSequence}, directory).reason,
      'MALFORMED',
    )
    const maxSafeEnvelope = buildEnvelope(
      makeEnvelopeInput(nodeId, mintPrincipalId(), aggregateId, Number.MAX_SAFE_INTEGER),
      pair.privateKey,
      nodeKeyDescriptor(pair),
    )
    assert.equal(verifyEnvelope(maxSafeEnvelope, directory).valid, true)
  })

  it('D03-VEC-13 an envelope past expiry is EXPIRED even with a valid signature', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const envelope = buildEnvelope(
      {...input, expiry: '2020-01-01T00:00:00.000Z'},
      pair.privateKey,
      nodeKeyDescriptor(pair),
    )
    assert.equal(verifyEnvelope(envelope, directory).reason, 'EXPIRED')
  })

  it('D03-VEC-21 an invalid caller clock is refused, never opens an expired envelope or throws', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const expired = buildEnvelope(
      {...input, expiry: '2020-01-01T00:00:00.000Z'},
      pair.privateKey,
      nodeKeyDescriptor(pair),
    )
    const refusal = {valid: false, reason: 'MALFORMED', detail: 'observedAt must be a valid Date'}
    // NaN comparisons are all false, so without the guard the expiry check
    // passed and this expired, validly signed envelope verified.
    assert.deepEqual(verifyEnvelope(expired, directory, new Date(Number.NaN)), refusal)
    // Values without the Date internal slot: a string threw out of the
    // verifier (which promises never to throw), and a forged finite
    // getTime could pick any instant it liked.
    assert.deepEqual(verifyEnvelope(expired, directory, '2026-01-01T00:00:00.000Z'), refusal)
    assert.deepEqual(verifyEnvelope(expired, directory, {getTime: () => 0}), refusal)
    assert.deepEqual(verifyEnvelope(expired, directory, Object.create(Date.prototype)), refusal)
    // A real Date whose own getTime is overridden is read once through
    // Date.prototype, so the override cannot move the clock between the
    // guard and the expiry comparison.
    const shifting = new Date('2026-01-01T00:00:00.000Z')
    shifting.getTime = () => Number.NaN
    assert.equal(verifyEnvelope(expired, directory, shifting).reason, 'EXPIRED')
    // Valid clocks are unchanged: the same envelope verifies before expiry.
    assert.equal(verifyEnvelope(expired, directory, new Date('2019-01-01T00:00:00.000Z')).valid, true)
  })
})

describe('D03 key rotation', () => {
  it('D03-VEC-14 a rotated key verifies inside the 7-day grace window', () => {
    const nodeId = mintNodeId()
    const oldPair = makeNodeKeyPair('node-key-old')
    const newPair = makeNodeKeyPair('node-key-new')
    const oldDescriptor = nodeKeyDescriptor(oldPair, 'ROTATED', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
    const directory = makeDirectory(nodeId, [oldDescriptor, nodeKeyDescriptor(newPair)])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const envelope = buildEnvelope(input, oldPair.privateKey, {
      ...oldDescriptor,
      state: 'ACTIVE',
    })
    const result = verifyEnvelope(envelope, directory)
    assert.equal(result.valid, true)
    assert.equal(result.keyId, 'node-key-old')
  })

  it('D03-VEC-15 a rotated key past the grace window is KEY_ROTATED_EXPIRED', () => {
    const nodeId = mintNodeId()
    const oldPair = makeNodeKeyPair('node-key-old')
    const oldDescriptor = nodeKeyDescriptor(
      oldPair,
      'ROTATED',
      new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    )
    const directory = makeDirectory(nodeId, [oldDescriptor])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const envelope = buildEnvelope(input, oldPair.privateKey, {...oldDescriptor, state: 'ACTIVE'})
    assert.equal(verifyEnvelope(envelope, directory).reason, 'KEY_ROTATED_EXPIRED')
  })

  it('D03-VEC-16 a revoked node key verifies nothing (KEY_REVOKED)', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const revokedDescriptor = nodeKeyDescriptor(pair, 'REVOKED')
    const directory = makeDirectory(nodeId, [revokedDescriptor])
    const input = makeEnvelopeInput(nodeId, mintPrincipalId(), uuidv7(), 1)
    const envelope = buildEnvelope(input, pair.privateKey, nodeKeyDescriptor(pair))
    assert.equal(verifyEnvelope(envelope, directory).reason, 'KEY_REVOKED')
  })

  it('D03-VEC-17 only an ACTIVE NODE_IDENTITY key may sign envelopes', () => {
    const pair = makeNodeKeyPair()
    assert.equal(keyMaySignFederationEnvelope(nodeKeyDescriptor(pair, 'ACTIVE')), true)
    assert.equal(keyMaySignFederationEnvelope(nodeKeyDescriptor(pair, 'ROTATED')), false)
    assert.equal(keyMaySignFederationEnvelope(nodeKeyDescriptor(pair, 'REVOKED')), false)
    assert.equal(
      keyMaySignFederationEnvelope({...nodeKeyDescriptor(pair), purpose: 'IDENTITY_DELEGATION'}),
      false,
    )
    assert.equal(
      keyMaySignFederationEnvelope({...nodeKeyDescriptor(pair), purpose: 'PUBLISHER_RELEASE'}),
      false,
    )
    assert.equal(
      keyMaySignFederationEnvelope({...nodeKeyDescriptor(pair), purpose: 'SETTLEMENT'}),
      false,
    )
  })
})

describe('D03 eligibility', () => {
  it('D03-VEC-18 only notification.follow with public/followers privacy is eligible', () => {
    assert.deepEqual(federationEligibility('notification.follow', 'public'), {eligible: true})
    assert.deepEqual(federationEligibility('notification.follow', 'followers'), {eligible: true})
    assert.equal(federationEligibility('notification.follow', 'private').reason, 'BAD_PRIVACY')
    assert.equal(federationEligibility('notification.follow', 'teams').reason, 'BAD_PRIVACY')
    assert.equal(federationEligibility('notification.follow', 'system').reason, 'BAD_PRIVACY')
    assert.equal(federationEligibility('search.index.post', 'public').reason, 'NOT_ELIGIBLE')
    assert.equal(federationEligibility('notification.mention', 'public').reason, 'NOT_ELIGIBLE')
  })
})

describe('D03 idempotent replay', () => {
  it('D03-VEC-19 apply, duplicate, gap, fill, replay', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const state = createReplayState()
    const aggregateId = uuidv7()
    const principalId = mintPrincipalId()
    const sign = sequence => buildEnvelope(
      makeEnvelopeInput(nodeId, principalId, aggregateId, sequence),
      pair.privateKey,
      nodeKeyDescriptor(pair),
    )
    const first = sign(1)
    const second = sign(2)
    const third = sign(3)
    const fourth = sign(4)
    const fifth = sign(5)
    assert.equal(applyEnvelope(state, first, directory).outcome, 'applied')
    assert.equal(applyEnvelope(state, second, directory).outcome, 'applied')
    assert.equal(applyEnvelope(state, third, directory).outcome, 'applied')
    const replay = applyEnvelope(state, second, directory)
    assert.equal(replay.outcome, 'duplicate')
    assert.equal(replay.reason, 'EVENT_REPLAY')
    const gap = applyEnvelope(state, fifth, directory)
    assert.equal(gap.outcome, 'held')
    assert.equal(gap.reason, 'SEQUENCE_GAP')
    assert.equal(gap.expectedSequence, 4)
    assert.equal(applyEnvelope(state, fourth, directory).outcome, 'applied')
    assert.equal(applyEnvelope(state, fifth, directory).outcome, 'applied')
    const sequenceReplay = applyEnvelope(state, sign(2), directory)
    assert.equal(sequenceReplay.outcome, 'duplicate')
    assert.equal(sequenceReplay.reason, 'SEQUENCE_REPLAY')
  })

  it('D03-VEC-20 a private envelope is rejected on a public channel and applies on a private channel', () => {
    const nodeId = mintNodeId()
    const pair = makeNodeKeyPair()
    const directory = makeDirectory(nodeId, [nodeKeyDescriptor(pair)])
    const state = createReplayState()
    const aggregateId = uuidv7()
    const envelope = buildEnvelope(
      makeEnvelopeInput(nodeId, mintPrincipalId(), aggregateId, 1, 'private'),
      pair.privateKey,
      nodeKeyDescriptor(pair),
    )
    const publicResult = applyEnvelope(state, envelope, directory, new Date(), 'public')
    assert.equal(publicResult.outcome, 'rejected')
    assert.equal(publicResult.reason, 'BAD_PRIVACY')
    const privateResult = applyEnvelope(state, envelope, directory, new Date(), 'private')
    assert.equal(privateResult.outcome, 'applied')
  })
})
