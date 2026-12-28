import {createHash, generateKeyPairSync} from 'node:crypto'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, describe, expect, it} from 'vitest'
import {
  loadNodeIdentity,
  payloadDigest,
  payloadSignableBytes,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {verifyEnvelope} from '@modula/greenfield-federation'
import {
  canonicalSignableBytes,
  ed25519Sign,
  ed25519Verify,
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * Envelope-signing closure in the node identity loader (2026-12-22).
 *
 * The two-Child proof (docs/node/08-two-child-isolation.md) used to read
 * each node's own 0600 private key from disk to sign its outbox, because
 * the seam loader exposed an ack signer but no envelope signer. The
 * loader now exposes `envelopeSigner` (and `payloadBindingSigner`, the
 * other signature an outbox sender needs) built on the already-loaded
 * private key, so the key itself never leaves the loader module. Pure
 * tests on disposable temp directories — no database, no socket.
 */

const NOW = new Date('2026-12-22T12:00:00.000Z')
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

/** Write an ops/node-shaped identity directory in a disposable temp dir. */
function writeNodeDir(manifest: NodeManifest, key: TestKey): string {
  const dir = mkdtempSync(join(tmpdir(), 'gf-node-envelope-signer-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'keys'), {mode: 0o700})
  writeFileSync(
    join(dir, 'node.json'),
    JSON.stringify({node_id: manifest.node_id, short_name: manifest.short_name, tier: 'full-child'}),
    {mode: 0o600},
  )
  writeFileSync(join(dir, 'node-manifest.json'), JSON.stringify(manifest), {mode: 0o600})
  const keyPath = join(dir, 'keys', 'node-identity.pem')
  writeFileSync(keyPath, key.pair.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
  chmodSync(keyPath, 0o600)
  return dir
}

/** Capture a thrown error so its fail-closed reason code can be asserted. */
function thrown(fn: () => unknown): Error & {reason?: string} {
  try {
    fn()
  } catch (error) {
    return error as Error & {reason?: string}
  }
  throw new Error('expected the call to throw, but it returned')
}

type LoadedIdentity = ReturnType<typeof loadNodeIdentity>

function loadIdentity() {
  const key = makeKey('node-identity-01')
  const manifest = buildManifest(mintNodeId(), key)
  const identity = loadNodeIdentity({nodeDir: writeNodeDir(manifest, key), allowLocalProof: false, now: NOW})
  return {key, manifest, identity}
}

describe('node identity envelope signer closure', () => {
  it('signs a verifiable envelope bound to this node, without exposing the key', () => {
    const {manifest, identity} = loadIdentity()
    expect(identity).not.toHaveProperty('privateKey')
    expect(typeof identity.envelopeSigner).toBe('function')
    const envelope = identity.envelopeSigner({
      eventId: uuidv7(),
      principalId: mintPrincipalId(),
      aggregateId: uuidv7(),
      sequence: 1,
      privacyClassification: 'public',
      now: NOW,
    })
    // The closure binds the origin to the verified manifest: a caller
    // cannot sign as any other node through it.
    expect(envelope.origin_node_id).toBe(manifest.node_id)
    expect(envelope.protocol_version).toBe('gf-fed-1.0')
    // Default expiry is the envelope TTL (24h) past the supplied clock.
    expect(envelope.expiry).toBe(new Date(NOW.getTime() + 24 * HOUR).toISOString())
    const verification = verifyEnvelope(envelope, manifest.key_directory, NOW)
    expect(verification.valid).toBe(true)
    if (verification.valid) expect(verification.keyId).toBe(manifest.key_id)
  })

  it('signs a payload binding that verifies under the manifest key', () => {
    const {key, identity} = loadIdentity()
    const eventId = uuidv7()
    const payload = {type: 'notification.follow', actor_principal_id: mintPrincipalId()}
    const binding = identity.payloadBindingSigner({eventId, payload})
    expect(binding.payloadDigest).toBe(payloadDigest(payload))
    expect(
      ed25519Verify(
        key.descriptor.publicKeyDerBase64,
        payloadSignableBytes({event_id: eventId, payload_digest: binding.payloadDigest}),
        binding.payloadSignature,
      ),
    ).toBe(true)
  })

  it('refuses through buildEnvelope when the key stops being an ACTIVE NODE_IDENTITY key', () => {
    // The loader itself refuses a manifest whose advertised key is not
    // ACTIVE NODE_IDENTITY (KEY_MISMATCH at load), so a loaded identity
    // always starts signable. These mutations simulate the descriptor
    // changing after load (e.g. a rotation landing mid-process): the
    // closures must re-check policy through buildEnvelope /
    // signPayloadBinding on every call, never sign on a stale descriptor.
    const signEnvelope = (identity: LoadedIdentity) => () =>
      identity.envelopeSigner({
        eventId: uuidv7(),
        principalId: mintPrincipalId(),
        aggregateId: uuidv7(),
        sequence: 1,
        privacyClassification: 'public',
        now: NOW,
      })

    const rotated = loadIdentity()
    rotated.identity.keyDescriptor.state = 'ROTATED'
    const rotatedError = thrown(signEnvelope(rotated.identity))
    expect(rotatedError.name).toBe('FederationEnvelopeError')
    expect(rotatedError.reason).toBe('WRONG_KEY_PURPOSE')
    expect(thrown(() => rotated.identity.payloadBindingSigner({eventId: uuidv7(), payload: {}})).message).toMatch(
      /WRONG_KEY_PURPOSE/,
    )

    const wrongPurpose = loadIdentity()
    wrongPurpose.identity.keyDescriptor.purpose = 'IDENTITY_DELEGATION'
    const purposeError = thrown(signEnvelope(wrongPurpose.identity))
    expect(purposeError.name).toBe('FederationEnvelopeError')
    expect(purposeError.reason).toBe('WRONG_KEY_PURPOSE')
    expect(thrown(() => wrongPurpose.identity.payloadBindingSigner({eventId: uuidv7(), payload: {}})).message).toMatch(
      /WRONG_KEY_PURPOSE/,
    )
  })

  it('still refuses malformed envelope input through buildEnvelope', () => {
    const {identity} = loadIdentity()
    const badEvent = thrown(() =>
      identity.envelopeSigner({
        eventId: 'not-a-uuidv7',
        principalId: mintPrincipalId(),
        aggregateId: uuidv7(),
        sequence: 1,
        privacyClassification: 'public',
        now: NOW,
      }),
    )
    expect(badEvent.name).toBe('FederationEnvelopeError')
    expect(badEvent.reason).toBe('MALFORMED')
    const badSequence = thrown(() =>
      identity.envelopeSigner({
        eventId: uuidv7(),
        principalId: mintPrincipalId(),
        aggregateId: uuidv7(),
        sequence: 0,
        privacyClassification: 'public',
        now: NOW,
      }),
    )
    expect(badSequence.reason).toBe('MALFORMED')
  })
})
