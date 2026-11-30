import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {GreenfieldRegistryAuthorityService} from '../src/modules/registry-authority-service.js'
import {adapterManifest, configureRegistryTestEnv, evidenceFor, registerAccount} from './helpers/registry-fixtures.js'
import {
  authorizedRegistryAuthorityConfig,
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL ?? process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)

/**
 * H1: unsigned module releases must never become verified, and the legacy
 * extension install route (which cannot apply any trust check) is retired.
 *
 * The release service is built with the governance authority, as the API
 * wires it: quarantine goes through the quarantine authority role
 * (migration 094 requires an active QUARANTINE_AUTHORITY for the quarantine
 * row; the direct path would fail with 42501).
 */
describeIfDb('H1: unsigned releases fail closed and legacy install is retired', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let releases: GreenfieldModuleReleaseService
  let adminPool: pg.Pool | null = null
  let authorities: AuthorizedPublicationRoleFixture | null = null
  let token = ''
  let n = 0
  const nextId = () => `digital.modula.h1-unsigned-${suffix}-${++n}`

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!)
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    if (!adminDatabaseUrl) throw new Error('MODULA_TEST_DATABASE_ADMIN_URL is required for authority fixtures')
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl, max: 1})
    authorities = await provisionAuthorizedPublicationRoles({adminPool, targetDatabaseUrl: databaseUrl!, targetDb: db, suffix: `h1-${suffix}`})
    releases = new GreenfieldModuleReleaseService(
      db,
      new GreenfieldRegistryAuthorityService(db, authorizedRegistryAuthorityConfig(databaseUrl!, authorities)),
    )
    const account = await registerAccount(app, `h1-${suffix}@example.com`, `h1${suffix}`, db)
    token = account.token
  })

  afterAll(async () => {
    if (adminPool && authorities) await dropAuthorizedPublicationRoles(adminPool, authorities)
    await adminPool?.end()
    await app?.close()
    await db?.destroy()
  })

  async function importUnsigned(id: string) {
    const manifest = adapterManifest(id, '1.0.0')
    const imported = await releases.importPendingReview(manifest, evidenceFor(manifest))
    expect(imported.releaseState).toBe('pendingReview')
    return imported
  }

  it('(a) verifyRelease on a release with zero signature rows fails closed and quarantines it', async () => {
    const id = nextId()
    const imported = await importUnsigned(id)
    let error: any
    try {
      await releases.verifyRelease(id, '1.0.0')
    } catch (caught) {
      error = caught
    }
    expect(error).toBeDefined()
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(String(error.message)).toMatch(/no publisher signatures/)
    const after = await releases.getRelease(id, '1.0.0')
    expect(after?.releaseState).toBe('quarantined')
    expect(after?.releaseState).not.toBe('verified')
    const quarantine = await db.selectFrom('greenfield_module_quarantines')
      .select(['quarantine_id', 'reason']).where('release_id', '=', imported.releaseId).executeTakeFirst()
    expect(quarantine?.reason).toMatch(/signature missing/)
    // The publish gate can never lift it back: publish refuses a quarantined release.
    await expect(releases.publishRelease(id, '1.0.0')).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  it('(b) verifyReleaseSignatures throws when zero signature rows exist', async () => {
    const id = nextId()
    const imported = await importUnsigned(id)
    const release = await releases.getReleaseById(imported.releaseId)
    expect(release).not.toBeNull()
    let error: any
    try {
      await releases.verifyReleaseSignatures(release!)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeDefined()
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(String(error.message)).toMatch(/no publisher signatures/)
    const after = await releases.getRelease(id, '1.0.0')
    expect(after?.releaseState).toBe('quarantined')
  })

  it('(c) the legacy extension install route returns 410 Gone with the module install pointer', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/extensions/does-not-exist/install',
      headers: {authorization: `Bearer ${token}`},
      payload: {},
    })
    expect(response.statusCode, response.body).toBe(410)
    const body = response.json()
    expect(body.ok).toBe(false)
    expect(body.error.message).toMatch(/legacy extension install route is retired/)
    expect(body.error.message).toMatch(/POST \/v1\/modules\/:moduleId\/install/)
    expect(body.error.details).toMatchObject({replacement: 'POST /v1/modules/:moduleId/install'})
  })
})
