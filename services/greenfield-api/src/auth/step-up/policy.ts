import type {AuthenticationMethodType, AuthenticationStrength} from '../types.js'
import {isAuthenticationStrengthAtLeast} from '../types.js'

export type SensitiveAuthAction =
  | 'add_passkey'
  | 'remove_passkey'
  | 'change_password'
  | 'change_contact_email'
  | 'enable_totp'
  | 'disable_totp'
  | 'regenerate_recovery_codes'
  | 'revoke_all_sessions'
  | 'link_external_identity'
  | 'change_mail_forwarding'
  | 'account_export'
  | 'identity_transfer_initiate'
  | 'identity_transfer_accept'
  | 'page_admin_grant'
  | 'page_delete'
  | 'account_delete'
  | 'dimon_operation'
  | 'delete_module_data'
  | 'signing_authorization_admin'
  | 'publisher_governance_admin'
  | 'change_handle'
  | 'verification_review'
  | 'safety_sharing_reset'
  | 'locked_space_unlock'

export type StepUpEvaluation = {
  allowed: boolean
  code: 'ALLOWED' | 'STEP_UP_REQUIRED'
  requiredStrength: AuthenticationStrength
  acceptableMethods: AuthenticationMethodType[][]
  recentWindowSeconds: number
  reason?: string
}

export type SessionAuthenticationContext = {
  recentAuthenticationAt?: Date | null
  authenticationStrength?: AuthenticationStrength | null
}

const DEFAULT_RECENT_WINDOW_SECONDS = 15 * 60

// Recent medium-strength sign-in; shared by revoke_all_sessions (DELETE /v1/accounts/me/sessions)
// and delete_module_data (DELETE /v1/modules/:id/install with choice deleteData, #192).
type ActionPolicy = {requiredStrength: AuthenticationStrength; acceptableMethods: AuthenticationMethodType[][]; recentWindowSeconds: number}

const RECENT_MEDIUM_POLICY: ActionPolicy = {requiredStrength: 'medium', acceptableMethods: [['passkey'], ['password'], ['apple']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS}

const ACTION_POLICIES: Record<SensitiveAuthAction, ActionPolicy> = {
  add_passkey: {requiredStrength: 'medium', acceptableMethods: [['passkey'], ['password'], ['apple']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  remove_passkey: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  change_password: {requiredStrength: 'medium', acceptableMethods: [['passkey'], ['password'], ['apple']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  change_contact_email: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  enable_totp: {requiredStrength: 'medium', acceptableMethods: [['passkey'], ['password']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  disable_totp: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  regenerate_recovery_codes: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  revoke_all_sessions: RECENT_MEDIUM_POLICY,
  link_external_identity: {requiredStrength: 'medium', acceptableMethods: [['passkey'], ['password'], ['apple']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  change_mail_forwarding: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  account_export: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  // Identity transfer (design section 6): initiating or accepting a deed is strong, same window as account_export.
  identity_transfer_initiate: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  identity_transfer_accept: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  // Company Pages (design section 6.3): granting an Admin and deleting a page are strong, same window as identity transfers.
  page_admin_grant: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  page_delete: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  account_delete: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  dimon_operation: {requiredStrength: 'phishing_resistant', acceptableMethods: [['passkey']], recentWindowSeconds: 5 * 60},
  // Deleting a module's data (uninstall choice deleteData, #192): the same policy as revoke_all_sessions.
  delete_module_data: RECENT_MEDIUM_POLICY,
  signing_authorization_admin: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  publisher_governance_admin: {requiredStrength: 'strong', acceptableMethods: [['passkey'], ['password', 'totp']], recentWindowSeconds: DEFAULT_RECENT_WINDOW_SECONDS},
  // Handle change (Handles v1 design 2.2): a stolen session must not rename
  // instantly. Recent MEDIUM, not strong, on purpose: strong would lock out
  // every account without TOTP/passkey from ever changing its handle. The
  // 30-day cooldown and 90-day release hold carry the rest. Flagged default.
  change_handle: RECENT_MEDIUM_POLICY,
  // Production verification review transitions: recent MEDIUM (password,
  // passkey or apple sign-in / password step-up within 15 minutes), not
  // strong, on purpose: strong would require TOTP or a passkey and could
  // lock the only reviewer out of the console. Flagged default — raising
  // this to strong is a one-line policy change once the reviewer account
  // is known to hold TOTP/a passkey. Reads need no step-up.
  verification_review: RECENT_MEDIUM_POLICY,
  // Safety Review reset/revoke (find 471): recent MEDIUM, like revoke_all_sessions.
  // Strong would lock someone without TOTP/passkey out of an emergency stop.
  safety_sharing_reset: RECENT_MEDIUM_POLICY,
  // Locked space unlock (find 500): recent MEDIUM, like change_handle and
  // for the same reason -- strong would lock every account without TOTP
  // or a passkey out of its own space for good. The 15-minute server
  // window and immediate re-lock carry the rest. Flagged default.
  locked_space_unlock: RECENT_MEDIUM_POLICY,
}

export function evaluateStepUpRequirement(
  action: SensitiveAuthAction,
  session: SessionAuthenticationContext,
  now = new Date(),
): StepUpEvaluation {
  const policy = ACTION_POLICIES[action]
  const recentAt = session.recentAuthenticationAt
  if (!recentAt) {
    return {...policy, allowed: false, code: 'STEP_UP_REQUIRED', reason: 'missing_recent_authentication'}
  }
  const ageMs = now.getTime() - recentAt.getTime()
  if (ageMs < 0 || ageMs > policy.recentWindowSeconds * 1000) {
    return {...policy, allowed: false, code: 'STEP_UP_REQUIRED', reason: 'recent_authentication_expired'}
  }
  if (!isAuthenticationStrengthAtLeast(session.authenticationStrength, policy.requiredStrength)) {
    return {...policy, allowed: false, code: 'STEP_UP_REQUIRED', reason: 'authentication_strength_insufficient'}
  }
  return {...policy, allowed: true, code: 'ALLOWED'}
}
