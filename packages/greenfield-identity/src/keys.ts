import {canonicalSignableBytes, ed25519Verify} from './crypto.js'

/**
 * Key separation and lifecycle (GF-D02-01).
 *
 * Mission acceptance: keys are separated — node vs identity-delegation vs
 * publisher release vs settlement. A key's purpose is part of its identity:
 * verification rejects any signature made by a key of the wrong purpose,
 * even if the signature itself is cryptographically valid. Purpose is
 * checked BEFORE the signature, so a cross-purpose key can never
 * accidentally authorise an identity statement.
 *
 * Rotation is for hygiene; revocation is for compromise. A rotated key may
 * still verify delegations it signed BEFORE rotation, inside a bounded
 * grace window. A revoked key verifies nothing, regardless of dates — a
 * compromised key must be revoked, not merely rotated, because an attacker
 * holding the old key could backdate a delegation's issued_at.
 *
 * NODE_IDENTITY rotation is unmodeled in this package: there is no rotation
 * function for the node identity key, and revocation explicitly refuses it
 * (a key cannot revoke itself — see applyKeyRevocationRecord). The node
 * identity key's lifecycle — rotation procedure, and what happens to the
 * directory and resident delegations when it changes — belongs to D04
 * (second node bootstrap) and D06 (authority directory). Flagged here so
 * it is not lost before D04.
 */

export type GreenfieldKeyPurpose =
  | 'NODE_IDENTITY'
  | 'IDENTITY_DELEGATION'
  | 'PUBLISHER_RELEASE'
  | 'SETTLEMENT'

export type GreenfieldKeyState = 'ACTIVE' | 'ROTATED' | 'REVOKED'

export type GreenfieldKeyDescriptor = {
  /** Stable key identifier, unique per node (e.g. `del-2026-12-03-01`). */
  keyId: string
  purpose: GreenfieldKeyPurpose
  algorithm: 'Ed25519'
  /** Public key, SPKI DER, base64. */
  publicKeyDerBase64: string
  validFrom: string
  validUntil: string | null
  state: GreenfieldKeyState
  rotatedFromKeyId: string | null
  rotatedAt: string | null
}

/** Grace window for verifying delegations signed by a rotated key. Proposed 7 days. */
export const IDENTITY_DELEGATION_KEY_GRACE_MS = 7 * 24 * 60 * 60 * 1000

/** The key directory of one node: the trust input to delegation verification. */
export type GreenfieldKeyDirectory = {
  nodeId: string
  keys: readonly GreenfieldKeyDescriptor[]
}

export type GreenfieldKeyPurposeRules = {
  purpose: GreenfieldKeyPurpose
  description: string
  maySignDelegations: boolean
  maySignNodeDiscovery: boolean
  maySignKeyRotationRecords: boolean
  maySignReleases: boolean
  maySignFederationEnvelopes: boolean
  maySignSettlement: boolean
}

/** The separation table. Exactly one purpose may sign delegations. */
export const GREENFIELD_KEY_PURPOSES: readonly GreenfieldKeyPurposeRules[] = [
  {
    purpose: 'NODE_IDENTITY',
    description:
      'The node long-term identity key. Signs node discovery manifests, key rotation/revocation records, and federation envelopes (GF-D03-01). Never signs delegations, releases, or settlement.',
    maySignDelegations: false,
    maySignNodeDiscovery: true,
    maySignKeyRotationRecords: true,
    maySignReleases: false,
    maySignFederationEnvelopes: true,
    maySignSettlement: false,
  },
  {
    purpose: 'IDENTITY_DELEGATION',
    description:
      'Signs signed home-node delegations (authority pointers) only. Rotated on schedule and on compromise. Never signs discovery, releases, or settlement.',
    maySignDelegations: true,
    maySignNodeDiscovery: false,
    maySignKeyRotationRecords: false,
    maySignReleases: false,
    maySignFederationEnvelopes: false,
    maySignSettlement: false,
  },
  {
    purpose: 'PUBLISHER_RELEASE',
    description:
      'Signs module releases (the existing Vault/publisher signing system). Never signs delegations, discovery, or settlement.',
    maySignDelegations: false,
    maySignNodeDiscovery: false,
    maySignKeyRotationRecords: false,
    maySignReleases: true,
    maySignFederationEnvelopes: false,
    maySignSettlement: false,
  },
  {
    purpose: 'SETTLEMENT',
    description:
      'DIMON/financial settlement (future). Never signs delegations, discovery, or releases.',
    maySignDelegations: false,
    maySignNodeDiscovery: false,
    maySignKeyRotationRecords: false,
    maySignReleases: false,
    maySignFederationEnvelopes: false,
    maySignSettlement: true,
  },
]

/** The only purpose that may sign a delegation. */
export function keyMaySignDelegation(descriptor: GreenfieldKeyDescriptor): boolean {
  return descriptor.purpose === 'IDENTITY_DELEGATION' && descriptor.state === 'ACTIVE'
}

/**
 * The only purpose that may sign a federation envelope (GF-D03-01).
 * Signing requires ACTIVE: a rotated node key may still VERIFY envelopes
 * it signed inside the grace window, but it must never sign new ones.
 */
export function keyMaySignFederationEnvelope(descriptor: GreenfieldKeyDescriptor): boolean {
  return descriptor.purpose === 'NODE_IDENTITY' && descriptor.state === 'ACTIVE'
}

/**
 * End of the verification grace window for a rotated key, or null if not
 * rotated. Null also covers an unusable rotatedAt (unparseable, or so late
 * that adding the grace window leaves the representable Date range):
 * descriptors arrive from directory documents and stored rows, and every
 * verifier calling this is reason-coded and fail-closed, so a corrupt
 * timestamp must mean "no grace", never a RangeError escaping the verifier.
 */
export function rotationGraceUntil(descriptor: GreenfieldKeyDescriptor): string | null {
  if (descriptor.state !== 'ROTATED' || descriptor.rotatedAt === null) return null
  const graceUntil = new Date(
    new Date(descriptor.rotatedAt).getTime() + IDENTITY_DELEGATION_KEY_GRACE_MS,
  )
  return Number.isFinite(graceUntil.getTime()) ? graceUntil.toISOString() : null
}

export class KeyDirectoryError extends Error {
  constructor(
    readonly code: 'NODE_MISMATCH' | 'KEY_NOT_FOUND' | 'KEY_NOT_ACTIVE' | 'BAD_ROTATION_RECORD' | 'BAD_REVOCATION_RECORD' | 'BAD_SIGNATURE',
    message: string,
  ) {
    super(message)
    this.name = 'KeyDirectoryError'
  }
}

function findKey(directory: GreenfieldKeyDirectory, keyId: string): GreenfieldKeyDescriptor {
  const found = directory.keys.find(key => key.keyId === keyId)
  if (!found) throw new KeyDirectoryError('KEY_NOT_FOUND', `Key ${keyId} is not in the directory`)
  return found
}

function findNodeIdentityKey(directory: GreenfieldKeyDirectory): GreenfieldKeyDescriptor {
  const found = directory.keys.find(
    key => key.purpose === 'NODE_IDENTITY' && key.state === 'ACTIVE',
  )
  if (!found) {
    throw new KeyDirectoryError(
      'KEY_NOT_FOUND',
      'Directory has no ACTIVE NODE_IDENTITY key to authorise key lifecycle records',
    )
  }
  return found
}

// NOTE (D04): this record and applyKeyRotationRecord below are
// IDENTITY_DELEGATION-only by design. A NODE_IDENTITY rotation MUST NOT
// reuse this shape — D04 (docs/node/03-node-manifest.md §6) defines a
// distinct NodeIdentityRotationRecord for node-identity re-keying.
/** A rotation record: signed by the node's NODE_IDENTITY key. */
export type KeyRotationRecord = {
  nodeId: string
  oldKeyId: string
  /** The replacement key descriptor (state ACTIVE, purpose IDENTITY_DELEGATION). */
  newKey: GreenfieldKeyDescriptor
  rotatedAt: string
  /** Base64 Ed25519 signature over the canonical JSON of this record without `signature`. */
  signature: string
}

export type KeyRotationRecordPayload = Omit<KeyRotationRecord, 'signature'>

/** A revocation record: signed by the node's NODE_IDENTITY key. Takes effect immediately. */
export type KeyRevocationRecord = {
  nodeId: string
  keyId: string
  revokedAt: string
  reason: string
  /** Base64 Ed25519 signature over the canonical JSON of this record without `signature`. */
  signature: string
}

export type KeyRevocationRecordPayload = Omit<KeyRevocationRecord, 'signature'>

// NOTE (D04): delegation-only. Throws unless old and new keys are both
// ACTIVE IDENTITY_DELEGATION. A NODE_IDENTITY rotation must use D04's
// NodeIdentityRotationRecord (docs/node/03-node-manifest.md §6), not this
// function — reusing it for NODE_IDENTITY would throw on every rotation.
/**
 * Apply a signed rotation record to a key directory. Returns a NEW directory
 * (the input is never mutated): the old key becomes ROTATED with rotatedAt
 * set, the new key is appended ACTIVE. Throws KeyDirectoryError on any
 * inconsistency — a bad rotation record must never partially apply.
 */
export function applyKeyRotationRecord(
  directory: GreenfieldKeyDirectory,
  record: KeyRotationRecord,
  observedAt: Date,
): GreenfieldKeyDirectory {
  if (record.nodeId !== directory.nodeId) {
    throw new KeyDirectoryError('NODE_MISMATCH', 'Rotation record is for a different node')
  }
  if (new Date(record.rotatedAt).getTime() > observedAt.getTime()) {
    throw new KeyDirectoryError('BAD_ROTATION_RECORD', 'Rotation record is dated in the future')
  }
  const oldKey = findKey(directory, record.oldKeyId)
  if (oldKey.purpose !== 'IDENTITY_DELEGATION' || oldKey.state !== 'ACTIVE') {
    throw new KeyDirectoryError(
      'KEY_NOT_ACTIVE',
      'Rotation requires an ACTIVE IDENTITY_DELEGATION key',
    )
  }
  if (record.newKey.keyId === record.oldKeyId) {
    throw new KeyDirectoryError('BAD_ROTATION_RECORD', 'Replacement key must have a new key ID')
  }
  if (record.newKey.purpose !== 'IDENTITY_DELEGATION' || record.newKey.state !== 'ACTIVE') {
    throw new KeyDirectoryError(
      'BAD_ROTATION_RECORD',
      'Replacement key must be an ACTIVE IDENTITY_DELEGATION key',
    )
  }
  // The replacement key must be valid at the moment of rotation: its
  // validity window must cover rotatedAt. A key that is not yet valid, or
  // already expired, at the rotation instant must never become the ACTIVE
  // delegation key. (Negated comparisons, so an unparseable date fails too.)
  const rotatedAtMs = new Date(record.rotatedAt).getTime()
  const newKeyValidFromMs = new Date(record.newKey.validFrom).getTime()
  if (!(newKeyValidFromMs <= rotatedAtMs)) {
    throw new KeyDirectoryError(
      'BAD_ROTATION_RECORD',
      'Replacement key validFrom is after the rotation instant',
    )
  }
  if (record.newKey.validUntil !== null) {
    const newKeyValidUntilMs = new Date(record.newKey.validUntil).getTime()
    if (!(rotatedAtMs <= newKeyValidUntilMs)) {
      throw new KeyDirectoryError(
        'BAD_ROTATION_RECORD',
        'Replacement key validUntil is before the rotation instant',
      )
    }
  }
  if (directory.keys.some(key => key.keyId === record.newKey.keyId)) {
    throw new KeyDirectoryError('BAD_ROTATION_RECORD', 'Replacement key ID already exists')
  }
  const identityKey = findNodeIdentityKey(directory)
  const {signature: _signature, ...payload} = record
  if (
    !ed25519Verify(
      identityKey.publicKeyDerBase64,
      canonicalSignableBytes(payload),
      record.signature,
    )
  ) {
    throw new KeyDirectoryError(
      'BAD_SIGNATURE',
      'Rotation record signature does not verify under the node identity key',
    )
  }
  const rotatedOldKey: GreenfieldKeyDescriptor = {
    ...oldKey,
    state: 'ROTATED',
    rotatedAt: record.rotatedAt,
  }
  return {
    nodeId: directory.nodeId,
    keys: [
      ...directory.keys.map(key => (key.keyId === oldKey.keyId ? rotatedOldKey : key)),
      {...record.newKey, rotatedFromKeyId: oldKey.keyId},
    ],
  }
}

/**
 * Apply a signed revocation record to a key directory. Returns a NEW
 * directory: the key becomes REVOKED. Revocation is immediate and absolute —
 * it is the only correct response to a compromised key.
 */
export function applyKeyRevocationRecord(
  directory: GreenfieldKeyDirectory,
  record: KeyRevocationRecord,
  observedAt: Date,
): GreenfieldKeyDirectory {
  if (record.nodeId !== directory.nodeId) {
    throw new KeyDirectoryError('NODE_MISMATCH', 'Revocation record is for a different node')
  }
  if (new Date(record.revokedAt).getTime() > observedAt.getTime()) {
    throw new KeyDirectoryError('BAD_REVOCATION_RECORD', 'Revocation record is dated in the future')
  }
  const key = findKey(directory, record.keyId)
  if (key.state === 'REVOKED') {
    throw new KeyDirectoryError('BAD_REVOCATION_RECORD', 'Key is already revoked')
  }
  if (key.purpose === 'NODE_IDENTITY') {
    throw new KeyDirectoryError(
      'BAD_REVOCATION_RECORD',
      'The NODE_IDENTITY key itself cannot be revoked by a record it signs; node decommissioning is a D04/D06 concern',
    )
  }
  const identityKey = findNodeIdentityKey(directory)
  const {signature: _signature, ...payload} = record
  if (
    !ed25519Verify(
      identityKey.publicKeyDerBase64,
      canonicalSignableBytes(payload),
      record.signature,
    )
  ) {
    throw new KeyDirectoryError(
      'BAD_SIGNATURE',
      'Revocation record signature does not verify under the node identity key',
    )
  }
  return {
    nodeId: directory.nodeId,
    keys: directory.keys.map(item =>
      item.keyId === key.keyId ? {...item, state: 'REVOKED' as const} : item,
    ),
  }
}
