import {createHash, generateKeyPairSync} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  manifestDigest,
  verifyDirectoryDocument,
  verifyDiscoveryRecord,
  type DirectoryDocument,
  type DirectoryRecord,
  type DiscoveryRecord,
  type MasterTrustRoot,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {
  canonicalSignableBytes,
  ed25519Sign,
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * Signer key-id binding for Master-signed directory payloads: a directory
 * document or discovery record carries `signer_key_id` inside its signed
 * digest, naming exactly one pinned Master root, and verification runs
 * ONLY under that root. Signed-by-A-claiming-B refuses, an unpinned key id
 * refuses, and a correctly bound payload verifies. Pure tests with
 * throwaway test keys — no Master ceremony, no database.
 */

const NOW = new Date('2026-12-21T12:00:00.000Z')
const HOUR = 3600_000

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

function makeKey(keyId: string) {
  const pair = generateKeyPairSync('ed25519')
  const descriptor: GreenfieldKeyDescriptor = {
    keyId,
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
  return {pair, descriptor}
}

type TestKey = ReturnType<typeof makeKey>

const rootsOf = (...keys: TestKey[]): MasterTrustRoot[] =>
  keys.map(key => ({keyId: key.descriptor.keyId, publicKeyDerBase64: key.descriptor.publicKeyDerBase64}))

function buildManifest(nodeId: string, key: TestKey): NodeManifest {
  const issuedAt = new Date(NOW.getTime() - HOUR)
  const payload = {
    protocol_version: 'greenfield-node-manifest/1.0' as const,
    node_id: nodeId,
    short_name: `node-${nodeId.slice(-4)}`,
    key_id: key.descriptor.keyId,
    operator: {name: 'Test Operator', contact: 'operator@test.modula'},
    api_base_url: 'https://node.test.modula',
    tls_fingerprint: 'a'.repeat(64),
    key_directory: {nodeId, keys: [key.descriptor]},
    capabilities: {
      protocol_versions: ['gf-fed-1.0'],
      domains: ['profile'],
      max_envelope_bytes: 4096,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: '0'.repeat(40),
    issued_at: issuedAt.toISOString(),
    expires_at: new Date(issuedAt.getTime() + 6 * 24 * HOUR).toISOString(),
    previous_manifest_hash: null,
    local_proof: false,
  }
  return {
    ...payload,
    digest: sha256Hex(canonicalJsonStringify(payload)),
    signature: ed25519Sign(key.pair.privateKey, canonicalSignableBytes(payload)),
  }
}

function buildRecord(manifest: NodeManifest): DirectoryRecord {
  return {
    node_id: manifest.node_id,
    short_name: manifest.short_name,
    manifest_digest: `sha256:${manifestDigest(manifest)}`,
    manifest_expires_at: manifest.expires_at,
    status: 'certified',
    trust_level: 'certified',
    operator: manifest.operator,
    api_base_url: manifest.api_base_url,
    capabilities: manifest.capabilities,
    registered_at: NOW.toISOString(),
    certified_at: NOW.toISOString(),
    suspended_at: null,
    suspension_reason: null,
    revoked_at: null,
    revocation_reason: null,
    retired_at: null,
    record_expires_at: new Date(NOW.getTime() + 24 * HOUR).toISOString(),
  }
}

/** Build a directory document signed by `signer` but claiming `claimedKeyId`. */
function buildDocument(records: DirectoryRecord[], signer: TestKey, claimedKeyId: string): DirectoryDocument {
  const payload = {
    protocol_version: 'greenfield-directory-document/1.0' as const,
    records,
    issued_at: new Date(NOW.getTime() - HOUR).toISOString(),
    expires_at: new Date(NOW.getTime() + HOUR).toISOString(),
    signer_key_id: claimedKeyId,
  }
  return {
    ...payload,
    digest: sha256Hex(canonicalJsonStringify(payload)),
    signature: ed25519Sign(signer.pair.privateKey, canonicalSignableBytes(payload)),
  }
}

/** Build a discovery record signed by `signer` but claiming `claimedKeyId`. */
function buildDiscovery(
  principalId: string,
  manifest: NodeManifest,
  signer: TestKey,
  claimedKeyId: string,
): DiscoveryRecord {
  const payload = {
    protocol_version: 'greenfield-discovery-record/1.0' as const,
    signer_key_id: claimedKeyId,
    principal_id: principalId,
    home_node_id: manifest.node_id,
    authority_epoch: 1,
    node_api_base_url: manifest.api_base_url,
    node_manifest_digest: `sha256:${manifestDigest(manifest)}`,
    capabilities: manifest.capabilities,
    issued_at: new Date(NOW.getTime() - HOUR).toISOString(),
    expires_at: new Date(NOW.getTime() + HOUR).toISOString(),
  }
  return {
    ...payload,
    digest: sha256Hex(canonicalJsonStringify(payload)),
    signature: ed25519Sign(signer.pair.privateKey, canonicalSignableBytes(payload)),
  }
}

describe('directory document signer key-id binding', () => {
  const rootA = makeKey('master-a')
  const rootB = makeKey('master-b')
  const stranger = makeKey('master-stranger')
  const roots = rootsOf(rootA, rootB)
  const manifest = buildManifest(mintNodeId(), makeKey('node-key-1'))
  const records = [buildRecord(manifest)]

  it('a correctly bound document verifies', () => {
    const doc = buildDocument(records, rootA, rootA.descriptor.keyId)
    const result = verifyDirectoryDocument(doc, roots, NOW)
    expect(result.valid).toBe(true)
  })

  it('a document signed by root A but claiming root B refuses with BAD_MASTER_SIGNATURE', () => {
    const doc = buildDocument(records, rootA, rootB.descriptor.keyId)
    const result = verifyDirectoryDocument(doc, roots, NOW)
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.reason).toBe('BAD_MASTER_SIGNATURE')
  })

  it('a document naming an unpinned key id refuses with UNKNOWN_MASTER_KEY', () => {
    const doc = buildDocument(records, stranger, stranger.descriptor.keyId)
    const result = verifyDirectoryDocument(doc, roots, NOW)
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.reason).toBe('UNKNOWN_MASTER_KEY')
  })

  it('a document with no signer_key_id refuses with UNKNOWN_MASTER_KEY', () => {
    const doc = buildDocument(records, rootA, rootA.descriptor.keyId) as unknown as Record<string, unknown>
    delete doc.signer_key_id
    // Recompute the digest over the stripped payload so only the binding
    // check can refuse it.
    const {digest: _d, signature: _s, ...payload} = doc
    const stripped = {
      ...payload,
      digest: sha256Hex(canonicalJsonStringify(payload)),
      signature: ed25519Sign(rootA.pair.privateKey, canonicalSignableBytes(payload)),
    }
    const result = verifyDirectoryDocument(stripped, roots, NOW)
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.reason).toBe('UNKNOWN_MASTER_KEY')
  })
})

describe('discovery record signer key-id binding', () => {
  const rootA = makeKey('master-a')
  const rootB = makeKey('master-b')
  const stranger = makeKey('master-stranger')
  const roots = rootsOf(rootA, rootB)
  const manifest = buildManifest(mintNodeId(), makeKey('node-key-1'))
  const record = buildRecord(manifest)
  const principalId = mintPrincipalId()

  it('a correctly bound discovery record verifies', () => {
    const discovery = buildDiscovery(principalId, manifest, rootA, rootA.descriptor.keyId)
    const result = verifyDiscoveryRecord(discovery, roots, record, NOW)
    expect(result.valid).toBe(true)
  })

  it('a discovery record signed by root A but claiming root B refuses with BAD_MASTER_SIGNATURE', () => {
    const discovery = buildDiscovery(principalId, manifest, rootA, rootB.descriptor.keyId)
    const result = verifyDiscoveryRecord(discovery, roots, record, NOW)
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.reason).toBe('BAD_MASTER_SIGNATURE')
  })

  it('a discovery record naming an unpinned key id refuses with UNKNOWN_MASTER_KEY', () => {
    const discovery = buildDiscovery(principalId, manifest, stranger, stranger.descriptor.keyId)
    const result = verifyDiscoveryRecord(discovery, roots, record, NOW)
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.reason).toBe('UNKNOWN_MASTER_KEY')
  })
})
