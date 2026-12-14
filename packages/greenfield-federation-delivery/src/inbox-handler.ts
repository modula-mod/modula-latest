import {FEDERATION_PROTOCOL_VERSION} from '@modula/greenfield-federation'
import type {GreenfieldKeyDirectory} from '@modula/greenfield-identity'
import type {FederationAck} from './ack.js'
import {loadDirectorySnapshot, type DirectorySnapshot} from './directory-snapshot.js'
import {
  loadNodeIdentity,
  type FederationNodeConfig,
  type LoadedNodeIdentity,
} from './node-identity.js'
import {PeerResolutionError, resolvePeer, type PeerResolutionReason} from './peer.js'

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
 * Status mapping follows the sender's retry rules (retry.ts): a stale or
 * inconsistent snapshot on THIS node is a retryable 503, never a 4xx that
 * would dead-letter a good envelope; a revoked, retired, untrusted or
 * unknown origin is a terminal 403; a suspended peer is 503 because
 * suspension ends. Receiver failures return a bare 500 — database error
 * text never reaches a peer.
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

function reject(status: number, reason: string, detail: string): FederationInboxResponse {
  return {status, body: {reason, detail}}
}

/**
 * Peer-resolution failures split by whose problem they are. Snapshot-side
 * failures (stale document, expired record, manifest the snapshot carries
 * inconsistently) are this node's to fix, so the sender must retry, not
 * dead-letter. Standing refusals about the origin itself are terminal.
 */
const TERMINAL_PEER_REASONS = new Set<PeerResolutionReason>([
  'UNKNOWN_PEER',
  'PEER_NOT_TRUSTED',
  'PEER_REVOKED',
  'PEER_RETIRED',
])

export function createFederationInboxHandler(input: {
  identity: LoadedNodeIdentity
  snapshot: DirectorySnapshot
  receiver: FederationInboxReceiver
  allowLocalProof: boolean
  now?: () => Date
}): FederationInboxHandler {
  const now = input.now ?? (() => new Date())
  return async ({rawBody, contentType, transportNonceHeader}) => {
    const observedAt = now()
    if (new Date(input.identity.manifest.expires_at).getTime() <= observedAt.getTime()) {
      return reject(
        503,
        'NODE_IDENTITY_EXPIRED',
        'This node manifest has expired and renewal is not built yet; refusing delivery until the operator re-issues it',
      )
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
      parsed = JSON.parse(rawBody.toString('utf8')) as unknown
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
    // 3. One nonce, carried in both places, or no frame.
    if (typeof frame.transport_nonce !== 'string' || frame.transport_nonce.length === 0) {
      return reject(400, 'MALFORMED', 'Frame transport_nonce is missing')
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
        return TERMINAL_PEER_REASONS.has(error.reason)
          ? reject(403, error.reason, error.message)
          : reject(503, error.reason, error.message)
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
 * touches key material it was not asked to hold.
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
  return {identity, snapshot, allowLocalProof: config.allowLocalProof}
}
