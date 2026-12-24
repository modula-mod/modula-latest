import {createHash, type KeyObject} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import type {GreenfieldRecordVisibility} from '@modula/greenfield-contracts'
import {
  IDENTITY_DELEGATION_KEY_GRACE_MS,
  canonicalSignableBytes,
  ed25519Sign,
  ed25519Verify,
  keyMaySignFederationEnvelope,
  rotationGraceUntil,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'

/**
 * Federation envelope build/verify (GF-D03-01), implementing
 * docs/protocol/03-envelope.md exactly.
 *
 * The envelope is the only signed object peers exchange in v1.0. It has
 * exactly ten fields; the digest and signature cover the canonical JSON of
 * the eight fields other than digest and signature (the D01 doc's "envelope
 * without signature" means without digest AND signature — see the worked
 * example, whose canonical JSON has eight fields).
 *
 * Verification runs the eight D01 steps in order and is fail-closed: any
 * failed check returns a reason code, never throws, never partially
 * accepts. The sequence/replay steps (D01 step 7) and the privacy-channel
 * step (D01 step 8) live in replay.ts, which owns application state; this
 * file owns steps 1-6 (shape, version, canonical form, digest, signature,
 * expiry).
 */

/** Protocol version this implementation speaks. Exactly one value in v1.0. */
export const FEDERATION_PROTOCOL_VERSION = 'gf-fed-1.0' as const

/**
 * Envelope time-to-live (D03-2, proposed). Mirrors the D02 delegation
 * maximum TTL. The signer sets expiry = now + TTL; the verifier rejects
 * expired envelopes even when the signature is valid.
 */
export const FEDERATION_ENVELOPE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Grace window for verifying envelopes signed by a rotated node key
 * (D03-3, proposed). Same window as D02's delegation grace.
 */
export const FEDERATION_ENVELOPE_ROTATION_GRACE_MS = IDENTITY_DELEGATION_KEY_GRACE_MS

/** Privacy vocabulary — the GreenfieldRecordVisibility enum (D01). */
export type FederationPrivacyClassification = GreenfieldRecordVisibility

export const FEDERATION_PRIVACY_CLASSIFICATIONS: readonly FederationPrivacyClassification[] = [
  'public',
  'followers',
  'teams',
  'private',
  'system',
]

/** The ten D01 envelope fields. No more, no fewer (schema: additionalProperties false). */
export type FederationEnvelope = {
  protocol_version: typeof FEDERATION_PROTOCOL_VERSION
  event_id: string
  origin_node_id: string
  principal_id: string
  aggregate_id: string
  sequence_or_clock: number
  digest: string
  signature: string
  expiry: string
  privacy_classification: FederationPrivacyClassification
}

/** The eight fields the digest and signature cover. */
export type FederationEnvelopeUnsigned = Omit<FederationEnvelope, 'digest' | 'signature'>

/** Rejection reasons, mirroring D02's fail-closed style. One union for the module. */
export type FederationEnvelopeRejectionReason =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'NODE_MISMATCH'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_ROTATED_EXPIRED'
  | 'BAD_SIGNATURE'
  | 'DIGEST_MISMATCH'
  | 'EXPIRED'
  | 'SEQUENCE_GAP'
  | 'SEQUENCE_REPLAY'
  | 'EVENT_REPLAY'
  | 'BAD_PRIVACY'
  | 'NOT_ELIGIBLE'

export type FederationEnvelopeVerification =
  | {valid: true; envelope: FederationEnvelope; keyId: string}
  | {valid: false; reason: FederationEnvelopeRejectionReason; detail: string}

export class FederationEnvelopeError extends Error {
  constructor(
    readonly reason: FederationEnvelopeRejectionReason,
    message: string,
  ) {
    super(message)
    this.name = 'FederationEnvelopeError'
  }
}

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/
const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

const ENVELOPE_FIELDS = [
  'protocol_version',
  'event_id',
  'origin_node_id',
  'principal_id',
  'aggregate_id',
  'sequence_or_clock',
  'digest',
  'signature',
  'expiry',
  'privacy_classification',
] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Canonical JSON of the eight signed fields (D01: historical canonicaliser, sorted keys). */
export function envelopeCanonicalJson(unsigned: FederationEnvelopeUnsigned): string {
  return canonicalJsonStringify({
    protocol_version: unsigned.protocol_version,
    event_id: unsigned.event_id,
    origin_node_id: unsigned.origin_node_id,
    principal_id: unsigned.principal_id,
    aggregate_id: unsigned.aggregate_id,
    sequence_or_clock: unsigned.sequence_or_clock,
    expiry: unsigned.expiry,
    privacy_classification: unsigned.privacy_classification,
  })
}

/** SHA-256 hex of the canonical JSON (D01 digest). */
export function envelopeDigest(unsigned: FederationEnvelopeUnsigned): string {
  return createHash('sha256').update(Buffer.from(envelopeCanonicalJson(unsigned), 'utf8')).digest('hex')
}

export type BuildEnvelopeInput = {
  eventId: string
  originNodeId: string
  principalId: string
  aggregateId: string
  sequence: number
  privacyClassification: FederationPrivacyClassification
  /** ISO 8601 expiry. Defaults to now + FEDERATION_ENVELOPE_TTL_MS. */
  expiry?: string
  /** Clock for the default expiry. Passed explicitly so signing is deterministic in tests. */
  now?: Date
}

/**
 * Sign an envelope with a node identity key. The caller holds the private
 * key; this function enforces key policy (NODE_IDENTITY + ACTIVE) before
 * signing — a delegation, release, or settlement key can never sign an
 * envelope (D03-1). Throws FederationEnvelopeError on policy or shape
 * failure; it never returns an unsigned envelope.
 */
export function buildEnvelope(
  input: BuildEnvelopeInput,
  privateKey: KeyObject,
  keyDescriptor: GreenfieldKeyDescriptor,
): FederationEnvelope {
  if (!keyMaySignFederationEnvelope(keyDescriptor)) {
    throw new FederationEnvelopeError(
      'WRONG_KEY_PURPOSE',
      `Key ${keyDescriptor.keyId} (purpose ${keyDescriptor.purpose}, state ${keyDescriptor.state}) may not sign federation envelopes; only an ACTIVE NODE_IDENTITY key may`,
    )
  }
  const now = input.now ?? new Date()
  if (!UUID_V7_PATTERN.test(input.eventId)) {
    throw new FederationEnvelopeError('MALFORMED', `event_id ${input.eventId} is not a UUIDv7`)
  }
  if (!UUID_V7_PATTERN.test(input.aggregateId)) {
    throw new FederationEnvelopeError('MALFORMED', `aggregate_id ${input.aggregateId} is not a UUIDv7`)
  }
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) {
    throw new FederationEnvelopeError(
      'MALFORMED',
      `sequence_or_clock ${input.sequence} must be a safe integer >= 1`,
    )
  }
  if (input.originNodeId.length === 0 || input.principalId.length === 0) {
    throw new FederationEnvelopeError('MALFORMED', 'origin_node_id and principal_id must be non-empty')
  }
  if (!FEDERATION_PRIVACY_CLASSIFICATIONS.includes(input.privacyClassification)) {
    throw new FederationEnvelopeError(
      'MALFORMED',
      `privacy_classification ${input.privacyClassification} is not in the GreenfieldRecordVisibility vocabulary`,
    )
  }
  const unsigned: FederationEnvelopeUnsigned = {
    protocol_version: FEDERATION_PROTOCOL_VERSION,
    event_id: input.eventId,
    origin_node_id: input.originNodeId,
    principal_id: input.principalId,
    aggregate_id: input.aggregateId,
    sequence_or_clock: input.sequence,
    expiry:
      input.expiry ?? new Date(now.getTime() + FEDERATION_ENVELOPE_TTL_MS).toISOString(),
    privacy_classification: input.privacyClassification,
  }
  const digest = envelopeDigest(unsigned)
  const signature = ed25519Sign(privateKey, canonicalSignableBytes(unsigned))
  return {...unsigned, digest, signature}
}

function reject(
  reason: FederationEnvelopeRejectionReason,
  detail: string,
): FederationEnvelopeVerification {
  return {valid: false, reason, detail}
}

function parseEnvelopeShape(value: unknown): FederationEnvelope | null {
  if (!isPlainRecord(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== ENVELOPE_FIELDS.length) return null
  for (const field of ENVELOPE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) return null
  }
  if (typeof value.protocol_version !== 'string') return null
  if (typeof value.event_id !== 'string' || !UUID_V7_PATTERN.test(value.event_id)) return null
  if (typeof value.origin_node_id !== 'string' || value.origin_node_id.length === 0) return null
  if (typeof value.principal_id !== 'string' || value.principal_id.length === 0) return null
  if (typeof value.aggregate_id !== 'string' || !UUID_V7_PATTERN.test(value.aggregate_id)) return null
  if (typeof value.sequence_or_clock !== 'number' || !Number.isSafeInteger(value.sequence_or_clock) || value.sequence_or_clock < 1) {
    return null
  }
  if (typeof value.digest !== 'string' || !DIGEST_PATTERN.test(value.digest)) return null
  if (typeof value.signature !== 'string' || !SIGNATURE_PATTERN.test(value.signature)) return null
  if (typeof value.expiry !== 'string' || Number.isNaN(Date.parse(value.expiry))) return null
  if (
    typeof value.privacy_classification !== 'string' ||
    !FEDERATION_PRIVACY_CLASSIFICATIONS.includes(value.privacy_classification as FederationPrivacyClassification)
  ) {
    return null
  }
  return value as unknown as FederationEnvelope
}

/**
 * Verify an envelope against an origin node's key directory (D01 steps 1-6,
 * in order). Fail-closed: every failure returns a reason; there is no
 * "valid with warnings".
 *
 * Key resolution (D01 step 5): the envelope carries no key id, so the
 * verifier tries the origin node's NODE_IDENTITY keys — ACTIVE first, then
 * ROTATED inside the grace window. A signature made by any other key
 * purpose is WRONG_KEY_PURPOSE, not BAD_SIGNATURE: the verifier proves the
 * wrong-purpose key signed it (second pass) instead of guessing. A REVOKED
 * node key verifies nothing; a ROTATED key past grace reports
 * KEY_ROTATED_EXPIRED.
 *
 * Note (D03-OPEN-2): the envelope carries no issued_at, so key validity
 * windows (validFrom/validUntil) cannot be enforced here — only key state.
 */
export function verifyEnvelope(
  value: unknown,
  keyDirectory: GreenfieldKeyDirectory,
  observedAt: Date = new Date(),
): FederationEnvelopeVerification {
  // Read the caller clock once, through Date.prototype so only a real
  // Date (internal slot present, any realm) counts and an own getTime
  // override cannot move it later. An invalid Date yields NaN, and every
  // NaN comparison is false, so without this guard the expiry check below
  // passed an expired envelope; a non-Date threw out of a verifier that
  // promises never to throw. Fail closed with the existing MALFORMED.
  let observedMs: number
  try {
    observedMs = Date.prototype.getTime.call(observedAt)
  } catch {
    return reject('MALFORMED', 'observedAt must be a valid Date')
  }
  if (!Number.isFinite(observedMs)) {
    return reject('MALFORMED', 'observedAt must be a valid Date')
  }
  const envelope = parseEnvelopeShape(value)
  if (envelope === null) {
    return reject('MALFORMED', 'Envelope must have exactly the ten D01 fields with valid types')
  }
  if (envelope.protocol_version !== FEDERATION_PROTOCOL_VERSION) {
    return reject(
      'UNSUPPORTED_VERSION',
      `protocol_version ${envelope.protocol_version} is not supported; this implementation speaks ${FEDERATION_PROTOCOL_VERSION}`,
    )
  }
  const unsigned: FederationEnvelopeUnsigned = {
    protocol_version: envelope.protocol_version,
    event_id: envelope.event_id,
    origin_node_id: envelope.origin_node_id,
    principal_id: envelope.principal_id,
    aggregate_id: envelope.aggregate_id,
    sequence_or_clock: envelope.sequence_or_clock,
    expiry: envelope.expiry,
    privacy_classification: envelope.privacy_classification,
  }
  const canonical = envelopeCanonicalJson(unsigned)
  const digest = createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex')
  if (digest !== envelope.digest) {
    return reject('DIGEST_MISMATCH', 'Recomputed digest does not match the recorded digest')
  }
  if (keyDirectory.nodeId !== envelope.origin_node_id) {
    return reject(
      'NODE_MISMATCH',
      `Key directory is for node ${keyDirectory.nodeId}, envelope origin is ${envelope.origin_node_id}`,
    )
  }
  const identityKeys = keyDirectory.keys.filter(key => key.purpose === 'NODE_IDENTITY')
  if (identityKeys.length === 0) {
    return reject('UNKNOWN_KEY', `No NODE_IDENTITY key in the directory for node ${envelope.origin_node_id}`)
  }
  const canonicalBytes = Buffer.from(canonical, 'utf8')
  const signable: GreenfieldKeyDescriptor[] = []
  let sawRevoked = false
  let sawExpiredRotation = false
  for (const key of identityKeys) {
    if (key.state === 'ACTIVE') {
      signable.push(key)
    } else if (key.state === 'ROTATED') {
      const graceUntil = rotationGraceUntil(key)
      if (graceUntil !== null && new Date(graceUntil).getTime() > observedMs) {
        signable.push(key)
      } else {
        sawExpiredRotation = true
      }
    } else if (key.state === 'REVOKED') {
      sawRevoked = true
    }
  }
  for (const key of signable) {
    if (ed25519Verify(key.publicKeyDerBase64, canonicalBytes, envelope.signature)) {
      // Expiry is checked after the signature (D01 step order: 5 then 6).
      if (new Date(envelope.expiry).getTime() <= observedMs) {
        return reject('EXPIRED', `Envelope expired at ${envelope.expiry}`)
      }
      return {valid: true, envelope, keyId: key.keyId}
    }
  }
  // No node-identity key verified it. Prove a wrong-purpose key signed it
  // before reporting a generic signature failure (D02 purpose-first rule).
  for (const key of keyDirectory.keys) {
    if (key.purpose === 'NODE_IDENTITY') continue
    if (ed25519Verify(key.publicKeyDerBase64, canonicalBytes, envelope.signature)) {
      return reject(
        'WRONG_KEY_PURPOSE',
        `Signature verifies under key ${key.keyId} (purpose ${key.purpose}); only NODE_IDENTITY may sign federation envelopes`,
      )
    }
  }
  if (identityKeys.every(key => key.state === 'REVOKED')) {
    return reject('KEY_REVOKED', 'The origin node identity key is revoked')
  }
  if (signable.length === 0 && sawExpiredRotation) {
    return reject('KEY_ROTATED_EXPIRED', 'The origin node identity key rotated past the grace window')
  }
  return reject('BAD_SIGNATURE', 'Ed25519 signature does not verify under any node identity key')
}
