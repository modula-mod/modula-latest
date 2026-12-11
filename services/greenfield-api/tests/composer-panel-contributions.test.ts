/**
 * Panel extensions, server side (D1/D3/D6, S1/S3): the `composerPanels`
 * manifest contribution group (Standard 2.1), the `composerPanel`
 * contribution type (migration 139), and the per-account per-contribution
 * toggle in GET /v1/modules/contributions.
 *
 * DB-backed suite on the shared disposable Postgres
 * (MODULA_TEST_DATABASE_URL; describe.skip without it), following the
 * newsroom-contribution-group proof: a composerPanels-bearing manifest
 * validates, imports through GreenfieldModuleReleaseService, and stores
 * contribution_type 'composerPanel' — which migration 139 admits in the
 * contribution_type CHECK. Without migration 139 the 134 CHECK aborts
 * the whole registration transaction.
 *
 * list()/setEnabled are exercised at the service level. Publishing goes
 * through the real authority-separated path (stageVerifiedRelease +
 * publishAuthorizedRelease, mirroring developer-install-codes); the
 * installation row is direct seeding (mirroring api-baseline-02). No HTTP
 * server, no signing: importPendingReview with no extensionProduct
 * section needs no release evidence (same as the newsroom fixture). No
 * network, no real keys.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  classifyPermissionRisk,
  createDefaultModuleSectionVersions,
  isSupportedModulePermission,
  manifestChecksum,
  validateGreenfieldModuleManifest,
  validatePermissionRequest,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {loadConfig} from '../src/config/env.js'
import {GreenfieldModuleContributionService} from '../src/modules/contribution-service.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  publishAuthorizedRelease,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'
import {configureRegistryTestEnv, stageVerifiedRelease} from './helpers/registry-fixtures.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL ?? process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Composer panel contributions (Standard 2.1)', () => {
  let db: ModulaDb
  let adminPool: pg.Pool | null = null
  let authorities: AuthorizedPublicationRoleFixture | null = null
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const accountId = `panel-test-account-${suffix}`

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!)
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    // Registry publication requires the first-party publisher and its
    // namespace to be pre-authorized by registry policy.
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'test.modula')
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl ?? databaseUrl!, max: 1})
    authorities = await provisionAuthorizedPublicationRoles({adminPool, targetDatabaseUrl: databaseUrl!, targetDb: db, suffix: `panel-${suffix}`})
    const now = new Date()
    await db
      .insertInto('greenfield_accounts')
      .values({account_id: accountId, primary_handle: `paneltest${suffix}`, status: 'active', created_at: now, updated_at: now})
      .execute()
  }, 180_000)

  afterAll(async () => {
    if (adminPool && authorities) await dropAuthorizedPublicationRoles(adminPool, authorities)
    await adminPool?.end()
    await db?.destroy()
  })

  it('applies migration 139 (tip 160) and admits composerPanel contributions', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('181')
    const check = await sql<{definition: string}>`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'greenfield_module_contributions_contribution_type_check'`.execute(db)
    expect(check.rows[0]?.definition).toContain("'composerPanel'")
    expect(check.rows[0]?.definition).toContain("'newsroom'")
    const states = await sql<{exists: boolean}>`SELECT to_regclass('public.greenfield_module_contribution_states') IS NOT NULL AS exists`.execute(db)
    expect(states.rows[0]?.exists).toBe(true)
  })

  it('registers a composerPanels-bearing manifest end to end and stores contribution_type composerPanel', async () => {
    const moduleId = `test.modula.panel-polls-${suffix}`
    const manifest = panelManifest(moduleId, '1.0.0', [validPanel(moduleId)])
    const validation = validateGreenfieldModuleManifest(manifest)
    expect(validation.issues).toEqual([])
    const releases = new GreenfieldModuleReleaseService(db)
    const imported = await releases.importPendingReview(manifest)
    expect(imported.releaseId).toBe(`module-release:${moduleId}:1.0.0`)
    const contributions = await db
      .selectFrom('greenfield_module_contributions')
      .select(['contribution_id', 'contribution_type', 'contribution_key', 'manifest'])
      .where('release_id', '=', imported.releaseId)
      .execute()
    expect(contributions).toHaveLength(1)
    expect(contributions[0]?.contribution_type).toBe('composerPanel')
    expect(contributions[0]?.contribution_key).toBe(`${moduleId}.composerPanels.polls`)
    expect((contributions[0]?.manifest as {surface?: string}).surface).toBe('chat')
    // The release is stored: a second import of the same manifest conflicts.
    await expect(releases.importPendingReview(manifest)).rejects.toMatchObject({code: 'CONFLICT'})
  })

  it('lists the panel with its registration state and honours the per-account toggle', async () => {
    const moduleId = `test.modula.panel-polls-${suffix}`
    const contributions = new GreenfieldModuleContributionService(db, loadConfig())
    await publishAndInstall(moduleId, '1.0.0')

    const listed = await contributions.list(accountId)
    const panel = listed.find(row => row.type === 'composerPanel' && row.moduleId === moduleId)
    expect(panel).toBeDefined()
    expect(panel).toMatchObject({
      id: `${moduleId}.composerPanels.polls`,
      registrationStatus: 'declared',
      enabledByDefault: true,
      enabled: true,
      available: true,
      disabledReason: null,
      installationStatus: 'enabled',
    })

    const disabled = await contributions.setEnabled(accountId, moduleId, `${moduleId}.composerPanels.polls`, false)
    expect(disabled).toMatchObject({moduleId, contributionKey: `${moduleId}.composerPanels.polls`, enabled: false})
    const afterDisable = (await contributions.list(accountId)).find(row => row.type === 'composerPanel' && row.moduleId === moduleId)
    expect(afterDisable).toMatchObject({enabled: false, available: false, disabledReason: 'CONTRIBUTION_DISABLED'})
    expect(await contributions.list(accountId, {enabledOnly: true})).not.toContainEqual(expect.objectContaining({id: `${moduleId}.composerPanels.polls`}))

    await contributions.setEnabled(accountId, moduleId, `${moduleId}.composerPanels.polls`, true)
    const afterEnable = (await contributions.list(accountId)).find(row => row.type === 'composerPanel' && row.moduleId === moduleId)
    expect(afterEnable).toMatchObject({enabled: true, available: true, disabledReason: null})
    // Re-disabling is idempotent: the stored preference is simply re-set.
    await contributions.setEnabled(accountId, moduleId, `${moduleId}.composerPanels.polls`, false)
    await contributions.setEnabled(accountId, moduleId, `${moduleId}.composerPanels.polls`, false)
    const afterDoubleDisable = (await contributions.list(accountId)).find(row => row.type === 'composerPanel' && row.moduleId === moduleId)
    expect(afterDoubleDisable).toMatchObject({enabled: false, available: false})
    await contributions.setEnabled(accountId, moduleId, `${moduleId}.composerPanels.polls`, true)

    await expect(contributions.setEnabled(accountId, moduleId, `${moduleId}.composerPanels.no-such-panel`, false)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(contributions.setEnabled(accountId, `test.modula.no-such-module-${suffix}`, 'x', false)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('applies enabledByDefault false without any stored preference', async () => {
    const moduleId = `test.modula.panel-off-default-${suffix}`
    const manifest = panelManifest(moduleId, '1.0.0', [validPanel(moduleId, {id: `${moduleId}.composerPanels.quiet`, title: 'Quiet', enabledByDefault: false})])
    const releases = new GreenfieldModuleReleaseService(db)
    await releases.importPendingReview(manifest)
    await publishAndInstall(moduleId, '1.0.0')
    const contributions = new GreenfieldModuleContributionService(db, loadConfig())
    const panel = (await contributions.list(accountId)).find(row => row.type === 'composerPanel' && row.moduleId === moduleId)
    expect(panel).toMatchObject({enabledByDefault: false, enabled: false, available: false, disabledReason: 'CONTRIBUTION_DISABLED'})
  })

  it('gates the panel permission and capability vocabulary', async () => {
    expect(isSupportedModulePermission('composer-panels:register')).toBe(true)
    expect(isSupportedModulePermission('composer.insertText')).toBe(true)
    expect(isSupportedModulePermission('composer.insertMedia')).toBe(true)
    expect(isSupportedModulePermission('composer.readText')).toBe(false)
    // The registration permission is restricted: community modules cannot
    // request it, so a panel tab cannot be self-granted (D4).
    expect(validatePermissionRequest({permission: 'composer-panels:register', reason: 'Add a tab to the composer panel'})).toContain(
      'Community modules cannot request restricted system permission composer-panels:register',
    )
    expect(validatePermissionRequest({permission: 'composer-panels:register', reason: 'Add a tab to the composer panel'}, {firstParty: true, community: false})).toEqual([])
    expect(validatePermissionRequest({permission: 'composer.insertText', reason: 'Insert picked text into the composer'})).toEqual([])
    expect(classifyPermissionRisk('composer.insertText')).toBe('medium')
    expect(classifyPermissionRisk('composer.insertMedia')).toBe('medium')
  })

  async function publishAndInstall(moduleId: string, version: string) {
    // A direct UPDATE to 'published' is refused by the 093 governance
    // trigger (release publication requires publication authority), so
    // publish through the real authority-separated path.
    const releaseId = `module-release:${moduleId}:${version}`
    await stageVerifiedRelease(db, releaseId)
    await publishAuthorizedRelease({adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId})
    const now = new Date()
    await db
      .insertInto('greenfield_extension_installations')
      .values({
        installation_id: `panel-install-${moduleId}-${suffix}`,
        extension_version_id: `${moduleId}@${version}`,
        account_id: accountId,
        status: 'enabled',
        config: {},
        created_at: now,
        updated_at: now,
      })
      .execute()
  }
})

function validPanel(moduleId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `${moduleId}.composerPanels.polls`,
    title: 'Polls',
    surface: 'chat',
    systemImage: 'chart.bar',
    capabilities: ['composer.insertText'],
    items: [
      {id: 'yes', title: 'Yes', kind: 'text', text: 'Yes'},
      {id: 'logo', title: 'Logo', kind: 'media', imageURL: 'https://modula.digital/logo.png'},
    ],
    ...overrides,
  }
}

function panelManifest(moduleId: string, version: string, panels: unknown[]): GreenfieldModuleManifest {
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name: moduleId.split('.').at(-1) ?? moduleId,
    description: `Fixture panel module ${moduleId}`,
    version,
    standardVersion: '2.1.0',
    sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
    publisher: {publisherId: 'modula', displayName: 'Modula', website: 'https://modula.digital'},
    source: {
      provider: 'github',
      repository: 'modula-mod/panel-fixtures',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'dist/greenfield.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['panel-fixture']},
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
      composerPanels: panels,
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
