/**
 * Error codes that classify why a job handler failed. Permanent codes must
 * never be retried — they go straight to job_failures + status dead_letter.
 * Anything else is treated as transient and follows the retry schedule.
 */
export const PERMANENT_ERROR_CODES = [
  'INVALID_LEXICON',
  'VALIDATION_FAILED',
  'PERMISSION_REVIEW_REQUIRED',
  'UNTRUSTED_RELEASE',
  'INSUFFICIENT_OAUTH_SCOPE',
  'CONNECTION_REVOKED',
  'UNSUPPORTED_RECORD_TYPE',
  'UNKNOWN_JOB_TYPE',
  'SMTP_AUTHENTICATION_FAILED',
  'SMTP_INVALID_RECIPIENT',
  'SMTP_PERMANENT_FAILURE',
  'MAIL_PROVISIONER_DISABLED',
  'MAIL_IDENTITY_NOT_FOUND',
  'MAIL_ADOPTION_API_ONLY',
  'MAIL_IDENTITY_NOT_ACTIVE',
  'MAIL_REQUEST_NOT_FOUND',
  'MAIL_PROVIDER_ROTATION_UNSUPPORTED',
  'MAIL_MYSQL_AUTH_SYNC_NOT_CONFIGURED',
  'MAILBOX_CREDENTIAL_UNAVAILABLE',
  'MAIL_IMAP_AUTHENTICATION_FAILED',
  'MAIL_OWNER_ACTOR_NOT_FOUND',
] as const

export type PermanentErrorCode = (typeof PERMANENT_ERROR_CODES)[number]

export function isPermanentErrorCode(code: string): code is PermanentErrorCode {
  return (PERMANENT_ERROR_CODES as readonly string[]).includes(code)
}

/**
 * Thrown by a job handler when the failure is definitively non-retryable
 * (e.g. the record fails lexicon validation, the OAuth connection was
 * revoked, or the job type is unrecognised). The runner sends these
 * straight to the dead letter without consuming a retry attempt.
 */
export class PermanentJobError extends Error {
  readonly code: PermanentErrorCode

  constructor(code: PermanentErrorCode, message: string) {
    super(message)
    this.name = 'PermanentJobError'
    this.code = code
  }
}

/**
 * Thrown (or left as a plain Error) for failures that are expected to be
 * transient — network errors, PDS unavailability, database contention, etc.
 * The runner schedules a retry using the bounded jitter schedule until
 * maximum_attempts is exhausted, then dead-letters.
 */
export class TransientJobError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'TransientJobError'
    this.code = code
  }
}

export function errorCodeFor(error: unknown): string {
  if (error instanceof PermanentJobError) return error.code
  if (error instanceof TransientJobError) return error.code
  if (error && typeof error === 'object' && 'code' in error && typeof (error as {code: unknown}).code === 'string') {
    return (error as {code: string}).code
  }
  return 'UNKNOWN_ERROR'
}

export function isPermanentFailure(error: unknown): boolean {
  if (error instanceof PermanentJobError) return true
  return isPermanentErrorCode(errorCodeFor(error))
}

// Keep provider and exception text out of retry records altogether. A free
// text diagnostic may contain personal data even without a credential marker.
export function failureSummary(code: string): string {
  switch (code) {
    case 'WORKER_LEASE_EXPIRED': return 'Worker lease expired before job completion'
    case 'EVENT_NOT_FOUND': return 'Domain event no longer exists'
    case 'SUBSCRIBER_TIMEOUT':
    case 'ETIMEDOUT': return 'Operation timed out'
    case 'ECONNRESET':
    case 'ECONNREFUSED':
    case 'ENOTFOUND': return 'Remote connection failed'
    default: return isPermanentErrorCode(code) ? 'Permanent operation failure' : 'Operation failed'
  }
}

export function boundedErrorCode(value: string): string {
  return /^(?:[A-Z][A-Z0-9_]{0,79}|[0-9]{2}[0-9A-Z]{3})$/.test(value) ? value : 'UNKNOWN_ERROR'
}
