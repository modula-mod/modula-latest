import {createHash, generateKeyPairSync} from 'node:crypto'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, describe, expect, it} from 'vitest'
import {
  loadNodeIdentity,
  manifestDigest,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {
  canonicalSignableBytes,
  ed25519Sign,
  mintNodeId,
  publicKeyDerBase64,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * Stray previous-manifest coherence refusal: a verified first manifest
 * (previous_manifest_hash: null) must not load when the node directory
 * also carries node-manifest.previous.json, and a chained manifest must
 * load only with exactly the previous manifest its hash names. Pure
 * tests on disposable temp directories — no database, no socket.
 */

const NOW = new Date('2026-12-14T12:00:00.000Z')
const HOUR = 3600_000
const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, {recursive: true, force: true})
})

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

function buildManifest(
  nodeId: string,
  key: TestKey,
  overrides: {issuedAt?: Date; previousManifestHash?: string | null} = {},
): NodeManifest {
  const issuedAt = overrides.issuedAt ?? new Date(NOW.getTime() - HOUR)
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
    previous_manifest_hash: overrides.previousManifestHash ?? null,
    local_proof: false,
  }
  return {
    ...payload,
    digest: sha256Hex(canonicalJsonStringify(payload)),
    signature: ed25519Sign(key.pair.privateKey, canonicalSignableBytes(payload)),
  }
}

function writeNodeDir(manifest: NodeManifest, key: TestKey, previous?: NodeManifest | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'gf-node-previous-manifest-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'keys'), {mode: 0o700})
  writeFileSync(
    join(dir, 'node.json'),
    JSON.stringify({node_id: manifest.node_id, short_name: manifest.short_name, tier: 'full-child'}),
    {mode: 0o600},
  )
  writeFileSync(join(dir, 'node-manifest.json'), JSON.stringify(manifest), {mode: 0o600})
  if (previous) {
    writeFileSync(join(dir, 'node-manifest.previous.json'), JSON.stringify(previous), {mode: 0o600})
  }
  const keyPath = join(dir, 'keys', 'node-identity.pem')
  writeFileSync(keyPath, key.pair.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
  chmodSync(keyPath, 0o600)
  return dir
}

describe('previous-manifest coherence in loadNodeIdentity', () => {
  it('refuses a first manifest when a stray previous-manifest file is present', () => {
    const key = makeKey('node-identity-01')
    const nodeId = mintNodeId()
    const previous = buildManifest(nodeId, key, {issuedAt: new Date(NOW.getTime() - 2 * HOUR)})
    const first = buildManifest(nodeId, key)
    expect(first.previous_manifest_hash).toBeNull()
    const dir = writeNodeDir(first, key, previous)
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(/MANIFEST_INVALID/)
  })

  it('loads a chained manifest when the previous file matches its hash', () => {
    const key = makeKey('node-identity-01')
    const nodeId = mintNodeId()
    const previous = buildManifest(nodeId, key, {issuedAt: new Date(NOW.getTime() - 2 * HOUR)})
    const chained = buildManifest(nodeId, key, {previousManifestHash: manifestDigest(previous)})
    const dir = writeNodeDir(chained, key, previous)
    const identity = loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})
    expect(identity.nodeId).toBe(nodeId)
    expect(identity.manifest.previous_manifest_hash).toBe(manifestDigest(previous))
  })

  it('refuses a chained manifest when the previous file is missing', () => {
    const key = makeKey('node-identity-01')
    const nodeId = mintNodeId()
    const previous = buildManifest(nodeId, key, {issuedAt: new Date(NOW.getTime() - 2 * HOUR)})
    const chained = buildManifest(nodeId, key, {previousManifestHash: manifestDigest(previous)})
    const dir = writeNodeDir(chained, key)
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(/MANIFEST_INVALID/)
  })

  it('refuses a chained manifest when the previous file does not match its hash', () => {
    const key = makeKey('node-identity-01')
    const nodeId = mintNodeId()
    const previous = buildManifest(nodeId, key, {issuedAt: new Date(NOW.getTime() - 2 * HOUR)})
    const wrongPrevious = buildManifest(nodeId, key, {issuedAt: new Date(NOW.getTime() - 3 * HOUR)})
    const chained = buildManifest(nodeId, key, {previousManifestHash: manifestDigest(previous)})
    const dir = writeNodeDir(chained, key, wrongPrevious)
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(/MANIFEST_INVALID/)
  })
})
