import {createHash, generateKeyPairSync} from 'node:crypto'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, describe, expect, it} from 'vitest'
import {
  createFederationInboxHandler,
  generateTransportNonce,
  loadDirectorySnapshot,
  loadFederationNodeState,
  loadNodeIdentity,
  manifestDigest,
  parseDirectorySnapshot,
  parseFederationNodeConfig,
  parsePinnedTrustRoots,
  verifyAck,
  type DirectoryDocument,
  type DirectoryRecord,
  type FederationInboxReceiver,
  type MasterTrustRoot,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {
  canonicalSignableBytes,
  ed25519Sign,
  mintNodeId,
  publicKeyDerBase64,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * GF node runtime seam (2026-12-14): strict node identity/config loading,
 * operator-pinned directory snapshot validation, and the unmounted inbox
 * handler adapter. Pure tests on disposable temp directories — no database,
 * no socket, no mounted route. The D05 inbox store itself is proved against
 * real databases in gf-d05-delivery-proof; here a structural receiver shows
 * exactly whose keys the adapter hands it, and that refused frames never
 * reach it at all.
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
  overrides: {
    localProof?: boolean
    shortName?: string
    issuedAt?: Date
    expiresAt?: Date
    maxEnvelopeBytes?: number
    protocolVersions?: string[]
  } = {},
): NodeManifest {
  const localProof = overrides.localProof ?? false
  const issuedAt = overrides.issuedAt ?? new Date(NOW.getTime() - HOUR)
  const payload = {
    protocol_version: 'greenfield-node-manifest/1.0' as const,
    node_id: nodeId,
    short_name: overrides.shortName ?? `node-${nodeId.slice(-4)}`,
    key_id: key.descriptor.keyId,
    operator: {name: 'Test Operator', contact: 'operator@test.modula'},
    api_base_url: localProof ? 'http://127.0.0.1:44020' : 'https://node.test.modula',
    tls_fingerprint: localProof ? null : 'a'.repeat(64),
    key_directory: {nodeId, keys: [key.descriptor]},
    capabilities: {
      protocol_versions: overrides.protocolVersions ?? ['gf-fed-1.0'],
      domains: ['profile'],
      max_envelope_bytes: overrides.maxEnvelopeBytes ?? 4096,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: '0'.repeat(40),
    issued_at: issuedAt.toISOString(),
    expires_at: (overrides.expiresAt ?? new Date(issuedAt.getTime() + 6 * 24 * HOUR)).toISOString(),
    previous_manifest_hash: null,
    local_proof: localProof,
  }
  return {
    ...payload,
    digest: sha256Hex(canonicalJsonStringify(payload)),
    signature: ed25519Sign(key.pair.privateKey, canonicalSignableBytes(payload)),
  }
}

function buildRecord(manifest: NodeManifest, overrides: Partial<DirectoryRecord> = {}): DirectoryRecord {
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
    ...overrides,
  }
}

function buildDocument(records: DirectoryRecord[], master: TestKey, issuedAt = new Date(NOW.getTime() - HOUR)): DirectoryDocument {
  const payload = {
    protocol_version: 'greenfield-directory-document/1.0' as const,
    records,
    issued_at: issuedAt.toISOString(),
    expires_at: new Date(issuedAt.getTime() + 24 * HOUR).toISOString(),
  }
  return {
    ...payload,
    digest: sha256Hex(canonicalJsonStringify(payload)),
    signature: ed25519Sign(master.pair.privateKey, canonicalSignableBytes(payload)),
  }
}

function snapshotOf(manifests: NodeManifest[], master: TestKey, records = manifests.map(m => buildRecord(m))) {
  return {
    protocol_version: 'greenfield-directory-snapshot/1.0',
    directory_document: buildDocument(records, master),
    manifests,
  }
}

const rootsOf = (master: TestKey): MasterTrustRoot[] => [
  {keyId: master.descriptor.keyId, publicKeyDerBase64: master.descriptor.publicKeyDerBase64},
]

/** Write an ops/node-shaped identity directory in a disposable temp dir. */
function writeNodeDir(
  manifest: NodeManifest,
  key: TestKey,
  overrides: {nodeId?: string; keyMode?: number; manifestValue?: unknown} = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'gf-node-identity-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'keys'), {mode: 0o700})
  writeFileSync(
    join(dir, 'node.json'),
    JSON.stringify({node_id: overrides.nodeId ?? manifest.node_id, short_name: manifest.short_name, tier: 'full-child'}),
    {mode: 0o600},
  )
  writeFileSync(join(dir, 'node-manifest.json'), JSON.stringify(overrides.manifestValue ?? manifest), {mode: 0o600})
  const keyPath = join(dir, 'keys', 'node-identity.pem')
  writeFileSync(keyPath, key.pair.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
  chmodSync(keyPath, overrides.keyMode ?? 0o600)
  return dir
}

describe('federation node config', () => {
  it('is off by default and reads nothing', () => {
    expect(parseFederationNodeConfig({})).toEqual({enabled: false})
    expect(loadFederationNodeState({enabled: false})).toBeNull()
  })

  it('refuses ambiguous booleans and leftover paths next to a disabled flag', () => {
    expect(() => parseFederationNodeConfig({MODULA_FEDERATION_ENABLED: '1'})).toThrow(/MALFORMED_CONFIG/)
    expect(() => parseFederationNodeConfig({MODULA_FEDERATION_ENABLED: 'TRUE'})).toThrow(/MALFORMED_CONFIG/)
    expect(() => parseFederationNodeConfig({MODULA_FEDERATION_NODE_DIR: '/srv/node'})).toThrow(/AMBIGUOUS_CONFIG/)
    expect(() =>
      parseFederationNodeConfig({MODULA_FEDERATION_ENABLED: 'false', MODULA_FEDERATION_ALLOW_LOCAL_PROOF: 'true'}),
    ).toThrow(/AMBIGUOUS_CONFIG/)
  })

  it('enabling requires every path, absolute; local proof stays off unless named', () => {
    expect(() => parseFederationNodeConfig({MODULA_FEDERATION_ENABLED: 'true'})).toThrow(/MISSING_CONFIG/)
    expect(() =>
      parseFederationNodeConfig({
        MODULA_FEDERATION_ENABLED: 'true',
        MODULA_FEDERATION_NODE_DIR: 'relative/node',
        MODULA_FEDERATION_DIRECTORY_SNAPSHOT: '/srv/snapshot.json',
        MODULA_FEDERATION_TRUST_ROOTS: '/srv/roots.json',
      }),
    ).toThrow(/absolute/)
    expect(
      parseFederationNodeConfig({
        MODULA_FEDERATION_ENABLED: 'true',
        MODULA_FEDERATION_NODE_DIR: '/srv/node',
        MODULA_FEDERATION_DIRECTORY_SNAPSHOT: '/srv/snapshot.json',
        MODULA_FEDERATION_TRUST_ROOTS: '/srv/roots.json',
      }),
    ).toMatchObject({enabled: true, nodeDir: '/srv/node', allowLocalProof: false})
  })
})

describe('node identity loading', () => {
  it('loads an ops/node-shaped directory and signs a verifiable ack without exposing the key', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key)
    const identity = loadNodeIdentity({nodeDir: writeNodeDir(manifest, key), allowLocalProof: false, now: NOW})
    expect(identity.nodeId).toBe(manifest.node_id)
    expect(identity.maxEnvelopeBytes).toBe(4096)
    expect(identity).not.toHaveProperty('privateKey')
    const eventId = uuidv7()
    const transportNonce = generateTransportNonce()
    const ack = identity.ackSigner({eventId, transportNonce, receivedAt: NOW})
    expect(
      verifyAck(ack, manifest.key_directory, {eventId, receiverNodeId: manifest.node_id, transportNonce}, NOW).valid,
    ).toBe(true)
  })

  it('refuses a local-proof manifest unless the operator named it', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key, {localProof: true})
    const dir = writeNodeDir(manifest, key)
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(/LOCAL_PROOF_REFUSED/)
    expect(loadNodeIdentity({nodeDir: dir, allowLocalProof: true, now: NOW}).localProof).toBe(true)
  })

  it('refuses mismatched node.json, a wrong private key, and a world-readable key file', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key)
    expect(() =>
      loadNodeIdentity({nodeDir: writeNodeDir(manifest, key, {nodeId: mintNodeId()}), allowLocalProof: false, now: NOW}),
    ).toThrow(/IDENTITY_MISMATCH/)
    expect(() =>
      loadNodeIdentity({nodeDir: writeNodeDir(manifest, makeKey('other')), allowLocalProof: false, now: NOW}),
    ).toThrow(/KEY_MISMATCH/)
    expect(() =>
      loadNodeIdentity({nodeDir: writeNodeDir(manifest, key, {keyMode: 0o644}), allowLocalProof: false, now: NOW}),
    ).toThrow(/KEY_FILE_UNSAFE/)
  })

  it('refuses a tampered manifest and an expired one (renewal is not built, expiry is not ignored)', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key)
    const tampered = {...manifest, short_name: 'someone-else'}
    expect(() =>
      loadNodeIdentity({nodeDir: writeNodeDir(manifest, key, {manifestValue: tampered}), allowLocalProof: false, now: NOW}),
    ).toThrow(/MANIFEST_INVALID/)
    const expired = buildManifest(mintNodeId(), key, {
      issuedAt: new Date(NOW.getTime() - 6 * 24 * HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR),
    })
    expect(() => loadNodeIdentity({nodeDir: writeNodeDir(expired, key), allowLocalProof: false, now: NOW})).toThrow(
      /MANIFEST_INVALID.*EXPIRED/,
    )
  })
})

describe('directory snapshot and pinned roots', () => {
  it('accepts a Master-signed snapshot and indexes its manifests', () => {
    const master = makeKey('master-01')
    const peer = buildManifest(mintNodeId(), makeKey('peer-key'))
    const snapshot = parseDirectorySnapshot(snapshotOf([peer], master), rootsOf(master), NOW)
    expect(snapshot.manifests.get(peer.node_id)?.node_id).toBe(peer.node_id)
    expect(snapshot.expiresAt).toBe(snapshot.document.expires_at)
  })

  it('rejects a document signed by anyone else, wholesale', () => {
    const master = makeKey('master-01')
    const impostor = makeKey('master-01')
    const peer = buildManifest(mintNodeId(), makeKey('peer-key'))
    expect(() => parseDirectorySnapshot(snapshotOf([peer], impostor), rootsOf(master), NOW)).toThrow(
      /BAD_MASTER_SIGNATURE/,
    )
  })

  it('rejects empty, duplicate and non-Ed25519 root sets', () => {
    const master = makeKey('master-01')
    expect(() =>
      parsePinnedTrustRoots({protocol_version: 'greenfield-pinned-trust-roots/1.0', roots: []}),
    ).toThrow(/at least one/)
    expect(() =>
      parsePinnedTrustRoots({
        protocol_version: 'greenfield-pinned-trust-roots/1.0',
        roots: [...rootsOf(master), ...rootsOf(master)],
      }),
    ).toThrow(/twice/)
    const rsa = generateKeyPairSync('rsa', {modulusLength: 2048})
    expect(() =>
      parsePinnedTrustRoots({
        protocol_version: 'greenfield-pinned-trust-roots/1.0',
        roots: [{keyId: 'rsa', publicKeyDerBase64: publicKeyDerBase64(rsa.publicKey)}],
      }),
    ).toThrow(/not Ed25519/)
  })

  it('rejects duplicate records, unnamed manifests, future documents and unknown fields', () => {
    const master = makeKey('master-01')
    const peer = buildManifest(mintNodeId(), makeKey('peer-key'))
    const record = buildRecord(peer)
    expect(() => parseDirectorySnapshot(snapshotOf([peer], master, [record, record]), rootsOf(master), NOW)).toThrow(
      /two records/,
    )
    const stranger = buildManifest(mintNodeId(), makeKey('stranger-key'))
    expect(() =>
      parseDirectorySnapshot(
        {protocol_version: 'greenfield-directory-snapshot/1.0', directory_document: buildDocument([record], master), manifests: [peer, stranger]},
        rootsOf(master),
        NOW,
      ),
    ).toThrow(/does not name/)
    expect(() =>
      parseDirectorySnapshot(
        {
          protocol_version: 'greenfield-directory-snapshot/1.0',
          directory_document: buildDocument([record], master, new Date(NOW.getTime() + HOUR)),
          manifests: [peer],
        },
        rootsOf(master),
        NOW,
      ),
    ).toThrow(/future/)
    expect(() =>
      parseDirectorySnapshot({...snapshotOf([peer], master), extra: true}, rootsOf(master), NOW),
    ).toThrow(/unknown field/)
  })

  it('loads both operator files from disk', () => {
    const master = makeKey('master-01')
    const peer = buildManifest(mintNodeId(), makeKey('peer-key'))
    const dir = mkdtempSync(join(tmpdir(), 'gf-directory-'))
    tempDirs.push(dir)
    const snapshotPath = join(dir, 'snapshot.json')
    const trustRootsPath = join(dir, 'roots.json')
    writeFileSync(snapshotPath, JSON.stringify(snapshotOf([peer], master)))
    writeFileSync(
      trustRootsPath,
      JSON.stringify({protocol_version: 'greenfield-pinned-trust-roots/1.0', roots: rootsOf(master)}),
    )
    expect(loadDirectorySnapshot({snapshotPath, trustRootsPath, now: NOW}).manifests.size).toBe(1)
  })
})

describe('unmounted inbox handler adapter', () => {
  function setup(options: {
    peerOverrides?: Partial<DirectoryRecord>
    peerLocalProof?: boolean
    allowLocalProof?: boolean
    receiver?: FederationInboxReceiver
    now?: () => Date
  } = {}) {
    const master = makeKey('master-01')
    const ownKey = makeKey('node-identity-01')
    const own = buildManifest(mintNodeId(), ownKey)
    const peerKey = makeKey('peer-key')
    const peer = buildManifest(mintNodeId(), peerKey, {localProof: options.peerLocalProof ?? false})
    const identity = loadNodeIdentity({nodeDir: writeNodeDir(own, ownKey), allowLocalProof: false, now: NOW})
    const snapshot = parseDirectorySnapshot(
      snapshotOf([peer], master, [buildRecord(peer, options.peerOverrides)]),
      rootsOf(master),
      NOW,
    )
    const calls: Array<{peerNodeId: string; keyDirectory: unknown}> = []
    const receiver: FederationInboxReceiver = options.receiver ?? {
      receive: async input => {
        calls.push({peerNodeId: input.peerNodeId, keyDirectory: input.keyDirectory})
        return {
          outcome: 'acked' as const,
          status: 200 as const,
          ack: identity.ackSigner({eventId: uuidv7(), transportNonce: generateTransportNonce(), receivedAt: NOW}),
        }
      },
    }
    const handler = createFederationInboxHandler({
      identity,
      snapshot,
      receiver,
      allowLocalProof: options.allowLocalProof ?? false,
      now: options.now ?? (() => NOW),
    })
    return {handler, own, peer, peerKey, calls}
  }

  const frameFor = (originNodeId: string, nonce = generateTransportNonce()) => ({
    rawBody: Buffer.from(
      JSON.stringify({
        protocol_version: 'gf-fed-1.0',
        envelope: {origin_node_id: originNodeId},
        payload: {},
        transport_nonce: nonce,
        // A key directory in the request must be ignored entirely.
        key_directory: {nodeId: originNodeId, keys: []},
      }),
    ),
    contentType: 'application/json',
    transportNonceHeader: nonce,
  })

  it('hands the store the directory key directory, never one the request supplied', async () => {
    const {handler, peer, calls} = setup()
    const response = await handler(frameFor(peer.node_id))
    expect(response.status).toBe(200)
    expect(calls).toEqual([{peerNodeId: peer.node_id, keyDirectory: peer.key_directory}])
    expect(response.body).toHaveProperty('signature')
    expect(response.body).not.toHaveProperty('reason')
  })

  it('refuses oversized frames before parsing, and malformed frames before the store', async () => {
    const {handler, peer, calls} = setup()
    expect(
      await handler({rawBody: Buffer.alloc(4097, 0x7b), contentType: 'application/json', transportNonceHeader: 'x'}),
    ).toMatchObject({status: 413, body: {reason: 'OVERSIZED'}})
    expect(await handler({...frameFor(peer.node_id), contentType: 'text/plain'})).toMatchObject({
      status: 400,
      body: {reason: 'MALFORMED'},
    })
    expect(await handler({...frameFor(peer.node_id), transportNonceHeader: generateTransportNonce()})).toMatchObject({
      status: 400,
      body: {reason: 'MALFORMED'},
    })
    expect(await handler({...frameFor(peer.node_id), transportNonceHeader: undefined})).toMatchObject({status: 400})
    expect(calls).toEqual([])
  })

  it('refuses self-delivery and unknown or revoked origins terminally', async () => {
    const {handler, own, calls} = setup()
    expect(await handler(frameFor(own.node_id))).toMatchObject({status: 400, body: {reason: 'NODE_MISMATCH'}})
    expect(await handler(frameFor(mintNodeId()))).toMatchObject({status: 403, body: {reason: 'UNKNOWN_PEER'}})
    expect(calls).toEqual([])
    const revoked = setup({peerOverrides: {status: 'revoked', revoked_at: NOW.toISOString()}})
    expect(await revoked.handler(frameFor(revoked.peer.node_id))).toMatchObject({
      status: 403,
      body: {reason: 'PEER_REVOKED'},
    })
  })

  it('keeps suspension and a stale snapshot retryable instead of dead-lettering good envelopes', async () => {
    const suspended = setup({peerOverrides: {status: 'suspended', suspended_at: NOW.toISOString()}})
    expect(await suspended.handler(frameFor(suspended.peer.node_id))).toMatchObject({
      status: 503,
      body: {reason: 'PEER_SUSPENDED'},
    })
    const stale = setup({now: () => new Date(NOW.getTime() + 25 * HOUR)})
    expect(await stale.handler(frameFor(stale.peer.node_id))).toMatchObject({status: 503, body: {reason: 'EXPIRED'}})
    expect(stale.calls).toEqual([])
  })

  it('refuses local-proof peers unless the operator allowed them', async () => {
    const refused = setup({peerLocalProof: true})
    expect(await refused.handler(frameFor(refused.peer.node_id))).toMatchObject({
      status: 403,
      body: {reason: 'PEER_NOT_TRUSTED'},
    })
    const allowed = setup({peerLocalProof: true, allowLocalProof: true})
    expect((await allowed.handler(frameFor(allowed.peer.node_id))).status).toBe(200)
  })

  it('passes store rejections through and never leaks store error text', async () => {
    const quota = setup({
      receiver: {receive: async () => ({outcome: 'rejected', status: 429, reason: 'QUOTA_EXCEEDED', detail: 'slow down'})},
    })
    expect(await quota.handler(frameFor(quota.peer.node_id))).toEqual({
      status: 429,
      body: {reason: 'QUOTA_EXCEEDED', detail: 'slow down'},
    })
    const broken = setup({
      receiver: {
        receive: async () => {
          throw new Error('relation federation_inbox_received does not exist at db.internal')
        },
      },
    })
    const response = await broken.handler(frameFor(broken.peer.node_id))
    expect(response).toMatchObject({status: 500, body: {reason: 'INTERNAL'}})
    expect(JSON.stringify(response)).not.toContain('db.internal')
  })

  it('refuses delivery once this node manifest expires', async () => {
    const {handler, peer} = setup({now: () => new Date(NOW.getTime() + 7 * 24 * HOUR)})
    expect(await handler(frameFor(peer.node_id))).toMatchObject({
      status: 503,
      body: {reason: 'NODE_IDENTITY_EXPIRED'},
    })
  })
})
