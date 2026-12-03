/**
 * Generates the GF-D04-01 reference vectors (docs/node/vectors/d04-vectors.json).
 *
 * The vectors are canonical-JSON + SHA-256 + Ed25519 reference values for the
 * signed node manifest (greenfield-node-manifest/1.0) and the signed discovery
 * record (greenfield-discovery-record/1.0). The canonicalisation is the REAL
 * implementation: packages/greenfield-protocol/src/canonical-json.ts
 * (imported directly; Node >= 22.18 type stripping, no build step).
 *
 * Keys are TEST-ONLY and deterministic: every Ed25519 keypair is derived from
 * a fixed seed (seed -> PKCS#8 DER -> keypair, the same pattern as
 * packages/greenfield-identity/test/identity-vectors.test.mjs), so the
 * committed vectors are byte-reproducible. The private keys are never written
 * to disk. The TLS leaf stand-in is a fresh P-256 keypair generated at
 * generation time; only its SPKI fingerprint is recorded (a fingerprint is a
 * hash of DER bytes — the key itself is not part of any vector).
 *
 * Time: the vectors record `reference_now` (generation time). Manifests are
 * issued at reference_now and expire 7 days later (the normative lifetime
 * bound); the discovery record expires 24 hours later. The verifier
 * evaluates time-dependent checks at reference_now by default (the same
 * observedAt pattern D02 uses) — pass --now to evaluate at a different time.
 * The expired vector uses an expiry in 2020, before any reference now.
 *
 * Refuses to overwrite an existing vectors file unless --force is passed,
 * so the committed reference set is stable.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJsonStringify } from '../src/canonical-json.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const VECTORS_PATH = join(HERE, '..', '..', '..', 'docs', 'node', 'vectors', 'd04-vectors.json')

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// Deterministic Ed25519 keypair from a label (D02 test pattern).
function privateKeyFromSeedHex(seedHex) {
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex')
  return createPrivateKey({ key: Buffer.concat([prefix, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' })
}

function seedFor(label) {
  return createHash('sha256').update(`gf-d04-01-test:${label}`).digest('hex')
}

function spkiDerBase64(keyObject) {
  const publicHalf = keyObject.type === 'private' ? createPublicKey(keyObject) : keyObject
  return publicHalf.export({ format: 'der', type: 'spki' }).toString('base64')
}

function descriptorFor(keyId, purpose, privateKey, validFrom) {
  return {
    keyId,
    purpose,
    algorithm: 'Ed25519',
    publicKeyDerBase64: spkiDerBase64(privateKey),
    validFrom,
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
}

function signPayload(payload, privateKey) {
  const canonical = canonicalJsonStringify(payload)
  const digest = sha256Hex(canonical)
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64')
  return { canonical, digest, signature }
}

function withSignature(payload, signed) {
  // Record the signed fields alongside the payload, canonical JSON last
  // (the same layout as the D01 vectors file).
  const { canonical, digest, signature } = signed
  const value = { ...payload, digest, signature }
  return { value, canonicalJson: canonical }
}

function fullManifestHash(value) {
  // The chain link (03-node-manifest.md §2): SHA-256 of the canonical JSON
  // of the full manifest value, digest and signature included. Distinct
  // from the manifest's own `digest` field, which covers the payload
  // WITHOUT digest and signature.
  return sha256Hex(canonicalJsonStringify(value))
}

function main() {
  const force = process.argv.includes('--force')
  if (existsSync(VECTORS_PATH) && !force) {
    console.error('Refusing to overwrite existing ' + VECTORS_PATH + ' (pass --force to regenerate).')
    process.exit(1)
  }

  const referenceNow = new Date()
  const issuedAt = referenceNow.toISOString()
  const manifestExpiresAt = new Date(referenceNow.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString()
  const recordExpiresAt = new Date(referenceNow.getTime() + 24 * 60 * 60 * 1000).toISOString()

  // Deterministic test keys (Ed25519). The TLS leaf stand-in is a fresh P-256
  // keypair; only its SPKI fingerprint is recorded.
  const nodeIdentityPrivate = privateKeyFromSeedHex(seedFor('node-identity-01'))
  const nodeIdentity02Private = privateKeyFromSeedHex(seedFor('node-identity-02'))
  const delegationPrivate = privateKeyFromSeedHex(seedFor('del-2026-12-03-01'))
  const masterPrivate = privateKeyFromSeedHex(seedFor('master-01'))
  const unknownPrivate = privateKeyFromSeedHex(seedFor('unknown-01'))
  const tlsLeaf = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const tlsFingerprint = createHash('sha256')
    .update(tlsLeaf.publicKey.export({ format: 'der', type: 'spki' }))
    .digest('hex')

  const nodeId = 'gf-node:0196a1b2-0000-7000-8000-0000000000a1'
  const principalId = 'gf-principal:0196a1b2-0000-7000-8000-0000000000b1'
  const capabilities = {
    protocol_versions: ['gf-fed-1.0'],
    domains: ['profile', 'posts', 'follows'],
    max_envelope_bytes: 1048576,
    relay_supported: false,
    mailbox: false,
    live_streaming: false,
  }
  const keyDirectory = {
    nodeId,
    keys: [
      descriptorFor('node-identity-01', 'NODE_IDENTITY', nodeIdentityPrivate, issuedAt),
      descriptorFor('del-2026-12-03-01', 'IDENTITY_DELEGATION', delegationPrivate, issuedAt),
    ],
  }

  const manifestBase = {
    protocol_version: 'greenfield-node-manifest/1.0',
    node_id: nodeId,
    short_name: 'proof-a',
    key_id: 'node-identity-01',
    operator: { name: 'Test Operator', contact: 'operator@test.modula' },
    api_base_url: 'https://proof-a.test.modula',
    tls_fingerprint: tlsFingerprint,
    key_directory: keyDirectory,
    capabilities,
    release_sha: '0000000000000000000000000000000000000000',
    issued_at: issuedAt,
    expires_at: manifestExpiresAt,
    previous_manifest_hash: null,
    local_proof: false,
  }

  // Vector 1: minimal valid production manifest.
  const minimal = withSignature(manifestBase, signPayload(manifestBase, nodeIdentityPrivate))

  // Vector 2: same logical manifest, object keys inserted in a different
  // order. Canonicalisation must produce byte-identical output, digest and
  // signature. (Array order is NOT changed: arrays preserve order.)
  const reordered = {
    local_proof: false,
    previous_manifest_hash: null,
    expires_at: manifestExpiresAt,
    issued_at: issuedAt,
    release_sha: '0000000000000000000000000000000000000000',
    capabilities: {
      live_streaming: false,
      mailbox: false,
      relay_supported: false,
      max_envelope_bytes: 1048576,
      domains: ['profile', 'posts', 'follows'],
      protocol_versions: ['gf-fed-1.0'],
    },
    key_directory: keyDirectory,
    tls_fingerprint: tlsFingerprint,
    api_base_url: 'https://proof-a.test.modula',
    operator: { contact: 'operator@test.modula', name: 'Test Operator' },
    key_id: 'node-identity-01',
    short_name: 'proof-a',
    node_id: nodeId,
    protocol_version: 'greenfield-node-manifest/1.0',
  }
  const keyOrder = withSignature(reordered, signPayload(reordered, nodeIdentityPrivate))

  // Vector 3: discovery record, signed by the MASTER key (not the node).
  // node_manifest_digest names the hash of the full minimal manifest
  // (canonical JSON including digest and signature — the same hash
  // previous_manifest_hash links, 04-node-directory.md §2).
  const recordBase = {
    protocol_version: 'greenfield-discovery-record/1.0',
    principal_id: principalId,
    home_node_id: nodeId,
    authority_epoch: 7,
    node_api_base_url: 'https://proof-a.test.modula',
    node_manifest_digest: 'sha256:' + fullManifestHash(minimal.value),
    capabilities,
    issued_at: issuedAt,
    expires_at: recordExpiresAt,
  }
  const record = withSignature(recordBase, signPayload(recordBase, masterPrivate))

  // Vector 4: tampered manifest — capabilities changed after signing.
  // The recorded digest/signature are the ORIGINAL ones; verifiers must
  // detect the mismatch.
  const tamperedSigned = signPayload(manifestBase, nodeIdentityPrivate)
  const tamperedValue = {
    ...manifestBase,
    capabilities: { ...capabilities, domains: ['profile', 'posts', 'follows', 'mailbox'] },
    digest: tamperedSigned.digest,
    signature: tamperedSigned.signature,
  }

  // Vector 5: expired manifest — digest and signature are valid, but the
  // expiry is in the past. Verifiers must detect it. (Lifetime is 7 days,
  // structurally valid: issued 2019-12-25, expires 2020-01-01.)
  const expiredBase = { ...manifestBase, issued_at: '2019-12-25T00:00:00.000Z', expires_at: '2020-01-01T00:00:00.000Z' }
  const expired = withSignature(expiredBase, signPayload(expiredBase, nodeIdentityPrivate))

  // Vector 6: wrong-purpose manifest — signed with the IDENTITY_DELEGATION
  // key. The signature is cryptographically valid; the purpose check must
  // reject it BEFORE the signature is even considered.
  const wrongPurposeBase = { ...manifestBase, key_id: 'del-2026-12-03-01' }
  const wrongPurpose = withSignature(wrongPurposeBase, signPayload(wrongPurposeBase, delegationPrivate))

  // Vector 7: unknown-key manifest — signed with a key that is not in the
  // directory. The signature verifies against the recorded unknown public
  // key; the directory lookup must reject it.
  const unknownBase = { ...manifestBase, key_id: 'unknown-01' }
  const unknown = withSignature(unknownBase, signPayload(unknownBase, unknownPrivate))

  // Vector 8: local-proof manifest — verifies cryptographically, but carries
  // local_proof: true and a loopback URL with a null TLS fingerprint. The
  // verifier must flag it certification-ineligible (LOCAL_PROOF).
  const localProofBase = {
    ...manifestBase,
    api_base_url: 'http://127.0.0.1:4120',
    tls_fingerprint: null,
    local_proof: true,
  }
  const localProof = withSignature(localProofBase, signPayload(localProofBase, nodeIdentityPrivate))


  // Vector 9: re-issued manifest linking to manifest-minimal by its full
  // hash (canonical JSON including digest and signature — the chain link
  // 03-node-manifest.md §2 defines). Verifiers must accept the chain.
  const chainOkBase = { ...manifestBase, previous_manifest_hash: fullManifestHash(minimal.value) }
  const chainOk = withSignature(chainOkBase, signPayload(chainOkBase, nodeIdentityPrivate))

  // Vector 10: same re-issue, but the chain link names a hash that is not
  // the previous manifest. Verifiers must reject as BROKEN_CHAIN.
  const brokenChainBase = { ...manifestBase, previous_manifest_hash: '0'.repeat(64) }
  const brokenChain = withSignature(brokenChainBase, signPayload(brokenChainBase, nodeIdentityPrivate))

  // Vector 11: the signing key is ROTATED and the manifest was issued AFTER
  // the rotation. The signature is cryptographically valid; the key-state
  // check must reject as KEY_SUPERSEDED.
  const supersededRotatedAt = new Date(referenceNow.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString()
  const supersededIssuedAt = new Date(referenceNow.getTime() - 1 * 24 * 60 * 60 * 1000).toISOString()
  const supersededExpiresAt = new Date(new Date(supersededIssuedAt).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString()
  const supersededDirectory = {
    nodeId,
    keys: [
      {
        ...descriptorFor('node-identity-01', 'NODE_IDENTITY', nodeIdentityPrivate, new Date(referenceNow.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString()),
        state: 'ROTATED',
        rotatedAt: supersededRotatedAt,
      },
      {
        ...descriptorFor('node-identity-02', 'NODE_IDENTITY', nodeIdentity02Private, supersededRotatedAt),
        rotatedFromKeyId: 'node-identity-01',
      },
      descriptorFor('del-2026-12-03-01', 'IDENTITY_DELEGATION', delegationPrivate, issuedAt),
    ],
  }
  const supersededBase = {
    ...manifestBase,
    key_directory: supersededDirectory,
    issued_at: supersededIssuedAt,
    expires_at: supersededExpiresAt,
  }
  const superseded = withSignature(supersededBase, signPayload(supersededBase, nodeIdentityPrivate))

  // Vector 12: the signing key is ROTATED, the manifest was issued BEFORE
  // the rotation, but it is observed past the 7-day grace window. Verifiers
  // must reject as KEY_ROTATED_EXPIRED. EXPIRED co-fires by construction:
  // a manifest observed past the grace window is necessarily past its own
  // 7-day lifetime too.
  const rotatedExpiredRotatedAt = new Date(referenceNow.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString()
  const rotatedExpiredIssuedAt = new Date(referenceNow.getTime() - 9 * 24 * 60 * 60 * 1000).toISOString()
  const rotatedExpiredExpiresAt = new Date(new Date(rotatedExpiredIssuedAt).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString()
  const rotatedExpiredDirectory = {
    nodeId,
    keys: [
      {
        ...descriptorFor('node-identity-01', 'NODE_IDENTITY', nodeIdentityPrivate, new Date(referenceNow.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString()),
        state: 'ROTATED',
        rotatedAt: rotatedExpiredRotatedAt,
      },
      {
        ...descriptorFor('node-identity-02', 'NODE_IDENTITY', nodeIdentity02Private, rotatedExpiredRotatedAt),
        rotatedFromKeyId: 'node-identity-01',
      },
      descriptorFor('del-2026-12-03-01', 'IDENTITY_DELEGATION', delegationPrivate, issuedAt),
    ],
  }
  const rotatedExpiredBase = {
    ...manifestBase,
    key_directory: rotatedExpiredDirectory,
    issued_at: rotatedExpiredIssuedAt,
    expires_at: rotatedExpiredExpiresAt,
  }
  const rotatedExpired = withSignature(rotatedExpiredBase, signPayload(rotatedExpiredBase, nodeIdentityPrivate))

  // Vector 13: a NodeIdentityRotationRecord (docs/node/03-node-manifest.md
  // §6) — a NODE_IDENTITY re-key, signed by the OLD NODE_IDENTITY key over
  // the canonical JSON of the record without `signature`. Applying it must
  // leave the old key ROTATED with rotatedAt set and the new key ACTIVE
  // with rotatedFromKeyId set to the old key. This is NOT D02's
  // KeyRotationRecord (delegation-only).
  const rotationRotatedAt = issuedAt
  const rotationRecordBase = {
    nodeId,
    oldKeyId: 'node-identity-01',
    newKey: descriptorFor('node-identity-02', 'NODE_IDENTITY', nodeIdentity02Private, rotationRotatedAt),
    rotatedAt: rotationRotatedAt,
  }
  const rotationSignature = sign(null, Buffer.from(canonicalJsonStringify(rotationRecordBase), 'utf8'), nodeIdentityPrivate).toString('base64')
  const rotationRecord = { ...rotationRecordBase, signature: rotationSignature }

  const vectors = {
    generated_by: 'packages/greenfield-protocol/scripts/generate-d04-vectors.mjs',
    note: 'TEST-ONLY Ed25519 keypairs, derived from fixed seeds (see generator). The private keys were never written to disk. Do not use these keys anywhere real. The TLS leaf fingerprint is the SHA-256 of a fresh P-256 SPKI DER generated at generation time; only the fingerprint is recorded.',
    reference_now: issuedAt,
    test_node_identity_public_key_pem: createPublicKey(nodeIdentityPrivate).export({ type: 'spki', format: 'pem' }),
    test_delegation_public_key_pem: createPublicKey(delegationPrivate).export({ type: 'spki', format: 'pem' }),
    test_master_public_key_pem: createPublicKey(masterPrivate).export({ type: 'spki', format: 'pem' }),
    test_unknown_public_key_pem: createPublicKey(unknownPrivate).export({ type: 'spki', format: 'pem' }),
    vectors: [
      { name: 'manifest-minimal', expected: 'valid', value: minimal.value, canonicalJson: minimal.canonicalJson },
      { name: 'manifest-key-order', expected: 'valid-key-order', value: keyOrder.value, canonicalJson: keyOrder.canonicalJson },
      { name: 'manifest-discovery-record', expected: 'valid-discovery', value: record.value, canonicalJson: record.canonicalJson },
      { name: 'manifest-tampered', expected: 'mismatch', value: tamperedValue, canonicalJson: tamperedSigned.canonical },
      { name: 'manifest-expired', expected: 'expired', value: expired.value, canonicalJson: expired.canonicalJson },
      { name: 'manifest-wrong-purpose', expected: 'wrong-purpose', value: wrongPurpose.value, canonicalJson: wrongPurpose.canonicalJson },
      { name: 'manifest-unknown-key', expected: 'unknown-key', value: unknown.value, canonicalJson: unknown.canonicalJson },
      { name: 'manifest-local-proof', expected: 'local-proof', value: localProof.value, canonicalJson: localProof.canonicalJson },
      { name: 'manifest-chain-ok', expected: 'valid-chain', value: chainOk.value, canonicalJson: chainOk.canonicalJson },
      { name: 'manifest-broken-chain', expected: 'broken-chain', value: brokenChain.value, canonicalJson: brokenChain.canonicalJson },
      { name: 'manifest-key-superseded', expected: 'key-superseded', value: superseded.value, canonicalJson: superseded.canonicalJson },
      { name: 'manifest-key-rotated-expired', expected: 'key-rotated-expired', value: rotatedExpired.value, canonicalJson: rotatedExpired.canonicalJson },
      { name: 'node-identity-rotation-record', expected: 'valid-rotation-record', value: rotationRecord, canonicalJson: canonicalJsonStringify(rotationRecordBase) },
    ],
  }

  writeFileSync(VECTORS_PATH, JSON.stringify(vectors, null, 2) + '\n')
  console.log('Wrote ' + VECTORS_PATH)
  console.log('Reference now: ' + issuedAt)
}

main()
