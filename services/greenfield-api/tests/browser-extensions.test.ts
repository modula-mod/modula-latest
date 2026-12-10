import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  browserExtensionsCapabilities,
  toBrowserExtensionCatalogueItem,
  type BrowserExtensionCatalogueItem,
} from '../src/extensions/browser-extensions.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

describeIf('Browser-extension aliases (SERVER-REQUIREMENTS §4.1)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4023'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4023'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    runSuffix = Date.now().toString(36)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  // Catalogue trust cannot be assigned through ordinary SQL: migration 093's
  // publication guard only allows privileged trust on a row that exactly
  // matches an authoritative published release. The trusted=true path is
  // therefore exercised against a migration-seeded first-party catalogue row
  // (`modula.core.composerTools`, trust `firstParty`, status `active`), and
  // the untrusted path against an `untrustedManifest` row, which the guard
  // permits for unpublished projections.
  async function seedPublished(
    slug: string,
    manifest: Record<string, unknown>,
    catalogue: 'seed' | 'untrusted' | null,
    version = '1.0.0',
  ) {
    const now = new Date()
    const extensionId = `bext-${slug}`
    await db
      .insertInto('greenfield_extensions')
      .values({extension_id: extensionId, slug, publisher_account_id: null, status: 'published', created_at: now, updated_at: now})
      .onConflict(oc => oc.column('extension_id').doNothing())
      .execute()
    await db
      .insertInto('greenfield_extension_versions')
      .values({
        extension_version_id: `bext-version-${slug}-${version}`,
        extension_id: extensionId,
        version,
        manifest,
        status: 'published',
        created_at: now,
      })
      // Fixed slugs (modula.core.composerTools) collide on a re-run against
      // the same disposable DB; the seeded rows are deterministic, so a
      // re-run is a no-op. (CI gets a fresh Postgres per run.)
      .onConflict(oc => oc.column('extension_version_id').doNothing())
      .execute()
    if (catalogue === 'untrusted') {
      await db
        .insertInto('greenfield_extension_catalogue')
        .values({
          extension_id: extensionId,
          slug,
          kind: 'plugin',
          name: (manifest.name as string) ?? slug,
          description: 'Browser-extension test seed',
          version: '1.0.0',
          publisher: 'Modula',
          trust: 'untrustedManifest',
          permissions: [],
          compatibility: {},
          manifest: {},
          catalogue_status: 'inactive',
          executable: false,
          distribution_model: 'free',
          entitlement_id: null,
          created_at: now,
          updated_at: now,
        })
        .execute()
    }
  }

  it('probe returns enabled:false with schemaVersion 1 (200, not 404) when nothing is published', async () => {
    const probe = await app.inject({method: 'GET', url: '/v1/browser-extensions/capabilities'})
    expect(probe.statusCode).toBe(200)
    expect(probe.json().data).toEqual({enabled: false, schemaVersion: 1})

    const catalogue = await app.inject({method: 'GET', url: '/v1/browser-extensions'})
    expect(catalogue.statusCode).toBe(200)
    expect(catalogue.json().data).toEqual({items: []})
  })

  it('catalogue projects a trusted first-party published extension into the app shape', async () => {
    // `modula.core.composerTools` is a migration-seeded catalogue row with
    // trust `firstParty`; publishing a version under that slug lights it up.
    const slug = 'modula.core.composerTools'
    await seedPublished(
      slug,
      {
        name: 'Composer Tools',
        version: '1.0.0',
        declarativeNetRequest: [{id: 1, action: {type: 'block'}}],
        hostPermissions: ['https://*/*'],
      },
      'seed',
    )

    const catalogue = await app.inject({method: 'GET', url: '/v1/browser-extensions'})
    expect(catalogue.statusCode).toBe(200)
    const items = catalogue.json().data.items as BrowserExtensionCatalogueItem[]
    const item = items.find(entry => entry.id === slug)
    expect(item).toEqual({
      id: slug,
      name: 'Composer Tools',
      version: '1.0.0',
      schemaVersion: 1,
      // Legacy fields project through to the native shape: hostPermissions
      // become matches, declarativeNetRequest becomes blockRules (B1/B3).
      matches: ['https://*/*'],
      blockRules: [{id: 1, action: {type: 'block'}}],
      declarativeNetRequest: [{id: 1, action: {type: 'block'}}],
      hostPermissions: ['https://*/*'],
      trusted: true,
    })

    // B-D2: trust alone is not host-loadable. With no verified release
    // signature the native host drops the item, so the probe honestly
    // reports enabled:false even for a trusted first-party item.
    const probe = await app.inject({method: 'GET', url: '/v1/browser-extensions/capabilities'})
    expect(probe.statusCode).toBe(200)
    expect(probe.json().data).toEqual({enabled: false, schemaVersion: 1})
  })

  it('catalogue projects the native manifest shape from a browser section (B1–B3)', async () => {
    // A published version carrying a `browser` section projects the exact
    // shape the native decoder requires (matches, blockRules, css,
    // pageActions, reader, publisherName, summary). Without a release row
    // there is no verified signature, so reviewStatus / signature stay
    // absent and the native would drop the item (fail closed) even though
    // the server-side trust flag is true.
    const slug = 'modula.core.composerTools'
    await seedPublished(
      slug,
      {
        name: 'Composer Tools',
        version: '1.1.0',
        description: 'Composer tools with a tracker-block browser extension.',
        publisher: {displayName: 'Modula'},
        browser: {
          matches: ['*.example.com', 'example.org'],
          blockRules: [{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}],
          css: 'body { font-family: serif; }',
          pageActions: [{id: 'open-reader', title: 'Open in Reader', kind: 'share_to_modula'}],
          reader: {hideImages: true, font: 'serif'},
          publisherName: 'Modula',
          summary: 'Blocks known tracker hosts.',
        },
      },
      'seed',
      '1.1.0',
    )

    const catalogue = await app.inject({method: 'GET', url: '/v1/browser-extensions'})
    expect(catalogue.statusCode).toBe(200)
    const items = catalogue.json().data.items as BrowserExtensionCatalogueItem[]
    const item = items.find(entry => entry.id === slug && entry.version === '1.1.0')
    expect(item).toEqual({
      id: slug,
      name: 'Composer Tools',
      version: '1.1.0',
      schemaVersion: 1,
      matches: ['*.example.com', 'example.org'],
      blockRules: [{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}],
      css: 'body { font-family: serif; }',
      pageActions: [{id: 'open-reader', title: 'Open in Reader', kind: 'share_to_modula'}],
      reader: {hideImages: true, font: 'serif'},
      publisherName: 'Modula',
      summary: 'Blocks known tracker hosts.',
      declarativeNetRequest: [],
      hostPermissions: [],
      trusted: true,
    })
    expect(item?.reviewStatus).toBeUndefined()
    expect(item?.signature).toBeUndefined()
  })

  it('untrusted and catalogue-less published versions are present but not trusted', async () => {
    const untrustedSlug = `bext-untrusted-${runSuffix}`
    const orphanSlug = `bext-orphan-${runSuffix}`
    await seedPublished(
      untrustedSlug,
      {name: 'Untrusted', version: '1.0.0', declarativeNetRequest: [{id: 1}], hostPermissions: ['https://*/*']},
      'untrusted',
    )
    await seedPublished(orphanSlug, {name: 'Orphan', version: '2.0.0', browser: {matches: ['*.example.com']}}, null)

    const catalogue = await app.inject({method: 'GET', url: '/v1/browser-extensions'})
    expect(catalogue.statusCode).toBe(200)
    const items = catalogue.json().data.items as BrowserExtensionCatalogueItem[]
    const untrusted = items.find(entry => entry.id === untrustedSlug)
    const orphan = items.find(entry => entry.id === orphanSlug)
    expect(untrusted).toMatchObject({name: 'Untrusted', version: '1.0.0', trusted: false})
    expect(untrusted?.declarativeNetRequest).toEqual([{id: 1}])
    expect(untrusted?.hostPermissions).toEqual(['https://*/*'])
    expect(orphan).toMatchObject({name: 'Orphan', version: '1.0.0', trusted: false})
  })

  it('never projects a non-browser manifest, and projects only the latest version per slug (B-D2)', async () => {
    const plainSlug = 'digital.modula.vault-notes'
    await seedPublished(plainSlug, {name: 'Vault Notes', version: '9.9.9'}, 'seed', '9.9.9')
    const dupSlug = 'modula.core.composerTools'
    const catalogue = await app.inject({method: 'GET', url: '/v1/browser-extensions'})
    expect(catalogue.statusCode).toBe(200)
    const items = catalogue.json().data.items as BrowserExtensionCatalogueItem[]
    // A plain module manifest (no browser section, no legacy browser fields)
    // must not become a phantom installable browser extension.
    expect(items.find(entry => entry.id === plainSlug)).toBeUndefined()
    // Duplicate per-version rows collapse to the latest published version.
    const dupVersions = items.filter(entry => entry.id === dupSlug).map(entry => entry.version)
    expect(dupVersions).toEqual(['1.1.0'])
  })

  it('catalogue reuses the existing /v1/extensions handler rows', async () => {
    const legacy = await app.inject({method: 'GET', url: '/v1/extensions'})
    expect(legacy.statusCode).toBe(200)
    const rows = legacy.json().data as Array<{slug: string; version: string}>
    expect(rows.some(row => row.slug === 'modula.core.composerTools' && row.version === '1.0.0')).toBe(true)
    expect(rows.some(row => row.slug === `bext-untrusted-${runSuffix}`)).toBe(true)
  })

  it('probe semantics are a pure function of trusted items', () => {
    expect(browserExtensionsCapabilities([])).toEqual({enabled: false, schemaVersion: 1})
    const untrusted: BrowserExtensionCatalogueItem = {
      id: 'x',
      name: 'X',
      version: '1.0.0',
      schemaVersion: 1,
      matches: [],
      blockRules: [],
      declarativeNetRequest: [],
      hostPermissions: [],
      trusted: false,
    }
    expect(browserExtensionsCapabilities([untrusted])).toEqual({enabled: false, schemaVersion: 1})
    // B-D2: trusted-but-unsigned is not host-loadable; trusted + approved
    // verified signature is.
    expect(browserExtensionsCapabilities([{...untrusted, trusted: true}])).toEqual({enabled: false, schemaVersion: 1})
    expect(
      browserExtensionsCapabilities([{...untrusted, trusted: true, reviewStatus: 'approved', signature: 'sig'}]),
    ).toEqual({enabled: true, schemaVersion: 1})
    expect(toBrowserExtensionCatalogueItem({slug: 's', version: '1.0.0', manifest: {name: 'N'}}, null)).toEqual({
      id: 's',
      name: 'N',
      version: '1.0.0',
      schemaVersion: 1,
      matches: [],
      blockRules: [],
      declarativeNetRequest: [],
      hostPermissions: [],
      trusted: false,
    })
    expect(
      toBrowserExtensionCatalogueItem({slug: 's', version: '1.0.0', manifest: null}, 'verifiedPublisher').trusted,
    ).toBe(true)
    expect(
      toBrowserExtensionCatalogueItem({slug: 's', version: '1.0.0', manifest: null}, 'firstParty').trusted,
    ).toBe(true)
    expect(
      toBrowserExtensionCatalogueItem({slug: 's', version: '1.0.0', manifest: null}, 'reviewedCommunity').trusted,
    ).toBe(false)
  })
})
