import {GREENFIELD_CONNECTOR_CAPABILITIES, type GreenfieldConnectorAuthorisationMethodKind} from '@modula/greenfield-connector-contracts'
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
 *
 * Honest status: the registry guard is the only production consumer here.
 * The custody constants, the named profiles, and the exact scope-set
 * assertion are uncalled policy for a later device slice, exercised by
 * tests only; they enforce nothing at runtime today.
 */
export const EXTERNAL_MAIL_V1_CUSTODY = Object.freeze({
  mode: 'device-direct',
  operational: false,
  serverCredentialCustody: false,
  serverMailCopy: false,
  serverMailProxy: false,
  serverMailIndex: false,
  sync: 'pull-delta',
  instantPushGuaranteed: false,
} as const)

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

const EXTERNAL_MAIL_PROFILE_DECLARATIONS: readonly ExternalMailProfile[] = [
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
    // Mail.ReadWrite does permit the Graph permanentDelete action, so "no
    // permanent delete" is a client behaviour rule the device slice must
    // enforce and test, not a ceiling this scope guarantees (unlike Gmail
    // gmail.modify).
    scopes: ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send'],
    restrictedScopes: false,
    externalGate: 'microsoft-app-registration-and-publisher-verification',
  },
]

const EXTERNAL_MAIL_PROFILES: readonly ExternalMailProfile[] = Object.freeze(
  EXTERNAL_MAIL_PROFILE_DECLARATIONS.map(profile =>
    Object.freeze({...profile, scopes: Object.freeze([...profile.scopes])}),
  ),
)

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
  const supplied = new Set(scopes)
  // Real set equality: uniqueness, coverage, and no extras. Length plus
  // membership alone would let a duplicate mask a dropped scope.
  if (
    supplied.size !== scopes.length ||
    supplied.size !== expected.size ||
    [...expected].some(scope => !supplied.has(scope)) ||
    [...supplied].some(scope => !expected.has(scope))
  ) {
    throw connectorError('VALIDATION_FAILED', 'External mail scopes must match the named profile exactly')
  }
}

/**
 * Reviewed non-mail OAuth scopes a server adapter may declare. This is an
 * allowlist, not a denylist guess: a scope that is not listed here cannot
 * be registered, however innocuous it looks, and adding one is a reviewed
 * policy change in the same PR as the adapter that needs it. No adapter is
 * registered today, so the list covers the non-mail surfaces in the
 * provider metadata (identity, calendar, contacts, storage, documents,
 * source control, chat) and nothing else. Broad or static-consent scopes
 * (.default, wildcards, app-only .All sets) are deliberately absent.
 */
const REVIEWED_GRAPH_DELEGATED_SCOPES = [
  'User.Read',
  'Calendars.Read',
  'Calendars.ReadWrite',
  'Contacts.Read',
  'Files.Read',
  'Files.ReadWrite',
] as const

const REVIEWED_NON_MAIL_OAUTH_SCOPES: ReadonlySet<string> = new Set([
  // OIDC / OAuth identity. "email" here is the address claim, not a mailbox.
  'openid',
  'profile',
  'email',
  'offline_access',
  // Google, non-mail only.
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/contacts.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/documents.readonly',
  // Microsoft Graph delegated, non-mail only, bare and resource-qualified.
  ...REVIEWED_GRAPH_DELEGATED_SCOPES,
  ...REVIEWED_GRAPH_DELEGATED_SCOPES.map(scope => `https://graph.microsoft.com/${scope}`),
  // GitHub.
  'read:user',
  'user:email',
  'read:org',
  'public_repo',
  'repo',
  // Slack chat (messaging, not mail).
  'channels:read',
  'channels:history',
  'chat:write',
  'users:read',
])

/** Exact identity-claim scopes whose spelling contains "mail" but which grant no mailbox access. */
const IDENTITY_CLAIM_SCOPES: ReadonlySet<string> = new Set([
  'email',
  'user:email',
  'https://www.googleapis.com/auth/userinfo.email',
])

/**
 * Mailbox-shaped scope detection, case-insensitive and delimiter-blind.
 * This layer exists so a declared mailbox permission is refused as mail
 * (device-direct) rather than merely as unlisted, and so the refusal does
 * not depend on the allowlist staying complete. Segments are split on every
 * non-alphanumeric, so colon, slash, dot, dash and underscore spellings all
 * land in the same check, and a segment merely containing "mail" (gmail,
 * mailboxsettings, zohomail, webmail) counts. Static-consent .default and
 * Exchange/EWS access-as-user shapes count too: .default silently means
 * whatever the app registration holds, which is exactly the unreviewed
 * widening this guard exists to stop.
 */
function isMailScope(scope: string): boolean {
  if (IDENTITY_CLAIM_SCOPES.has(scope)) return false
  const lower = scope.toLowerCase()
  if (lower.includes('accessasuser') || lower.includes('outlook') || lower.includes('exchange')) return true
  const segments = lower.split(/[^a-z0-9]+/).filter(Boolean)
  return segments.some(
    segment =>
      segment.includes('mail') ||
      ['inbox', 'imap', 'smtp', 'jmap', 'pop', 'pop3', 'ews', 'mapi', 'default'].includes(segment),
  )
}

function isMailCapability(capability: string): boolean {
  return capability
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .some(segment => segment.includes('mail') || segment === 'inbox')
}

/** Known capabilities only, minus every mail capability. A pattern-shaped invention is not a capability. */
const REVIEWED_NON_MAIL_CAPABILITIES: ReadonlySet<string> = new Set(
  GREENFIELD_CONNECTOR_CAPABILITIES.filter(capability => !isMailCapability(capability)),
)

export type ServerConnectorAdapterDeclaration = {
  providerId: string
  /**
   * How this adapter authorises. Non-OAuth methods (api-key, signed-webhook,
   * personal-access-token, none) must declare no OAuth scopes; oauth2 may
   * declare an explicitly empty set for a provider that configures access
   * without a scope parameter. Nobody invents a fake scope to register.
   */
  authorisationMethod: GreenfieldConnectorAuthorisationMethodKind
  capabilities: readonly string[]
  oauthScopes: readonly string[]
}

/**
 * Fail-closed gate for server-side connector adapters.
 *
 * An adapter must declare, in reviewed server code, its authorisation
 * method, the capabilities it serves, and the exact OAuth scopes it
 * requests. Client requests never supply any of them. Capabilities must be
 * known non-mail capabilities; scopes must be on the reviewed non-mail
 * allowlist above; mailbox-shaped declarations are refused as mail in v1,
 * because external mail is device-direct and this server must not custody
 * mail credentials. Joined scope strings (comma, plus, whitespace, and
 * other delimiters), wildcards, and percent-encoding tricks are malformed,
 * not parsed.
 *
 * Honest limit: this validates a first-party adapter's declaration; it is
 * not a sandbox and cannot see what adapter code actually does. Adapter
 * code is trusted, reviewed server code, and review must still check that
 * its authorisation URL is built from the declared scopes and nothing else,
 * that a scopeless or non-OAuth adapter really requests no mail access at
 * the provider, and that a future callback rejects granted scopes outside
 * the declaration before storing any credential.
 */
export function assertServerConnectorAdapterDeclarationAllowed(declaration: ServerConnectorAdapterDeclaration): void {
  const {authorisationMethod, capabilities, oauthScopes} = declaration
  if (!capabilities.length || new Set(capabilities).size !== capabilities.length) {
    throw connectorError('VALIDATION_FAILED', 'Connector adapter must declare unique capabilities')
  }
  if (new Set(oauthScopes).size !== oauthScopes.length) {
    throw connectorError('VALIDATION_FAILED', 'Connector adapter must declare unique server-owned OAuth scopes')
  }
  if (authorisationMethod !== 'oauth2' && oauthScopes.length) {
    throw connectorError('VALIDATION_FAILED', 'Only an oauth2 connector adapter may declare OAuth scopes')
  }
  for (const scope of oauthScopes) {
    if (!scope || /[\s,*+;|&=?#%\\]/.test(scope) || /[\u0000-\u001f\u007f]/.test(scope)) {
      throw connectorError('VALIDATION_FAILED', 'Connector adapter declared an invalid OAuth scope')
    }
  }
  if (capabilities.some(isMailCapability) || oauthScopes.some(isMailScope)) {
    throw connectorError(
      'CAPABILITY_DISABLED',
      'External mail is device-direct in v1; server-side mail adapters and mail credential custody are not allowed',
    )
  }
  for (const capability of capabilities) {
    if (!REVIEWED_NON_MAIL_CAPABILITIES.has(capability)) {
      throw connectorError('VALIDATION_FAILED', 'Connector adapter declared an unknown capability')
    }
  }
  for (const scope of oauthScopes) {
    if (!REVIEWED_NON_MAIL_OAUTH_SCOPES.has(scope)) {
      throw connectorError('VALIDATION_FAILED', 'Connector adapter declared an OAuth scope that is not on the reviewed non-mail allowlist')
    }
  }
}
