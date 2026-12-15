/**
 * Catalogue truth (SERVER-CONTRACTS audit 2026-12-11, findings 1/2/4/7):
 * public reads never serve unpublished releases or their MPS manifests,
 * catalogue pagination is a real cursor, panel/extension are kinds in code
 * as well as in the DB, and there is one product rating.
 *
 * Direct row seeding only (mirroring module-reviews): no publication flow,
 * no signing, no grants, no HTTP server. DB-backed parts skip without
 * MODULA_TEST_DATABASE_URL.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {DEVELOPER_PRODUCT_KINDS} from '@modula/api-contracts'
import {GREENFIELD_REGISTRY_PRODUCT_KINDS} from '@modula/greenfield-module-registry-contracts'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  aggregateRatingSignals, cataloguePage, compareText, decodeCatalogueCursor,
  canonicalProductRating, encodeCatalogueCursor, isPublicRelease, selectPublicRelease,
} from '../src/modules/catalogue-truth.js'
import {GubicLobbyHub} from '../src/gubic/lobby-hub.js'
import {GubicPlayService} from '../src/gubic/play-service.js'
import {GreenfieldModuleMarketplaceService} from '../src/modules/marketplace-service.js'
import {GreenfieldModuleRegistryService} from '../src/modules/registry-service.js'
import {GreenfieldMpsIngestService} from '../src/product-standard/ingest-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const at = (hour: number) => new Date(Date.UTC(2026, 11, 11, hour))

describe('catalogue truth, pure rules', () => {
  it('only published history is public', () => {
    expect(['published', 'superseded'].map(releaseState => isPublicRelease({releaseState}))).toEqual([true, true])
    for (const state of ['draft', 'pendingReview', 'verified']) {
      expect(isPublicRelease({releaseState: state, publishedAt: at(1)}), state).toBe(false)
    }
    // A revocation must stay readable — but only for a release that published.
    for (const state of ['quarantined', 'revoked']) {
      expect(isPublicRelease({releaseState: state, publishedAt: at(1)}), state).toBe(true)
      expect(isPublicRelease({releaseState: state, publishedAt: null}), state).toBe(false)
    }
  })

  it('selection: published on any channel before history, unpublished never shadows', () => {
    // Newest-version-first, as listVersions returns them.
    const release = (version: string, releaseState: string, releaseChannel: string, publishedAt: Date | null = at(1)) =>
      ({version, releaseState, releaseChannel, publishedAt})
    // The review blocker: a never-published quarantined stable (and a
    // superseded stable behind it) must not become the detail page of a
    // product whose published beta is live.
    expect(selectPublicRelease([
      release('9.0.0', 'quarantined', 'stable', null),
      release('8.0.0', 'superseded', 'stable'),
      release('1.0.0', 'published', 'beta'),
    ])?.version).toBe('1.0.0')
    // Once-published quarantined history loses to a live release too,
    // whatever the channels.
    expect(selectPublicRelease([
      release('9.0.0', 'quarantined', 'stable'),
      release('1.0.0', 'published', 'dev'),
    ])?.version).toBe('1.0.0')
    // Stable first within published, then newest version within a rank.
    expect(selectPublicRelease([
      release('2.0.0', 'published', 'beta'),
      release('1.0.0', 'published', 'stable'),
    ])?.version).toBe('1.0.0')
    expect(selectPublicRelease([
      release('2.0.0', 'published', 'beta'),
      release('1.0.0', 'published', 'rc'),
    ])?.version).toBe('2.0.0')
    // No live release: the once-published quarantined card still opens,
    // ahead of superseded/revoked history.
    expect(selectPublicRelease([
      release('8.0.0', 'superseded', 'stable'),
      release('7.0.0', 'revoked', 'stable'),
      release('1.0.0', 'quarantined', 'beta'),
    ])?.version).toBe('1.0.0')
    // Nothing public at all.
    expect(selectPublicRelease([
      release('9.0.0', 'quarantined', 'stable', null),
      release('8.0.0', 'pendingReview', 'stable', null),
      release('7.0.0', 'revoked', 'stable', null),
    ])).toBeUndefined()
  })

  it('panel and extension are kinds in every code vocabulary', () => {
    expect(GREENFIELD_REGISTRY_PRODUCT_KINDS).toContain('panel')
    expect(GREENFIELD_REGISTRY_PRODUCT_KINDS).toContain('extension')
    expect(DEVELOPER_PRODUCT_KINDS).toContain('panel')
    expect(DEVELOPER_PRODUCT_KINDS).toContain('extension')
    for (const kind of GREENFIELD_REGISTRY_PRODUCT_KINDS) expect(DEVELOPER_PRODUCT_KINDS).toContain(kind)
  })

  it('cursors round-trip, and garbage or another list cursor is an error, not page one', () => {
    const cursor = encodeCatalogueCursor('registry', {key: 'a.b', id: 'a.b'})
    expect(decodeCatalogueCursor(cursor, 'registry')).toEqual({key: 'a.b', id: 'a.b'})
    expect(decodeCatalogueCursor(undefined, 'registry')).toBeNull()
    expect(decodeCatalogueCursor('', 'registry')).toBeNull()
    // The old fake cursor was String(limit): it must not silently restart.
    for (const bad of ['50', '!!!', cursor]) {
      expect(() => decodeCatalogueCursor(bad, bad === cursor ? 'gubic:title' : 'registry')).toThrowError(expect.objectContaining({code: 'INVALID_CURSOR'}))
    }
  })

  it('keyset pages cover the list exactly once, even when the cursor item vanished', () => {
    const all = ['a', 'b', 'c', 'd', 'e']
    const page = (items: string[], cursor: string | null) => cataloguePage(items, {
      scope: 'registry', limit: 2, cursor: decodeCatalogueCursor(cursor ?? undefined, 'registry'),
      cursorFor: id => ({key: id, id}), compareToCursor: (id, after) => compareText(id, after.id),
    })
    const first = page(all, null)
    const second = page(all.filter(id => id !== 'b'), first.nextCursor)
    const third = page(all, second.nextCursor)
    expect([first.items, second.items, third.items]).toEqual([['a', 'b'], ['c', 'd'], ['e']])
    expect(third.nextCursor).toBeNull()
  })

  it('one rating per account: most recent signal wins, a review wins a tie', () => {
    const rating = aggregateRatingSignals([
      {accountId: 'a', rating: 5, updatedAt: at(1), source: 'rating'},
      {accountId: 'a', rating: 2, updatedAt: at(2), source: 'review'},
      {accountId: 'a', rating: 4, updatedAt: at(0), source: 'review'},
      {accountId: 'b', rating: 5, updatedAt: at(1), source: 'rating'},
      {accountId: 'b', rating: 3, updatedAt: at(1), source: 'review'},
      {accountId: 'c', rating: 9, updatedAt: at(1), source: 'rating'},
    ])
    expect(rating).toMatchObject({count: 2, average: 2.5, distribution: {1: 0, 2: 1, 3: 1, 4: 0, 5: 0}})
    expect(aggregateRatingSignals([])).toMatchObject({count: 0, average: null, updatedAt: null})
  })
})

describeIfDb('catalogue truth, integration', () => {
  let db: ModulaDb
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const ns = `truth${suffix}.modula`
  const productId = `${ns}.product`
  const quarantinedId = `${ns}.quarantined${suffix}`
  const publisherId = `truth-publisher-${suffix}`
  const accounts = [`truth-a-${suffix}`, `truth-b-${suffix}`]

  const manifest = (id: string, version: string) => ({
    moduleId: id, name: `Truth ${id}`, description: 'Catalogue truth fixture', version,
    manifestVersion: 1,
    publisher: {publisherId, displayName: 'Truth Fixture'},
    compatibility: {platforms: ['ios'], minHostVersion: '1.0.0'},
    permissions: [], contributions: {}, dependencies: [],
    license: {status: 'firstParty'}, trust: {requestedLevel: 'firstParty'},
    marketplace: {category: `Truth${suffix}`},
  })

  async function seedRelease(id: string, version: string, state: string, channel = 'stable') {
    const now = new Date()
    const extensionId = `ext-${id}`
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId, slug: id, publisher_account_id: null, status: 'pendingReview', created_at: now, updated_at: now,
    }).onConflict(oc => oc.column('extension_id').doNothing()).execute()
    const extensionVersionId = `extver-${id}-${version}`
    const moduleVersionId = `modver-${id}-${version}`
    await db.insertInto('greenfield_extension_versions').values({
      extension_version_id: extensionVersionId, extension_id: extensionId, version,
      manifest: jsonb(manifest(id, version)), status: 'pendingReview', created_at: now,
    }).execute()
    await db.insertInto('greenfield_module_versions').values({
      module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: id, version,
      publisher_id: publisherId, manifest: jsonb(manifest(id, version)), status: 'pendingReview', created_at: now, updated_at: now,
    }).execute()
    const releaseId = `rel-${id}-${version}`
    await db.insertInto('greenfield_module_releases').values({
      release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId,
      extension_version_id: extensionVersionId, module_id: id, version, publisher_id: publisherId,
      release_state: state as never, release_channel: channel as never,
      source_repository: 'modula-test/catalogue-truth', source_commit: 'a'.repeat(40),
      manifest_path: 'modula.module.json', manifest_sha256: 'b'.repeat(64), release_sha256: null,
      signature_key_id: null, signature: null, compatibility: jsonb({platforms: ['ios']}),
      license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module',
      extension_product: jsonb({}), published_at: state === 'pendingReview' ? null : now,
      quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now,
    } as never).execute()
    return releaseId
  }

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const now = new Date()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId, display_name: 'Truth Fixture', website: null, status: 'verified',
      trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null,
    }).execute()
    for (const [index, accountId] of accounts.entries()) {
      await db.insertInto('greenfield_accounts').values({
        account_id: accountId, primary_handle: `truth${index}${suffix}`, status: 'active', created_at: now, updated_at: now,
      }).execute()
    }
    // One unpublished product. Published rows cannot be seeded directly
    // (the publication-authority triggers rightly refuse, and this suite
    // does not go near that path), so the published side is pinned by the
    // pure state rules above and the existing registry suites; the leak
    // itself — pending work on public reads — is exercised here for real.
    const pending = await seedRelease(productId, '3.0.0-rc.1', 'pendingReview')
    for (const [version, releaseId] of [['3.0.0-rc.1', pending], ['9.9.9', null]] as const) {
      await db.insertInto('greenfield_mps_ingestions').values({
        ingestion_id: `mps-${suffix}-${version}`, product_id: productId, version, release_id: releaseId,
        manifest_sha256: 'c'.repeat(64), product_standard: '1.0', manifest_format: 'mps', registry_kind: 'module',
        frontend_mode: 'none', backend_mode: 'none', storage_mode: null, greenfield_backend_mode: 'frontend-only',
        test_fixture: false, visibility: 'public', manifest: jsonb({version}), projection: jsonb({}), ingested_at: now,
      } as never).execute()
    }
    // A quarantined release that never published (seeded pending, then
    // quarantined in place, as the github-sync suite does; published_at
    // stays null). The beta policy alone calls any quarantined row
    // visible, so this is the leak the PR #442 review caught.
    const quarantined = await seedRelease(quarantinedId, '9.0.0', 'pendingReview')
    await db.updateTable('greenfield_module_releases')
      .set({release_state: 'quarantined', quarantined_at: now} as never)
      .where('release_id', '=', quarantined).execute()
    // Pagination + placeholder-kind fixtures, findable by one unique token.
    for (const [name, kind] of [['a', 'panel'], ['b', 'extension'], ['c', 'module']] as const) {
      const id = `${ns}.page${suffix}-${name}`
      await db.insertInto('greenfield_extension_catalogue').values({
        extension_id: `cat-${id}`, slug: id, kind, name: `Page ${name}`, description: 'Planned fixture',
        version: '0.0.0', publisher: 'Modula', trust: 'untrustedManifest', permissions: jsonb([]), compatibility: jsonb({}),
        manifest: jsonb({state: 'planned', moduleId: id}), catalogue_status: 'planned', executable: false,
        created_at: now, updated_at: now,
      } as never).execute()
    }
  }, 180_000)

  afterAll(async () => { await db?.destroy() })

  it('public versions, detail and MPS reads never serve the pending release', async () => {
    const registry = new GreenfieldModuleRegistryService(db)
    expect(await registry.listPublicVersions(productId)).toEqual([])
    await expect(registry.getPublicVersionDetail(productId, '3.0.0-rc.1')).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(registry.getModule(productId)).rejects.toMatchObject({code: 'NOT_FOUND'})
    const mps = new GreenfieldMpsIngestService(db)
    expect(await mps.getPublic(productId, '3.0.0-rc.1')).toBeNull()
    expect(await mps.getPublic(productId, '9.9.9')).toBeNull()
    expect(await mps.getLatestPublic(productId)).toBeNull()
  })

  it('a never-published quarantined release has no card and no detail', async () => {
    const registry = new GreenfieldModuleRegistryService(db)
    // Sanity: the row really is quarantined with no publication behind it.
    const row = await db.selectFrom('greenfield_module_releases').select(['release_state', 'published_at'])
      .where('module_id', '=', quarantinedId).executeTakeFirstOrThrow()
    expect(row).toMatchObject({release_state: 'quarantined', published_at: null})
    expect((await registry.listModules({productKind: 'all', q: `quarantined${suffix}`})).items).toEqual([])
    expect((await registry.listModules({productKind: 'all', q: `quarantined${suffix}`, status: 'quarantined'})).items).toEqual([])
    await expect(registry.getModule(quarantinedId)).rejects.toMatchObject({code: 'NOT_FOUND'})
    expect(await registry.listPublicVersions(quarantinedId)).toEqual([])
    await expect(registry.getPublicVersionDetail(quarantinedId, '9.0.0')).rejects.toMatchObject({code: 'NOT_FOUND'})
  })

  it('the player library resolves a game past the first 100 published games', async () => {
    const now = new Date()
    const gameId = `${ns}.game${suffix}`
    await db.insertInto('greenfield_game_catalogue_entries').values({
      game_id: gameId, publisher_id: publisherId, origin_type: 'independent-publisher', genre: 'Arcade',
      categories: jsonb(['arcade']), runtime_category: 'html5-javascript', age_classification: jsonb({}),
      availability: 'available', publication_status: 'published', featured: false, featured_rank: null,
      created_by_account_id: null, updated_by_account_id: null, created_at: now, updated_at: now,
    } as never).execute()
    await db.insertInto('greenfield_gubic_library_items').values({
      account_id: accounts[0]!, game_id: gameId, added_at: now, hidden: false, favourite: false,
      last_played_at: null, play_count: 0, total_play_seconds: 0, updated_at: now,
    }).execute()
    // Published registry games cannot be seeded here (see beforeAll), so
    // the catalogue projection is stubbed at the whole-set read, with the
    // library game last in title order: a one-page listGames lookup would
    // page it away and return game null.
    const play = new GubicPlayService(db, {publicApiUrl: null, environment: 'test'} as never, new GubicLobbyHub())
    const games = [
      ...Array.from({length: 100}, (_, index) => ({gameId: `${ns}.filler-${index}`, title: `A filler ${String(index).padStart(3, '0')}`})),
      {gameId, title: 'Zzz library game'},
    ]
    play.catalogue.allGames = async () => games as never
    const library = await play.library(accounts[0]!)
    expect(library.items).toHaveLength(1)
    expect(library.items[0]).toMatchObject({gameId, game: {gameId, title: 'Zzz library game'}})
  })

  it('listing pagination reaches every item, filters by panel, and rejects bad kinds/cursors', async () => {
    const registry = new GreenfieldModuleRegistryService(db)
    const first = await registry.listModules({productKind: 'all', q: `page${suffix}`, limit: 2})
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).toBeTruthy()
    const second = await registry.listModules({productKind: 'all', q: `page${suffix}`, limit: 2, cursor: first.nextCursor!})
    expect(second.items).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect(new Set([...first.items, ...second.items].map(item => item.moduleId)).size).toBe(3)
    const panels = await registry.listModules({productKind: 'panel', q: `page${suffix}`})
    expect(panels.items.map(item => item.productKind)).toEqual(['panel'])
    // The placeholder that listed opens, whatever its kind.
    const detail = await registry.getModule(`${ns}.page${suffix}-a`) as Record<string, unknown>
    expect(detail.productKind).toBe('panel')
    await expect(registry.listModules({productKind: 'banana' as never})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(registry.listModules({cursor: '50'})).rejects.toMatchObject({code: 'INVALID_CURSOR'})
  })

  it('the canonical rating counts each account once; hidden reviews do not count', async () => {
    await db.insertInto('greenfield_module_ratings').values([
      {rating_id: `r-a-${suffix}`, module_id: productId, account_id: accounts[0]!, rating: 5, created_at: at(1), updated_at: at(1)},
      {rating_id: `r-b-${suffix}`, module_id: productId, account_id: accounts[1]!, rating: 4, created_at: at(1), updated_at: at(1)},
    ]).execute()
    await db.insertInto('greenfield_module_reviews').values([
      {review_id: randomUUID(), account_id: accounts[0]!, module_id: productId, version: '3.0.0-rc.1', rating: 2, review_text: 'Changed my mind', created_at: at(2), updated_at: at(2)},
      {review_id: randomUUID(), account_id: accounts[1]!, module_id: productId, version: '3.0.0-rc.1', rating: 1, review_text: 'Hidden', hidden_at: at(3), created_at: at(3), updated_at: at(3)},
    ] as never).execute()
    const marketplace = await new GreenfieldModuleMarketplaceService(db).project({
      moduleId: productId, manifest: manifest(productId, '3.0.0-rc.1'), registryPublishedAt: at(1),
    })
    // The reviews aggregate calls this same function (unfiltered), so the
    // two surfaces cannot state different numbers.
    const canonical = await canonicalProductRating(db, productId)
    // a: review 2 (newer than bare 5); b: bare 4 (the 1-star review is hidden).
    expect(marketplace.rating).toMatchObject({count: 2, average: 3})
    expect(canonical).toMatchObject({count: 2, average: 3, distribution: {1: 0, 2: 1, 3: 0, 4: 1, 5: 0}})
    // A category with no published members has no chart.
    expect(marketplace.chart).toBeNull()
  })
})
