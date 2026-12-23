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
    authorisationMethod: 'oauth2',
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
    // Duplicate plus missing at the same length: length-and-membership alone
    // allowed these; real set equality must not.
    expect(() =>
      assertExternalMailScopeSet('modula.microsoft', 'mail-read-only', ['offline_access', 'offline_access', 'User.Read']),
    ).toThrow(/exactly/)
    expect(() =>
      assertExternalMailScopeSet('modula.microsoft', 'mail-full', ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.ReadWrite']),
    ).toThrow(/exactly/)
    expect(() =>
      assertExternalMailScopeSet('modula.microsoft', 'mail-full', ['Mail.Send', 'Mail.Send', 'Mail.Send', 'Mail.Send']),
    ).toThrow(/exactly/)
    // Order does not matter; the exact set still passes.
    expect(() =>
      assertExternalMailScopeSet('modula.microsoft', 'mail-full', ['Mail.Send', 'offline_access', 'Mail.ReadWrite', 'User.Read']),
    ).not.toThrow()
    // Profiles are frozen copies: a caller cannot widen one for the process.
    const readOnly = externalMailProfile('modula.microsoft', 'mail-read-only')
    expect(Object.isFrozen(readOnly)).toBe(true)
    expect(Object.isFrozen(readOnly.scopes)).toBe(true)
    expect(() => (readOnly.scopes as string[]).push('Mail.Send')).toThrow()
    expect(externalMailProfile('modula.microsoft', 'mail-read-only').scopes).not.toContain('Mail.Send')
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
    for (const body of [
      {Scopes: ['Mail.Read']},
      {oauth_scopes: 'Mail.Read'},
      {'requested-scopes': []},
      {options: {scopes: ['Mail.Read']}},
      {nested: {deep: {SCOPE: 'x'}}},
      [{scopes: ['Mail.Read']}],
      {items: [{oauthScopes: []}]},
    ]) {
      expect(() => assertNoClientSuppliedConnectorScopes(body), JSON.stringify(body)).toThrow(/server-owned/)
    }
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

  it('refuses every probed mailbox bypass spelling, case- and delimiter-insensitively', () => {
    const mailScopes = [
      // Microsoft static consent and Exchange: real permissions, plain sight.
      'https://graph.microsoft.com/.default',
      '.default',
      'https://outlook.office365.com/EWS.AccessAsUser.All',
      'EWS.AccessAsUser.All',
      'https://outlook.office.com/IMAP.AccessAsUser.All',
      // Colon and generic shapes.
      'urn:ietf:params:oauth:scope:mail',
      'imap:read',
      'scope:imap',
      'smtp:send',
      'mail',
      'mailbox.read',
      'inbox.read',
      'ZohoMail.messages.ALL',
      'jmap:mail',
      'pop3.read',
      'webmail.read',
      'exchange.read',
      // Differently cased.
      'mail.readwrite',
      'MAIL.READWRITE',
      'MaIl.SeNd',
      'mailboxsettings.readwrite',
      'https://outlook.office.com/mail.read',
      'GMAIL.MODIFY',
      'ews.accessasuser.all',
    ]
    for (const scope of mailScopes) {
      const registry = new TrustedConnectorAdapterRegistry()
      expect(
        () => registry.register(adapter({providerId: 'modula.microsoft', capabilities: ['identity.profile.read'], oauthScopes: [scope]})),
        scope,
      ).toThrow(/device-direct/)
      expect(registry.listProviderIds()).toEqual([])
    }
    // Joined or encoded scope strings are malformed, never parsed apart.
    for (const scope of ['User.Read,Mail.ReadWrite', 'User.Read+Mail.Read', 'User.Read;Mail.Read', 'User.Read|Mail.Read', 'Mail%2ERead', 'User.Read Mail.Read', 'User.Read\tMail.Read', 'scope=Mail.Read', 'User.Read&Mail.Read', 'User.Read?Mail.Read', 'User.Read#Mail.Read']) {
      const registry = new TrustedConnectorAdapterRegistry()
      expect(
        () => registry.register(adapter({providerId: 'modula.microsoft', capabilities: ['identity.profile.read'], oauthScopes: [scope]})),
        scope,
      ).toThrow(/invalid OAuth scope/)
    }
    // Mail capabilities however labelled, not just the literal email. prefix.
    for (const capability of ['mail.messages.read', 'inbox.messages.read', 'external-mail.read', 'messages.mail.read', 'email.messages.read', 'mailbox.read']) {
      const registry = new TrustedConnectorAdapterRegistry()
      expect(() => registry.register(adapter({capabilities: [capability]})), capability).toThrow(/device-direct/)
    }
    // Unknown pattern-shaped capabilities and unlisted scopes fail closed:
    // the allowlists, not the denylist, are the boundary.
    expect(() => new TrustedConnectorAdapterRegistry().register(adapter({capabilities: ['things.stuff.read']}))).toThrow(/unknown capability/)
    expect(() => new TrustedConnectorAdapterRegistry().register(adapter({oauthScopes: ['messages.read']}))).toThrow(/allowlist/)
    expect(() => new TrustedConnectorAdapterRegistry().register(adapter({oauthScopes: ['Calendars.Read.Shared']}))).toThrow(/allowlist/)
    expect(() => new TrustedConnectorAdapterRegistry().register(adapter({oauthScopes: ['https://www.googleapis.com/auth/drive']}))).toThrow(/allowlist/)
    // Differently cased allowlist entries are not the reviewed scope.
    expect(() => new TrustedConnectorAdapterRegistry().register(adapter({oauthScopes: ['USER.READ']}))).toThrow(/allowlist/)
    expect(() => new TrustedConnectorAdapterRegistry().register(adapter({oauthScopes: ['EMAIL']}))).toThrow(/device-direct/)
  })

  it('registers scopeless non-mail adapters honestly, by authorisation method', () => {
    const registry = new TrustedConnectorAdapterRegistry()
    registry.register(adapter({providerId: 'modula.nextcloud', authorisationMethod: 'api-key', capabilities: ['storage.files.read'], oauthScopes: []}))
    registry.register(adapter({providerId: 'modula.webhook', authorisationMethod: 'signed-webhook', capabilities: ['webhook.events.receive'], oauthScopes: []}))
    registry.register(adapter({providerId: 'modula.generic-rest', authorisationMethod: 'api-key', capabilities: ['rest.request.execute.reviewed'], oauthScopes: []}))
    // OAuth provider that configures access without a scope parameter.
    registry.register(adapter({providerId: 'modula.notion', authorisationMethod: 'oauth2', capabilities: ['documents.pages.read'], oauthScopes: []}))
    expect(registry.listProviderIds()).toEqual(['modula.generic-rest', 'modula.nextcloud', 'modula.notion', 'modula.webhook'])
    // A non-OAuth adapter may not smuggle OAuth scopes, and scopeless never
    // means mail capabilities pass.
    expect(() =>
      new TrustedConnectorAdapterRegistry().register(adapter({authorisationMethod: 'api-key', oauthScopes: ['read:user']})),
    ).toThrow(/Only an oauth2/)
    expect(() =>
      new TrustedConnectorAdapterRegistry().register(
        adapter({providerId: 'modula.nextcloud', authorisationMethod: 'api-key', capabilities: ['mail.messages.read'], oauthScopes: []}),
      ),
    ).toThrow(/device-direct/)
  })

  it('rejects malformed adapter declarations', () => {
    const declarations: Array<Partial<TrustedConnectorProviderAdapter>> = [
      {capabilities: []},
      {capabilities: ['source-control.repositories.read', 'source-control.repositories.read']},
      {capabilities: ['source-control.*']},
      {capabilities: ['not a capability']},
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
    const registered = registry.require('modula.github')
    expect(registered.providerId).toBe('modula.github')
    expect(Object.isFrozen(registered)).toBe(true)
    expect(Object.isFrozen(registered.capabilities)).toBe(true)
    expect(Object.isFrozen(registered.oauthScopes)).toBe(true)
    // Mutating or replacing properties on the original afterwards cannot
    // widen the registered declaration.
    ;(github.capabilities as string[]).push('mail.messages.read')
    ;(github as {oauthScopes: readonly string[]}).oauthScopes = ['Mail.ReadWrite']
    expect(registry.require('modula.github').capabilities).toEqual(['source-control.repositories.read'])
    expect(registry.require('modula.github').oauthScopes).toEqual(['read:user'])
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
    // Server metadata never advertises external mail: no email kind,
    // capability, draft action, message sync, or gmail webhook.
    for (const provider of providers) {
      expect(provider.connectorKinds, provider.providerId).not.toContain('email')
      expect(provider.capabilities.join(' '), provider.providerId).not.toMatch(/email\.|mail/)
      expect(provider.supportedActions.map(item => item.actionId).join(' '), provider.providerId).not.toMatch(/email\./)
      expect(provider.webhook.eventTypes.join(' '), provider.providerId).not.toMatch(/gmail/)
    }
    for (const id of ['modula.google', 'modula.microsoft']) {
      const provider = providers.find(item => item.providerId === id)!
      expect(provider.sync.resourceKinds).not.toContain('message')
    }
  })
})
