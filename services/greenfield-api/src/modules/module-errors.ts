export type ModuleDomainErrorCode =
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'PERMISSION_REVIEW_REQUIRED'
  | 'MODULE_PERMISSION_DENIED'
  | 'INSTALLATION_DISABLED'
  | 'INSTALL_NOT_ENTITLED'
  | 'UNTRUSTED_RELEASE'
  | 'RELEASE_REVOKED'
  | 'SIGNER_REVOKED'
  | 'ARTIFACT_DIGEST_MISMATCH'
  | 'HOST_VERSION_TOO_OLD'
  | 'CONFLICT'
  | 'DEPENDENCY_UNSATISFIED'
  | 'DEPENDENCY_BLOCKED'
  | 'REVISION_CONFLICT'
  | 'MUTATION_REUSE_CONFLICT'
  | 'INVALID_CURSOR'
  | 'FUNCTION_NOT_AVAILABLE'
  | 'CAPABILITY_UNAVAILABLE'
  | 'NOTE_REVISION_CONFLICT'
  | 'AI_ACTION_NOT_DECLARED'
  | 'AI_ACTION_PERMISSION_REQUIRED'
  | 'AI_CONTEXT_PERMISSION_REQUIRED'
  | 'AI_RESULT_EXPIRED'
  | 'AI_RESULT_ALREADY_APPLIED'
  | 'AI_RESULT_NOT_APPLICABLE'
  | 'AI_RESULT_OWNERSHIP_MISMATCH'
  | 'CAPABILITY_DISABLED'
  | 'UNAUTHENTICATED'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'

export class ModuleDomainError extends Error {
  readonly code: ModuleDomainErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: ModuleDomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ModuleDomainError'
    this.code = code
    this.details = details
  }
}

export function moduleError(code: ModuleDomainErrorCode, message: string, details?: Record<string, unknown>): ModuleDomainError {
  return new ModuleDomainError(code, message, details)
}
