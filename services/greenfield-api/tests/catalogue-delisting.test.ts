/**
 * Catalogue delisting (Q7, migration 187 provisional): a reversible,
 * audited operator episode that removes a catalogue row from every
 * discovery surface without modifying the row, its publication state,
 * or anyone's installation.
 *
 * Direct row seeding only, mirroring catalogue-truth: no publication
 * flow, no signing, no grants, no HTTP server. Published module
 * releases cannot be seeded directly (the publication-authority
 * triggers rightly refuse), so the release half of the registry filter
 * is the same delisted-id set exercised here on placeholders, and the
 * legacy published-extension read is exercised for real. The three
 * real Q7 placeholders are only read, never mutated, so this suite
 * cannot change what a later suite in the same disposable database
 * sees. DB-backed parts skip without MODULA_TEST_DATABASE_URL.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {SearchRepository} from '../src/domains/search/repository.js'
import {parseSearchRequest} from '../src/domains/search/query-parser.js'
import {ExtensionRegistry} from '../src/extensions/extension-registry.js'
import {ExtensionLifecycleService} from '../src/extensions/lifecycle-service.js'
import {GreenfieldCatalogueDelistingService} from '../src/modules/catalogue-delisting.js'
import {GreenfieldModuleRegistryService} from '../src/modules/registry-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const limits = {
  minQueryLength: 1, maxQueryLength: 200, defaultLimit: 20, maxLimit: 50,
  maxEntityTypes: 7, maxTags: 10, timeoutMs: 5000, recentLimit: 10,
}

describeIfDb('catalogue delisting, integration', () => {
  let db: ModulaDb
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const token = `delist${suffix}`
  const ns = `${token}.modula`
  const hiddenId = `${ns}.hidden`
  const keptId = `${ns}.kept`
  const actor = `delist-actor-${suffix}`
  const secondActor = `delist-actor-b-${suffix}`

  async function seedPlanned(id: string, name: string) {
    const now = new Date()
    await db.insertInto('greenfield_extension_catalogue').values({
      extension_id: `cat-${id}`, slug: id, kind: 'module', name,
      description: 'Planned first-party module placeholder', version: '0.0.0',
      publisher: 'Modula', trust: 'untrustedManifest', permissions: jsonb([]),
      compatibility: jsonb({}), manifest: jsonb({state: 'planned', moduleId: id, notInstallable: true}),
      catalogue_status: 'unavailable', executable: false, created_at: now, updated_at: now,
    } as never).execute()
    // A published legacy extension version under the same slug, so the
    // /v1/extensions and browser-extension read has something to lose.
    await db.insertInto('greenfield_extensions').values({
      extension_id: `ext-${id}`, slug: id, publisher_account_id: null,
      status: 'published', created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_extension_versions').values({
      extension_version_id: `extver-${id}`, extension_id: `ext-${id}`, version: '1.0.0',
      manifest: jsonb({name}), status: 'published', created_at: now,
    }).execute()
    // A stale active search document: delisting must hide it on the
    // read, before any reindex tombstones it.
    await new SearchRepository(db).upsertDocument({
      documentId: `module:${id}`, schemaVersion: '1.0.0', entityType: 'module', entityId: id,
      sourceVersion: Date.now(), title: name, body: name, summary: name,
      keywords: [token], tags: [], visibility: 'public', status: 'active', language: 'en',
      createdAt: now.toISOString(), updatedAt: now.toISOString(), indexedAt: now.toISOString(),
      metadata: {publisher: 'Modula', status: 'planned'},
    })
  }

  async function visible() {
    const registry = new GreenfieldModuleRegistryService(db)
    const search = new SearchRepository(db)
    const [listed, legacy, published, found, suggestions] = await Promise.all([
      registry.listModules({productKind: 'all', q: token}),
      new ExtensionLifecycleService(db).listCatalogue(),
      new ExtensionRegistry(db).listPublished(),
      search.search(
        parseSearchRequest({query: token, entityTypes: ['module']}, limits),
        {actorId: null, accountId: null, capabilities: [], requestId: `req-${suffix}`, correlationId: `req-${suffix}`},
        limits,
      ),
      search.suggestions({query: token, accountId: null, actorId: null, limit: 20}),
    ])
    return {
      registry: listed.items.map(item => item.moduleId),
      legacy: legacy.map(row => row.slug),
      published: published.map(row => row.slug),
      search: found.rows.map(row => row.entityId),
      searchTotal: found.totals.module,
      suggestions: suggestions.map(item => item.entityId),
    }
  }

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const now = new Date()
    for (const [index, accountId] of [actor, secondActor].entries()) {
      await db.insertInto('greenfield_accounts').values({
        account_id: accountId, primary_handle: `delist${index}${suffix}`,
        status: 'active', created_at: now, updated_at: now,
      }).execute()
    }
    await seedPlanned(hiddenId, `${token} Hidden`)
    await seedPlanned(keptId, `${token} Kept`)
  }, 180_000)

  afterAll(async () => { await db?.destroy() })

  it('fresh database: the Q7 placeholders still seed, and nothing is delisted by the migration', async () => {
    const rows = await db.selectFrom('greenfield_extension_catalogue')
      .select(['slug', 'catalogue_status', 'version'])
      .where('slug', 'in', ['digital.modula.crm', 'digital.modula.gaia-atlas', 'digital.modula.tasks'])
      .execute()
    expect(rows).toHaveLength(3)
    for (const row of rows) expect(row).toMatchObject({catalogue_status: 'unavailable', version: '0.0.0'})
    const episodes = await db.selectFrom('greenfield_catalogue_delistings')
      .innerJoin('greenfield_extension_catalogue', 'greenfield_extension_catalogue.extension_id', 'greenfield_catalogue_delistings.extension_id')
      .select('greenfield_extension_catalogue.slug')
      .where('greenfield_extension_catalogue.slug', 'in', ['digital.modula.crm', 'digital.modula.gaia-atlas', 'digital.modula.tasks'])
      .execute()
    expect(episodes).toEqual([])
  })

  it('a reason and a real catalogue row are mandatory', async () => {
    const service = new GreenfieldCatalogueDelistingService(db)
    await expect(service.delist(actor, hiddenId, '  ')).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.delist(actor, hiddenId, 'x'.repeat(501))).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.delist(actor, `${ns}.missing`, 'no such row')).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(service.relist(actor, hiddenId, 'not delisted yet')).rejects.toMatchObject({code: 'CONFLICT'})
  })

  it('delisting removes every discovery surface, keeps the neighbour, and audits actor, reason and time', async () => {
    const before = await visible()
    expect(before.registry).toEqual(expect.arrayContaining([hiddenId, keptId]))
    expect(before.search).toEqual(expect.arrayContaining([hiddenId, keptId]))

    const service = new GreenfieldCatalogueDelistingService(db)
    const episode = await service.delist(actor, hiddenId, 'Planned placeholder, not a product (Q7)')
    expect(episode).toMatchObject({
      slug: hiddenId, reason: 'Planned placeholder, not a product (Q7)',
      delistedByAccountId: actor, relistedAt: null, relistedByAccountId: null,
    })
    expect(Date.parse(episode.delistedAt)).toBeGreaterThan(0)
    await expect(service.delist(secondActor, hiddenId, 'again')).rejects.toMatchObject({code: 'CONFLICT'})

    const after = await visible()
    for (const surface of [after.registry, after.legacy, after.published, after.search, after.suggestions]) {
      expect(surface).not.toContain(hiddenId)
      expect(surface).toContain(keptId)
    }
    // Totals use the same predicate as the page, so they cannot count
    // a product the page refuses to show.
    expect(after.searchTotal).toBe(after.search.length)

    const registry = new GreenfieldModuleRegistryService(db)
    await expect(registry.getModule(hiddenId)).rejects.toMatchObject({code: 'NOT_FOUND'})
    expect(await registry.listPublicVersions(hiddenId)).toEqual([])
    await expect(registry.getPublicVersionDetail(hiddenId, '1.0.0')).rejects.toMatchObject({code: 'NOT_FOUND'})
    expect((await registry.getModule(keptId) as Record<string, unknown>).moduleId).toBe(keptId)

    // The catalogue row is untouched: that is what makes relisting exact.
    const row = await db.selectFrom('greenfield_extension_catalogue')
      .select(['catalogue_status', 'version', 'executable'])
      .where('slug', '=', hiddenId).executeTakeFirstOrThrow()
    expect(row).toEqual({catalogue_status: 'unavailable', version: '0.0.0', executable: false})
  })

  it('relisting restores exactly what was there and keeps the whole history', async () => {
    const service = new GreenfieldCatalogueDelistingService(db)
    const closed = await service.relist(secondActor, hiddenId, 'It became a real product')
    expect(closed).toMatchObject({
      slug: hiddenId, delistedByAccountId: actor,
      relistReason: 'It became a real product', relistedByAccountId: secondActor,
    })
    expect(Date.parse(closed.relistedAt!)).toBeGreaterThanOrEqual(Date.parse(closed.delistedAt))
    await expect(service.relist(actor, hiddenId, 'again')).rejects.toMatchObject({code: 'CONFLICT'})

    const restored = await visible()
    for (const surface of [restored.registry, restored.legacy, restored.published, restored.search]) {
      expect(surface).toEqual(expect.arrayContaining([hiddenId, keptId]))
    }

    // A second episode is a new row, never an overwrite of the first.
    await service.delist(actor, hiddenId, 'Placeholder again')
    const history = await service.history(hiddenId)
    expect(history.delisted).toBe(true)
    expect(history.episodes).toHaveLength(2)
    expect(history.episodes[0]).toMatchObject({reason: 'Placeholder again', relistedAt: null})
    expect(history.episodes[1]).toMatchObject({relistReason: 'It became a real product'})
    await service.relist(actor, hiddenId, 'Leave the disposable database as found')
  })
})
