/**
 * Directory errors (GF-D06-01, Child A).
 *
 * Every rejection from the directory service carries a machine-readable
 * `reason` and the HTTP status the public endpoints map it to. Reasons
 * name the failing check (AC2: a manifest failing any of the 10 steps is
 * rejected with the failing step named) and never leak another operator's
 * data: error detail describes the caller's own submission only.
 */
export type DirectoryErrorReason =
  | 'MALFORMED'
  | 'NODE_MISMATCH'
  | 'UNKNOWN_KEY'
  | 'WRONG_KEY_PURPOSE'
  | 'KEY_REVOKED'
  | 'KEY_SUPERSEDED'
  | 'KEY_ROTATED_EXPIRED'
  | 'BAD_SIGNATURE'
  | 'DIGEST_MISMATCH'
  | 'NOT_YET_VALID'
  | 'EXPIRED'
  | 'TTL_EXCEEDED'
  | 'BROKEN_CHAIN'
  | 'LOCAL_PROOF'
  | 'BAD_MASTER_SIGNATURE'
  | 'UNKNOWN_MASTER_KEY'
  | 'UNKNOWN_PEER'
  | 'NODE_NOT_FOUND'
  | 'NOT_FOUND'
  | 'SHORT_NAME_UNAVAILABLE'
  | 'ALREADY_REGISTERED'
  | 'NODE_REVOKED'
  | 'NODE_RETIRED'
  | 'NODE_QUARANTINED'
  | 'KEY_ROTATION_UNRECORDED'
  | 'CHALLENGE_NOT_FOUND'
  | 'CHALLENGE_EXPIRED'
  | 'PROOF_INVALID'
  | 'RATE_LIMITED'
  | 'PENDING_CAP_REACHED'
  | 'INVALID_TRANSITION'
  | 'CERTIFICATION_FAILED'
  | 'CERTIFICATION_LOCAL_PROOF'
  | 'RETIREMENT_REFUSED_ACCOUNTS'
  | 'RETIREMENT_NEEDS_OPERATOR_CONFIRMATION'
  | 'RETIREMENT_ATTESTATION_INVALID'
  | 'ROLLOVER_INVALID'
  | 'TRUST_ROOT_DOCUMENT_INVALID'
  | 'ROTATION_INVALID'
  | 'ROTATION_PROOF_INVALID'
  | 'DOCUMENT_NOT_PUBLISHED'
  | 'TRUST_ROOTS_NOT_PUBLISHED'

const DIRECTORY_ERROR_HTTP_STATUS_ENTRIES: Record<DirectoryErrorReason, number> = {
  MALFORMED: 400,
  NODE_MISMATCH: 400,
  UNKNOWN_KEY: 400,
  WRONG_KEY_PURPOSE: 400,
  KEY_REVOKED: 400,
  KEY_SUPERSEDED: 400,
  KEY_ROTATED_EXPIRED: 400,
  BAD_SIGNATURE: 400,
  DIGEST_MISMATCH: 400,
  NOT_YET_VALID: 400,
  EXPIRED: 400,
  TTL_EXCEEDED: 400,
  BROKEN_CHAIN: 400,
  LOCAL_PROOF: 400,
  BAD_MASTER_SIGNATURE: 400,
  UNKNOWN_MASTER_KEY: 400,
  UNKNOWN_PEER: 404,
  NODE_NOT_FOUND: 404,
  NOT_FOUND: 404,
  SHORT_NAME_UNAVAILABLE: 409,
  ALREADY_REGISTERED: 409,
  NODE_REVOKED: 410,
  NODE_RETIRED: 410,
  NODE_QUARANTINED: 409,
  KEY_ROTATION_UNRECORDED: 409,
  CHALLENGE_NOT_FOUND: 404,
  CHALLENGE_EXPIRED: 404,
  PROOF_INVALID: 400,
  RATE_LIMITED: 429,
  PENDING_CAP_REACHED: 503,
  INVALID_TRANSITION: 409,
  CERTIFICATION_FAILED: 409,
  CERTIFICATION_LOCAL_PROOF: 409,
  RETIREMENT_REFUSED_ACCOUNTS: 409,
  RETIREMENT_NEEDS_OPERATOR_CONFIRMATION: 409,
  RETIREMENT_ATTESTATION_INVALID: 400,
  ROLLOVER_INVALID: 400,
  TRUST_ROOT_DOCUMENT_INVALID: 400,
  ROTATION_INVALID: 400,
  ROTATION_PROOF_INVALID: 400,
  DOCUMENT_NOT_PUBLISHED: 404,
  TRUST_ROOTS_NOT_PUBLISHED: 404,
}

/**
 * Exactly the directory reasons, nothing inherited, and immutable.
 * Registration guards an unexpected verification reason with a
 * membership test on this map, so an ordinary object literal would let
 * inherited Object.prototype keys (toString, constructor, ...) pass
 * that guard and produce a non-numeric HTTP status; a mutable map
 * would also let any caller rewrite a status for the whole process.
 */
export const DIRECTORY_ERROR_HTTP_STATUS: Readonly<Record<DirectoryErrorReason, number>> =
  Object.freeze(Object.assign(Object.create(null), DIRECTORY_ERROR_HTTP_STATUS_ENTRIES))

export class DirectoryError extends Error {
  readonly reason: DirectoryErrorReason
  readonly status: number
  /** The human-readable detail, without the `REASON: ` prefix in message. */
  readonly detail: string

  constructor(reason: DirectoryErrorReason, detail: string) {
    super(`${reason}: ${detail}`)
    this.name = 'DirectoryError'
    this.reason = reason
    this.status = DIRECTORY_ERROR_HTTP_STATUS[reason]
    this.detail = detail
  }
}

/** A Postgres unique-violation (SQLSTATE 23505) — a concurrent writer won a race the service already checked. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as {code: unknown}).code === '23505'
  )
}
