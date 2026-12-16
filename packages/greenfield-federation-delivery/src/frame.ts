import {createHash, type KeyObject} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {
  canonicalSignableBytes,
  ed25519Sign,
  ed25519Verify,
  keyMaySignFederationEnvelope,
  rotationGraceUntil,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'
import {FEDERATION_PROTOCOL_VERSION, type FederationEnvelope} from '@modula/greenfield-federation'
import {TRANSPORT_NONCE_PATTERN} from './nonce.js'

/**
 * Delivery frame (GF-D05-01, decision D05-2).
 *
 * The D01 envelope does not cover the event payload (D03-OPEN-1): its digest
 * covers only the ten envelope fields. D05 binds the payload WITHOUT
 * changing the envelope or its vectors: the frame carries the payload plus
 * a detached payload binding — a SHA-256 digest of the canonical payload
 * JSON, and an Ed25519 signature over {event_id, payload_digest} by the
 * origin node's NODE_IDENTITY key (the same key, same policy gate, as the
 * envelope signature). A tampered payload fails the digest recompute; a
 * tampered digest fails the signature; a signature by any other key purpose
 * fails purpose-first. The receiver verifies the binding BEFORE application.
 * A future envelope version may fold payload_digest into the envelope
 * fields (a D06 decision); v1.0 must not change the envelope unilaterally.
 */

/** Path a peer POSTs a delivery frame to (D05-1). */
export const FEDERATION_INBOX_PATH = '/v1/federation/inbox' as const

/** Transport nonce header name (D05-6). */
export const TRANSPORT_NONCE_HEADER = 'x-greenfield-nonce' as const

/** Default advertised frame cap, bytes (D04 capabilities default). */
export const FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES = 1_048_576

/** How long a transport nonce stays recorded (envelope TTL 24h + margin). */
export const TRANSPORT_NONCE_RETENTION_MS = 48 * 60 * 60 * 1000

/**
 * Deepest payload nesting a receiver will canonicalise. Generous against
 * the schema limits elsewhere in the tree (8-16), but finite: JSON.parse
 * accepts arrays nested tens of thousands of levels inside one in-cap
 * frame, and the recursive canonicaliser would overflow the stack on
 * them instead of returning a verdict.
 */
export const FEDERATION_PAYLOAD_MAX_DEPTH = 128

export type DeliveryFrame = {
  protocol_version: typeof FEDERATION_PROTOCOL_VERSION
  envelope: FederationEnvelope
  /** The outbox event payload (JSON value, usually an object). */
  payload: unknown
  /** Lowercase hex SHA-256 of canonicalJson(payload). */
  payload_digest: string
  /** Base64 Ed25519 signature over canonicalJson({event_id, payload_digest}). */
  payload_signature: string
  /** 128-bit random base64url nonce, fresh per POST (D05-6). */
  transport_nonce: string
}

export type DeliveryFrameRejectionReason =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'PAYLOAD_DIGEST_MISMATCH'
  | 'PAYLOAD_SIGNATURE_INVALID'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_ROTATED_EXPIRED'

export type DeliveryFrameVerification =
  | {valid: true; frame: DeliveryFrame; keyId: string}
  | {valid: false; reason: DeliveryFrameRejectionReason; detail: string}

export class DeliveryFrameError extends Error {
  constructor(
    readonly reason: DeliveryFrameRejectionReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'DeliveryFrameError'
  }
}

/** SHA-256 hex of the canonical JSON of a payload value. */
export function payloadDigest(payload: unknown): string {
  return createHash('sha256').update(Buffer.from(canonicalJsonStringify(payload), 'utf8')).digest('hex')
}

export type PayloadBindingUnsigned = {
  event_id: string
  payload_digest: string
}

/** Canonical bytes the payload signature covers. */
export function payloadSignableBytes(unsigned: PayloadBindingUnsigned): Buffer {
  return canonicalSignableBytes(unsigned)
}

/**
 * Sign a payload binding. Same key policy as envelope signing (D03-1):
 * only an ACTIVE NODE_IDENTITY key may sign; the check runs before any
 * signature is produced. The caller holds the private key.
 */
export function signPayloadBinding(
  eventId: string,
  digest: string,
  privateKey: KeyObject,
  keyDescriptor: GreenfieldKeyDescriptor,
): string {
  if (!keyMaySignFederationEnvelope(keyDescriptor)) {
    throw new DeliveryFrameError(
      'WRONG_KEY_PURPOSE',
      `Key ${keyDescriptor.keyId} (purpose ${keyDescriptor.purpose}, state ${keyDescriptor.state}) may not sign a payload binding; only an ACTIVE NODE_IDENTITY key may`,
    )
  }
  return ed25519Sign(privateKey, payloadSignableBytes({event_id: eventId, payload_digest: digest}))
}

const FRAME_FIELDS = [
  'protocol_version',
  'envelope',
  'payload',
  'payload_digest',
  'payload_signature',
  'transport_nonce',
] as const

const DIGEST_PATTERN = /^[0-9a-f]{64}$/
const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseFrameShape(value: unknown): DeliveryFrame | null {
  if (!isPlainRecord(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== FRAME_FIELDS.length) return null
  for (const field of FRAME_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) return null
  }
  if (typeof value.protocol_version !== 'string') return null
  if (!isPlainRecord(value.envelope)) return null
  if (!('payload' in value)) return null
  if (typeof value.payload_digest !== 'string' || !DIGEST_PATTERN.test(value.payload_digest)) return null
  if (typeof value.payload_signature !== 'string' || !SIGNATURE_PATTERN.test(value.payload_signature)) {
    return null
  }
  if (typeof value.transport_nonce !== 'string' || !TRANSPORT_NONCE_PATTERN.test(value.transport_nonce)) return null
  return value as unknown as DeliveryFrame
}

/**
 * One resumable cursor per container on the current path: arrays by index,
 * objects by a lazy own-value iterator. Never a container's children.
 */
type PayloadCursor =
  | {kind: 'array'; value: unknown[]; index: number; depth: number}
  | {kind: 'object'; children: Iterator<unknown>; depth: number}

/**
 * Own enumerable values one at a time. for...in behind a generator is the
 * laziest enumeration the language offers: the engine may still cache the
 * key list internally (references to keys the parsed object already holds),
 * but no child value is read, copied or stacked before its turn.
 */
function* ownEnumerableValues(value: Record<string, unknown>): Generator<unknown> {
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) yield value[key]
  }
}

function payloadCursor(value: object, depth: number): PayloadCursor {
  // Array indices only, matching wire JSON and the canonicaliser's map.
  return Array.isArray(value)
    ? {kind: 'array', value, index: 0, depth}
    : {kind: 'object', children: ownEnumerableValues(value as Record<string, unknown>), depth}
}

/**
 * Iterative depth check, run before the recursive canonicaliser. A cycle
 * needs no special case: walking it only ever gets deeper, so it crosses
 * the bound and refuses. Shared (non-cyclic) references stay acceptable.
 *
 * The explicit stack holds one cursor per nesting level, so it is bounded
 * by FEDERATION_PAYLOAD_MAX_DEPTH however wide the payload is: children
 * are read and discarded one at a time, never materialised (no
 * Object.values copy, no stack entry per child). A flat in-cap frame of
 * millions of scalars or empty objects therefore costs this check no
 * width-proportional memory of its own, beyond the engine's possible
 * internal key cache for wide objects noted above.
 */
function payloadWithinDepth(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return true
  const stack: PayloadCursor[] = [payloadCursor(payload, 1)]
  while (stack.length > 0) {
    const cursor = stack[stack.length - 1]!
    let child: unknown
    if (cursor.kind === 'array') {
      if (cursor.index >= cursor.value.length) {
        stack.pop()
        continue
      }
      child = cursor.value[cursor.index]
      cursor.index += 1
    } else {
      const next = cursor.children.next()
      if (next.done) {
        stack.pop()
        continue
      }
      child = next.value
    }
    if (typeof child !== 'object' || child === null) continue
    if (cursor.depth + 1 > FEDERATION_PAYLOAD_MAX_DEPTH) return false
    stack.push(payloadCursor(child, cursor.depth + 1))
  }
  return true
}

/**
 * Verify a delivery frame's payload binding against the origin node's key
 * directory. Fail-closed, reason-coded, mirroring verifyEnvelope's
 * key-resolution order (ACTIVE first, ROTATED inside grace, REVOKED never;
 * wrong-purpose proved by a second pass, not guessed).
 *
 * This verifies ONLY the payload binding. The envelope itself is verified
 * by verifyEnvelope (D03) — the inbox pipeline runs the frame check first
 * (cheap digest recompute) and the envelope check second.
 */
export function verifyDeliveryFrame(
  value: unknown,
  keyDirectory: GreenfieldKeyDirectory,
  observedAt: Date = new Date(),
): DeliveryFrameVerification {
  const frame = parseFrameShape(value)
  if (frame === null) {
    return {
      valid: false,
      reason: 'MALFORMED',
      detail: 'Delivery frame must have exactly the six D05 fields with valid types',
    }
  }
  if (frame.protocol_version !== FEDERATION_PROTOCOL_VERSION) {
    return {
      valid: false,
      reason: 'UNSUPPORTED_VERSION',
      detail: `protocol_version ${frame.protocol_version} is not supported; this implementation speaks ${FEDERATION_PROTOCOL_VERSION}`,
    }
  }
  if (!payloadWithinDepth(frame.payload)) {
    return {
      valid: false,
      reason: 'MALFORMED',
      detail: `Payload nests deeper than ${FEDERATION_PAYLOAD_MAX_DEPTH} levels; refused before canonicalisation`,
    }
  }
  let recomputedDigest: string
  try {
    recomputedDigest = payloadDigest(frame.payload)
  } catch {
    // Non-JSON values a direct caller can still hand in (BigInt,
    // undefined): a reason-coded refusal, never an exception.
    return {
      valid: false,
      reason: 'MALFORMED',
      detail: 'Payload is not a canonicalisable JSON value',
    }
  }
  if (recomputedDigest !== frame.payload_digest) {
    return {
      valid: false,
      reason: 'PAYLOAD_DIGEST_MISMATCH',
      detail: 'Recomputed payload digest does not match the recorded payload_digest; the payload was altered in transit',
    }
  }
  const identityKeys = keyDirectory.keys.filter(key => key.purpose === 'NODE_IDENTITY')
  if (identityKeys.length === 0) {
    return {
      valid: false,
      reason: 'UNKNOWN_KEY',
      detail: `No NODE_IDENTITY key in the directory for node ${keyDirectory.nodeId}`,
    }
  }
  const signable: GreenfieldKeyDescriptor[] = []
  let sawRevoked = false
  let sawExpiredRotation = false
  for (const key of identityKeys) {
    if (key.state === 'ACTIVE') {
      signable.push(key)
    } else if (key.state === 'ROTATED') {
      const graceUntil = rotationGraceUntil(key)
      if (graceUntil !== null && new Date(graceUntil).getTime() > observedAt.getTime()) {
        signable.push(key)
      } else {
        sawExpiredRotation = true
      }
    } else if (key.state === 'REVOKED') {
      sawRevoked = true
    }
  }
  const signableBytes = payloadSignableBytes({
    event_id: frame.envelope.event_id,
    payload_digest: frame.payload_digest,
  })
  for (const key of signable) {
    if (ed25519Verify(key.publicKeyDerBase64, signableBytes, frame.payload_signature)) {
      return {valid: true, frame, keyId: key.keyId}
    }
  }
  for (const key of keyDirectory.keys) {
    if (key.purpose === 'NODE_IDENTITY') continue
    if (ed25519Verify(key.publicKeyDerBase64, signableBytes, frame.payload_signature)) {
      return {
        valid: false,
        reason: 'WRONG_KEY_PURPOSE',
        detail: `Payload signature verifies under key ${key.keyId} (purpose ${key.purpose}); only NODE_IDENTITY may sign a payload binding`,
      }
    }
  }
  if (identityKeys.every(key => key.state === 'REVOKED')) {
    return {
      valid: false,
      reason: 'KEY_REVOKED',
      detail: 'The origin node identity key is revoked',
    }
  }
  if (signable.length === 0 && sawExpiredRotation) {
    return {
      valid: false,
      reason: 'KEY_ROTATED_EXPIRED',
      detail: 'The origin node identity key rotated past the grace window',
    }
  }
  return {
    valid: false,
    reason: 'PAYLOAD_SIGNATURE_INVALID',
    detail: 'Ed25519 payload signature does not verify under any node identity key',
  }
}
