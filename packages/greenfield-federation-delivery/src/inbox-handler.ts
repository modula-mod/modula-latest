import {FEDERATION_PROTOCOL_VERSION} from '@modula/greenfield-federation'
import type {GreenfieldKeyDirectory} from '@modula/greenfield-identity'
import type {FederationAck} from './ack.js'
import {loadDirectorySnapshot, type DirectorySnapshot} from './directory-snapshot.js'
import {
  FederationNodeConfigError,
  loadNodeIdentity,
  type FederationNodeConfig,
  type LoadedNodeIdentity,
} from './node-identity.js'
import {TRANSPORT_NONCE_PATTERN} from './nonce.js'
import {
  PeerResolutionError,
  manifestDigest,
  resolvePeer,
  type DirectoryRecord,
  type PeerResolutionReason,
} from './peer.js'

/**
 * Unmounted federation inbox handler adapter (GF node runtime seam,
 * 2026-12-14).
 *
 * The D05 inbox store is real, but its `receive()` takes the peer node id
 * and key directory as inputs — in the proof a test fixture supplied them. No code
 * turned an unauthenticated HTTP body into those inputs, which is exactly
 * the step where a naive route would trust the body's claimed origin.
 * This adapter is that step, framework-free:
 *
 * 1. Size first, against the cap this node's own verified manifest
 *    advertises, before any parsing (D05 receiver order).
 * 2. Content type, then a bounded parse used ONLY to read two hints: the
 *    claimed `envelope.origin_node_id` and the frame transport nonce. The
 *    claim is a lookup key, never evidence.
 * 3. The nonce header must be present and equal the frame nonce (D05-6
 *    carries it in both places; a mismatch is a malformed frame, not a
 *    choice between two nonces).
 * 4. The claimed origin is resolved through the Master-signed directory
 *    snapshot (resolvePeer): only a certified peer with a manifest the
 *    directory names gets a key directory, and it is the directory's key
 *    directory — never one the request supplied. Self-delivery, local-proof
 *    peers without the explicit operator allowance, and peers that do not
 *    speak this protocol version are refused here.
 * 5. Only then does the D05 store run its own pipeline (quota, durable
 *    nonce, payload binding, envelope verification, receipt, signed ack).
 *    Signature verification inside the store is what actually authenticates
 *    the peer; this adapter only decides whose keys to verify against.
 *
 * Wire mapping follows the sender's retry rules (retry.ts), where a
 * known reason wins over the HTTP status. A stale, unavailable or
 * inconsistent snapshot on THIS node therefore gets its own retryable
 * 503 reason (DIRECTORY_STALE / DIRECTORY_UNAVAILABLE /
 * DIRECTORY_INCONSISTENT) and never reuses an envelope-terminal reason
 * such as EXPIRED or BAD_SIGNATURE, which the delivery engine would
 * dead-letter before it ever looked at the 503. A revoked, retired,
 * untrusted or unknown origin is a terminal 403; a suspended peer is a
 * retryable 503 because suspension ends. Directory free text (suspension
 * and revocation reasons included) and database error text never reach
 * an unauthenticated caller: details are generic, with at most the
 * internal resolution code.
 *
 * This node's own identity is bound to the snapshot before any frame is
 * accepted (assertOwnIdentityInSnapshot): present exactly once,
 * certified, and naming the digest of the manifest loaded from disk.
 * Without that, a node absent from, suspended in or superseded in its
 * own directory could apply frames and sign acks no sender can verify.
 *
 * NOT MOUNTED, on purpose. Mounting needs the federation tables in a real
 * migration, account principals (the v1.0 envelope names no destination
 * node, so "is this principal ours?" cannot be asked yet), an edge body
 * limit and rate limit in front of the bounded parse, and a directory
 * client to replace the pinned snapshot. See docs/node/07-runtime-seam.md.
 */

/** The D05 inbox store, structurally — this package does not import the API. */
export type FederationInboxReceiver = {
  receive(input: {
    rawBody: Buffer
    peerNodeId: string
    keyDirectory: GreenfieldKeyDirectory
  }): Promise<
    | {outcome: 'acked'; status: 200; ack: FederationAck}
    | {outcome: 'rejected'; status: 400 | 413 | 429; reason: string; detail: string}
  >
}

export type FederationInboxResponse = {
  status: number
  /** Exactly the signed ack on 200; `{reason, detail}` otherwise (D05 wire binding). */
  body: FederationAck | {reason: string; detail: string}
}

export type FederationInboxHandler = (input: {
  rawBody: Buffer
  contentType?: string | undefined
  transportNonceHeader?: string | undefined
}) => Promise<FederationInboxResponse>

const NODE_ID_PATTERN = /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * Strict UTF-8 for the hint parse. Buffer.toString('utf8') is lossy: it
 * silently replaces invalid byte sequences with U+FFFD, so a frame with
 * clean ASCII hints but invalid UTF-8 elsewhere would pass the malformed
 * gate and hand the original undefined-encoding body to the receiver.
 * fatal: true makes invalid sequences throw into the same generic 400.
 * ignoreBOM: true preserves today's rejection of a BOM-prefixed body
 * (the default decoder would silently strip the BOM and accept it).
 */
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

function reject(status: number, reason: string, detail: string): FederationInboxResponse {
  return {status, body: {reason, detail}}
}

/**
 * Peer-resolution failures split by whose problem they are, exhaustively,
 * so a new PeerResolutionReason cannot slip onto the wire unconsidered.
 *
 * Standing refusals about the origin itself, as named by the signed
 * record (unknown, uncertified, revoked, retired), are terminal 403s.
 * Everything else is this node's snapshot being stale, incomplete or
 * internally inconsistent — including a certified record whose manifest
 * the snapshot does not carry, and a manifest whose own key is revoked
 * or superseded, which contradicts the certified record naming it.
 * Those get distinct retryable reasons; the internal resolution code is
 * appended to the generic detail for the operator, never the directory's
 * free text. One bad peer entry also never takes the whole snapshot down
 * at load: it refuses that peer, retryably, per request.
 */
type PeerFailureWire = {status: 403 | 503; reason: string; detail: string}

const DIRECTORY_STALE_WIRE: PeerFailureWire = {
  status: 503,
  reason: 'DIRECTORY_STALE',
  detail: 'This node directory snapshot is not current; retry',
}
const DIRECTORY_UNAVAILABLE_WIRE: PeerFailureWire = {
  status: 503,
  reason: 'DIRECTORY_UNAVAILABLE',
  detail: 'This node directory snapshot is incomplete; retry',
}
const DIRECTORY_INCONSISTENT_WIRE: PeerFailureWire = {
  status: 503,
  reason: 'DIRECTORY_INCONSISTENT',
  detail: 'This node directory snapshot is internally inconsistent; retry',
}

const PEER_FAILURE_WIRE: Record<PeerResolutionReason, PeerFailureWire> = {
  UNKNOWN_PEER: {status: 403, reason: 'UNKNOWN_PEER', detail: 'The directory does not name the claimed origin'},
  PEER_NOT_TRUSTED: {
    status: 403,
    reason: 'PEER_NOT_TRUSTED',
    detail: 'The directory does not certify the claimed origin for delivery',
  },
  PEER_REVOKED: {status: 403, reason: 'PEER_REVOKED', detail: 'The claimed origin is revoked in the directory'},
  PEER_RETIRED: {status: 403, reason: 'PEER_RETIRED', detail: 'The claimed origin is retired in the directory'},
  PEER_SUSPENDED: {
    status: 503,
    reason: 'PEER_SUSPENDED',
    detail: 'The claimed origin is suspended in this node directory; retry later',
  },
  EXPIRED: DIRECTORY_STALE_WIRE,
  DIRECTORY_RECORD_EXPIRED: DIRECTORY_STALE_WIRE,
  NOT_YET_VALID: DIRECTORY_STALE_WIRE,
  KEY_ROTATED_EXPIRED: DIRECTORY_STALE_WIRE,
  PEER_MANIFEST_MISSING: DIRECTORY_UNAVAILABLE_WIRE,
  UNKNOWN_MASTER_KEY: DIRECTORY_UNAVAILABLE_WIRE,
  MALFORMED: DIRECTORY_INCONSISTENT_WIRE,
  BAD_MASTER_SIGNATURE: DIRECTORY_INCONSISTENT_WIRE,
  DIGEST_MISMATCH: DIRECTORY_INCONSISTENT_WIRE,
  TTL_EXCEEDED: DIRECTORY_INCONSISTENT_WIRE,
  MANIFEST_DIGEST_MISMATCH: DIRECTORY_INCONSISTENT_WIRE,
  MANIFEST_MISMATCH: DIRECTORY_INCONSISTENT_WIRE,
  HOME_NODE_MISMATCH: DIRECTORY_INCONSISTENT_WIRE,
  NODE_MISMATCH: DIRECTORY_INCONSISTENT_WIRE,
  UNKNOWN_KEY: DIRECTORY_INCONSISTENT_WIRE,
  WRONG_KEY_PURPOSE: DIRECTORY_INCONSISTENT_WIRE,
  KEY_REVOKED: DIRECTORY_INCONSISTENT_WIRE,
  KEY_SUPERSEDED: DIRECTORY_INCONSISTENT_WIRE,
  BAD_SIGNATURE: DIRECTORY_INCONSISTENT_WIRE,
  BROKEN_CHAIN: DIRECTORY_INCONSISTENT_WIRE,
}

/**
 * Bind this node's loaded identity to the signed snapshot, or refuse.
 * The record must be present exactly once, certified in status and trust
 * level, name the digest of the manifest loaded from disk, and agree
 * with it on short name and API base URL; a snapshot copy of the own
 * manifest, when carried, must be that same manifest. Record expiry is
 * checked by the callers, because the handler must answer an aged
 * snapshot per request (retryable) rather than only at construction.
 *
 * Local-proof rule, stated plainly: `local_proof` waives none of this.
 * A real directory must never certify a local-proof manifest (D04), so a
 * certified local-proof record can only legitimately exist in a
 * disposable test trust domain — test roots pinned by the operator, a
 * test-signed directory, and the explicit local-proof allowance on the
 * participating test nodes. Code cannot tell test roots from production
 * roots; the pinned-roots file is the trust decision and the allowance
 * flag is the explicit opt-in, which is why both stay operator-named.
 */
export function assertOwnIdentityInSnapshot(
  identity: LoadedNodeIdentity,
  snapshot: DirectorySnapshot,
): DirectoryRecord {
  const refuse = (message: string): never => {
    throw new FederationNodeConfigError('OWN_IDENTITY_UNBOUND', message)
  }
  const records = snapshot.document.records.filter(record => record.node_id === identity.nodeId)
  if (records.length === 0) {
    refuse(`directory snapshot does not name this node ${identity.nodeId}; a node outside its own directory accepts no delivery`)
  }
  if (records.length > 1) {
    refuse(`directory snapshot carries ${records.length} records for this node ${identity.nodeId}; which one is true cannot be guessed`)
  }
  const record = records[0]!
  if (record.status !== 'certified' || record.trust_level !== 'certified') {
    refuse(
      `this node is ${record.status}/${record.trust_level} in its own directory; only a certified node accepts delivery or signs acks`,
    )
  }
  if (record.manifest_digest !== `sha256:${manifestDigest(identity.manifest)}`) {
    refuse('directory record for this node names a different manifest digest than the identity loaded from disk')
  }
  if (record.short_name !== identity.manifest.short_name || record.api_base_url !== identity.manifest.api_base_url) {
    refuse('directory record for this node disagrees with the loaded manifest on short name or API base URL')
  }
  const snapshotManifest = snapshot.manifests.get(identity.nodeId)
  if (snapshotManifest && `sha256:${manifestDigest(snapshotManifest)}` !== record.manifest_digest) {
    refuse('directory snapshot carries a different manifest for this node than the record names')
  }
  return record
}

export function createFederationInboxHandler(input: {
  identity: LoadedNodeIdentity
  snapshot: DirectorySnapshot
  receiver: FederationInboxReceiver
  allowLocalProof: boolean
  now?: () => Date
}): FederationInboxHandler {
  const now = input.now ?? (() => new Date())
  // Fail at construction, not on the first frame, if this node is not the
  // certified node its own snapshot names.
  const ownRecord = assertOwnIdentityInSnapshot(input.identity, input.snapshot)
  return async ({rawBody, contentType, transportNonceHeader}) => {
    const observedAt = now()
    // Fail closed on an invalid clock before any expiry comparison: every
    // comparison against an invalid Date is false, so without this gate a
    // broken clock would wave a frame past this node manifest and
    // directory-record expiry checks and into peer resolution, whose own
    // currency checks would be equally blind. This node problem, not the
    // envelope, so a known retryable 503 reason, never a terminal one.
    if (!Number.isFinite(observedAt.getTime())) {
      return reject(
        503,
        'DIRECTORY_UNAVAILABLE',
        'This node cannot judge directory currency right now; retry',
      )
    }
    if (new Date(input.identity.manifest.expires_at).getTime() <= observedAt.getTime()) {
      return reject(
        503,
        'NODE_IDENTITY_EXPIRED',
        'This node manifest has expired and renewal is not built yet; refusing delivery until the operator re-issues it',
      )
    }
    if (new Date(ownRecord.record_expires_at).getTime() <= observedAt.getTime()) {
      return reject(503, 'DIRECTORY_STALE', 'This node directory record has expired; retry')
    }
    // 1. Size, before parsing anything.
    if (rawBody.length > input.identity.maxEnvelopeBytes) {
      return reject(
        413,
        'OVERSIZED',
        `Frame is ${rawBody.length} bytes; this node advertises a maximum of ${input.identity.maxEnvelopeBytes}`,
      )
    }
    // 2. Content type and the bounded hint parse.
    const mediaType = (contentType ?? '').split(';')[0]!.trim().toLowerCase()
    if (mediaType !== 'application/json') {
      return reject(400, 'MALFORMED', 'Delivery frames are application/json')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(STRICT_UTF8_DECODER.decode(rawBody)) as unknown
    } catch {
      return reject(400, 'MALFORMED', 'Frame body is not valid JSON')
    }
    const frame = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as {
      transport_nonce?: unknown
      envelope?: {origin_node_id?: unknown}
    }
    const claimedOrigin = frame.envelope?.origin_node_id
    if (typeof claimedOrigin !== 'string' || !NODE_ID_PATTERN.test(claimedOrigin)) {
      return reject(400, 'MALFORMED', 'Frame envelope must claim a gf-node:<uuidv7> origin_node_id')
    }
    // 3. One nonce, in the frame's exact format, carried in both places,
    // or no frame. The format is checked here so an arbitrary string
    // never reaches the store's durable nonce table.
    if (typeof frame.transport_nonce !== 'string' || !TRANSPORT_NONCE_PATTERN.test(frame.transport_nonce)) {
      return reject(400, 'MALFORMED', 'Frame transport_nonce must be a 22-character base64url nonce')
    }
    if (transportNonceHeader === undefined || transportNonceHeader !== frame.transport_nonce) {
      return reject(400, 'MALFORMED', 'Transport nonce header must be present and equal the frame transport_nonce')
    }
    if (claimedOrigin === input.identity.nodeId) {
      return reject(400, 'NODE_MISMATCH', 'A node does not accept federation delivery from itself')
    }
    // 4. The directory decides whose keys these are.
    let peer
    try {
      peer = resolvePeer(claimedOrigin, input.snapshot.document, input.snapshot.manifests, input.snapshot.trustRoots, {
        previousManifests: input.snapshot.previousManifests,
        now: observedAt,
      })
    } catch (error) {
      if (error instanceof PeerResolutionError) {
        const wire = PEER_FAILURE_WIRE[error.reason]
        const detail = wire.reason === error.reason ? wire.detail : `${wire.detail} (${error.reason})`
        return reject(wire.status, wire.reason, detail)
      }
      return reject(503, 'DIRECTORY_UNAVAILABLE', 'Peer resolution failed on this node; retry')
    }
    if (peer.localProof && !input.allowLocalProof) {
      return reject(
        403,
        'PEER_NOT_TRUSTED',
        `Node ${peer.nodeId} carries a local_proof manifest and this node does not accept local-proof peers`,
      )
    }
    if (!peer.capabilities.protocol_versions.includes(FEDERATION_PROTOCOL_VERSION)) {
      return reject(400, 'UNSUPPORTED_VERSION', `Node ${peer.nodeId} does not advertise ${FEDERATION_PROTOCOL_VERSION}`)
    }
    // 5. The D05 store authenticates and applies, or refuses with no state change.
    let result
    try {
      result = await input.receiver.receive({
        rawBody,
        peerNodeId: peer.nodeId,
        keyDirectory: peer.keyDirectory,
      })
    } catch {
      return reject(500, 'INTERNAL', 'Inbox store failed on this node; retry')
    }
    return result.outcome === 'acked'
      ? {status: 200, body: result.ack}
      : reject(result.status, result.reason, result.detail)
  }
}

export type FederationNodeState = {
  identity: LoadedNodeIdentity
  snapshot: DirectorySnapshot
  allowLocalProof: boolean
}

/**
 * Load everything an enabled node needs, or nothing at all. Disabled config
 * returns null without reading a single file, so the default process never
 * touches key material it was not asked to hold. Enabled config loads the
 * identity and the snapshot as one coherent state: this node must be
 * present, certified and digest-matched in the snapshot, with a record
 * still current at load, or the whole load refuses.
 */
export function loadFederationNodeState(
  config: FederationNodeConfig,
  now: Date = new Date(),
): FederationNodeState | null {
  if (!config.enabled) return null
  const identity = loadNodeIdentity({
    nodeDir: config.nodeDir,
    allowLocalProof: config.allowLocalProof,
    now,
  })
  const snapshot = loadDirectorySnapshot({
    snapshotPath: config.directorySnapshotPath,
    trustRootsPath: config.trustRootsPath,
    now,
  })
  const ownRecord = assertOwnIdentityInSnapshot(identity, snapshot)
  if (new Date(ownRecord.record_expires_at).getTime() <= now.getTime()) {
    throw new FederationNodeConfigError(
      'OWN_IDENTITY_UNBOUND',
      `directory record for this node expired at ${ownRecord.record_expires_at}; refresh the snapshot before enabling federation`,
    )
  }
  return {identity, snapshot, allowLocalProof: config.allowLocalProof}
}
