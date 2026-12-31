import {createHash, generateKeyPairSync} from 'node:crypto'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, describe, expect, it} from 'vitest'
import {
  FEDERATION_NODE_MAX_ENVELOPE_BYTES,
  NODE_IDENTITY_KEY_FILE_MAX_BYTES,
  createFederationInboxHandler,
  generateTransportNonce,
  isRetryableRejectionReason,
  isTerminalRejectionReason,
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
  type FederationInboxResponse,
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
    signer_key_id: master.descriptor.keyId,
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

/**
 * Classify a handler rejection exactly as the delivery engine non-200
 * branch does, through the real retry.ts predicates: a known terminal
 * reason dead-letters before the status is looked at, a known retryable
 * reason retries, an unknown 4xx is terminal, anything else retries.
 * A 503 alone would prove nothing.
 */
function rejectionOf(response: FederationInboxResponse) {
  const body = response.body as {reason: string; detail: string}
  const terminalReason = isTerminalRejectionReason(body.reason)
  return {
    status: response.status,
    reason: body.reason,
    detail: body.detail,
    terminalReason,
    classification: terminalReason
      ? 'terminal'
      : isRetryableRejectionReason(body.reason)
        ? 'retryable'
        : response.status >= 400 && response.status < 500
          ? 'terminal'
          : 'retryable',
  }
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

  it('refuses a symlinked key file even when the target is the valid private key at 0600', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key)
    const dir = writeNodeDir(manifest, key)
    const keyPath = join(dir, 'keys', 'node-identity.pem')
    // Move the genuine key beside the node directory entries and link the
    // key path at it: stat() would see a regular 0600 file of the right
    // size and load it, so only an lstat-based refusal closes this.
    const targetPath = join(dir, 'relocated-key.pem')
    writeFileSync(targetPath, key.pair.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
    chmodSync(targetPath, 0o600)
    rmSync(keyPath)
    symlinkSync(targetPath, keyPath)
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(
      /KEY_FILE_UNSAFE.*symbolic link/,
    )
  })

  it('refuses a group/world-accessible key directory even when the key file itself is 0600', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key)
    const dir = writeNodeDir(manifest, key)
    chmodSync(join(dir, 'keys'), 0o755)
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(
      /KEY_FILE_UNSAFE.*key directory/,
    )
  })

  it('refuses a symlinked key directory even when the real directory and key are private', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key)
    const dir = writeNodeDir(manifest, key)
    const elsewhere = mkdtempSync(join(tmpdir(), 'gf-node-identity-real-keys-'))
    tempDirs.push(elsewhere)
    mkdirSync(join(elsewhere, 'keys'), {mode: 0o700})
    writeFileSync(
      join(elsewhere, 'keys', 'node-identity.pem'),
      key.pair.privateKey.export({type: 'pkcs8', format: 'pem'}),
      {mode: 0o600},
    )
    chmodSync(join(elsewhere, 'keys', 'node-identity.pem'), 0o600)
    rmSync(join(dir, 'keys'), {recursive: true, force: true})
    symlinkSync(join(elsewhere, 'keys'), join(dir, 'keys'))
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(
      /KEY_FILE_UNSAFE.*symbolic link/,
    )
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

  it('bounds the key file read and the frame cap an own manifest may advertise', () => {
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(mintNodeId(), key)
    const dir = writeNodeDir(manifest, key)
    const keyPath = join(dir, 'keys', 'node-identity.pem')
    writeFileSync(keyPath, 'x'.repeat(NODE_IDENTITY_KEY_FILE_MAX_BYTES + 1))
    chmodSync(keyPath, 0o600)
    expect(() => loadNodeIdentity({nodeDir: dir, allowLocalProof: false, now: NOW})).toThrow(/KEY_FILE_UNSAFE/)
    const oversized = buildManifest(mintNodeId(), key, {maxEnvelopeBytes: FEDERATION_NODE_MAX_ENVELOPE_BYTES + 1})
    expect(() => loadNodeIdentity({nodeDir: writeNodeDir(oversized, key), allowLocalProof: false, now: NOW})).toThrow(
      /MANIFEST_INVALID.*max_envelope_bytes/,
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

describe('own identity binding to the snapshot', () => {
  function writeState(
    options: {ownOverrides?: Partial<DirectoryRecord>; includeOwn?: boolean; localProof?: boolean} = {},
  ) {
    const master = makeKey('master-01')
    const ownKey = makeKey('node-identity-01')
    const own = buildManifest(mintNodeId(), ownKey, {localProof: options.localProof ?? false})
    const peer = buildManifest(mintNodeId(), makeKey('peer-key'))
    const includeOwn = options.includeOwn ?? true
    const dir = mkdtempSync(join(tmpdir(), 'gf-node-state-'))
    tempDirs.push(dir)
    const directorySnapshotPath = join(dir, 'snapshot.json')
    const trustRootsPath = join(dir, 'roots.json')
    writeFileSync(
      directorySnapshotPath,
      JSON.stringify(
        snapshotOf(
          includeOwn ? [own, peer] : [peer],
          master,
          includeOwn ? [buildRecord(own, options.ownOverrides), buildRecord(peer)] : [buildRecord(peer)],
        ),
      ),
    )
    writeFileSync(
      trustRootsPath,
      JSON.stringify({protocol_version: 'greenfield-pinned-trust-roots/1.0', roots: rootsOf(master)}),
    )
    return {
      own,
      peer,
      config: {
        enabled: true as const,
        nodeDir: writeNodeDir(own, ownKey),
        directorySnapshotPath,
        trustRootsPath,
        allowLocalProof: options.localProof ?? false,
      },
    }
  }

  it('loads identity and snapshot as one coherent state', () => {
    const {own, config} = writeState()
    const state = loadFederationNodeState(config, NOW)
    expect(state?.identity.nodeId).toBe(own.node_id)
    expect(state?.snapshot.manifests.size).toBe(2)
  })

  it('refuses a node absent, uncertified, superseded or expired in its own directory', () => {
    const cases = [
      {includeOwn: false},
      {ownOverrides: {status: 'suspended' as const, suspended_at: NOW.toISOString()}},
      {ownOverrides: {status: 'revoked' as const, revoked_at: NOW.toISOString()}},
      {ownOverrides: {status: 'pending' as const, trust_level: 'unverified' as const}},
      {ownOverrides: {manifest_digest: `sha256:${'0'.repeat(64)}`}},
      {ownOverrides: {api_base_url: 'https://other.test.modula'}},
      {ownOverrides: {record_expires_at: new Date(NOW.getTime() - HOUR).toISOString()}},
    ]
    for (const options of cases) {
      expect(() => loadFederationNodeState(writeState(options).config, NOW)).toThrow(/OWN_IDENTITY_UNBOUND/)
    }
  })

  it('local proof waives no binding: only a certified test-directory record loads', () => {
    const {own, config} = writeState({localProof: true})
    expect(loadFederationNodeState(config, NOW)?.identity.nodeId).toBe(own.node_id)
    expect(() =>
      loadFederationNodeState(
        writeState({localProof: true, ownOverrides: {status: 'pending', trust_level: 'unverified'}}).config,
        NOW,
      ),
    ).toThrow(/OWN_IDENTITY_UNBOUND/)
    expect(() => loadFederationNodeState(writeState({localProof: true, includeOwn: false}).config, NOW)).toThrow(
      /OWN_IDENTITY_UNBOUND/,
    )
  })
})

describe('unmounted inbox handler adapter', () => {
  function setup(options: {
    peerOverrides?: Partial<DirectoryRecord>
    peerLocalProof?: boolean
    peerExpiresAt?: Date
    peerProtocolVersions?: string[]
    tamperPeerManifest?: boolean
    omitPeerManifest?: boolean
    includeOwn?: boolean
    allowLocalProof?: boolean
    receiver?: FederationInboxReceiver
    now?: () => Date
  } = {}) {
    const master = makeKey('master-01')
    const ownKey = makeKey('node-identity-01')
    const own = buildManifest(mintNodeId(), ownKey)
    const peerKey = makeKey('peer-key')
    let peer = buildManifest(mintNodeId(), peerKey, {
      localProof: options.peerLocalProof ?? false,
      expiresAt: options.peerExpiresAt,
      protocolVersions: options.peerProtocolVersions,
    })
    // Record is built from the tampered manifest, so its digest and URL
    // agree and only the manifest signature itself fails.
    if (options.tamperPeerManifest) peer = {...peer, short_name: 'tampered-peer'}
    const includeOwn = options.includeOwn ?? true
    const identity = loadNodeIdentity({nodeDir: writeNodeDir(own, ownKey), allowLocalProof: false, now: NOW})
    const snapshot = parseDirectorySnapshot(
      snapshotOf(
        [...(includeOwn ? [own] : []), ...(options.omitPeerManifest ? [] : [peer])],
        master,
        [...(includeOwn ? [buildRecord(own)] : []), buildRecord(peer, options.peerOverrides)],
      ),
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
    // Nonce format is enforced before the store can durably record it.
    for (const nonce of ['short', 'a'.repeat(23), `${'a'.repeat(21)}!`]) {
      expect(await handler(frameFor(peer.node_id, nonce))).toMatchObject({status: 400, body: {reason: 'MALFORMED'}})
    }
    expect(calls).toEqual([])
  })

  it('refuses invalid UTF-8 and a BOM before the store, but accepts valid multi-byte UTF-8', async () => {
    const {handler, peer, calls} = setup()
    const frameWithPayloadBytes = (payloadBytes: Buffer) => {
      const nonce = generateTransportNonce()
      return {
        rawBody: Buffer.concat([
          Buffer.from(
            '{"protocol_version":"gf-fed-1.0","envelope":{"origin_node_id":' +
              JSON.stringify(peer.node_id) +
              '},"payload":{"note":"',
          ),
          payloadBytes,
          Buffer.from('"},"transport_nonce":' + JSON.stringify(nonce) + '}'),
        ]),
        contentType: 'application/json',
        transportNonceHeader: nonce,
      }
    }
    // Clean ASCII hints, invalid bytes inside a payload string: a lone
    // 0xFF, an overlong encoding, and a truncated sequence. Lossy
    // decoding would replace each with U+FFFD and let the frame through.
    for (const invalid of [Buffer.from([0xff]), Buffer.from([0xc0, 0xaf]), Buffer.from([0xe2, 0x82])]) {
      expect(await handler(frameWithPayloadBytes(invalid))).toMatchObject({
        status: 400,
        body: {reason: 'MALFORMED'},
      })
    }
    // A BOM-prefixed valid frame stays refused, as it was before strict decoding.
    const valid = frameFor(peer.node_id)
    expect(
      await handler({...valid, rawBody: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid.rawBody])}),
    ).toMatchObject({status: 400, body: {reason: 'MALFORMED'}})
    expect(calls).toEqual([])
    // Encoding is what is rejected, not non-ASCII content.
    expect(
      (await handler(frameWithPayloadBytes(Buffer.from('h\u00e9llo \u2014 \u2713 \u{1f600}', 'utf8')))).status,
    ).toBe(200)
    expect(calls).toEqual([{peerNodeId: peer.node_id, keyDirectory: peer.key_directory}])
  })

  it('refuses to construct a handler for a node its snapshot does not name', () => {
    expect(() => setup({includeOwn: false})).toThrow(/OWN_IDENTITY_UNBOUND/)
  })

  it('keeps genuinely terminal origins terminal under the delivery engine classification', async () => {
    const {handler, own, calls} = setup()
    expect(rejectionOf(await handler(frameFor(own.node_id)))).toMatchObject({
      status: 400,
      reason: 'NODE_MISMATCH',
      terminalReason: true,
      classification: 'terminal',
    })
    // UNKNOWN_PEER is not an envelope-terminal reason; the engine still
    // dead-letters it through the unknown-4xx rule.
    expect(rejectionOf(await handler(frameFor(mintNodeId())))).toMatchObject({
      status: 403,
      reason: 'UNKNOWN_PEER',
      terminalReason: false,
      classification: 'terminal',
    })
    expect(calls).toEqual([])
    const terminalPeers = [
      {
        overrides: {status: 'revoked', revoked_at: NOW.toISOString(), revocation_reason: 'secret-revocation-detail'},
        reason: 'PEER_REVOKED',
      },
      {overrides: {status: 'retired', retired_at: NOW.toISOString()}, reason: 'PEER_RETIRED'},
      {overrides: {status: 'pending', trust_level: 'unverified'}, reason: 'PEER_NOT_TRUSTED'},
    ] as const
    for (const {overrides, reason} of terminalPeers) {
      const peerSetup = setup({peerOverrides: {...overrides}})
      const response = await peerSetup.handler(frameFor(peerSetup.peer.node_id))
      expect(rejectionOf(response)).toMatchObject({status: 403, reason, classification: 'terminal'})
      expect(JSON.stringify(response)).not.toContain('secret-revocation-detail')
      expect(peerSetup.calls).toEqual([])
    }
    const unsupported = setup({peerProtocolVersions: ['gf-fed-0.9']})
    expect(rejectionOf(await unsupported.handler(frameFor(unsupported.peer.node_id)))).toMatchObject({
      status: 400,
      reason: 'UNSUPPORTED_VERSION',
      terminalReason: true,
      classification: 'terminal',
    })
  })

  it('keeps suspension and a stale snapshot retryable instead of dead-lettering good envelopes', async () => {
    const suspended = setup({
      peerOverrides: {status: 'suspended', suspended_at: NOW.toISOString(), suspension_reason: 'secret-suspension-detail'},
    })
    const suspendedResponse = await suspended.handler(frameFor(suspended.peer.node_id))
    expect(rejectionOf(suspendedResponse)).toMatchObject({
      status: 503,
      reason: 'PEER_SUSPENDED',
      terminalReason: false,
      classification: 'retryable',
    })
    expect(JSON.stringify(suspendedResponse)).not.toContain('secret-suspension-detail')
    const stale = setup({now: () => new Date(NOW.getTime() + 25 * HOUR)})
    expect(rejectionOf(await stale.handler(frameFor(stale.peer.node_id)))).toMatchObject({
      status: 503,
      reason: 'DIRECTORY_STALE',
      terminalReason: false,
      classification: 'retryable',
    })
    expect(stale.calls).toEqual([])
  })

  it('never reuses an envelope-terminal reason for this node snapshot failures', async () => {
    // Each internal code below is, or sits next to, a reason the engine
    // dead-letters on sight when it is about the envelope. About this
    // node snapshot it must travel as a distinct retryable reason.
    const expiredManifest = setup({
      peerExpiresAt: new Date(NOW.getTime() + 2 * HOUR),
      now: () => new Date(NOW.getTime() + 3 * HOUR),
    })
    const expired = rejectionOf(await expiredManifest.handler(frameFor(expiredManifest.peer.node_id)))
    expect(expired).toMatchObject({status: 503, reason: 'DIRECTORY_STALE', terminalReason: false, classification: 'retryable'})
    expect(expired.detail).toContain('(EXPIRED)')
    expect(expiredManifest.calls).toEqual([])

    const expiredRecord = setup({
      peerOverrides: {record_expires_at: new Date(NOW.getTime() + HOUR).toISOString()},
      now: () => new Date(NOW.getTime() + 2 * HOUR),
    })
    const record = rejectionOf(await expiredRecord.handler(frameFor(expiredRecord.peer.node_id)))
    expect(record).toMatchObject({status: 503, reason: 'DIRECTORY_STALE', terminalReason: false, classification: 'retryable'})
    expect(record.detail).toContain('(DIRECTORY_RECORD_EXPIRED)')

    const tampered = setup({tamperPeerManifest: true})
    const badSignature = rejectionOf(await tampered.handler(frameFor(tampered.peer.node_id)))
    expect(badSignature).toMatchObject({
      status: 503,
      reason: 'DIRECTORY_INCONSISTENT',
      terminalReason: false,
      classification: 'retryable',
    })
    expect(badSignature.detail).toContain('(BAD_SIGNATURE)')
    expect(tampered.calls).toEqual([])

    const superseded = setup({peerOverrides: {manifest_digest: `sha256:${'0'.repeat(64)}`}})
    const mismatch = rejectionOf(await superseded.handler(frameFor(superseded.peer.node_id)))
    expect(mismatch).toMatchObject({
      status: 503,
      reason: 'DIRECTORY_INCONSISTENT',
      terminalReason: false,
      classification: 'retryable',
    })
    expect(mismatch.detail).toContain('(MANIFEST_DIGEST_MISMATCH)')
  })

  it('treats a certified record with no snapshot manifest as unavailable, not unknown', async () => {
    const missing = setup({omitPeerManifest: true})
    const unavailable = rejectionOf(await missing.handler(frameFor(missing.peer.node_id)))
    expect(unavailable).toMatchObject({
      status: 503,
      reason: 'DIRECTORY_UNAVAILABLE',
      terminalReason: false,
      classification: 'retryable',
    })
    expect(unavailable.detail).toContain('(PEER_MANIFEST_MISSING)')
    expect(missing.calls).toEqual([])
    // Standing refusals are read from the signed record first, so a
    // missing manifest never softens a revoked peer into a retry.
    const revoked = setup({omitPeerManifest: true, peerOverrides: {status: 'revoked', revoked_at: NOW.toISOString()}})
    expect(rejectionOf(await revoked.handler(frameFor(revoked.peer.node_id)))).toMatchObject({
      status: 403,
      reason: 'PEER_REVOKED',
      classification: 'terminal',
    })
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
    expect(rejectionOf(await handler(frameFor(peer.node_id)))).toMatchObject({
      status: 503,
      reason: 'NODE_IDENTITY_EXPIRED',
      terminalReason: false,
      classification: 'retryable',
    })
  })

  it('refuses delivery when this node clock is invalid, before the store', async () => {
    // Every expiry comparison against an invalid Date is false, so without
    // an explicit gate an invalid clock would wave a frame past this node
    // manifest and directory-record expiry checks and into peer resolution.
    const {handler, peer, calls} = setup({now: () => new Date(Number.NaN)})
    expect(rejectionOf(await handler(frameFor(peer.node_id)))).toMatchObject({
      status: 503,
      reason: 'DIRECTORY_UNAVAILABLE',
      terminalReason: false,
      classification: 'retryable',
    })
    expect(calls).toEqual([])
  })
})
