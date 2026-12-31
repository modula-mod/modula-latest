import {createPrivateKey, createPublicKey} from 'node:crypto'
import {closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync} from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {
  FEDERATION_PROTOCOL_VERSION,
  buildEnvelope,
  type FederationEnvelope,
  type FederationPrivacyClassification,
} from '@modula/greenfield-federation'
import {
  keyMaySignFederationEnvelope,
  publicKeyDerBase64,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {buildAck, type FederationAck} from './ack.js'
import {payloadDigest, signPayloadBinding} from './frame.js'
import {verifyManifest, type NodeManifest} from './peer.js'

/**
 * Strict node identity + federation config loading (GF node runtime seam,
 * 2026-12-14).
 *
 * This is the first code that can load the node identity the D04 bootstrap
 * CLI / ops/node package write to disk (`node.json`, `node-manifest.json`,
 * `keys/node-identity.pem`) and prove it is one coherent identity:
 * the manifest verifies under the D04 chain (peer.ts), node.json names the
 * same node, and the private key on disk is exactly the ACTIVE
 * NODE_IDENTITY key the manifest advertises. Before this, the API had no
 * federation config at all and the D05 proof supplied its peer and key from a fixture.
 *
 * Fail-closed rules, all deliberate:
 * - Federation is OFF unless MODULA_FEDERATION_ENABLED is exactly `true`.
 *   Ambiguous values (`1`, `yes`, `TRUE`) and leftover federation paths
 *   next to a disabled flag are errors, not guesses.
 * - A `local_proof` manifest is refused unless the operator explicitly
 *   allows it. Local-proof nodes are certification-ineligible (D04); a
 *   production process must never drift into that mode by pointing at a
 *   test directory.
 * - An expired manifest refuses. Manifests live at most 7 days (D04) and
 *   renewal is NOT built yet, so enabling federation today means the
 *   loader will correctly refuse once the manifest lapses — that is a
 *   named blocker in docs/node/07-runtime-seam.md, not something to paper
 *   over by ignoring expiry.
 * - The private key file must not be group/world readable, must not be a
 *   symbolic link, and must sit in a key directory that is itself neither
 *   a symbolic link nor group/world accessible (the bootstrap writes it
 *   0700): a loose or redirected key directory lets another local actor
 *   swap or read the key around the file checks. Key material never
 *   leaves this module: callers get `ackSigner`, `envelopeSigner`
 *   and `payloadBindingSigner` closures, never the KeyObject, and no
 *   error message contains file contents.
 *
 * Nothing here mounts a route, opens a socket, or touches a database.
 */

export type FederationNodeConfig =
  | {enabled: false}
  | {
      enabled: true
      nodeDir: string
      directorySnapshotPath: string
      trustRootsPath: string
      allowLocalProof: boolean
    }

export type FederationConfigReason =
  | 'MALFORMED_CONFIG'
  | 'MISSING_CONFIG'
  | 'AMBIGUOUS_CONFIG'
  | 'IDENTITY_UNREADABLE'
  | 'IDENTITY_MISMATCH'
  | 'MANIFEST_INVALID'
  | 'DIRECTORY_INVALID'
  | 'LOCAL_PROOF_REFUSED'
  | 'KEY_FILE_UNSAFE'
  | 'KEY_MISMATCH'
  | 'UNSUPPORTED_VERSION'
  | 'OWN_IDENTITY_UNBOUND'

export class FederationNodeConfigError extends Error {
  constructor(
    readonly reason: FederationConfigReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'FederationNodeConfigError'
  }
}

const ENABLED = 'MODULA_FEDERATION_ENABLED'
const NODE_DIR = 'MODULA_FEDERATION_NODE_DIR'
const SNAPSHOT = 'MODULA_FEDERATION_DIRECTORY_SNAPSHOT'
const TRUST_ROOTS = 'MODULA_FEDERATION_TRUST_ROOTS'
const ALLOW_LOCAL_PROOF = 'MODULA_FEDERATION_ALLOW_LOCAL_PROOF'
const ALL_VARS = [ENABLED, NODE_DIR, SNAPSHOT, TRUST_ROOTS, ALLOW_LOCAL_PROOF] as const

/** Manifests and node.json are small documents; anything bigger is not one. */
export const NODE_IDENTITY_FILE_MAX_BYTES = 256 * 1024

/** An Ed25519 private key PEM is a few hundred bytes; bound the read anyway. */
export const NODE_IDENTITY_KEY_FILE_MAX_BYTES = 16 * 1024

/**
 * Hard local ceiling on the frame cap an own manifest may advertise. The
 * protocol default is 1 MiB (FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES); this
 * is not a protocol change, it stops one operator manifest turning the
 * adapter's pre-parse bound into an unbounded buffer. A manifest above
 * it is refused rather than silently clamped, so this node never
 * advertises a cap it will not honour. A mounted route still needs its
 * own independent edge limit.
 */
export const FEDERATION_NODE_MAX_ENVELOPE_BYTES = 16 * 1024 * 1024

function parseStrictBoolean(env: Record<string, string | undefined>, name: string): boolean | null {
  const value = env[name]
  if (value === undefined) return null
  if (value === 'true') return true
  if (value === 'false') return false
  throw new FederationNodeConfigError(
    'MALFORMED_CONFIG',
    `${name} must be exactly "true" or "false" when set`,
  )
}

/**
 * Parse federation config from an environment record. Off by default;
 * enabling requires every path, absolute, so a process working-directory
 * change can never silently point a node at a different identity.
 */
export function parseFederationNodeConfig(
  env: Record<string, string | undefined>,
): FederationNodeConfig {
  const enabled = parseStrictBoolean(env, ENABLED) ?? false
  const allowLocalProof = parseStrictBoolean(env, ALLOW_LOCAL_PROOF)
  if (!enabled) {
    const leftovers = ALL_VARS.filter(name => name !== ENABLED && env[name] !== undefined)
    if (leftovers.length > 0) {
      throw new FederationNodeConfigError(
        'AMBIGUOUS_CONFIG',
        `${leftovers.join(', ')} set while ${ENABLED} is not "true"; refusing to guess whether federation was meant to be on`,
      )
    }
    return {enabled: false}
  }
  const paths = new Map<string, string>()
  for (const name of [NODE_DIR, SNAPSHOT, TRUST_ROOTS]) {
    const value = env[name]
    if (value === undefined || value.length === 0) {
      throw new FederationNodeConfigError('MISSING_CONFIG', `${name} is required when federation is enabled`)
    }
    if (!isAbsolute(value)) {
      throw new FederationNodeConfigError('MALFORMED_CONFIG', `${name} must be an absolute path`)
    }
    paths.set(name, value)
  }
  return {
    enabled: true,
    nodeDir: paths.get(NODE_DIR)!,
    directorySnapshotPath: paths.get(SNAPSHOT)!,
    trustRootsPath: paths.get(TRUST_ROOTS)!,
    allowLocalProof: allowLocalProof ?? false,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read a bounded JSON file. Contents never appear in an error message. */
export function readBoundedJsonFile(path: string, what: string, maxBytes: number): unknown {
  // A NaN cap compares false against every size and an infinite one bounds
  // nothing, so refuse anything but a positive safe integer before opening.
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('readBoundedJsonFile maxBytes must be a positive safe integer')
  }
  let raw: Buffer
  let fd: number | undefined
  try {
    // O_NONBLOCK so a FIFO at this path is refused by the fstat below
    // instead of blocking the open until a writer appears.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile()) {
      throw new FederationNodeConfigError('IDENTITY_UNREADABLE', `${what} at ${path} is not a regular file`)
    }
    if (stat.size > maxBytes) {
      throw new FederationNodeConfigError(
        'IDENTITY_UNREADABLE',
        `${what} at ${path} is ${stat.size} bytes; the maximum is ${maxBytes}`,
      )
    }
    // Read at most one byte past the cap from the opened descriptor: a file
    // that grows (or is swapped) after the stat cannot turn this into an
    // unbounded read, and the extra byte proves it is over the cap.
    const chunks: Buffer[] = []
    let total = 0
    while (total <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total))
      const bytes = readSync(fd, chunk, 0, chunk.length, null)
      if (bytes === 0) break
      chunks.push(chunk.subarray(0, bytes))
      total += bytes
    }
    if (total > maxBytes) {
      throw new FederationNodeConfigError(
        'IDENTITY_UNREADABLE',
        `${what} at ${path} is over ${maxBytes} bytes; the maximum is ${maxBytes}`,
      )
    }
    raw = Buffer.concat(chunks)
  } catch (error) {
    if (error instanceof FederationNodeConfigError) throw error
    throw new FederationNodeConfigError('IDENTITY_UNREADABLE', `${what} at ${path} cannot be read`)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  try {
    return JSON.parse(raw.toString('utf8')) as unknown
  } catch {
    throw new FederationNodeConfigError('IDENTITY_UNREADABLE', `${what} at ${path} is not valid JSON`)
  }
}

export type LoadedNodeIdentity = {
  nodeId: string
  shortName: string
  manifest: NodeManifest
  localProof: boolean
  /** The frame cap this node advertises in its own verified manifest. */
  maxEnvelopeBytes: number
  keyDescriptor: GreenfieldKeyDescriptor
  /** Signs delivery acks (D05-5). The private key itself never leaves this module. */
  ackSigner: (input: {eventId: string; transportNonce: string; receivedAt: Date}) => FederationAck
  /**
   * Signs federation envelopes (D03) with this node's own identity key.
   * The origin is bound to this node's verified manifest, so the closure
   * can only ever sign as this node; key policy is re-checked by
   * `buildEnvelope` on every call, so a descriptor that stops being an
   * ACTIVE NODE_IDENTITY key after load refuses instead of signing.
   * The private key itself never leaves this module.
   */
  envelopeSigner: (input: {
    eventId: string
    principalId: string
    aggregateId: string
    sequence: number
    privacyClassification: FederationPrivacyClassification
    /** ISO 8601 expiry. Defaults to now + the envelope TTL inside `buildEnvelope`. */
    expiry?: string
    /** Clock for the default expiry, passed through to `buildEnvelope`. */
    now?: Date
  }) => FederationEnvelope
  /**
   * Signs the payload binding (D05 frame) for an envelope this node
   * sends: the digest of the payload and the Ed25519 signature over
   * {event_id, payload_digest}, exactly as `bindPayload` records them.
   * Without this closure a sender would still need the raw key to bind
   * a payload to its envelope, which is the gap the two-Child proof
   * named. The private key itself never leaves this module.
   */
  payloadBindingSigner: (input: {
    eventId: string
    payload: unknown
  }) => {payloadDigest: string; payloadSignature: string}
}

/**
 * Load and prove one node identity directory. `node-manifest.previous.json`
 * is honoured when present so a future renewal that sets
 * `previous_manifest_hash` can be chain-checked (D04 step 9) instead of
 * being refused for want of the previous manifest.
 */
export function loadNodeIdentity(input: {
  nodeDir: string
  allowLocalProof: boolean
  now?: Date
}): LoadedNodeIdentity {
  const now = input.now ?? new Date()
  const nodeJson = readBoundedJsonFile(
    join(input.nodeDir, 'node.json'),
    'node identity file',
    NODE_IDENTITY_FILE_MAX_BYTES,
  )
  if (!isPlainRecord(nodeJson) || typeof nodeJson.node_id !== 'string' || nodeJson.node_id.length === 0) {
    throw new FederationNodeConfigError('IDENTITY_MISMATCH', 'node.json must be an object naming a node_id')
  }
  const manifestValue = readBoundedJsonFile(
    join(input.nodeDir, 'node-manifest.json'),
    'node manifest',
    NODE_IDENTITY_FILE_MAX_BYTES,
  )
  const previousPath = join(input.nodeDir, 'node-manifest.previous.json')
  const previousValue = existsSync(previousPath)
    ? readBoundedJsonFile(previousPath, 'previous node manifest', NODE_IDENTITY_FILE_MAX_BYTES)
    : null
  if (previousValue !== null && !isPlainRecord(previousValue)) {
    throw new FederationNodeConfigError('MANIFEST_INVALID', 'previous node manifest must be an object')
  }
  const previousManifest = previousValue as NodeManifest | null
  const verification = verifyManifest(manifestValue, {previousManifest, now})
  if (!verification.valid) {
    throw new FederationNodeConfigError(
      'MANIFEST_INVALID',
      `node manifest does not verify (${verification.reason}): ${verification.detail}`,
    )
  }
  const manifest = verification.manifest
  if (manifest.previous_manifest_hash === null && previousManifest !== null) {
    throw new FederationNodeConfigError(
      'MANIFEST_INVALID',
      'node manifest is a first manifest (previous_manifest_hash is null) but a previous node manifest file is present; refusing an incoherent node directory',
    )
  }
  if (verification.localProof && !input.allowLocalProof) {
    throw new FederationNodeConfigError(
      'LOCAL_PROOF_REFUSED',
      `node ${manifest.node_id} carries a local_proof manifest (certification-ineligible); set ${ALLOW_LOCAL_PROOF}=true only for an explicit test node`,
    )
  }
  if (nodeJson.node_id !== manifest.node_id) {
    throw new FederationNodeConfigError(
      'IDENTITY_MISMATCH',
      `node.json names ${nodeJson.node_id} but the verified manifest is for ${manifest.node_id}`,
    )
  }
  if (nodeJson.short_name !== undefined && nodeJson.short_name !== manifest.short_name) {
    throw new FederationNodeConfigError(
      'IDENTITY_MISMATCH',
      'node.json short_name does not match the verified manifest',
    )
  }
  if (!manifest.capabilities.protocol_versions.includes(FEDERATION_PROTOCOL_VERSION)) {
    throw new FederationNodeConfigError(
      'UNSUPPORTED_VERSION',
      `node manifest does not advertise ${FEDERATION_PROTOCOL_VERSION}`,
    )
  }
  if (manifest.capabilities.max_envelope_bytes > FEDERATION_NODE_MAX_ENVELOPE_BYTES) {
    throw new FederationNodeConfigError(
      'MANIFEST_INVALID',
      `node manifest advertises max_envelope_bytes ${manifest.capabilities.max_envelope_bytes}; the local maximum is ${FEDERATION_NODE_MAX_ENVELOPE_BYTES}`,
    )
  }
  const keyDescriptor = manifest.key_directory.keys.find(key => key.keyId === manifest.key_id)
  if (!keyDescriptor || !keyMaySignFederationEnvelope(keyDescriptor)) {
    throw new FederationNodeConfigError(
      'KEY_MISMATCH',
      `manifest key ${manifest.key_id} is not an ACTIVE NODE_IDENTITY key; this node cannot sign acks`,
    )
  }
  const keyDir = join(input.nodeDir, 'keys')
  const keyPath = join(keyDir, 'node-identity.pem')
  let keyBytes: Buffer
  try {
    // lstat, never stat: every check below must describe the directory
    // entries themselves, not whatever a symbolic link points at. A
    // symlinked key file is refused outright: the loader reads the key
    // the operator placed in this node directory, never a redirect to
    // key material somewhere else.
    const keyStat = lstatSync(keyPath)
    if (keyStat.isSymbolicLink()) {
      throw new FederationNodeConfigError(
        'KEY_FILE_UNSAFE',
        `node identity key at ${keyPath} is a symbolic link; refusing to follow it`,
      )
    }
    if (!keyStat.isFile()) {
      throw new FederationNodeConfigError('KEY_FILE_UNSAFE', `node identity key at ${keyPath} is not a regular file`)
    }
    if (keyStat.size > NODE_IDENTITY_KEY_FILE_MAX_BYTES) {
      throw new FederationNodeConfigError(
        'KEY_FILE_UNSAFE',
        `node identity key at ${keyPath} is ${keyStat.size} bytes; the maximum is ${NODE_IDENTITY_KEY_FILE_MAX_BYTES}`,
      )
    }
    if (process.platform !== 'win32' && (keyStat.mode & 0o077) !== 0) {
      throw new FederationNodeConfigError(
        'KEY_FILE_UNSAFE',
        `node identity key at ${keyPath} is group/world accessible; it must be 0600 or stricter`,
      )
    }
    // The directory holding the key gets the same scrutiny: a symlinked
    // or group/world-accessible key directory lets another local actor
    // swap or read the key file around the checks above. The bootstrap
    // (ops/node/init-node.mjs) writes it 0700; anything looser is refused.
    const keyDirStat = lstatSync(keyDir)
    if (keyDirStat.isSymbolicLink()) {
      throw new FederationNodeConfigError(
        'KEY_FILE_UNSAFE',
        `node identity key directory at ${keyDir} is a symbolic link; refusing to follow it`,
      )
    }
    if (!keyDirStat.isDirectory()) {
      throw new FederationNodeConfigError(
        'KEY_FILE_UNSAFE',
        `node identity key directory at ${keyDir} is not a directory`,
      )
    }
    if (process.platform !== 'win32' && (keyDirStat.mode & 0o077) !== 0) {
      throw new FederationNodeConfigError(
        'KEY_FILE_UNSAFE',
        `node identity key directory at ${keyDir} is group/world accessible; it must be 0700 or stricter`,
      )
    }
    keyBytes = readFileSync(keyPath)
  } catch (error) {
    if (error instanceof FederationNodeConfigError) throw error
    throw new FederationNodeConfigError('IDENTITY_UNREADABLE', `node identity key at ${keyPath} cannot be read`)
  }
  let privateKey
  try {
    privateKey = createPrivateKey(keyBytes)
  } catch {
    throw new FederationNodeConfigError('KEY_MISMATCH', 'node identity key file is not a parseable private key')
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new FederationNodeConfigError('KEY_MISMATCH', 'node identity key is not Ed25519')
  }
  if (publicKeyDerBase64(createPublicKey(privateKey)) !== keyDescriptor.publicKeyDerBase64) {
    throw new FederationNodeConfigError(
      'KEY_MISMATCH',
      'node identity private key does not match the public key the verified manifest advertises',
    )
  }
  return {
    nodeId: manifest.node_id,
    shortName: manifest.short_name,
    manifest,
    localProof: verification.localProof,
    maxEnvelopeBytes: manifest.capabilities.max_envelope_bytes,
    keyDescriptor,
    ackSigner: ({eventId, transportNonce, receivedAt}) =>
      buildAck(
        {eventId, receiverNodeId: manifest.node_id, transportNonce, receivedAt: receivedAt.toISOString()},
        privateKey,
        keyDescriptor,
      ),
    envelopeSigner: ({eventId, principalId, aggregateId, sequence, privacyClassification, expiry, now}) =>
      buildEnvelope(
        {
          eventId,
          originNodeId: manifest.node_id,
          principalId,
          aggregateId,
          sequence,
          privacyClassification,
          expiry,
          now,
        },
        privateKey,
        keyDescriptor,
      ),
    payloadBindingSigner: ({eventId, payload}) => {
      const digest = payloadDigest(payload)
      return {
        payloadDigest: digest,
        payloadSignature: signPayloadBinding(eventId, digest, privateKey, keyDescriptor),
      }
    },
  }
}
