import type {KeyObject} from 'node:crypto'
import {hashCanonicalJson} from '@modula/greenfield-protocol'
import {canonicalSignableBytes, ed25519Sign, ed25519Verify} from './crypto.js'
import {parseAccountId, parseNodeId, parsePrincipalId} from './principal.js'
import {
  rotationGraceUntil,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from './keys.js'
import {
  isIsoDateString,
  validateContactBindings,
  type GreenfieldContactBindings,
} from './contact-bindings.js'

/**
 * Signed home-node delegation (GF-D02-01).
 *
 * A delegation is a "signed authority pointer" (V2, greenfield.protocol.
 * identity): the home node asserts, by signature, that a portable principal
 * is currently authoritative on it under a given node-local account ID, at a
 * given authority epoch. It is the credential a destination node checks
 * during migration preflight and cutover — and the credential the migration
 * engine's fencing step (V2 workflow steps 8–9) advances.
 *
 * What a delegation is NOT: it is not a bearer token, not a session, and
 * not proof of ownership of the principal by whoever presents it. It binds
 * a principal to a home node and an account; the presenter must separately
 * authenticate as that account on the issuing node (existing Greenfield
 * sessions). A stolen delegation alone moves nothing.
 *
 * Verification is fail-closed and ordered: shape → node match → key
 * resolution → purpose → key state → signature → time → epoch → contact
 * bindings → hash chain. The first failure wins and yields a
 * machine-readable reason code; no partial acceptance exists.
 *
 * Caller rule: the key directory is trust input and must come from the
 * authority directory (Master home-node authority directory) or from the
 * previously-known home node — never from the presenter. A delegation
 * verified against a directory the presenter supplied proves nothing: an
 * attacker node can always issue a self-consistent delegation for any
 * principal under its own keys.
 */

/** Protocol version carried on every delegation. Bump on any schema change. */
export const DELEGATION_PROTOCOL_VERSION = 'greenfield-identity/1.0' as const

/** Schema version of the delegation document itself. */
export const DELEGATION_SCHEMA_VERSION = 1

/**
 * Maximum delegation lifetime. Proposed 24 hours. A delegation is a
 * short-lived presentation credential; long-lived authority stays in the
 * home node's registry. The bound keeps a stolen delegation useful for at
 * most a day, and only until the next epoch advance or key revocation.
 */
export const MAX_DELEGATION_TTL_MS = 24 * 60 * 60 * 1000

export type GreenfieldDelegationPayload = {
  protocol_version: typeof DELEGATION_PROTOCOL_VERSION
  /** Portable principal: `gf-principal:<uuidv7>`. Stable across moves. */
  principal_id: string
  /** Issuing home node: `gf-node:<uuidv7>`. */
  home_node_id: string
  /** Node-local account ID (UUID). May differ after relocation. */
  account_id: string
  /** The IDENTITY_DELEGATION key that signed this delegation. */
  key_id: string
  key_purpose: 'IDENTITY_DELEGATION'
  schema_version: typeof DELEGATION_SCHEMA_VERSION
  /**
   * Authority epoch: integer >= 1, monotonic per principal. The home node
   * increments it on every new delegation for the principal. Verifiers keep
   * the highest epoch seen; any delegation with a LOWER epoch rejects as
   * stale (replay / rollback). Equal epochs are the current credential
   * re-presented. Higher epochs are newer. Gaps are allowed.
   */
  epoch: number
  issued_at: string
  expires_at: string
  /** Principal-bound contact bindings asserted by the home node. */
  contact_bindings: GreenfieldContactBindings
  /**
   * Hash-chain link: SHA-256 (hex) of the canonical JSON of the previous
   * delegation for this principal (payload + signature), or null for the
   * first delegation. Makes silent substitution of history detectable.
   */
  previous_delegation_hash: string | null
}

export type GreenfieldDelegation = GreenfieldDelegationPayload & {
  /** Base64 Ed25519 signature over the canonical JSON of the payload (without `signature`). */
  signature: string
}

export type GreenfieldDelegationRejectionReason =
  | 'MALFORMED'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_SUPERSEDED'
  | 'KEY_ROTATED_EXPIRED'
  | 'BAD_SIGNATURE'
  | 'NOT_YET_VALID'
  | 'EXPIRED'
  | 'TTL_EXCEEDED'
  | 'EPOCH_STALE'
  | 'EPOCH_INVALID'
  | 'HOME_NODE_MISMATCH'
  | 'INVALID_CONTACT_BINDING'
  | 'BROKEN_CHAIN'

export type GreenfieldDelegationVerification =
  | {
      valid: true
      principalId: string
      homeNodeId: string
      accountId: string
      epoch: number
      keyId: string
    }
  | {valid: false; reason: GreenfieldDelegationRejectionReason; detail: string}

export type GreenfieldDelegationVerificationContext = {
  /** The issuing home node's key directory (trust input). */
  keyDirectory: GreenfieldKeyDirectory
  /**
   * Highest authority epoch the verifier has seen for this principal, or
   * null on first sight. A delegation with a lower epoch rejects.
   */
  knownEpoch: number | null
  /** The verifier's clock. Passed explicitly so verification is deterministic. */
  observedAt: Date
  /**
   * Hash of the previous delegation the verifier has on file, or null when
   * the verifier knows there is none. When present in the context (even as
   * null), the delegation's `previous_delegation_hash` must equal it.
   * Omit the field entirely to skip the chain check.
   */
  previousDelegationHash?: string | null
}

function reject(
  reason: GreenfieldDelegationRejectionReason,
  detail: string,
): GreenfieldDelegationVerification {
  return {valid: false, reason, detail}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** SHA-256 (hex) of the canonical JSON of a delegation — the chain link. */
export async function delegationHash(delegation: GreenfieldDelegation): Promise<string> {
  return hashCanonicalJson(delegation)
}

/**
 * Sign a delegation payload with an IDENTITY_DELEGATION private key.
 * The caller must hold a key whose descriptor has purpose
 * IDENTITY_DELEGATION and state ACTIVE; this function signs bytes, it does
 * not enforce key policy (policy is enforced at verification).
 */
export function signDelegation(
  payload: GreenfieldDelegationPayload,
  privateKey: KeyObject,
): GreenfieldDelegation {
  const signature = ed25519Sign(privateKey, canonicalSignableBytes(payload))
  return {...payload, signature}
}

/**
 * Verify a delegation against a home-node key directory. Fail-closed:
 * any failed check returns a reason; there is no "valid with warnings".
 */
export function verifyDelegation(
  delegation: unknown,
  context: GreenfieldDelegationVerificationContext,
): GreenfieldDelegationVerification {
  const {keyDirectory, knownEpoch, observedAt} = context

  // 0. Verifier context. Read the caller clock once, through
  // Date.prototype so only a real Date counts and an own getTime
  // override cannot move it later. An invalid Date yields NaN, and
  // every NaN comparison is false, so without this guard the rotation
  // grace, not-yet-valid and expiry checks below all passed; a
  // non-Date threw out of a fail-closed verifier. A NaN knownEpoch
  // likewise disabled the stale-epoch check, so it must be null
  // (first sight) or a real epoch.
  let observedMs: number
  try {
    observedMs = Date.prototype.getTime.call(observedAt)
  } catch {
    return reject('MALFORMED', 'observedAt must be a valid Date')
  }
  if (!Number.isFinite(observedMs)) {
    return reject('MALFORMED', 'observedAt must be a valid Date')
  }
  if (knownEpoch !== null && (!Number.isSafeInteger(knownEpoch) || knownEpoch < 1)) {
    return reject('EPOCH_INVALID', 'knownEpoch must be null or a safe integer >= 1')
  }

  // 1. Shape.
  if (!isPlainRecord(delegation)) return reject('MALFORMED', 'Delegation must be an object')
  if (delegation['protocol_version'] !== DELEGATION_PROTOCOL_VERSION) {
    return reject('MALFORMED', 'Delegation protocol_version is not greenfield-identity/1.0')
  }
  if (delegation['schema_version'] !== DELEGATION_SCHEMA_VERSION) {
    return reject('MALFORMED', 'Delegation schema_version is not 1')
  }
  if (delegation['key_purpose'] !== 'IDENTITY_DELEGATION') {
    return reject('MALFORMED', 'Delegation key_purpose is not IDENTITY_DELEGATION')
  }
  if (typeof delegation['signature'] !== 'string' || delegation['signature'].length === 0) {
    return reject('MALFORMED', 'Delegation signature must be a non-empty string')
  }
  if (
    typeof delegation['epoch'] !== 'number' ||
    !Number.isSafeInteger(delegation['epoch'])
  ) {
    return reject('EPOCH_INVALID', 'Delegation epoch must be a safe integer')
  }
  if (
    typeof delegation['issued_at'] !== 'string' ||
    !isIsoDateString(delegation['issued_at']) ||
    typeof delegation['expires_at'] !== 'string' ||
    !isIsoDateString(delegation['expires_at'])
  ) {
    return reject('MALFORMED', 'Delegation issued_at/expires_at must be ISO 8601 timestamps')
  }
  if (
    delegation['previous_delegation_hash'] !== null &&
    typeof delegation['previous_delegation_hash'] !== 'string'
  ) {
    return reject('MALFORMED', 'Delegation previous_delegation_hash must be a string or null')
  }

  // 2. Identifier formats.
  let principalId: string
  let homeNodeId: string
  let accountId: string
  try {
    principalId = parsePrincipalId(delegation['principal_id'])
    homeNodeId = parseNodeId(delegation['home_node_id'])
    accountId = parseAccountId(delegation['account_id'])
  } catch {
    return reject('MALFORMED', 'Delegation principal, node, or account ID is malformed')
  }

  // 3. The delegation must come from the directory's node.
  if (homeNodeId !== keyDirectory.nodeId) {
    return reject(
      'HOME_NODE_MISMATCH',
      'Delegation home_node_id does not match the key directory node',
    )
  }

  // 4. Resolve the signing key.
  const keyId = delegation['key_id']
  if (typeof keyId !== 'string' || keyId.length === 0) {
    return reject('MALFORMED', 'Delegation key_id must be a non-empty string')
  }
  const key: GreenfieldKeyDescriptor | undefined = keyDirectory.keys.find(
    candidate => candidate.keyId === keyId,
  )
  if (!key) return reject('UNKNOWN_KEY', `Key ${keyId} is not in the home node directory`)

  // 5. Purpose: only IDENTITY_DELEGATION keys sign delegations — even if the
  // signature itself would verify under another purpose's key.
  if (key.purpose !== 'IDENTITY_DELEGATION') {
    return reject(
      'WRONG_KEY_PURPOSE',
      `Key ${keyId} has purpose ${key.purpose}; only IDENTITY_DELEGATION keys sign delegations`,
    )
  }

  // 6. Key state. Revocation is absolute. Rotation allows verification only
  // for delegations issued BEFORE the rotation, inside the grace window.
  const issuedAtMs = new Date(delegation['issued_at']).getTime()
  if (key.state === 'REVOKED') {
    return reject('KEY_REVOKED', `Key ${keyId} is revoked`)
  }
  if (key.state === 'ROTATED') {
    if (key.rotatedAt === null) {
      return reject('KEY_SUPERSEDED', `Key ${keyId} is rotated with no rotation timestamp`)
    }
    if (issuedAtMs > new Date(key.rotatedAt).getTime()) {
      return reject(
        'KEY_SUPERSEDED',
        `Key ${keyId} signed this delegation after it was rotated; rotated keys must not sign`,
      )
    }
    const graceUntil = rotationGraceUntil(key)
    if (graceUntil === null || observedMs > new Date(graceUntil).getTime()) {
      return reject(
        'KEY_ROTATED_EXPIRED',
        `Key ${keyId} rotation grace window has passed`,
      )
    }
  }

  // 7. Signature over the canonical JSON of the payload (without signature).
  const {signature, ...payload} = delegation as GreenfieldDelegation
  if (!ed25519Verify(key.publicKeyDerBase64, canonicalSignableBytes(payload), signature)) {
    return reject('BAD_SIGNATURE', 'Delegation signature does not verify')
  }

  // 8. Time window.
  const expiresAtMs = new Date(delegation['expires_at']).getTime()
  if (issuedAtMs > observedMs) {
    return reject('NOT_YET_VALID', 'Delegation issued_at is in the future')
  }
  if (expiresAtMs <= observedMs) {
    return reject('EXPIRED', 'Delegation expires_at has passed')
  }
  if (expiresAtMs - issuedAtMs > MAX_DELEGATION_TTL_MS) {
    return reject(
      'TTL_EXCEEDED',
      `Delegation lifetime exceeds the ${MAX_DELEGATION_TTL_MS / 3600000}h maximum`,
    )
  }

  // 9. Epoch.
  const epoch = delegation['epoch'] as number
  if (epoch < 1) return reject('EPOCH_INVALID', 'Delegation epoch must be >= 1')
  if (knownEpoch !== null && epoch < knownEpoch) {
    return reject(
      'EPOCH_STALE',
      `Delegation epoch ${epoch} is older than the known epoch ${knownEpoch}`,
    )
  }

  // 10. Contact bindings (principal-bound addresses asserted by the home node).
  try {
    validateContactBindings(delegation['contact_bindings'])
  } catch {
    return reject('INVALID_CONTACT_BINDING', 'Delegation contact_bindings are malformed')
  }

  // 11. Hash chain.
  if (
    'previousDelegationHash' in context &&
    delegation['previous_delegation_hash'] !== context.previousDelegationHash
  ) {
    return reject(
      'BROKEN_CHAIN',
      'Delegation previous_delegation_hash does not match the verifier record',
    )
  }

  return {
    valid: true,
    principalId,
    homeNodeId,
    accountId,
    epoch,
    keyId,
  }
}
