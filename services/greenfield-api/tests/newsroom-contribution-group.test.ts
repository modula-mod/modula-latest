/**
 * Builder Programme step 8: the `newsroom` manifest contribution group
 * (Standard 2.1, mirroring `feeds`).
 *
 * DB-backed suite on the shared disposable Postgres
 * (MODULA_TEST_DATABASE_URL; describe.skip without it), following the
 * feeds-service import proof: a newsroom-bearing manifest validates,
 * imports through GreenfieldModuleReleaseService, and stores
 * contribution_type 'newsroom' — which migration 130 admits in the
 * contribution_type CHECK. Without migration 130 the 123 CHECK aborts
 * the whole registration transaction.
 *
 * No HTTP server, no signing: importPendingReview with no
 * extensionProduct section needs no release evidence (same as the feeds
 * fixture). No network, no real keys.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  createDefaultModuleSectionVersions,
  manifestChecksum,
  validateGreenfieldModuleManifest,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Newsroom contribution group (Standard 2.1)', () => {
  let db: ModulaDb
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    // Registry publication requires the first-party publisher and its
    // namespace to be pre-authorized by registry policy.
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'test.modula')
  }, 180_000)

  afterAll(async () => {
    await db?.destroy()
  })

  it('applies migration 130 (tip 136) and admits newsroom contributions', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('137')

    const check = await sql<{definition: string}>`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'greenfield_module_contributions_contribution_type_check'`.execute(db)
    expect(check.rows[0]?.definition).toContain("'newsroom'")
    expect(check.rows[0]?.definition).toContain("'feed'")
  })

  it('registers a newsroom-bearing manifest end to end and stores contribution_type newsroom', async () => {
    const moduleId = `test.modula.newsroom-editor-${suffix}`
    const manifest = newsroomManifest(moduleId, '1.0.0')
    const validation = validateGreenfieldModuleManifest(manifest)
    expect(validation.issues).toEqual([])
    const releases = new GreenfieldModuleReleaseService(db)
    const imported = await releases.importPendingReview(manifest)
    expect(imported.releaseId).toBe(`module-release:${moduleId}:1.0.0`)
    const release = await db
      .selectFrom('greenfield_module_releases')
      .select(['release_id', 'release_state'])
      .where('release_id', '=', imported.releaseId)
      .executeTakeFirstOrThrow()
    expect(release.release_state).toBe('pendingReview')
    const contributions = await db
      .selectFrom('greenfield_module_contributions')
      .select(['contribution_id', 'contribution_type', 'contribution_key', 'manifest'])
      .where('release_id', '=', imported.releaseId)
      .execute()
    expect(contributions).toHaveLength(1)
    expect(contributions[0]?.contribution_type).toBe('newsroom')
    expect(contributions[0]?.contribution_key).toBe(`${moduleId}.newsroom.announcements`)
    expect((contributions[0]?.manifest as {editorId?: string}).editorId).toBe('announcements')
    // The release is stored: a second import of the same manifest conflicts.
    await expect(releases.importPendingReview(manifest)).rejects.toMatchObject({code: 'CONFLICT'})
  })

  it('stores the newsroom group with the release manifest (the catalogue entry projects it)', async () => {
    const moduleId = `test.modula.newsroom-catalogue-${suffix}`
    const manifest = newsroomManifest(moduleId, '1.0.0')
    const releases = new GreenfieldModuleReleaseService(db)
    await releases.importPendingReview(manifest)
    const stored = await releases.getRelease(moduleId, '1.0.0')
    expect(stored).toBeDefined()
    expect(stored!.manifest.contributions.newsroom).toHaveLength(1)
    expect(stored!.manifest.contributions.newsroom?.[0]?.editorId).toBe('announcements')
  })
})

function newsroomManifest(moduleId: string, version: string): GreenfieldModuleManifest {
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name: moduleId.split('.').at(-1) ?? moduleId,
    description: `Fixture newsroom module ${moduleId}`,
    version,
    standardVersion: '2.1.0',
    sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
    publisher: {publisherId: 'modula', displayName: 'Modula', website: 'https://modula.digital'},
    source: {
      provider: 'github',
      repository: 'modula-mod/newsroom-fixtures',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'dist/greenfield.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['newsroom-fixture']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web'],
    },
    permissions: [],
    dependencies: [],
    contributions: {
      newsroom: [
        {
          id: `${moduleId}.newsroom.announcements`,
          title: 'Announcements',
          editorId: 'announcements',
          kind: 'announcement',
          audience: 'everyone',
          blocks: ['wordmark', 'headline', 'standfirst', 'story', 'summary', 'button'],
        },
      ],
    },
    dependencyGraph: {version: '2.0.0', requires: [], optional: [], recommended: [], conflicts: [], replaces: [], provides: []},
    capabilityDiscovery: {version: '2.0.0'},
    serviceRegistry: {version: '2.0.0', items: []},
    apiRegistry: {version: '2.0.0', items: []},
    hookRegistry: {version: '2.0.0', items: []},
    permissionModel: {version: '2.0.0', categories: {}},
    jobRegistry: {version: '2.0.0', items: []},
    storageModel: {version: '2.0.0', items: []},
    widgetRegistry: {version: '2.0.0', items: []},
    navigationRegistry: {version: '2.0.0', items: []},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
  } as GreenfieldModuleManifest
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}
