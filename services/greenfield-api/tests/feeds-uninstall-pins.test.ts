import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  createDefaultModuleSectionVersions,
  manifestChecksum,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {FeedService} from '../src/domains/feeds/service.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {stageVerifiedRelease} from './helpers/registry-fixtures.js'
import {authorizedRegistryAuthorityFromEnv} from './helpers/authorized-publication-fixture.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'

// Feeds uninstall wiring (design §2.3): DELETE /v1/modules/:moduleId/install
// must remove that account's feed pins for the module — and nothing else.
// Pins for community feed modules cannot be created through pinFeed in
// phase 1 (it only accepts built-ins), so the tests seed the pin rows
// directly, exactly as the phase-1 feeds-service test does; phase 4 will
// create them through the pin route.

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('feeds uninstall removes pins', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let feed: FeedService
  const suffix = randomUUID().slice(0, 8)

  type Account = {accountId: string; email: string; password: string}
  let accountA: Account
  let accountB: Account

  beforeAll(async () => {
    configureTestEnv()
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    feed = new FeedService(db)
    await app.ready()
    // Registry publication (migration 092+) requires the first-party
    // publisher and its namespace to be pre-authorized by registry policy.
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'test.modula')
    accountA = await registerAccount('a')
    accountB = await registerAccount('b')
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    // Pins are per-account state shared across this file's tests (one
    // account per suite keeps us out of the per-IP verification budget), so
    // clear the suite accounts' pins between tests; each test seeds its own.
    await db.deleteFrom('greenfield_feed_pins').where('account_id', 'in', [accountA.accountId, accountB.accountId]).execute()
  })

  async function registerAccount(tag: string): Promise<Account> {
    const email = `feeds-uninstall-${tag}-${suffix}@example.com`
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle: `fup${tag}${suffix}`, displayName: `Feeds Uninstall ${tag.toUpperCase()}`, acceptedTerms: true},
    })
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    return {accountId: register.json().data.accountId as string, email, password}
  }

  async function signIn(account: Account) {
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email: account.email, password: account.password}})
    expect(session.statusCode).toBe(200)
    return session.json().data.accessToken as string
  }

  async function installEnabled(accountId: string, label: string) {
    const moduleId = `test.modula.feeds-uninstall-${label}-${suffix}`
    const manifest = fixtureManifest(moduleId, '1.0.0')
    const releases = new GreenfieldModuleReleaseService(db, authorizedRegistryAuthorityFromEnv(db, databaseUrl!))
    const imported = await releases.importPendingReview(manifest)
    // H1: unsigned fixtures can no longer verify; stage the verified state
    // directly (this suite tests uninstall wiring, not verification).
    await stageVerifiedRelease(db, imported.releaseId)
    const published = await releases.publishRelease(moduleId, '1.0.0')
    const installationId = `installation:${moduleId}:${accountId}`
    await db.insertInto('greenfield_extension_installations').values({
      installation_id: installationId, extension_version_id: published.extensionVersionId, account_id: accountId,
      status: 'enabled', config: {}, created_at: new Date(), updated_at: new Date(),
    }).execute()
    return {moduleId, installationId, releaseId: published.releaseId, extensionVersionId: published.extensionVersionId}
  }

  /** Installs `dependant` (enabled) with a `requires` dependency on `target`, so uninstalling the target cascades. */
  async function installDependant(accountId: string, target: string, label: string) {
    const dependant = await installEnabled(accountId, label)
    await db.insertInto('greenfield_module_dependencies').values({
      dependency_id: `feeds-uninstall-dependency:${dependant.releaseId}:${target}`, release_id: dependant.releaseId, module_id: dependant.moduleId,
      dependency_module_id: target, version_range: '^1.0.0', optional: false, reason: 'requires', created_at: new Date(),
    }).execute()
    return dependant
  }

  async function seedPin(accountId: string, feedId: string, moduleId: string | null, position: number) {
    await db.insertInto('greenfield_feed_pins').values({
      account_id: accountId, feed_id: feedId, module_id: moduleId, position, pinned_at: new Date(),
    }).execute()
  }

  const pinsFor = async (accountId: string) =>
    (await db.selectFrom('greenfield_feed_pins')
      .select(['feed_id', 'module_id']).where('account_id', '=', accountId).orderBy('position', 'asc').execute())
      .map(row => ({feedId: row.feed_id, moduleId: row.module_id}))

  const installationStatus = async (installationId: string) =>
    (await db.selectFrom('greenfield_extension_installations')
      .select('status').where('installation_id', '=', installationId).executeTakeFirstOrThrow()).status

  const uninstall = (token: string, moduleId: string, payload: Record<string, unknown>) => app.inject({
    method: 'DELETE',
    url: `/v1/modules/${moduleId}/install`,
    headers: {authorization: `Bearer ${token}`, 'idempotency-key': `feeds-uninstall-${randomUUID()}`},
    payload,
  })

  it('uninstall removes that account pins for the module, leaves other modules and built-ins alone', async () => {
    const token = await signIn(accountA)
    const target = await installEnabled(accountA.accountId, 'target')
    const other = await installEnabled(accountA.accountId, 'other')
    await feed.pinFeed(accountA.accountId, 'for-you')
    await seedPin(accountA.accountId, 'game-dev', target.moduleId, 1)
    await seedPin(accountA.accountId, 'indie-games', target.moduleId, 2)
    await seedPin(accountA.accountId, 'photography', other.moduleId, 3)
    expect(await pinsFor(accountA.accountId)).toEqual([
      {feedId: 'for-you', moduleId: null},
      {feedId: 'game-dev', moduleId: target.moduleId},
      {feedId: 'indie-games', moduleId: target.moduleId},
      {feedId: 'photography', moduleId: other.moduleId},
    ])

    const accepted = await uninstall(token, target.moduleId, {choice: 'keepData'})
    expect(accepted.statusCode).toBe(202)
    expect(accepted.json().data.status).toBe('uninstalling')
    expect(await installationStatus(target.installationId)).toBe('uninstalling')
    expect(await installationStatus(other.installationId)).toBe('enabled')
    expect(await pinsFor(accountA.accountId)).toEqual([
      {feedId: 'for-you', moduleId: null},
      {feedId: 'photography', moduleId: other.moduleId},
    ])
    expect((await feed.listPins(accountA.accountId)).map(pin => pin.feedId)).toEqual(['for-you', 'photography'])
  })

  it('uninstall never drops another account pins for the same module', async () => {
    const tokenA = await signIn(accountA)
    const shared = await installEnabled(accountA.accountId, 'shared')
    // Same module installed for account B (same release, second installation row).
    const installationB = `installation:${shared.moduleId}:${accountB.accountId}`
    await db.insertInto('greenfield_extension_installations').values({
      installation_id: installationB, extension_version_id: shared.extensionVersionId, account_id: accountB.accountId,
      status: 'enabled', config: {}, created_at: new Date(), updated_at: new Date(),
    }).execute()
    await feed.pinFeed(accountA.accountId, 'for-you')
    await seedPin(accountA.accountId, 'game-dev', shared.moduleId, 1)
    await feed.pinFeed(accountB.accountId, 'for-you')
    await seedPin(accountB.accountId, 'game-dev', shared.moduleId, 1)

    const accepted = await uninstall(tokenA, shared.moduleId, {choice: 'keepData'})
    expect(accepted.statusCode).toBe(202)
    expect(await installationStatus(shared.installationId)).toBe('uninstalling')
    expect(await installationStatus(installationB)).toBe('enabled')
    expect(await pinsFor(accountA.accountId)).toEqual([{feedId: 'for-you', moduleId: null}])
    expect(await pinsFor(accountB.accountId)).toEqual([
      {feedId: 'for-you', moduleId: null},
      {feedId: 'game-dev', moduleId: shared.moduleId},
    ])
  })

  it('a refused uninstall leaves pins in place (pins go with the transition, not before it)', async () => {
    const token = await signIn(accountA)
    const target = await installEnabled(accountA.accountId, 'cascade')
    const dependant = await installDependant(accountA.accountId, target.moduleId, 'cascade-dependant')
    await seedPin(accountA.accountId, 'game-dev', target.moduleId, 1)
    // The cascade is real: without removeDependants a keep-data uninstall is a conflict.
    const refused = await uninstall(token, target.moduleId, {choice: 'keepData'})
    expect(refused.statusCode).toBe(409)
    expect(await installationStatus(target.installationId)).toBe('enabled')
    expect(await installationStatus(dependant.installationId)).toBe('enabled')
    expect(await pinsFor(accountA.accountId)).toEqual([{feedId: 'game-dev', moduleId: target.moduleId}])
  })

  it('a cascade uninstall removes the dependant pins too', async () => {
    const token = await signIn(accountA)
    const target = await installEnabled(accountA.accountId, 'cascade-full')
    const dependant = await installDependant(accountA.accountId, target.moduleId, 'cascade-full-dependant')
    await seedPin(accountA.accountId, 'game-dev', target.moduleId, 1)
    await seedPin(accountA.accountId, 'dev-log', dependant.moduleId, 2)
    const accepted = await uninstall(token, target.moduleId, {choice: 'keepData', removeDependants: true})
    expect(accepted.statusCode).toBe(202)
    expect(await installationStatus(target.installationId)).toBe('uninstalling')
    expect(await installationStatus(dependant.installationId)).toBe('uninstalling')
    expect(await pinsFor(accountA.accountId)).toEqual([])
  })
})

function configureTestEnv(): void {
  process.env.NODE_ENV = 'test'
  process.env.MODULA_ENVIRONMENT = 'development'
  process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
  process.env.MODULA_API_HOST = '127.0.0.1'
  process.env.MODULA_API_PORT = '4053'
  process.env.MODULA_PUBLIC_API_URL = 'https://api.test.modula.digital'
  process.env.MODULA_DATABASE_URL = databaseUrl!
  process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
  process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
  process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
  process.env.MODULA_INVITE_ONLY = 'false'
  process.env.GREENFIELD_MODULE_REGISTRY_ENABLED = 'true'
  process.env.GREENFIELD_MODULE_INSTALLATION_ENABLED = 'true'
  process.env.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES = 'true'
  process.env.GREENFIELD_MODULE_DECLARATIVE_CONTRIBUTIONS_ENABLED = 'true'
  process.env.GREENFIELD_MODULE_FIRST_PARTY_EXECUTION_ENABLED = 'true'
  process.env.GREENFIELD_AI_GATEWAY_ENABLED = 'true'
  process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
  process.env.MODULA_CHECKPOINT_SIGNING_KEY = 'feeds-uninstall-pins-signing-key'
  process.env.MODULA_MODULE_SECRETS_KEY = 'feeds-uninstall-pins-secret-key'
}

function fixtureManifest(moduleId: string, version: string, overrides: Partial<GreenfieldModuleManifest> = {}): GreenfieldModuleManifest {
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name: moduleId.split('.').at(-1) ?? moduleId,
    description: `Fixture module ${moduleId}`,
    version,
    standardVersion: '2.0.0',
    sectionVersions: createDefaultModuleSectionVersions(),
    publisher: {publisherId: 'modula', displayName: 'Modula', website: 'https://modula.digital'},
    source: {
      provider: 'github',
      repository: 'modula-mod/feeds-uninstall-fixtures',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'dist/greenfield.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['feeds-uninstall-fixture']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web'],
    },
    permissions: [],
    dependencies: [],
    contributions: {},
    dependencyGraph: graph(),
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
    ...overrides,
  } as GreenfieldModuleManifest
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}

function graph(overrides: Partial<NonNullable<(GreenfieldModuleManifest & {dependencyGraph?: any})['dependencyGraph']>> = {}) {
  return {
    version: '2.0.0',
    requires: [],
    optional: [],
    recommended: [],
    conflicts: [],
    replaces: [],
    provides: [],
    ...overrides,
  }
}
