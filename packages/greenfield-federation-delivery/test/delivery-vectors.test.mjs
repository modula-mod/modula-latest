import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {createHash, generateKeyPairSync} from 'node:crypto'
import {
  FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
  TokenBucket,
  backoffMsForAttempt,
  buildAck,
  generateTransportNonce,
  isRetryableRejectionReason,
  isTerminalRejectionReason,
  manifestDigest,
  payloadDigest,
  resolvePeer,
  signPayloadBinding,
  verifyAck,
  verifyDeliveryFrame,
  verifyDirectoryDocument,
  verifyDiscoveryRecord,
  verifyManifest,
} from '../dist/index.js'
import {buildEnvelope} from '@modula/greenfield-federation'
import {
  canonicalSignableBytes,
  ed25519Sign,
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  uuidv7,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

// GF-D05-01 vectors. Pure tests (node --test, NOT run by CI — same as
// D02/D03 package tests). The database-backed two-node proof lives in
// services/greenfield-api/tests/gf-d05-delivery-proof.integration.test.ts.

const NOW = new Date('2026-12-04T00:00:00.000Z')
const ISSUED = '2026-12-03T22:00:00.000Z'
const MANIFEST_EXPIRES = '2026-12-10T22:00:00.000Z'
const DAY = '2026-12-05T00:00:00.000Z'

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

function signBytes(privateKey, payload) {
  return ed25519Sign(privateKey, canonicalSignableBytes(payload))
}

function makeManifest(nodeId, key, overrides = {}) {
  const payload = {
    protocol_version: 'greenfield-node-manifest/1.0',
    node_id: nodeId,
    short_name: 'proof-b',
    key_id: key.descriptor.keyId,
    operator: {name: 'Test Operator', contact: 'operator@test.modula'},
    api_base_url: 'http://127.0.0.1:4120',
    tls_fingerprint: null,
    key_directory: directoryFor(nodeId, [key.descriptor]),
    capabilities: {
      protocol_versions: ['gf-fed-1.0'],
      domains: ['profile', 'posts', 'follows'],
      max_envelope_bytes: FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: '0000000000000000000000000000000000000000',
    issued_at: ISSUED,
    expires_at: MANIFEST_EXPIRES,
    previous_manifest_hash: null,
    local_proof: true,
    ...overrides,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = signBytes(key.pair.privateKey, payload)
  return {...payload, digest, signature}
}

function makeRecord(nodeId, manifest, overrides = {}) {
  return {
    node_id: nodeId,
    short_name: 'proof-b',
    manifest_digest: `sha256:${manifestDigest(manifest)}`,
    manifest_expires_at: MANIFEST_EXPIRES,
    status: 'certified',
    trust_level: 'certified',
    operator: {name: 'Test Operator', contact: 'operator@test.modula'},
    api_base_url: manifest.api_base_url,
    capabilities: manifest.capabilities,
    registered_at: ISSUED,
    certified_at: ISSUED,
    suspended_at: null,
    suspension_reason: null,
    revoked_at: null,
    revocation_reason: null,
    retired_at: null,
    record_expires_at: DAY,
    ...overrides,
  }
}

function makeDirectoryDocument(records, master, overrides = {}) {
  const payload = {
    protocol_version: 'greenfield-directory-document/1.0',
    records,
    issued_at: '2026-12-04T00:00:00.000Z',
    expires_at: DAY,
    signer_key_id: master.descriptor.keyId,
    ...overrides,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = signBytes(master.pair.privateKey, payload)
  return {...payload, digest, signature}
}

function makeDiscoveryRecord(principalId, homeNodeId, manifest, master, overrides = {}) {
  const payload = {
    protocol_version: 'greenfield-discovery-record/1.0',
    signer_key_id: master.descriptor.keyId,
    principal_id: principalId,
    home_node_id: homeNodeId,
    authority_epoch: 1,
    node_api_base_url: manifest.api_base_url,
    node_manifest_digest: `sha256:${manifestDigest(manifest)}`,
    capabilities: manifest.capabilities,
    issued_at: '2026-12-04T00:00:00.000Z',
    expires_at: DAY,
    ...overrides,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = signBytes(master.pair.privateKey, payload)
  return {...payload, digest, signature}
}

describe('D05-VEC- payload binding (D05-2, AC4)', () => {
  it('a valid frame verifies; a tampered payload is caught before application', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const envelope = buildEnvelope(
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
    // Tamper the payload in transit: digest no longer matches.
    const tampered = {...frame, payload: {type: 'notification.follow', actor: 'mallory', target: 'bob'}}
    const bad = verifyDeliveryFrame(tampered, directoryFor(nodeId, [key.descriptor]), NOW)
    assert.equal(bad.valid, false)
    assert.equal(bad.reason, 'PAYLOAD_DIGEST_MISMATCH')
    // Tamper the digest and re-sign nothing: the signature no longer matches.
    const badSig = {...frame, payload_digest: payloadDigest({type: 'x'}), payload: {type: 'x'}}
    const bad2 = verifyDeliveryFrame(badSig, directoryFor(nodeId, [key.descriptor]), NOW)
    assert.equal(bad2.valid, false)
    assert.equal(bad2.reason, 'PAYLOAD_SIGNATURE_INVALID')
  })

  it('a payload signed by a non-NODE_IDENTITY key is WRONG_KEY_PURPOSE, not a bad signature', () => {
    const nodeId = mintNodeId()
    const nodeKey = makeKey('node-key-1')
    const delegationKey = makeKey('delegation-key-1', 'IDENTITY_DELEGATION')
    const envelope = buildEnvelope(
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
      nodeKey.pair.privateKey,
      nodeKey.descriptor,
    )
    const payload = {type: 'notification.follow'}
    const digest = payloadDigest(payload)
    // Sign the binding with the delegation key (bypassing the policy gate,
    // as an attacker holding that key would): the verifier must prove the
    // wrong purpose instead of reporting a generic signature failure.
    const signature = ed25519Sign(
      delegationKey.pair.privateKey,
      canonicalSignableBytes({event_id: envelope.event_id, payload_digest: digest}),
    )
    const frame = {
      protocol_version: 'gf-fed-1.0',
      envelope,
      payload,
      payload_digest: digest,
      payload_signature: signature,
      transport_nonce: generateTransportNonce(),
    }
    const result = verifyDeliveryFrame(
      frame,
      directoryFor(nodeId, [nodeKey.descriptor, delegationKey.descriptor]),
      NOW,
    )
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'WRONG_KEY_PURPOSE')
    // And the policy gate refuses to sign with that key in the first place.
    assert.throws(
      () => signPayloadBinding(envelope.event_id, digest, delegationKey.pair.privateKey, delegationKey.descriptor),
      /only an ACTIVE NODE_IDENTITY key may/,
    )
  })

  it('a revoked node key verifies no payload binding', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1', 'NODE_IDENTITY', 'REVOKED')
    const frame = {
      protocol_version: 'gf-fed-1.0',
      envelope: {event_id: uuidv7()},
      payload: {type: 'notification.follow'},
      payload_digest: payloadDigest({type: 'notification.follow'}),
      payload_signature: 'AAAA',
      transport_nonce: generateTransportNonce(),
    }
    const result = verifyDeliveryFrame(frame, directoryFor(nodeId, [key.descriptor]), NOW)
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'KEY_REVOKED')
  })
})

describe('D05-VEC- signed acks (D05-5, AC5)', () => {
  it('a valid ack verifies; an ack for another event is ACK_MISMATCH', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const eventId = uuidv7()
    const nonce = generateTransportNonce()
    const ack = buildAck(
      {eventId, receiverNodeId: nodeId, transportNonce: nonce, receivedAt: '2026-12-04T00:00:01.000Z'},
      key.pair.privateKey,
      key.descriptor,
    )
    const ok = verifyAck(ack, directoryFor(nodeId, [key.descriptor]), {eventId, receiverNodeId: nodeId, transportNonce: nonce}, NOW)
    assert.equal(ok.valid, true)
    const wrong = verifyAck(
      ack,
      directoryFor(nodeId, [key.descriptor]),
      {eventId: uuidv7(), receiverNodeId: nodeId, transportNonce: nonce},
      NOW,
    )
    assert.equal(wrong.valid, false)
    assert.equal(wrong.reason, 'ACK_MISMATCH')
    const tampered = {...ack, received_at: '2026-12-04T00:00:02.000Z'}
    const bad = verifyAck(tampered, directoryFor(nodeId, [key.descriptor]), {eventId, receiverNodeId: nodeId, transportNonce: nonce}, NOW)
    assert.equal(bad.valid, false)
    assert.equal(bad.reason, 'BAD_SIGNATURE')
  })
})

describe('D05-VEC- transport nonces (D05-6, U8)', () => {
  it('nonces are 128-bit base64url and unique', () => {
    const seen = new Set()
    for (let i = 0; i < 1000; i += 1) {
      const nonce = generateTransportNonce()
      assert.match(nonce, /^[A-Za-z0-9_-]{22}$/)
      assert.equal(seen.has(nonce), false)
      seen.add(nonce)
    }
  })
})

describe('D05-VEC- quotas (D05-7, AC6)', () => {
  it('a token bucket bursts then refills at the configured rate', () => {
    const bucket = new TokenBucket(20, 10, 0)
    for (let i = 0; i < 20; i += 1) assert.equal(bucket.tryConsume(0), true)
    assert.equal(bucket.tryConsume(0), false)
    assert.equal(bucket.tryConsume(100), true)
    assert.equal(bucket.tryConsume(100), false)
  })

  it('invalid bucket configuration or start time throws RangeError', () => {
    for (const capacity of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => new TokenBucket(capacity, 1, 0), RangeError)
    }
    for (const refill of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => new TokenBucket(1, refill, 0), RangeError)
    }
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => new TokenBucket(1, 1, nowMs), RangeError)
    }
    assert.equal(new TokenBucket(1, 0, 0).tryConsume(0), true)
  })

  it('a non-finite clock fails closed without poisoning later refill', () => {
    const bucket = new TokenBucket(1, 1, 0)
    assert.equal(bucket.tryConsume(0), true)
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(bucket.tryConsume(nowMs), false)
    }
    assert.equal(bucket.tryConsume(500), false)
    assert.equal(bucket.tryConsume(1000), true)
    assert.equal(bucket.tryConsume(1000), false)
  })

  it('a backwards clock earns no refill twice but may spend tokens present', () => {
    const bucket = new TokenBucket(1, 1, 0)
    assert.equal(bucket.tryConsume(0), true)
    assert.equal(bucket.tryConsume(1000), true)
    assert.equal(bucket.tryConsume(0), false)
    assert.equal(bucket.tryConsume(1000), false)
    assert.equal(bucket.tryConsume(2000), true)

    const stocked = new TokenBucket(2, 1, 1000)
    assert.equal(stocked.tryConsume(0), true)
    assert.equal(stocked.tryConsume(0), true)
    assert.equal(stocked.tryConsume(1000), false)
    assert.equal(stocked.tryConsume(2000), true)
  })
})

describe('D05-VEC- retry policy (D05-5, U7)', () => {
  it('backoff is 1s/2s/4s/8s/16s and attempt 5 exhausts', () => {
    assert.deepEqual([1, 2, 3, 4].map(attempt => backoffMsForAttempt(attempt)), [1000, 2000, 4000, 8000])
    assert.equal(backoffMsForAttempt(5), null)
    assert.equal(backoffMsForAttempt(0), null)
  })

  it('receiver rejections split terminal from retryable', () => {
    assert.equal(isTerminalRejectionReason('BAD_SIGNATURE'), true)
    assert.equal(isTerminalRejectionReason('PAYLOAD_DIGEST_MISMATCH'), true)
    assert.equal(isTerminalRejectionReason('EXPIRED'), true)
    assert.equal(isTerminalRejectionReason('OVERSIZED'), false)
    assert.equal(isRetryableRejectionReason('QUOTA_EXCEEDED'), true)
    assert.equal(isRetryableRejectionReason('TRANSPORT_NONCE_REPLAY'), true)
    assert.equal(isRetryableRejectionReason('BAD_SIGNATURE'), false)
  })
})

describe('D05-VEC- manifest verification (D04 §5, AC8)', () => {
  it('a valid local-proof manifest verifies with localProof true', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const manifest = makeManifest(nodeId, key)
    const result = verifyManifest(manifest, {now: NOW})
    assert.equal(result.valid, true)
    assert.equal(result.localProof, true)
  })

  it('a tampered manifest fails the signature before the digest', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const manifest = makeManifest(nodeId, key)
    const tampered = {...manifest, api_base_url: 'http://127.0.0.1:9999'}
    const result = verifyManifest(tampered, {now: NOW})
    assert.equal(result.valid, false)
    assert.equal(result.reason, 'BAD_SIGNATURE')
  })

  it('an expired manifest, a revoked key and a rotated key behave per D04', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const expired = makeManifest(nodeId, key, {expires_at: '2026-12-03T00:00:00.000Z'})
    assert.equal(verifyManifest(expired, {now: NOW}).reason, 'EXPIRED')
    const revokedKey = makeKey('node-key-1', 'NODE_IDENTITY', 'REVOKED')
    const revoked = makeManifest(nodeId, revokedKey)
    assert.equal(verifyManifest(revoked, {now: NOW}).reason, 'KEY_REVOKED')
    // ROTATED: issued before the rotation, observed inside grace -> valid.
    const rotatedKey = makeKey('node-key-1', 'NODE_IDENTITY', 'ROTATED', '2026-12-03T23:00:00.000Z')
    const rotated = makeManifest(nodeId, rotatedKey)
    assert.equal(verifyManifest(rotated, {now: NOW}).valid, true)
    // Issued after the rotation -> superseded.
    const superseded = makeManifest(nodeId, rotatedKey, {issued_at: '2026-12-04T00:00:00.000Z'})
    assert.equal(verifyManifest(superseded, {now: NOW}).reason, 'KEY_SUPERSEDED')
    // Observed past the 7-day grace window -> expired rotation.
    const late = verifyManifest(rotated, {now: new Date('2026-12-11T00:00:00.000Z')})
    assert.equal(late.valid, false)
    assert.equal(late.reason, 'KEY_ROTATED_EXPIRED')
  })

  it('the hash chain is enforced when a previous manifest exists', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const first = makeManifest(nodeId, key)
    const second = makeManifest(nodeId, key, {previous_manifest_hash: sha256Hex(canonicalJsonStringify(first))})
    assert.equal(verifyManifest(second, {previousManifest: first, now: NOW}).valid, true)
    const wrongChain = makeManifest(nodeId, key, {previous_manifest_hash: '0'.repeat(64)})
    assert.equal(verifyManifest(wrongChain, {previousManifest: first, now: NOW}).reason, 'BROKEN_CHAIN')
    assert.equal(verifyManifest(second, {now: NOW}).reason, 'BROKEN_CHAIN')
  })

  it('a loopback api_base_url without local_proof is malformed', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const manifest = makeManifest(nodeId, key, {local_proof: false, tls_fingerprint: 'a'.repeat(64)})
    assert.equal(verifyManifest(manifest, {now: NOW}).reason, 'MALFORMED')
  })
})

describe('D05-VEC- directory and discovery (D04 §1/§3, AC8, U13)', () => {
  it('a Master-signed directory verifies; a bad Master signature rejects wholesale', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const manifest = makeManifest(nodeId, key)
    const master = makeKey('master-key-1', 'NODE_IDENTITY')
    const doc = makeDirectoryDocument([makeRecord(nodeId, manifest)], master)
    const roots = [{keyId: 'master-key-1', publicKeyDerBase64: master.descriptor.publicKeyDerBase64}]
    assert.equal(verifyDirectoryDocument(doc, roots, NOW).valid, true)
    const forged = {...doc, signature: signBytes(key.pair.privateKey, {protocol_version: doc.protocol_version, records: doc.records, issued_at: doc.issued_at, expires_at: doc.expires_at})}
    assert.equal(verifyDirectoryDocument(forged, roots, NOW).reason, 'BAD_MASTER_SIGNATURE')
    const expired = makeDirectoryDocument([makeRecord(nodeId, manifest)], master, {expires_at: '2026-12-03T00:00:00.000Z'})
    assert.equal(verifyDirectoryDocument(expired, roots, NOW).reason, 'EXPIRED')
    // Correctly signed and inside the 24h TTL, but not yet in force: a
    // future document must not certify peers early (manifests already refuse).
    const future = makeDirectoryDocument([makeRecord(nodeId, manifest)], master, {
      issued_at: '2026-12-04T01:00:00.000Z',
      expires_at: '2026-12-05T01:00:00.000Z',
    })
    assert.equal(verifyDirectoryDocument(future, roots, NOW).reason, 'NOT_YET_VALID')
    assert.throws(() => resolvePeer(nodeId, future, new Map([[nodeId, manifest]]), roots, {now: NOW}), /NOT_YET_VALID/)
  })

  it('resolvePeer opens only certified peers and enforces the digest chain', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const manifest = makeManifest(nodeId, key)
    const master = makeKey('master-key-1', 'NODE_IDENTITY')
    const roots = [{keyId: 'master-key-1', publicKeyDerBase64: master.descriptor.publicKeyDerBase64}]
    const manifests = new Map([[nodeId, manifest]])
    const resolve = doc => resolvePeer(nodeId, doc, manifests, roots, {now: NOW})
    const good = resolve(makeDirectoryDocument([makeRecord(nodeId, manifest)], master))
    assert.equal(good.nodeId, nodeId)
    assert.equal(good.apiBaseUrl, 'http://127.0.0.1:4120')
    assert.equal(good.localProof, true)
    assert.equal(good.maxEnvelopeBytes, FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES)
    assert.throws(
      () => resolve(makeDirectoryDocument([makeRecord(nodeId, manifest, {status: 'suspended', suspension_reason: 'abuse'})], master)),
      /PEER_SUSPENDED/,
    )
    assert.throws(
      () => resolve(makeDirectoryDocument([makeRecord(nodeId, manifest, {status: 'revoked', revocation_reason: 'compromise'})], master)),
      /PEER_REVOKED/,
    )
    assert.throws(
      () => resolve(makeDirectoryDocument([makeRecord(nodeId, manifest, {status: 'pending', trust_level: 'unverified'})], master)),
      /PEER_NOT_TRUSTED/,
    )
    assert.throws(
      () => resolve(makeDirectoryDocument([makeRecord(nodeId, manifest, {record_expires_at: '2026-12-03T00:00:00.000Z'})], master)),
      /DIRECTORY_RECORD_EXPIRED/,
    )
    const tamperedManifest = {...manifest, api_base_url: 'http://127.0.0.1:9999'}
    assert.throws(
      () => resolvePeer(nodeId, makeDirectoryDocument([makeRecord(nodeId, manifest)], master), new Map([[nodeId, tamperedManifest]]), roots, {now: NOW}),
      /MANIFEST_DIGEST_MISMATCH/,
    )
    assert.throws(() => resolvePeer('gf-node:0196a1b2-0000-7000-8000-000000000099', makeDirectoryDocument([makeRecord(nodeId, manifest)], master), manifests, roots, {now: NOW}), /UNKNOWN_PEER/)
  })

  it('a discovery record verifies and must agree with the directory record', () => {
    const nodeId = mintNodeId()
    const key = makeKey('node-key-1')
    const manifest = makeManifest(nodeId, key)
    const master = makeKey('master-key-1', 'NODE_IDENTITY')
    const roots = [{keyId: 'master-key-1', publicKeyDerBase64: master.descriptor.publicKeyDerBase64}]
    const principalId = mintPrincipalId()
    const record = makeRecord(nodeId, manifest)
    const discovery = makeDiscoveryRecord(principalId, nodeId, manifest, master)
    assert.equal(verifyDiscoveryRecord(discovery, roots, record, NOW).valid, true)
    const wrongHome = makeDiscoveryRecord(principalId, mintNodeId(), manifest, master)
    assert.equal(verifyDiscoveryRecord(wrongHome, roots, record, NOW).reason, 'HOME_NODE_MISMATCH')
    const expired = makeDiscoveryRecord(principalId, nodeId, manifest, master, {expires_at: '2026-12-03T00:00:00.000Z'})
    assert.equal(verifyDiscoveryRecord(expired, roots, record, NOW).reason, 'EXPIRED')
    // Correctly signed and inside the 24h TTL, but not yet in force: routing
    // must not follow a home-node answer before its issued_at.
    const future = makeDiscoveryRecord(principalId, nodeId, manifest, master, {
      issued_at: '2026-12-04T01:00:00.000Z',
      expires_at: '2026-12-05T01:00:00.000Z',
    })
    assert.equal(verifyDiscoveryRecord(future, roots, record, NOW).reason, 'NOT_YET_VALID')
  })
})
