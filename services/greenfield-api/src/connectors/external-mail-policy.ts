import {isGreenfieldConnectorCapability} from '@modula/greenfield-connector-contracts'
import {connectorError} from '../domains/connectors/errors.js'

/**
 * External mail (In-Mail providers) v1 policy.
 *
 * This is a fail-closed security boundary, not a provider implementation.
 * Nothing here connects an account, holds a credential, or reads mail, and
 * every profile is non-operational until its own later slice and external
 * provider gates are done. See docs/architecture/inmail-external-providers-v1.md.
 *
 * The v1 custody decision is device-direct: provider tokens and app
 * passwords, the external mail cache, and any external mail index live on
 * the user's device only. GreenField keeps no external mail copy, no token
 * vault for external mail, and no mail proxy. That is why this server
 * refuses to register a server-side mail adapter at all (see
 * assertServerConnectorAdapterDeclarationAllowed, wired into
 * TrustedConnectorAdapterRegistry.register).
 */
export const EXTERNAL_MAIL_V1_CUSTODY = {
  mode: 'device-direct',
  operational: false,
  serverCredentialCustody: false,
  serverMailCopy: false,
  serverMailProxy: false,
  serverMailIndex: false,
  sync: 'pull-delta',
  instantPushGuaranteed: false,
} as const

export type ExternalMailOAuthProviderId = 'modula.google' | 'modula.microsoft'
export type ExternalMailProfileId = 'mail-read-only' | 'mail-full'

export type ExternalMailProfile = {
  providerId: ExternalMailOAuthProviderId
  profileId: ExternalMailProfileId
  custody: typeof EXTERNAL_MAIL_V1_CUSTODY.mode
  operational: false
  /** Delegated, signed-in-user access only. Application/app-only permissions are never requested. */
  permissionType: 'delegated-oauth'
  scopes: readonly string[]
  /**
   * True when the provider classifies at least one scope as restricted.
   * Gmail read-only is restricted too: choosing mail-read-only does not
   * avoid Google restricted-scope verification.
   */
  restrictedScopes: boolean
  /** External gate that must clear before this profile may be offered. */
  externalGate: string
}

const EXTERNAL_MAIL_PROFILES: readonly ExternalMailProfile[] = [
  {
    providerId: 'modula.google',
    profileId: 'mail-read-only',
    custody: EXTERNAL_MAIL_V1_CUSTODY.mode,
    operational: false,
    permissionType: 'delegated-oauth',
    // Gmail only. No calendar, contacts, Drive, settings, or identity
    // escalation, and never the full-access https://mail.google.com/ scope.
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    restrictedScopes: true,
    externalGate: 'google-restricted-scope-verification',
  },
  {
    providerId: 'modula.google',
    profileId: 'mail-full',
    custody: EXTERNAL_MAIL_V1_CUSTODY.mode,
    operational: false,
    permissionType: 'delegated-oauth',
    // gmail.modify reads, composes and sends without immediate permanent
    // deletion bypassing trash. It is the only full-client Gmail scope.
    scopes: ['https://www.googleapis.com/auth/gmail.modify'],
    restrictedScopes: true,
    externalGate: 'google-restricted-scope-verification',
  },
  {
    providerId: 'modula.microsoft',
    profileId: 'mail-read-only',
    custody: EXTERNAL_MAIL_V1_CUSTODY.mode,
    operational: false,
    permissionType: 'delegated-oauth',
    scopes: ['offline_access', 'User.Read', 'Mail.Read'],
    restrictedScopes: false,
    externalGate: 'microsoft-app-registration-and-publisher-verification',
  },
  {
    providerId: 'modula.microsoft',
    profileId: 'mail-full',
    custody: EXTERNAL_MAIL_V1_CUSTODY.mode,
    operational: false,
    permissionType: 'delegated-oauth',
    // Delegated mail for the signed-in user only. No Calendars, Contacts,
    // Files, MailboxSettings, shared-mailbox, or application permissions.
    scopes: ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send'],
    restrictedScopes: false,
    externalGate: 'microsoft-app-registration-and-publisher-verification',
  },
]

export function externalMailProfile(providerId: string, profileId: string): ExternalMailProfile {
  const profile = EXTERNAL_MAIL_PROFILES.find(
    candidate => candidate.providerId === providerId && candidate.profileId === profileId,
  )
  if (!profile) {
    throw connectorError('VALIDATION_FAILED', 'Unknown external mail provider or profile')
  }
  return profile
}

export function listExternalMailProfiles(): readonly ExternalMailProfile[] {
  return EXTERNAL_MAIL_PROFILES
}

/**
 * A device client may request exactly one named profile's scope set: no
 * additions, no substitutions, no duplicates, and no silent narrowing that
 * would make the granted access differ from what the user was shown.
 */
export function assertExternalMailScopeSet(providerId: string, profileId: string, scopes: readonly string[]): void {
  const profile = externalMailProfile(providerId, profileId)
  const expected = new Set(profile.scopes)
  if (scopes.length !== expected.size || scopes.some(scope => !expected.has(scope))) {
    throw connectorError('VALIDATION_FAILED', 'External mail scopes must match the named profile exactly')
  }
}

/**
 * Scope shapes that mean mailbox access, whoever declares them. The OIDC
 * identity claim "email" is deliberately not matched: knowing an address is
 * not reading a mailbox.
 */
const MAIL_SCOPE_PATTERNS: readonly RegExp[] = [
  /gmail/i,
  /mail\.google\.com/i,
  /(^|[/:])Mail\./,
  /(^|[/:])MailboxSettings\./,
  /IMAP\.AccessAsUser/i,
  /POP\.AccessAsUser/i,
  /SMTP\.Send/i,
  /(^|[/._-])(imap|smtp|jmap|pop3)([/._-]|$)/i,
  /(^|[/._-])mail-[rw]([/._-]|$)/i,
]

function isMailScope(scope: string): boolean {
  const profileScopes = new Set(EXTERNAL_MAIL_PROFILES.flatMap(profile => profile.scopes))
  // offline_access and User.Read appear in a mail profile but are not mail
  // access by themselves, so profile membership alone must not forbid them.
  if (scope !== 'offline_access' && scope !== 'User.Read' && profileScopes.has(scope)) return true
  return MAIL_SCOPE_PATTERNS.some(pattern => pattern.test(scope))
}

export type ServerConnectorAdapterDeclaration = {
  providerId: string
  capabilities: readonly string[]
  oauthScopes: readonly string[]
}

/**
 * Fail-closed gate for server-side connector adapters.
 *
 * An adapter must declare, in reviewed server code, the capabilities it
 * serves and the exact OAuth scopes it requests. Client requests never
 * supply either. Declarations that touch email capabilities or mailbox
 * scopes are refused outright in v1, because external mail is
 * device-direct and this server must not custody mail credentials.
 *
 * Honest limit: this validates a first-party adapter's declaration; it is
 * not a sandbox. Adapter code is trusted, reviewed server code, and review
 * must still check that its authorisation URL is built from the declared
 * scopes and nothing else. A future callback must likewise reject granted
 * scopes outside the declaration before storing any credential.
 */
export function assertServerConnectorAdapterDeclarationAllowed(declaration: ServerConnectorAdapterDeclaration): void {
  const {capabilities, oauthScopes} = declaration
  if (!capabilities.length || new Set(capabilities).size !== capabilities.length) {
    throw connectorError('VALIDATION_FAILED', 'Connector adapter must declare unique capabilities')
  }
  for (const capability of capabilities) {
    if (!isGreenfieldConnectorCapability(capability)) {
      throw connectorError('VALIDATION_FAILED', 'Connector adapter declared an invalid capability')
    }
  }
  if (!oauthScopes.length || new Set(oauthScopes).size !== oauthScopes.length) {
    throw connectorError('VALIDATION_FAILED', 'Connector adapter must declare unique server-owned OAuth scopes')
  }
  for (const scope of oauthScopes) {
    if (!scope || scope !== scope.trim() || /\s/.test(scope) || scope.includes('*')) {
      throw connectorError('VALIDATION_FAILED', 'Connector adapter declared an invalid OAuth scope')
    }
  }
  if (capabilities.some(capability => capability.startsWith('email.')) || oauthScopes.some(isMailScope)) {
    throw connectorError(
      'CAPABILITY_DISABLED',
      'External mail is device-direct in v1; server-side mail adapters and mail credential custody are not allowed',
    )
  }
}
