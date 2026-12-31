import type {KeyObject} from 'node:crypto'
import {
  canonicalSignableBytes,
  ed25519Sign,
  ed25519Verify,
  keyMaySignFederationEnvelope,
  rotationGraceUntil,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'
import {FEDERATION_PROTOCOL_VERSION} from '@modula/greenfield-federation'

/**
 * Signed delivery acknowledgement (GF-D05-01, decision D05-5).
 *
 * An ack is proof of RECEIPT only, never proof of application (D01
 * 04-transport, load-bearing). The receiver signs it with its NODE_IDENTITY
 * key once the frame is durably stored in its inbox (received — applied,
 * held or duplicate — the ack does not say which). The sender verifies the
 * signature against the receiver's key directory and checks the ack names
 * the event, the receiver node and the transport nonce of the POST it
 * answers, so a replayed or misdirected ack cannot mark an envelope
 * delivered. No staleness window: the nonce binding is the replay defence;
 * a clock-skew failure on a synchronous response would be worse than the
 * attack it prevents.
 */

export type FederationAck = {
  protocol_version: typeof FEDERATION_PROTOCOL_VERSION
  event_id: string
  receiver_node_id: string
  received_at: string
  status: 'received'
  transport_nonce: string
  signature: string
}

export type FederationAckUnsigned = Omit<FederationAck, 'signature'>

export type AckRejectionReason =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'NODE_MISMATCH'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_ROTATED_EXPIRED'
  | 'BAD_SIGNATURE'
  | 'ACK_MISMATCH'

export type AckVerification =
  | {valid: true; ack: FederationAck; keyId: string}
  | {valid: false; reason: AckRejectionReason; detail: string}

export class FederationAckError extends Error {
  constructor(
    readonly reason: AckRejectionReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'FederationAckError'
  }
}

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22}$/
const ACK_FIELDS = [
  'protocol_version',
  'event_id',
  'receiver_node_id',
  'received_at',
  'status',
  'transport_nonce',
  'signature',
] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseAckShape(value: unknown): FederationAck | null {
  if (!isPlainRecord(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== ACK_FIELDS.length) return null
  for (const field of ACK_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) return null
  }
  if (typeof value.protocol_version !== 'string') return null
  if (typeof value.event_id !== 'string' || !UUID_V7_PATTERN.test(value.event_id)) return null
  if (typeof value.receiver_node_id !== 'string' || value.receiver_node_id.length === 0) return null
  if (typeof value.received_at !== 'string' || Number.isNaN(Date.parse(value.received_at))) return null
  if (value.status !== 'received') return null
  if (typeof value.transport_nonce !== 'string' || !NONCE_PATTERN.test(value.transport_nonce)) return null
  if (typeof value.signature !== 'string' || !SIGNATURE_PATTERN.test(value.signature)) return null
  return value as unknown as FederationAck
}

/**
 * Sign an ack. Same key policy as envelope signing: only an ACTIVE
 * NODE_IDENTITY key may sign; checked before signing.
 */
export function buildAck(
  input: {
    eventId: string
    receiverNodeId: string
    transportNonce: string
    receivedAt?: string
    now?: Date
  },
  privateKey: KeyObject,
  keyDescriptor: GreenfieldKeyDescriptor,
): FederationAck {
  if (!keyMaySignFederationEnvelope(keyDescriptor)) {
    throw new FederationAckError(
      'WRONG_KEY_PURPOSE',
      `Key ${keyDescriptor.keyId} (purpose ${keyDescriptor.purpose}, state ${keyDescriptor.state}) may not sign a delivery ack; only an ACTIVE NODE_IDENTITY key may`,
    )
  }
  if (!UUID_V7_PATTERN.test(input.eventId)) {
    throw new FederationAckError('MALFORMED', `event_id ${input.eventId} is not a UUIDv7`)
  }
  // Never sign an ack the verifier's own shape check would reject: a
  // signed-but-MALFORMED ack can never mark the envelope delivered.
  if (typeof input.receiverNodeId !== 'string' || input.receiverNodeId.length === 0) {
    throw new FederationAckError('MALFORMED', 'receiver_node_id must be a non-empty string')
  }
  if (typeof input.transportNonce !== 'string' || !NONCE_PATTERN.test(input.transportNonce)) {
    throw new FederationAckError('MALFORMED', 'transport_nonce is not a 128-bit base64url nonce')
  }
  let receivedAt: string
  if (input.receivedAt !== undefined) {
    if (typeof input.receivedAt !== 'string' || Number.isNaN(Date.parse(input.receivedAt))) {
      throw new FederationAckError('MALFORMED', 'received_at is not a parseable timestamp')
    }
    receivedAt = input.receivedAt
  } else {
    const now = input.now ?? new Date()
    if (!Number.isFinite(now.getTime())) {
      throw new FederationAckError('MALFORMED', 'the caller clock is not a valid date')
    }
    receivedAt = now.toISOString()
  }
  const unsigned: FederationAckUnsigned = {
    protocol_version: FEDERATION_PROTOCOL_VERSION,
    event_id: input.eventId,
    receiver_node_id: input.receiverNodeId,
    received_at: receivedAt,
    status: 'received',
    transport_nonce: input.transportNonce,
  }
  const signature = ed25519Sign(privateKey, canonicalSignableBytes(unsigned))
  return {...unsigned, signature}
}

export type AckExpectation = {
  eventId: string
  receiverNodeId: string
  transportNonce: string
}

/**
 * Verify an ack against the receiver node's key directory and the POST it
 * must answer. Binding checks (event, receiver, nonce) run after the
 * signature, so a forged ack cannot pass by naming the right event.
 */
export function verifyAck(
  value: unknown,
  keyDirectory: GreenfieldKeyDirectory,
  expected: AckExpectation,
  observedAt: Date = new Date(),
): AckVerification {
  const ack = parseAckShape(value)
  if (ack === null) {
    return {valid: false, reason: 'MALFORMED', detail: 'Ack must have exactly the seven D05 fields with valid types'}
  }
  if (ack.protocol_version !== FEDERATION_PROTOCOL_VERSION) {
    return {
      valid: false,
      reason: 'UNSUPPORTED_VERSION',
      detail: `protocol_version ${ack.protocol_version} is not supported; this implementation speaks ${FEDERATION_PROTOCOL_VERSION}`,
    }
  }
  if (keyDirectory.nodeId !== ack.receiver_node_id) {
    return {
      valid: false,
      reason: 'NODE_MISMATCH',
      detail: `Key directory is for node ${keyDirectory.nodeId}, ack receiver is ${ack.receiver_node_id}`,
    }
  }
  const identityKeys = keyDirectory.keys.filter(key => key.purpose === 'NODE_IDENTITY')
  if (identityKeys.length === 0) {
    return {
      valid: false,
      reason: 'UNKNOWN_KEY',
      detail: `No NODE_IDENTITY key in the directory for node ${ack.receiver_node_id}`,
    }
  }
  const signable: GreenfieldKeyDescriptor[] = []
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
    }
  }
  const unsigned: FederationAckUnsigned = {
    protocol_version: ack.protocol_version,
    event_id: ack.event_id,
    receiver_node_id: ack.receiver_node_id,
    received_at: ack.received_at,
    status: ack.status,
    transport_nonce: ack.transport_nonce,
  }
  const signableBytes = canonicalSignableBytes(unsigned)
  for (const key of signable) {
    if (ed25519Verify(key.publicKeyDerBase64, signableBytes, ack.signature)) {
      if (
        ack.event_id !== expected.eventId ||
        ack.receiver_node_id !== expected.receiverNodeId ||
        ack.transport_nonce !== expected.transportNonce
      ) {
        return {
          valid: false,
          reason: 'ACK_MISMATCH',
          detail: 'Ack names a different event, receiver or transport nonce than the POST it answers',
        }
      }
      return {valid: true, ack, keyId: key.keyId}
    }
  }
  for (const key of keyDirectory.keys) {
    if (key.purpose === 'NODE_IDENTITY') continue
    if (ed25519Verify(key.publicKeyDerBase64, signableBytes, ack.signature)) {
      return {
        valid: false,
        reason: 'WRONG_KEY_PURPOSE',
        detail: `Ack signature verifies under key ${key.keyId} (purpose ${key.purpose}); only NODE_IDENTITY may sign an ack`,
      }
    }
  }
  if (identityKeys.every(key => key.state === 'REVOKED')) {
    return {valid: false, reason: 'KEY_REVOKED', detail: 'The receiver node identity key is revoked'}
  }
  if (signable.length === 0 && sawExpiredRotation) {
    return {
      valid: false,
      reason: 'KEY_ROTATED_EXPIRED',
      detail: 'The receiver node identity key rotated past the grace window',
    }
  }
  return {
    valid: false,
    reason: 'BAD_SIGNATURE',
    detail: 'Ed25519 ack signature does not verify under any node identity key',
  }
}
