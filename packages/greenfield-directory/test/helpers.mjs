import {createHash, generateKeyPairSync} from 'node:crypto'
import {
  manifestDigest,
} from '@modula/greenfield-federation-delivery'
import {
  canonicalSignableBytes,
  ed25519Sign,
  mintNodeId,
  publicKeyDerBase64,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

// Shared fixtures for the GF-D06-01 directory tests (Child A).
// Test keys only, generated per run; never the production Master key.
// Test node identities only: test.modula.* hosts and test operator contacts.

export const NOW = new Date('2026-12-04T00:00:00.000Z')
export const ISSUED = new Date('2026-12-03T23:00:00.000Z')
export const MANIFEST_EXPIRES = new Date('2026-12-10T22:00:00.000Z')

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function makeKey(keyId, purpose = 'NODE_IDENTITY', state = 'ACTIVE', extra = {}) {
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
    rotatedAt: null,
    ...extra,
  }
  return {pair, descriptor}
}

export function makeMasterSigner(keyId = 'master-test-01') {
  const key = makeKey(keyId)
  return {
    keyId,
    publicKeyDerBase64: key.descriptor.publicKeyDerBase64,
    sign: bytes => ed25519Sign(key.pair.privateKey, bytes),
    pair: key.pair,
    descriptor: key.descriptor,
  }
}

export function buildManifest(nodeId, key, apiBaseUrl, overrides = {}) {
  const localProof = overrides.localProof ?? true
  const payload = {
    protocol_version: 'greenfield-node-manifest/1.0',
    node_id: nodeId,
    short_name: overrides.shortName ?? `proof-${nodeId.slice(-4)}`,
    key_id: key.descriptor.keyId,
    operator: {name: 'Test Operator', contact: overrides.operatorContact ?? 'operator@test.modula'},
    api_base_url: apiBaseUrl,
    tls_fingerprint: localProof ? null : (overrides.tlsFingerprint ?? sha256Hex('test-tls-leaf')),
    key_directory: overrides.keyDirectory ?? {nodeId, keys: [key.descriptor]},
    capabilities: {
      protocol_versions: ['gf-fed-1.0'],
      domains: ['profile', 'posts', 'follows'],
      max_envelope_bytes: 1048576,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: '0000000000000000000000000000000000000000',
    issued_at: (overrides.issuedAt ?? ISSUED).toISOString(),
    expires_at: (overrides.expiresAt ?? MANIFEST_EXPIRES).toISOString(),
    previous_manifest_hash: overrides.previousManifestHash ?? null,
    local_proof: localProof,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = ed25519Sign(key.pair.privateKey, canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

export function productionManifest(nodeId, key, overrides = {}) {
  return buildManifest(nodeId, key, 'https://node.test.modula', {
    ...overrides,
    localProof: false,
  })
}

export function signNonce(pair, nonce) {
  return ed25519Sign(pair.privateKey, Buffer.from(nonce, 'utf8'))
}

export function fullChecklist(overrides = {}) {
  return {
    operatorIdentity: true,
    certifiedRelease: true,
    tls: true,
    keysOnNode: true,
    backupsRestoreDrill: true,
    abuseContact: true,
    ...overrides,
  }
}

/** Submit a manifest and answer the challenge: the AC2 happy path. Returns the pending record. */
export async function registerPending(service, manifest, key) {
  const submission = await service.submitRegistration(manifest)
  const {record} = await service.answerChallenge({
    nodeId: manifest.node_id,
    nonce: submission.challenge.nonce,
    signature: signNonce(key.pair, submission.challenge.nonce),
  })
  return record
}

/** Register + certify: the full AC2 flow. The manifest must be a production manifest (local_proof: false). */
export async function registerCertified(service, manifest, key, actor = 'master-operator') {
  const record = await registerPending(service, manifest, key)
  const {record: certified} = await service.certifyNode(manifest.node_id, fullChecklist(), actor)
  return {pending: record, certified}
}

/** A retirement attestation over the canonical {accounts, node_id} payload, signed by the node's NODE_IDENTITY key. */
export function signAttestation(pair, nodeId, accounts) {
  return ed25519Sign(pair.privateKey, canonicalSignableBytes({accounts, node_id: nodeId}))
}

/** A NODE_IDENTITY rotation record (D04 §6) signed by the OLD key, with the new-key proof-of-possession. */
export function buildRotationSubmission(oldKey, newKey, nodeId, rotatedAt = NOW) {
  const payload = {
    nodeId,
    oldKeyId: oldKey.descriptor.keyId,
    newKey: newKey.descriptor,
    rotatedAt: rotatedAt.toISOString(),
  }
  const signature = ed25519Sign(oldKey.pair.privateKey, canonicalSignableBytes(payload))
  const rotationRecord = {...payload, signature}
  const newKeyProof = ed25519Sign(newKey.pair.privateKey, canonicalSignableBytes(payload))
  return {rotationRecord, newKeyProof}
}

export function mintTestNodeId() {
  return mintNodeId()
}

export {manifestDigest}
