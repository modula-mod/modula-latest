import {describe, expect, it} from 'vitest'
import {
  EXTERNAL_MAIL_V1_CUSTODY,
  TrustedConnectorAdapterRegistry,
  assertExternalMailScopeSet,
  assertNoClientSuppliedConnectorScopes,
  externalMailProfile,
  listExternalMailProfiles,
  loadGreenfieldConnectorProviderDefinitions,
  type TrustedConnectorProviderAdapter,
} from '../src/connectors/index.js'

function adapter(overrides: Partial<TrustedConnectorProviderAdapter> = {}): TrustedConnectorProviderAdapter {
  return {
    providerId: 'modula.github',
    capabilities: ['source-control.repositories.read'],
    oauthScopes: ['read:user'],
    getAuthorisationUrl: async () => ({authorisationUrl: 'https://example.invalid/authorise'}),
    completeAuthorisation: async () => {
      throw new Error('not implemented in test adapter')
    },
    refreshCredentials: async () => {
      throw new Error('not implemented in test adapter')
    },
    revokeConnection: async () => {},
    getHealth: async () => ({status: 'not-checked', reasonCode: null, checkedAt: new Date(0).toISOString()}),
    ...overrides,
  }
}

describe('external mail v1 policy', () => {
  it('is device-direct, non-operational, and keeps no server mail copy or credential custody', () => {
    expect(EXTERNAL_MAIL_V1_CUSTODY).toEqual({
      mode: 'device-direct',
      operational: false,
      serverCredentialCustody: false,
      serverMailCopy: false,
      serverMailProxy: false,
      serverMailIndex: false,
      sync: 'pull-delta',
      instantPushGuaranteed: false,
    })
    for (const profile of listExternalMailProfiles()) {
      expect(profile.custody).toBe('device-direct')
      expect(profile.operational).toBe(false)
      expect(profile.permissionType).toBe('delegated-oauth')
    }
  })

  it('pins Gmail to modify for a full client and never to permanent deletion or other Google data', () => {
    const full = externalMailProfile('modula.google', 'mail-full')
    expect(full.scopes).toEqual(['https://www.googleapis.com/auth/gmail.modify'])
    expect(full.restrictedScopes).toBe(true)
    const readOnly = externalMailProfile('modula.google', 'mail-read-only')
    expect(readOnly.scopes).toEqual(['https://www.googleapis.com/auth/gmail.readonly'])
    // Read-only Gmail is still a restricted scope; it does not avoid
    // Google restricted-scope verification.
    expect(readOnly.restrictedScopes).toBe(true)
    expect(readOnly.externalGate).toBe(full.externalGate)
    for (const profile of [full, readOnly]) {
      expect(profile.scopes.join(' ')).not.toMatch(/mail\.google\.com|calendar|contacts|drive|gmail\.settings/)
    }
  })

  it('pins Microsoft to delegated mail only, with no calendar, contacts, files, or app permissions', () => {
    expect(externalMailProfile('modula.microsoft', 'mail-full').scopes).toEqual([
      'offline_access',
      'User.Read',
      'Mail.ReadWrite',
      'Mail.Send',
    ])
    expect(externalMailProfile('modula.microsoft', 'mail-read-only').scopes).toEqual([
      'offline_access',
      'User.Read',
      'Mail.Read',
    ])
    for (const profile of listExternalMailProfiles().filter(item => item.providerId === 'modula.microsoft')) {
      expect(profile.scopes.join(' ')).not.toMatch(/Calendars|Contacts|Files|MailboxSettings|Shared|\.All/)
    }
  })

  it('rejects unknown providers, unknown profiles, and any scope set that is not the named profile', () => {
    expect(() => externalMailProfile('modula.yahoo', 'mail-full')).toThrow(/Unknown external mail/)
    expect(() => externalMailProfile('modula.google', 'mail-admin')).toThrow(/Unknown external mail/)
    expect(() => externalMailProfile('', '')).toThrow(/Unknown external mail/)

    const gmail = externalMailProfile('modula.google', 'mail-full').scopes
    expect(() => assertExternalMailScopeSet('modula.google', 'mail-full', gmail)).not.toThrow()
    // Escalation, substitution, duplication, and silent narrowing all fail.
    expect(() =>
      assertExternalMailScopeSet('modula.google', 'mail-full', [...gmail, 'https://www.googleapis.com/auth/calendar']),
    ).toThrow(/exactly/)
    expect(() => assertExternalMailScopeSet('modula.google', 'mail-full', ['https://mail.google.com/'])).toThrow(/exactly/)
    expect(() => assertExternalMailScopeSet('modula.google', 'mail-full', [...gmail, ...gmail])).toThrow(/exactly/)
    expect(() => assertExternalMailScopeSet('modula.google', 'mail-full', [])).toThrow(/exactly/)
    expect(() =>
      assertExternalMailScopeSet('modula.microsoft', 'mail-read-only', [
        'offline_access',
        'User.Read',
        'Mail.ReadWrite.Shared',
      ]),
    ).toThrow(/exactly/)
  })

  it('carries no credential material in the policy', () => {
    const serialised = JSON.stringify({custody: EXTERNAL_MAIL_V1_CUSTODY, profiles: listExternalMailProfiles()})
    expect(serialised).not.toMatch(/clientSecret|appPassword|accessToken|refreshToken|privateKey/)
  })
})

describe('connector authorisation scope boundary', () => {
  it('rejects every client-supplied scope field and accepts an ordinary authorise body', () => {
    expect(() => assertNoClientSuppliedConnectorScopes({scopes: ['https://mail.google.com/']})).toThrow(/server-owned/)
    expect(() => assertNoClientSuppliedConnectorScopes({scopes: []})).toThrow(/server-owned/)
    expect(() => assertNoClientSuppliedConnectorScopes({scope: 'Mail.ReadWrite'})).toThrow(/server-owned/)
    expect(() => assertNoClientSuppliedConnectorScopes({oauthScopes: ['read:user']})).toThrow(/server-owned/)
    expect(() => assertNoClientSuppliedConnectorScopes({redirectUri: 'https://example.invalid/callback'})).not.toThrow()
    expect(() => assertNoClientSuppliedConnectorScopes({})).not.toThrow()
    expect(() => assertNoClientSuppliedConnectorScopes(null)).not.toThrow()
    expect(() => assertNoClientSuppliedConnectorScopes(undefined)).not.toThrow()
  })

  it('refuses to register any server-side mail adapter, however it is labelled', () => {
    const declarations: Array<Partial<TrustedConnectorProviderAdapter>> = [
      // Honest mail capability.
      {providerId: 'modula.google', capabilities: ['email.messages.read'], oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly']},
      // Mail scope hiding behind a calendar capability.
      {providerId: 'modula.google', capabilities: ['calendar.events.read'], oauthScopes: ['https://www.googleapis.com/auth/gmail.modify']},
      // Permanent-deletion Gmail scope.
      {providerId: 'modula.google', capabilities: ['calendar.events.read'], oauthScopes: ['https://mail.google.com/']},
      // Microsoft delegated and shared mail, and protocol mail scopes.
      {providerId: 'modula.microsoft', capabilities: ['identity.profile.read'], oauthScopes: ['User.Read', 'Mail.Send']},
      {providerId: 'modula.microsoft', capabilities: ['identity.profile.read'], oauthScopes: ['https://graph.microsoft.com/Mail.ReadWrite.Shared']},
      {providerId: 'modula.microsoft', capabilities: ['identity.profile.read'], oauthScopes: ['https://outlook.office.com/IMAP.AccessAsUser.All']},
      {providerId: 'modula.microsoft', capabilities: ['identity.profile.read'], oauthScopes: ['SMTP.Send']},
      // Mailbox settings and generic protocol shapes.
      {providerId: 'modula.microsoft', capabilities: ['identity.profile.read'], oauthScopes: ['MailboxSettings.ReadWrite']},
      {providerId: 'modula.generic-rest', capabilities: ['rest.request.execute.reviewed'], oauthScopes: ['imap.read']},
      // Email capability with an innocuous-looking scope.
      {providerId: 'modula.generic-rest', capabilities: ['email.messages.send'], oauthScopes: ['read:user']},
    ]
    for (const declaration of declarations) {
      const registry = new TrustedConnectorAdapterRegistry()
      expect(() => registry.register(adapter(declaration)), JSON.stringify(declaration)).toThrow(/device-direct/)
      expect(registry.listProviderIds()).toEqual([])
    }
  })

  it('rejects malformed adapter declarations', () => {
    const declarations: Array<Partial<TrustedConnectorProviderAdapter>> = [
      {capabilities: []},
      {capabilities: ['source-control.repositories.read', 'source-control.repositories.read']},
      {capabilities: ['source-control.*']},
      {capabilities: ['not a capability']},
      {oauthScopes: []},
      {oauthScopes: ['read:user', 'read:user']},
      {oauthScopes: ['*']},
      {oauthScopes: ['read:user repo']},
      {oauthScopes: [' read:user']},
      {oauthScopes: ['']},
    ]
    for (const declaration of declarations) {
      const registry = new TrustedConnectorAdapterRegistry()
      expect(() => registry.register(adapter(declaration)), JSON.stringify(declaration)).toThrow()
      expect(registry.listProviderIds()).toEqual([])
    }
  })

  it('still registers a reviewed non-mail adapter and freezes its declaration', () => {
    const registry = new TrustedConnectorAdapterRegistry()
    const github = adapter()
    registry.register(github)
    expect(registry.require('modula.github')).toBe(github)
    expect(Object.isFrozen(github.capabilities)).toBe(true)
    expect(Object.isFrozen(github.oauthScopes)).toBe(true)
    expect(() => registry.register(adapter())).toThrow(/already registered/)

    // Calendar-only Google and an OIDC identity claim are not mailbox access.
    const calendar = new TrustedConnectorAdapterRegistry()
    calendar.register(
      adapter({
        providerId: 'modula.google',
        capabilities: ['calendar.events.read'],
        oauthScopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.readonly'],
      }),
    )
    expect(calendar.listProviderIds()).toEqual(['modula.google'])
  })

  it('keeps an unconfigured provider disabled rather than inventing an adapter', () => {
    const registry = new TrustedConnectorAdapterRegistry()
    expect(() => registry.require('modula.google')).toThrow(/not configured/)
    expect(() => registry.require('modula.microsoft')).toThrow(/not configured/)
  })

  it('reports Google and Microsoft as not configured, non-operational, and without a trusted adapter', () => {
    const providers = loadGreenfieldConnectorProviderDefinitions()
    for (const provider of providers) {
      // No server adapter is registered for any metadata-only provider.
      expect(provider.adapterTrusted, provider.providerId).toBe(false)
      expect(provider.operational, provider.providerId).toBe(false)
      expect(provider.configuredStatus, provider.providerId).toBe('not-configured')
    }
    expect(providers.find(provider => provider.providerId === 'modula.google')).toBeTruthy()
    expect(providers.find(provider => provider.providerId === 'modula.microsoft')).toBeTruthy()
  })
})
