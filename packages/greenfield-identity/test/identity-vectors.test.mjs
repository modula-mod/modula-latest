import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from 'node:crypto'
import {
  ContactBindingError,
  GREENFIELD_IDENTITY_VECTORS,
  GREENFIELD_KEY_PURPOSES,
  HandleError,
  IDENTITY_DELEGATION_KEY_GRACE_MS,
  MAX_DELEGATION_TTL_MS,
  applyKeyRevocationRecord,
  applyKeyRotationRecord,
  canonicalSignableBytes,
  createHandleRedirectAlias,
  delegationHash,
  ed25519Sign,
  ed25519Verify,
  isAccountId,
  isIsoDateString,
  isNodeId,
  isPrincipalId,
  keyMaySignDelegation,
  mintNodeId,
  mintPrincipalId,
  parseAccountId,
  parseNodeId,
  parsePrincipalId,
  publicKeyDerBase64,
  qualifiedHandle,
  resolveHandleOnRelocation,
  signDelegation,
  validateContactBindings,
  validateHandle,
  verifyDelegation,
} from '../dist/index.js'

// ---------------------------------------------------------------------------
// Deterministic test keys. Every key is derived from a fixed seed so the
// vectors are byte-reproducible: seed -> PKCS#8 DER -> Ed25519 keypair.
// The PKCS#8 prefix below is the standard Ed25519 private-key DER header.
// ---------------------------------------------------------------------------

function privateKeyFromSeedHex(seedHex) {
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex')
  return createPrivateKey({
    key: Buffer.concat([prefix, Buffer.from(seedHex, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  })
}

function seedFor(label) {
  return createHash('sha256').update(`gf-d02-01-test:${label}`).digest('hex')
}

function descriptorFor(keyId, purpose, privateKey, state = 'ACTIVE') {
  return {
    keyId,
    purpose,
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(privateKey),
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: null,
    state,
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
}

// Fixed identities (valid UUIDv7 cores: version nibble 7, variant 8/9/a/b).
const NODE_A = 'gf-node:019feda2-9968-700b-a23d-e4981023eda0'
const NODE_B = 'gf-node:019fedb3-1234-700c-b456-123456789abc'
const PRINCIPAL = 'gf-principal:019fedc4-5678-700d-8def-abcdef123456'
const ACCOUNT = '019fedc4-5678-700d-8def-abcdef123456'
const ATTACKER_ACCOUNT = '019fedc4-9999-700d-8def-abcdef123456'

const NOW = new Date('2026-12-03T19:30:00.000Z')
const ISSUED = '2026-12-03T19:00:00.000Z'
const EXPIRES = '2026-12-03T20:00:00.000Z'
const EMAIL_BINDING = {
  address: 'andrei@modula.digital',
  verifiedAt: '2026-11-27T10:00:00.000Z',
}

function makeWorld() {
  const nodeIdentityKey = privateKeyFromSeedHex(seedFor('node-a-identity'))
  const delegationKey = privateKeyFromSeedHex(seedFor('node-a-delegation'))
  const delegationKey2 = privateKeyFromSeedHex(seedFor('node-a-delegation-2'))
  const publisherKey = privateKeyFromSeedHex(seedFor('node-a-publisher'))
  const settlementKey = privateKeyFromSeedHex(seedFor('node-a-settlement'))
  const nodeBIdentityKey = privateKeyFromSeedHex(seedFor('node-b-identity'))
  const nodeBDelegationKey = privateKeyFromSeedHex(seedFor('node-b-delegation'))
  const attackerKey = privateKeyFromSeedHex(seedFor('attacker-delegation'))

  const directory = {
    nodeId: NODE_A,
    keys: [
      descriptorFor('node-id-01', 'NODE_IDENTITY', nodeIdentityKey),
      descriptorFor('del-01', 'IDENTITY_DELEGATION', delegationKey),
      descriptorFor('pub-01', 'PUBLISHER_RELEASE', publisherKey),
      descriptorFor('set-01', 'SETTLEMENT', settlementKey),
    ],
  }
  const directoryB = {
    nodeId: NODE_B,
    keys: [
      descriptorFor('node-id-b01', 'NODE_IDENTITY', nodeBIdentityKey),
      descriptorFor('del-b01', 'IDENTITY_DELEGATION', nodeBDelegationKey),
    ],
  }
  return {
    nodeIdentityKey,
    delegationKey,
    delegationKey2,
    publisherKey,
    settlementKey,
    nodeBIdentityKey,
    nodeBDelegationKey,
    attackerKey,
    directory,
    directoryB,
  }
}

function basePayload(overrides = {}) {
  return {
    protocol_version: 'greenfield-identity/1.0',
    principal_id: PRINCIPAL,
    home_node_id: NODE_A,
    account_id: ACCOUNT,
    key_id: 'del-01',
    key_purpose: 'IDENTITY_DELEGATION',
    schema_version: 1,
    epoch: 1,
    issued_at: ISSUED,
    expires_at: EXPIRES,
    contact_bindings: {email: EMAIL_BINDING},
    previous_delegation_hash: null,
    ...overrides,
  }
}

function verify(delegation, directory, extra = {}) {
  return verifyDelegation(delegation, {
    keyDirectory: directory,
    knownEpoch: null,
    observedAt: NOW,
    ...extra,
  })
}

function assertReject(result, reason) {
  assert.equal(result.valid, false, `expected rejection (${reason}), got ${JSON.stringify(result)}`)
  assert.equal(result.reason, reason)
}

// ---------------------------------------------------------------------------
// Crypto primitives
// ---------------------------------------------------------------------------

test('RFC 8032 TEST 1: Ed25519 public key derivation matches the standard', () => {
  const privateKey = privateKeyFromSeedHex(
    '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  )
  const spkiDer = createPublicKey(privateKey).export({format: 'der', type: 'spki'})
  const rawPublicKey = spkiDer.subarray(spkiDer.length - 32)
  assert.equal(
    rawPublicKey.toString('hex'),
    'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  )
})

test('Ed25519 sign/verify round-trips (node:crypto)', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const data = Buffer.from('greenfield-identity smoke', 'utf8')
  const signature = ed25519Sign(privateKey, data)
  assert.equal(ed25519Verify(publicKeyDerBase64(publicKey), data, signature), true)
  assert.equal(
    ed25519Verify(publicKeyDerBase64(publicKey), Buffer.from('tampered', 'utf8'), signature),
    false,
  )
})

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

test('principal mint/parse round-trip; DID and bare UUID forms rejected', () => {
  const minted = mintPrincipalId()
  assert.equal(isPrincipalId(minted), true)
  assert.equal(parsePrincipalId(minted), minted)
  // Not a DID: ADR-007 forbids a custom DID method, and the principal is not one.
  assert.equal(isPrincipalId('did:modula:019feda2-9968-700b-a23d-e4981023eda0'), false)
  assert.equal(isPrincipalId('019feda2-9968-700b-a23d-e4981023eda0'), false)
  // v4 core is not a valid principal core (must be UUIDv7).
  assert.equal(isPrincipalId('gf-principal:019feda2-9968-400b-a23d-e4981023eda0'), false)
  assert.equal(isPrincipalId('not-an-id'), false)
  assert.equal(isPrincipalId(null), false)
})

test('node id mint/parse round-trip', () => {
  const minted = mintNodeId()
  assert.equal(isNodeId(minted), true)
  assert.equal(parseNodeId(minted), minted)
  assert.equal(isNodeId(NODE_A), true)
  assert.equal(isNodeId('gf-principal:019feda2-9968-700b-a23d-e4981023eda0'), false)
})

test('account id accepts UUIDv7 and legacy UUIDs, rejects garbage', () => {
  assert.equal(isAccountId(ACCOUNT), true)
  assert.equal(parseAccountId(ACCOUNT), ACCOUNT)
  // Legacy v4 accounts must not be rejected by the federation contract.
  assert.equal(isAccountId('019feda2-9968-400b-a23d-e4981023eda0'), true)
  assert.equal(isAccountId('not-a-uuid'), false)
})

// ---------------------------------------------------------------------------
// Delegation verification — the adversarial vectors
// ---------------------------------------------------------------------------

test('VEC-01 valid delegation accepts', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(basePayload(), delegationKey)
  const result = verify(delegation, directory)
  assert.equal(result.valid, true, JSON.stringify(result))
  assert.equal(result.principalId, PRINCIPAL)
  assert.equal(result.homeNodeId, NODE_A)
  assert.equal(result.accountId, ACCOUNT)
  assert.equal(result.epoch, 1)
  assert.equal(result.keyId, 'del-01')
})

test('VEC-02 compromised home-node key (revoked) rejects', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(basePayload(), delegationKey)
  const revokedDirectory = {
    nodeId: directory.nodeId,
    keys: directory.keys.map(key =>
      key.keyId === 'del-01' ? {...key, state: 'REVOKED'} : key,
    ),
  }
  assertReject(verify(delegation, revokedDirectory), 'KEY_REVOKED')
})

test('VEC-03 replayed delegation (old epoch) rejects', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(basePayload({epoch: 2}), delegationKey)
  assertReject(
    verify(delegation, directory, {knownEpoch: 3}),
    'EPOCH_STALE',
  )
})

test('VEC-04 epoch rollback rejects', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(basePayload({epoch: 1}), delegationKey)
  assertReject(
    verify(delegation, directory, {knownEpoch: 2}),
    'EPOCH_STALE',
  )
})

test('VEC-05 handle collision rejects the second claim; VEC-15 free handle preserved; VEC-16 reserved handle rejected', () => {
  const taken = new Set(['andrei'])
  const reserved = new Set(['modula', 'support'])
  assert.equal(
    resolveHandleOnRelocation({
      handle: 'andrei',
      destinationTakenHandles: taken,
      destinationReservedHandles: reserved,
    }).outcome,
    'collision',
  )
  assert.equal(
    resolveHandleOnRelocation({
      handle: 'muse',
      destinationTakenHandles: taken,
      destinationReservedHandles: reserved,
    }).outcome,
    'preserved',
  )
  assert.equal(
    resolveHandleOnRelocation({
      handle: 'modula',
      destinationTakenHandles: taken,
      destinationReservedHandles: reserved,
    }).outcome,
    'reserved',
  )
})

test('VEC-06a key rotation grace window accepts a pre-rotation delegation', () => {
  const world = makeWorld()
  const {nodeIdentityKey, delegationKey, delegationKey2, directory} = world
  const rotatedAt = '2026-12-03T19:00:00.000Z'
  const newKeyDescriptor = descriptorFor(
    'del-02',
    'IDENTITY_DELEGATION',
    delegationKey2,
  )
  const recordPayload = {
    nodeId: NODE_A,
    oldKeyId: 'del-01',
    newKey: newKeyDescriptor,
    rotatedAt,
  }
  const record = {
    ...recordPayload,
    signature: ed25519Sign(
      nodeIdentityKey,
      canonicalSignableBytes(recordPayload),
    ),
  }
  const rotatedDirectory = applyKeyRotationRecord(directory, record, NOW)
  // Delegation issued BEFORE rotation, observed inside the grace window.
  const delegation = signDelegation(
    basePayload({issued_at: '2026-12-03T18:00:00.000Z'}),
    delegationKey,
  )
  const result = verify(delegation, rotatedDirectory)
  assert.equal(result.valid, true, JSON.stringify(result))
})

test('VEC-06b key rotation grace expiry rejects', () => {
  const world = makeWorld()
  const {nodeIdentityKey, delegationKey, delegationKey2, directory} = world
  const rotatedAt = '2026-12-03T19:00:00.000Z'
  const recordPayload = {
    nodeId: NODE_A,
    oldKeyId: 'del-01',
    newKey: descriptorFor('del-02', 'IDENTITY_DELEGATION', delegationKey2),
    rotatedAt,
  }
  const record = {
    ...recordPayload,
    signature: ed25519Sign(
      nodeIdentityKey,
      canonicalSignableBytes(recordPayload),
    ),
  }
  const rotatedDirectory = applyKeyRotationRecord(directory, record, NOW)
  const delegation = signDelegation(
    basePayload({issued_at: '2026-12-03T18:00:00.000Z'}),
    delegationKey,
  )
  // Observed after the 7-day grace window. (The key-state check runs before
  // the time check, so this rejects as KEY_ROTATED_EXPIRED, not EXPIRED.)
  const late = new Date('2026-12-11T19:00:00.000Z')
  assertReject(
    verify(delegation, rotatedDirectory, {observedAt: late}),
    'KEY_ROTATED_EXPIRED',
  )
})

test('VEC-06c key signing after rotation rejects', () => {
  const world = makeWorld()
  const {nodeIdentityKey, delegationKey, delegationKey2, directory} = world
  const rotatedAt = '2026-12-03T19:00:00.000Z'
  const recordPayload = {
    nodeId: NODE_A,
    oldKeyId: 'del-01',
    newKey: descriptorFor('del-02', 'IDENTITY_DELEGATION', delegationKey2),
    rotatedAt,
  }
  const record = {
    ...recordPayload,
    signature: ed25519Sign(
      nodeIdentityKey,
      canonicalSignableBytes(recordPayload),
    ),
  }
  const rotatedDirectory = applyKeyRotationRecord(directory, record, NOW)
  // Old key signs AFTER it was rotated: a forgery or key-management failure.
  const delegation = signDelegation(
    basePayload({issued_at: '2026-12-03T19:30:00.000Z'}),
    delegationKey,
  )
  assertReject(verify(delegation, rotatedDirectory), 'KEY_SUPERSEDED')
})

test('VEC-07 publisher key cannot sign a delegation', () => {
  const {publisherKey, directory} = makeWorld()
  const delegation = signDelegation(
    basePayload({key_id: 'pub-01'}),
    publisherKey,
  )
  assertReject(verify(delegation, directory), 'WRONG_KEY_PURPOSE')
})

test('VEC-08 node identity key cannot sign a delegation', () => {
  const {nodeIdentityKey, directory} = makeWorld()
  const delegation = signDelegation(
    basePayload({key_id: 'node-id-01'}),
    nodeIdentityKey,
  )
  assertReject(verify(delegation, directory), 'WRONG_KEY_PURPOSE')
})

test('VEC-18 settlement key cannot sign a delegation', () => {
  const {settlementKey, directory} = makeWorld()
  const delegation = signDelegation(
    basePayload({key_id: 'set-01'}),
    settlementKey,
  )
  assertReject(verify(delegation, directory), 'WRONG_KEY_PURPOSE')
})

test('VEC-09 tampered payload rejects', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(basePayload(), delegationKey)
  const tampered = {...delegation, account_id: ATTACKER_ACCOUNT}
  assertReject(verify(tampered, directory), 'BAD_SIGNATURE')
})

test('VEC-10 expired delegation rejects', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(
    basePayload({expires_at: '2026-12-03T19:00:00.000Z'}),
    delegationKey,
  )
  assertReject(verify(delegation, directory), 'EXPIRED')
})

test('VEC-11 delegation from the wrong home node rejects', () => {
  const {delegationKey, directoryB} = makeWorld()
  const delegation = signDelegation(basePayload(), delegationKey)
  assertReject(verify(delegation, directoryB), 'HOME_NODE_MISMATCH')
})

test('VEC-12 takeover attempt rejects (attacker key unknown to the victim home node)', () => {
  const {attackerKey, directory} = makeWorld()
  // Attacker claims the victim principal on the victim home node, under the
  // attacker account, signed by the attacker key. The victim home node never
  // issued that key, so it is unknown there. (The caller rule matters: the
  // key directory must come from the authority directory, never from the
  // presenter — an attacker node asserting itself as home node proves
  // nothing on its own.)
  // The attacker presents their OWN key id ('attacker-01'), which the
  // victim home node never issued — so it is unknown in the victim
  // directory and verification stops at key resolution, before any
  // signature check. (Presenting the victim's key id instead would fail
  // later with BAD_SIGNATURE; both reject, but UNKNOWN_KEY is the outcome
  // for an unknown attacker key.)
  const delegation = signDelegation(
    basePayload({account_id: ATTACKER_ACCOUNT, key_id: 'attacker-01'}),
    attackerKey,
  )
  assertReject(verify(delegation, directory), 'UNKNOWN_KEY')
})

test('VEC-13 future-dated delegation rejects', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(
    basePayload({
      issued_at: '2026-12-03T21:00:00.000Z',
      expires_at: '2026-12-03T22:00:00.000Z',
    }),
    delegationKey,
  )
  assertReject(verify(delegation, directory), 'NOT_YET_VALID')
})

test('VEC-14 delegation lifetime over 24h rejects', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(
    basePayload({expires_at: '2026-12-05T19:00:00.000Z'}),
    delegationKey,
  )
  assertReject(verify(delegation, directory), 'TTL_EXCEEDED')
  assert.equal(
    MAX_DELEGATION_TTL_MS,
    24 * 60 * 60 * 1000,
    'maximum TTL is 24h',
  )
})

test('VEC-17 revocation is immediate, even inside the TTL', () => {
  const world = makeWorld()
  const {nodeIdentityKey, delegationKey, directory} = world
  const delegation = signDelegation(basePayload(), delegationKey)
  const recordPayload = {
    nodeId: NODE_A,
    keyId: 'del-01',
    revokedAt: '2026-12-03T19:15:00.000Z',
    reason: 'suspected compromise',
  }
  const record = {
    ...recordPayload,
    signature: ed25519Sign(
      nodeIdentityKey,
      canonicalSignableBytes(recordPayload),
    ),
  }
  const revokedDirectory = applyKeyRevocationRecord(directory, record, NOW)
  assertReject(verify(delegation, revokedDirectory), 'KEY_REVOKED')
})

test('VEC-19 broken hash chain rejects; an intact chain accepts', async () => {
  const {delegationKey, directory} = makeWorld()
  const first = signDelegation(basePayload({epoch: 1}), delegationKey)
  const firstHash = await delegationHash(first)
  const second = signDelegation(
    basePayload({epoch: 2, previous_delegation_hash: firstHash}),
    delegationKey,
  )
  assert.equal(
    verify(second, directory, {knownEpoch: 1, previousDelegationHash: firstHash}).valid,
    true,
  )
  assertReject(
    verify(second, directory, {
      knownEpoch: 1,
      previousDelegationHash: 'deadbeef',
    }),
    'BROKEN_CHAIN',
  )
})

// ---------------------------------------------------------------------------
// Key lifecycle records
// ---------------------------------------------------------------------------

test('VEC-20 malformed delegation rejects; VEC-21 invalid epoch rejects; VEC-22 malformed contact bindings reject', () => {
  const {delegationKey, directory} = makeWorld()
  // VEC-20: wrong protocol version is MALFORMED, not a signature failure.
  const malformed = signDelegation(
    basePayload({protocol_version: 'greenfield-identity/0.9'}),
    delegationKey,
  )
  assertReject(verify(malformed, directory), 'MALFORMED')
  // VEC-21: epoch 0 is reserved and never valid.
  const invalidEpoch = signDelegation(basePayload({epoch: 0}), delegationKey)
  assertReject(verify(invalidEpoch, directory), 'EPOCH_INVALID')
  // VEC-22: a malformed asserted contact binding rejects.
  const badBinding = signDelegation(
    basePayload({
      contact_bindings: {
        email: {address: 'not-an-email', verifiedAt: '2026-11-27T10:00:00.000Z'},
      },
    }),
    delegationKey,
  )
  assertReject(verify(badBinding, directory), 'INVALID_CONTACT_BINDING')
})

test('isIsoDateString accepts only the canonical toISOString form', () => {
  // The canonical form: UTC, milliseconds, trailing Z.
  assert.equal(isIsoDateString('2026-12-03T19:00:00.000Z'), true)
  // Same instant, non-canonical strings: no milliseconds, offset form.
  assert.equal(isIsoDateString('2026-12-03T19:00:00Z'), false)
  assert.equal(isIsoDateString('2026-12-03T19:00:00.000+00:00'), false)
  assert.equal(isIsoDateString('not-a-date'), false)
})

test('rotation record: applies cleanly; bad signature and inactive-key rotations throw', () => {
  const world = makeWorld()
  const {nodeIdentityKey, delegationKey2, directory} = world
  const recordPayload = {
    nodeId: NODE_A,
    oldKeyId: 'del-01',
    newKey: descriptorFor('del-02', 'IDENTITY_DELEGATION', delegationKey2),
    rotatedAt: '2026-12-03T19:00:00.000Z',
  }
  const record = {
    ...recordPayload,
    signature: ed25519Sign(
      nodeIdentityKey,
      canonicalSignableBytes(recordPayload),
    ),
  }
  const rotated = applyKeyRotationRecord(directory, record, NOW)
  const oldKey = rotated.keys.find(key => key.keyId === 'del-01')
  assert.equal(oldKey.state, 'ROTATED')
  assert.equal(oldKey.rotatedAt, '2026-12-03T19:00:00.000Z')
  assert.equal(
    rotated.keys.find(key => key.keyId === 'del-02').state,
    'ACTIVE',
  )
  // Input directory is not mutated.
  assert.equal(
    directory.keys.find(key => key.keyId === 'del-01').state,
    'ACTIVE',
  )
  // A record with a forged signature throws.
  assert.throws(
    () => applyKeyRotationRecord(directory, {...record, signature: 'AAAA'}, NOW),
    /signature/i,
  )
})

test('rotation record: replacement key window must cover the rotation instant', () => {
  const {nodeIdentityKey, delegationKey2, directory} = makeWorld()
  function recordWith(newKeyOverrides) {
    const recordPayload = {
      nodeId: NODE_A,
      oldKeyId: 'del-01',
      newKey: {
        ...descriptorFor('del-02', 'IDENTITY_DELEGATION', delegationKey2),
        ...newKeyOverrides,
      },
      rotatedAt: '2026-12-03T19:00:00.000Z',
    }
    return {
      ...recordPayload,
      signature: ed25519Sign(nodeIdentityKey, canonicalSignableBytes(recordPayload)),
    }
  }
  // Replacement not yet valid at the rotation instant.
  assert.throws(
    () =>
      applyKeyRotationRecord(
        directory,
        recordWith({validFrom: '2026-12-04T00:00:00.000Z'}),
        NOW,
      ),
    /validFrom/i,
  )
  // Replacement already expired at the rotation instant.
  assert.throws(
    () =>
      applyKeyRotationRecord(
        directory,
        recordWith({validUntil: '2026-12-03T18:00:00.000Z'}),
        NOW,
      ),
    /validUntil/i,
  )
  // A window covering the rotation instant applies cleanly.
  const applied = applyKeyRotationRecord(
    directory,
    recordWith({
      validFrom: '2026-12-01T00:00:00.000Z',
      validUntil: '2027-06-01T00:00:00.000Z',
    }),
    NOW,
  )
  assert.equal(applied.keys.find(key => key.keyId === 'del-02').state, 'ACTIVE')
})

test('revocation record: the node identity key itself cannot be revoked this way', () => {
  const {nodeIdentityKey, directory} = makeWorld()
  const recordPayload = {
    nodeId: NODE_A,
    keyId: 'node-id-01',
    revokedAt: '2026-12-03T19:15:00.000Z',
    reason: 'test',
  }
  const record = {
    ...recordPayload,
    signature: ed25519Sign(
      nodeIdentityKey,
      canonicalSignableBytes(recordPayload),
    ),
  }
  assert.throws(
    () => applyKeyRevocationRecord(directory, record, NOW),
    /NODE_IDENTITY/,
  )
})

// ---------------------------------------------------------------------------
// Separation, handles, contact bindings, catalogue
// ---------------------------------------------------------------------------

test('key separation: exactly four purposes; only IDENTITY_DELEGATION signs delegations', () => {
  assert.equal(GREENFIELD_KEY_PURPOSES.length, 4)
  const signing = GREENFIELD_KEY_PURPOSES.filter(
    purpose => purpose.maySignDelegations,
  )
  assert.deepEqual(
    signing.map(purpose => purpose.purpose),
    ['IDENTITY_DELEGATION'],
  )
  const world = makeWorld()
  assert.equal(
    keyMaySignDelegation(
      world.directory.keys.find(key => key.keyId === 'del-01'),
    ),
    true,
  )
  for (const keyId of ['node-id-01', 'pub-01', 'set-01']) {
    assert.equal(
      keyMaySignDelegation(
        world.directory.keys.find(key => key.keyId === keyId),
      ),
      false,
    )
  }
  assert.equal(IDENTITY_DELEGATION_KEY_GRACE_MS, 7 * 24 * 60 * 60 * 1000)
})

test('handles: validation matches the API rule; qualification is display-only', () => {
  assert.equal(validateHandle('Andrei'), 'andrei')
  assert.throws(() => validateHandle('ab'), /3–30/)
  assert.throws(() => validateHandle('a..b'), /separators/)
  assert.equal(qualifiedHandle('andrei', 'modula'), 'andrei@modula')
  const alias = createHandleRedirectAlias({
    sourceHandle: 'andrei',
    principalId: PRINCIPAL,
    targetHandle: 'andrei-new',
    cutoverAt: new Date('2026-12-03T19:30:00.000Z'),
  })
  assert.equal(alias.validUntil, '2027-03-03T19:30:00.000Z')
})

test('handles: redirect alias target is canonicalised and validated', () => {
  const base = {
    sourceHandle: 'andrei',
    principalId: PRINCIPAL,
    cutoverAt: new Date('2026-12-03T19:30:00.000Z'),
  }
  assert.equal(
    createHandleRedirectAlias({...base, targetHandle: '  Andrei-New  '})
      .targetHandle,
    'andrei-new',
  )
  for (const targetHandle of ['', 'ab', 'a..b']) {
    assert.throws(
      () => createHandleRedirectAlias({...base, targetHandle}),
      HandleError,
    )
  }
  assert.equal(createHandleRedirectAlias(base).targetHandle, null)
  assert.equal(
    createHandleRedirectAlias({...base, targetHandle: null}).targetHandle,
    null,
  )
})

test('contact bindings: @modula.digital address survives; malformed bindings rejected', () => {
  const {delegationKey, directory} = makeWorld()
  const delegation = signDelegation(
    basePayload({
      contact_bindings: {
        email: EMAIL_BINDING,
        phone: {numberE164: '+447700900000', verifiedAt: '2026-11-27T10:00:00.000Z'},
      },
    }),
    delegationKey,
  )
  assert.equal(verify(delegation, directory).valid, true)
  // The address is principal-bound: a delegation asserting it verifies even
  // when the handle changes (the address is not the handle).
  const moved = signDelegation(
    basePayload({
      account_id: '019fedc4-7777-700d-8def-abcdef123456',
      contact_bindings: {email: EMAIL_BINDING},
    }),
    delegationKey,
  )
  assert.equal(verify(moved, directory).valid, true)
  assert.throws(
    () =>
      validateContactBindings({
        email: {address: 'not-an-email', verifiedAt: '2026-11-27T10:00:00.000Z'},
      }),
    /malformed/,
  )
  assert.throws(
    () =>
      validateContactBindings({
        phone: {numberE164: '07700900000', verifiedAt: '2026-11-27T10:00:00.000Z'},
      }),
    /E.164/,
  )
})

test('contact bindings: structural email validation rejects malformed external addresses', () => {
  const verifiedAt = '2026-11-27T10:00:00.000Z'
  const email = address =>
    validateContactBindings({email: {address, verifiedAt}}).email
  const rejectsInvalidEmail = address =>
    assert.throws(
      () => email(address),
      error =>
        error instanceof ContactBindingError && error.code === 'INVALID_EMAIL',
      address,
    )

  for (const address of [
    '.a..b.@-x..com',
    '.a@example.com',
    'a.@example.com',
    'a..b@example.com',
    'a@example..com',
    'a@-example.com',
    'a@x-.com',
    `${'a'.repeat(65)}@example.com`,
    `a@${'b'.repeat(64)}.com`,
  ]) {
    rejectsInvalidEmail(address)
  }

  // Boundaries pass. The 254-character address stays within every part
  // bound (64 local, labels 63/63/61) so it exercises the total alone;
  // the 255-character address (labels 63/63/62) likewise isolates it.
  assert.equal(email(`${'a'.repeat(64)}@example.com`).address.length, 76)
  assert.ok(email(`a@${'b'.repeat(63)}.com`))
  const longest = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`
  assert.equal(longest.length, 254)
  assert.equal(email(longest).address, longest)
  const tooLong = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`
  assert.equal(tooLong.length, 255)
  rejectsInvalidEmail(tooLong)

  // Regressions: accepted character sets, lowercasing, the
  // @modula.digital handle rule, and phone bindings are unchanged.
  assert.equal(
    email('Valid+Tag@Example.CO.UK').address,
    'valid+tag@example.co.uk',
  )
  assert.deepEqual(email(EMAIL_BINDING.address), EMAIL_BINDING)
  rejectsInvalidEmail('ab@modula.digital')
  assert.deepEqual(
    validateContactBindings({
      phone: {numberE164: '+447700900000', verifiedAt},
    }).phone,
    {numberE164: '+447700900000', verifiedAt},
  )
})

test('contact bindings: unknown fields never travel in a delegation', () => {
  const verifiedAt = '2026-11-27T10:00:00.000Z'
  const phone = {numberE164: '+447700900000', verifiedAt}
  const rejects = (bindings, code) =>
    assert.throws(
      () => validateContactBindings(bindings),
      error => error instanceof ContactBindingError && error.code === code,
    )

  // The binding invariant is address bindings only: an extra field at any
  // level (a mailbox note, a credential-shaped field, a future schema field
  // this verifier does not know) must fail closed, not be silently dropped
  // from a signed payload other consumers may read in its original form.
  rejects({email: EMAIL_BINDING, mailbox: 'not-a-binding'}, 'INVALID_BINDINGS')
  rejects({email: {...EMAIL_BINDING, extra: 'not-a-binding'}}, 'INVALID_EMAIL')
  rejects({phone: {...phone, extra: 'not-a-binding'}}, 'INVALID_PHONE')
  rejects(JSON.parse('{"__proto__": {"polluted": true}}'), 'INVALID_BINDINGS')

  const {delegationKey, directory} = makeWorld()
  const smuggled = signDelegation(
    basePayload({
      contact_bindings: {email: EMAIL_BINDING, mailbox: 'not-a-binding'},
    }),
    delegationKey,
  )
  assertReject(verify(smuggled, directory), 'INVALID_CONTACT_BINDING')

  assert.deepEqual(validateContactBindings({}), {})
  assert.deepEqual(validateContactBindings({email: EMAIL_BINDING, phone}), {
    email: EMAIL_BINDING,
    phone,
  })
})

test('epoch gaps are allowed; equal epoch is the current credential re-presented', () => {
  const {delegationKey, directory} = makeWorld()
  const second = signDelegation(basePayload({epoch: 2}), delegationKey)
  assert.equal(
    verify(second, directory, {knownEpoch: 2}).valid,
    true,
    'same epoch re-presented',
  )
  const fifth = signDelegation(basePayload({epoch: 5}), delegationKey)
  assert.equal(
    verify(fifth, directory, {knownEpoch: 2}).valid,
    true,
    'epoch gap 2 -> 5',
  )
})

test('delegation hash is stable and changes with the payload', async () => {
  const {delegationKey} = makeWorld()
  const delegation = signDelegation(basePayload(), delegationKey)
  const first = await delegationHash(delegation)
  const second = await delegationHash(delegation)
  assert.equal(first, second)
  assert.match(first, /^[0-9a-f]{64}$/)
  const changed = signDelegation(basePayload({epoch: 2}), delegationKey)
  assert.notEqual(await delegationHash(changed), first)
})

test('vector catalogue is complete and well-formed', () => {
  assert.equal(GREENFIELD_IDENTITY_VECTORS.length, 24)
  const ids = GREENFIELD_IDENTITY_VECTORS.map(vector => vector.id)
  assert.equal(new Set(ids).size, ids.length, 'vector IDs are unique')
  for (const vector of GREENFIELD_IDENTITY_VECTORS) {
    assert.equal(typeof vector.name, 'string')
    assert.equal(typeof vector.threat, 'string')
    assert.equal(typeof vector.setup, 'string')
    assert.ok(vector.expected === 'accept' || vector.expected === 'reject')
  }
})
