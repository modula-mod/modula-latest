import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

/**
 * Admin registry browser (Slice C) — read-only.
 *
 * Fixture note: extensions, catalogue rows and releases are seeded by
 * DIRECT db inserts on purpose. Creating them through the public API
 * would drag in the publisher/signing flow, which this slice must not
 * touch; the rows below are plain registry facts for the read paths
 * under test. Release states seeded include draft, quarantined and
 * revoked — states the public catalogue hides — to prove the admin
 * detail view really does show all of them.
 */
describeIf('admin registry browser (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let admin: TestUser
  let alice: TestUser
  const suffix = Date.now().toString(36)
  const adminHandle = `rgadmin${suffix}`.slice(0, 20)

  const publisherId = `reg-publisher-${suffix}`
  const extA = `reg-extension-a-${suffix}`
  const extB = `reg-extension-b-${suffix}`
  const extC = `reg-extension-c-${suffix}`
  const slugA = `regalpha${suffix}`
  const slugB = `regbeta${suffix}`
  const slugC = `reggamma${suffix}`
  const releasePublished = `reg-release-pub-${suffix}`
  const releaseDraft = `reg-release-draft-${suffix}`
  const releaseQuarantined = `reg-release-quar-${suffix}`
  const releaseRevoked = `reg-release-rev-${suffix}`

  async function createVerifiedUser(handle: string, displayName: string): Promise<TestUser> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}})
  }

  async function seedExtension(extensionId: string, slug: string, status: string, catalogue: {name: string; status: string} | null) {
    const now = new Date()
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId, slug, publisher_account_id: null, status, created_at: now, updated_at: now,
    }).execute()
    if (catalogue) {
      await db.insertInto('greenfield_extension_catalogue').values({
        extension_id: extensionId, slug, kind: 'module', name: catalogue.name,
        description: 'Admin registry fixture', version: '1.0.0', publisher: 'Fixture Publisher',
        trust: 'untrustedManifest', permissions: jsonb([]), compatibility: jsonb({}),
        manifest: jsonb({moduleId: slug}), catalogue_status: catalogue.status, executable: false,
        distribution_model: 'free', entitlement_id: null, created_at: now, updated_at: now,
      } as never).execute()
    }
  }

  async function seedRelease(extensionId: string, slug: string, releaseId: string, version: string, state: string, extra: {publishedAt?: Date; quarantinedAt?: Date; revokedAt?: Date} = {}) {
    const now = new Date()
    const extensionVersionId = `${releaseId}-ev`
    const moduleVersionId = `${releaseId}-mv`
    await db.insertInto('greenfield_extension_versions').values({
      extension_version_id: extensionVersionId, extension_id: extensionId, version,
      manifest: jsonb({moduleId: slug}), status: 'published', created_at: now,
    } as never).execute()
    await db.insertInto('greenfield_module_versions').values({
      module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: slug,
      version, publisher_id: publisherId, manifest: jsonb({moduleId: slug}), status: 'published',
      created_at: now, updated_at: now,
    } as never).execute()
    await db.insertInto('greenfield_module_releases').values({
      release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId,
      extension_version_id: extensionVersionId, module_id: slug, version, publisher_id: publisherId,
      release_state: state, release_channel: 'stable', source_repository: 'modula-mod/fixture',
      source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json',
      manifest_sha256: 'c'.repeat(64), release_sha256: 'b'.repeat(64), signature_key_id: null,
      signature: null, compatibility: jsonb({}), license_status: 'firstParty', trust_level: 'firstParty',
      product_kind: 'module', monetisation_mode: 'free', monetisation_json: null, extension_product: jsonb({}),
      published_at: extra.publishedAt ?? null, quarantined_at: extra.quarantinedAt ?? null,
      revoked_at: extra.revokedAt ?? null, superseded_at: null, created_at: now, updated_at: now,
    } as never).execute()
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4033'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4033'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    admin = await createVerifiedUser(adminHandle, 'Registry Admin')
    alice = await createVerifiedUser(`rga${suffix}`.slice(0, 20), 'Registry Alice')

    const now = new Date()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId, display_name: 'Registry Fixture', website: null, status: 'verified',
      trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now,
      suspended_at: null, revoked_at: null,
    } as never).execute()

    await seedExtension(extA, slugA, 'published', {name: 'Registry Alpha', status: 'inactive'})
    await seedExtension(extB, slugB, 'draft', {name: 'Registry Beta', status: 'planned'})
    await seedExtension(extC, slugC, 'published', null)

    await seedRelease(extA, slugA, releasePublished, '1.0.0', 'published', {publishedAt: now})
    await seedRelease(extA, slugA, releaseDraft, '1.1.0', 'draft')
    await seedRelease(extA, slugA, releaseQuarantined, '0.9.0', 'quarantined', {publishedAt: now, quarantinedAt: now})
    await seedRelease(extA, slugA, releaseRevoked, '0.8.0', 'revoked', {publishedAt: now, revokedAt: now})
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('requires authentication and admin for both endpoints', async () => {
    for (const url of ['/v1/admin/registry/modules', `/v1/admin/registry/modules/${extA}`]) {
      const unauth = await app.inject({method: 'GET', url})
      expect(unauth.statusCode).toBe(401)
      const nonAdmin = await authed(alice.accessToken, 'GET', url)
      expect(nonAdmin.statusCode).toBe(403)
      const ok = await authed(admin.accessToken, 'GET', url)
      expect(ok.statusCode).toBe(200)
    }
  })

  it('lists modules across all catalogue statuses, including extensions with no catalogue row', async () => {
    const res = await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules?search=${suffix}`)
    expect(res.statusCode).toBe(200)
    const modules = res.json().data.modules
    expect(modules.total).toBe(3)
    const byId = new Map(modules.items.map((m: any) => [m.extensionId, m]))
    expect(byId.get(extA).catalogue.status).toBe('inactive')
    expect(byId.get(extB).catalogue.status).toBe('planned')
    expect(byId.get(extC).catalogue).toBeNull()
  })

  it('searches by slug and by catalogue name', async () => {
    const bySlug = await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules?search=${slugA}`)
    expect(bySlug.json().data.modules.items.map((m: any) => m.extensionId)).toEqual([extA])
    const byName = await authed(admin.accessToken, 'GET', '/v1/admin/registry/modules?search=Registry%20Beta')
    const items = byName.json().data.modules.items
    expect(items.map((m: any) => m.extensionId)).toContain(extB)
    expect(items.map((m: any) => m.extensionId)).not.toContain(extA)
  })

  it('filters by catalogueStatus and by extension status', async () => {
    const planned = await authed(admin.accessToken, 'GET', '/v1/admin/registry/modules?catalogueStatus=planned')
    const plannedItems = planned.json().data.modules.items
    expect(plannedItems.length).toBeGreaterThan(0)
    expect(plannedItems.every((m: any) => m.catalogue?.status === 'planned')).toBe(true)
    expect(plannedItems.map((m: any) => m.extensionId)).toContain(extB)
    expect(plannedItems.map((m: any) => m.extensionId)).not.toContain(extA)

    const draft = await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules?status=draft&search=${suffix}`)
    expect(draft.json().data.modules.items.map((m: any) => m.extensionId)).toEqual([extB])
  })

  it('pages with limit and offset', async () => {
    const page1 = await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules?search=${suffix}&limit=2&offset=0`)
    expect(page1.json().data.modules.total).toBe(3)
    expect(page1.json().data.modules.items).toHaveLength(2)
    const page2 = await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules?search=${suffix}&limit=2&offset=2`)
    expect(page2.json().data.modules.items).toHaveLength(1)
    const seen = [...page1.json().data.modules.items, ...page2.json().data.modules.items].map((m: any) => m.extensionId).sort()
    expect(seen).toEqual([extA, extB, extC].sort())
  })

  it('detail shows ALL releases, including draft, quarantined and revoked states the public catalogue hides', async () => {
    const res = await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules/${extA}`)
    expect(res.statusCode).toBe(200)
    const module = res.json().data.module
    expect(module.slug).toBe(slugA)
    expect(module.catalogue.name).toBe('Registry Alpha')
    const byId = new Map(module.releases.map((r: any) => [r.releaseId, r]))
    expect(byId.get(releasePublished).state).toBe('published')
    expect(byId.get(releaseDraft).state).toBe('draft')
    expect(byId.get(releaseQuarantined).state).toBe('quarantined')
    expect(byId.get(releaseQuarantined).quarantinedAt).toBeTruthy()
    expect(byId.get(releaseRevoked).state).toBe('revoked')
    expect(byId.get(releaseRevoked).revokedAt).toBeTruthy()
    expect(module.releases).toHaveLength(4)
  })

  it('detail 404s for an unknown extension', async () => {
    const res = await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules/reg-missing-${randomUUID()}`)
    expect(res.statusCode).toBe(404)
  })

  it('performs no writes: reads leave releases and the audit log untouched, and no write route exists under modules', async () => {
    const releasesBefore = await db.selectFrom('greenfield_module_releases').select(sql<number>`count(*)::int`.as('n')).executeTakeFirst()
    const auditBefore = await db.selectFrom('audit_events').select(sql<number>`count(*)::int`.as('n')).where('event_type', 'like', 'admin.registry.%').executeTakeFirst()
    const releaseBefore = await db.selectFrom('greenfield_module_releases').select(['release_state', 'updated_at']).where('release_id', '=', releaseQuarantined).executeTakeFirstOrThrow()

    await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules?search=${suffix}`)
    await authed(admin.accessToken, 'GET', `/v1/admin/registry/modules/${extA}`)

    const releasesAfter = await db.selectFrom('greenfield_module_releases').select(sql<number>`count(*)::int`.as('n')).executeTakeFirst()
    const auditAfter = await db.selectFrom('audit_events').select(sql<number>`count(*)::int`.as('n')).where('event_type', 'like', 'admin.registry.%').executeTakeFirst()
    const releaseAfter = await db.selectFrom('greenfield_module_releases').select(['release_state', 'updated_at']).where('release_id', '=', releaseQuarantined).executeTakeFirstOrThrow()
    expect(releasesAfter?.n).toBe(releasesBefore?.n)
    expect(auditAfter?.n).toBe(auditBefore?.n)
    expect(releaseAfter.release_state).toBe('quarantined')
    expect(releaseAfter.updated_at.getTime()).toBe(releaseBefore.updated_at.getTime())

    const post = await app.inject({method: 'POST', url: '/v1/admin/registry/modules', headers: {authorization: `Bearer ${admin.accessToken}`}, payload: {}})
    expect(post.statusCode).toBe(404)
  })
})
