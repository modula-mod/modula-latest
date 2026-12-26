import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string; email: string; password: string}

describeIf('admin core (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let admin: TestUser
  let alice: TestUser
  let bob: TestUser
  const suffix = Date.now().toString(36)
  const adminHandle = `acadmin${suffix}`.slice(0, 20)

  async function createVerifiedUser(handle: string, displayName: string): Promise<TestUser> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(session.statusCode).toBeLessThan(300)
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken, email, password}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4032'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4032'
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
    admin = await createVerifiedUser(adminHandle, 'Core Admin')
    alice = await createVerifiedUser(`aca${suffix}`.slice(0, 20), 'Core Alice')
    bob = await createVerifiedUser(`acb${suffix}`.slice(0, 20), 'Core Bob')
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('gates overview, audit and users with 401/403', async () => {
    for (const url of ['/v1/admin/overview', '/v1/admin/audit', '/v1/admin/users', `/v1/admin/users/${alice.accountId}`]) {
      const unauth = await app.inject({method: 'GET', url})
      expect(unauth.statusCode).toBe(401)
      const nonAdmin = await authed(alice.accessToken, 'GET', url)
      expect(nonAdmin.statusCode).toBe(403)
    }
    const unauthPost = await app.inject({method: 'POST', url: `/v1/admin/users/${alice.accountId}/suspend`})
    expect(unauthPost.statusCode).toBe(401)
    const nonAdminPost = await authed(alice.accessToken, 'POST', `/v1/admin/users/${bob.accountId}/suspend`)
    expect(nonAdminPost.statusCode).toBe(403)
  })

  it('overview returns the viewer and real counts matching seeded data', async () => {
    const before = await authed(admin.accessToken, 'GET', '/v1/admin/overview')
    expect(before.statusCode).toBe(200)
    const data = before.json().data
    expect(data.viewer).toEqual({accountId: admin.accountId, actorId: admin.actorId, handle: admin.handle})
    expect(data.accounts.total).toBeGreaterThanOrEqual(3)
    expect(data.accounts.byStatus.active).toBeGreaterThanOrEqual(3)
    expect(data.posts.total).toBe(data.posts.live + data.posts.deleted)
    expect(data.reports.open).toBe(data.reports.byStatus.open ?? 0)
    expect(Array.isArray(data.signupsPerDayLast30Days)).toBe(true)
    const todayCount = data.signupsPerDayLast30Days.reduce((a: number, r: any) => a + r.count, 0)
    expect(todayCount).toBeGreaterThanOrEqual(3)
    // Seed a post as alice and confirm the live post count moves by exactly 1.
    const post = await authed(alice.accessToken, 'POST', '/v1/posts', {text: 'admin core overview probe', feed: 'forYou', audience: 'public'})
    expect(post.statusCode).toBeLessThan(300)
    const after = await authed(admin.accessToken, 'GET', '/v1/admin/overview')
    expect(after.json().data.posts.live).toBe(data.posts.live + 1)
    expect(after.json().data.posts.total).toBe(data.posts.total + 1)
  })

  it('lists users with handle search, exact accountId search and status filter', async () => {
    const byHandle = await authed(admin.accessToken, 'GET', `/v1/admin/users?search=${alice.handle.slice(0, 6)}`)
    expect(byHandle.statusCode).toBe(200)
    const found = byHandle.json().data.users.find((u: any) => u.accountId === alice.accountId)
    expect(found).toBeTruthy()
    expect(found.handle).toBe(alice.handle)
    expect(found.status).toBe('active')
    expect(found.actor.actorId).toBe(alice.actorId)

    const byId = await authed(admin.accessToken, 'GET', `/v1/admin/users?search=${bob.accountId}`)
    expect(byId.json().data.users.map((u: any) => u.accountId)).toContain(bob.accountId)

    const activeOnly = await authed(admin.accessToken, 'GET', '/v1/admin/users?status=active&limit=100')
    expect(activeOnly.json().data.users.every((u: any) => u.status === 'active')).toBe(true)
    const suspendedOnly = await authed(admin.accessToken, 'GET', '/v1/admin/users?status=suspended&limit=100')
    expect(suspendedOnly.json().data.users.every((u: any) => u.status === 'suspended')).toBe(true)

    const badStatus = await authed(admin.accessToken, 'GET', '/v1/admin/users?status=nope')
    expect(badStatus.statusCode).toBe(400)

    const detail = await authed(admin.accessToken, 'GET', `/v1/admin/users/${alice.accountId}`)
    expect(detail.statusCode).toBe(200)
    expect(detail.json().data.account.accountId).toBe(alice.accountId)
    expect(detail.json().data.profile.handle).toBe(alice.handle)
    expect(detail.json().data.actors.length).toBeGreaterThanOrEqual(1)
    // verification is null or a real status row — never fabricated
    const verification = detail.json().data.verification
    expect(verification === null || typeof verification.state === 'string').toBe(true)

    const missing = await authed(admin.accessToken, 'GET', '/v1/admin/users/does-not-exist')
    expect(missing.statusCode).toBe(404)
  })

  it('suspend flips status, writes audit, blocks login; unsuspend restores', async () => {
    const suspend = await authed(admin.accessToken, 'POST', `/v1/admin/users/${bob.accountId}/suspend`)
    expect(suspend.statusCode).toBe(200)
    expect(suspend.json().data.status).toBe('suspended')
    expect(suspend.json().data.previousStatus).toBe('active')

    const row = await db.selectFrom('greenfield_accounts').select('status').where('account_id', '=', bob.accountId).executeTakeFirstOrThrow()
    expect(row.status).toBe('suspended')

    const audit = await db
      .selectFrom('audit_events')
      .selectAll()
      .where('event_type', '=', 'admin.users.suspend')
      .where('resource_id', '=', bob.accountId)
      .executeTakeFirstOrThrow()
    expect(audit.account_id).toBe(admin.accountId)
    expect(audit.actor_id).toBe(admin.actorId)
    expect(audit.resource_type).toBe('account')
    expect((audit.metadata as any).newStatus).toBe('suspended')

    // The audit endpoint surfaces the admin.* row.
    const auditList = await authed(admin.accessToken, 'GET', '/v1/admin/audit?limit=50')
    expect(auditList.statusCode).toBe(200)
    expect(auditList.json().data.events.some((e: any) => e.eventType === 'admin.users.suspend' && e.resourceId === bob.accountId)).toBe(true)

    // Login is rejected while suspended.
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email: bob.email, password: bob.password}})
    expect(login.statusCode).toBe(403)
    expect(login.json().error.code).toBe('ACCOUNT_SUSPENDED')

    // Invalid transitions are refused.
    const again = await authed(admin.accessToken, 'POST', `/v1/admin/users/${bob.accountId}/suspend`)
    expect(again.statusCode).toBe(409)

    const unsuspend = await authed(admin.accessToken, 'POST', `/v1/admin/users/${bob.accountId}/unsuspend`)
    expect(unsuspend.statusCode).toBe(200)
    expect(unsuspend.json().data.status).toBe('active')

    const unsuspendAudit = await db
      .selectFrom('audit_events')
      .selectAll()
      .where('event_type', '=', 'admin.users.unsuspend')
      .where('resource_id', '=', bob.accountId)
      .executeTakeFirstOrThrow()
    expect(unsuspendAudit.actor_id).toBe(admin.actorId)

    const loginAfter = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email: bob.email, password: bob.password}})
    expect(loginAfter.statusCode).toBeLessThan(300)
    expect(loginAfter.json().data.accessToken).toBeTruthy()

    const unsuspendActive = await authed(admin.accessToken, 'POST', `/v1/admin/users/${bob.accountId}/unsuspend`)
    expect(unsuspendActive.statusCode).toBe(409)
  })

  it('refuses to suspend an allowlisted admin account', async () => {
    const selfSuspend = await authed(admin.accessToken, 'POST', `/v1/admin/users/${admin.accountId}/suspend`)
    expect(selfSuspend.statusCode).toBe(409)
    const row = await db.selectFrom('greenfield_accounts').select('status').where('account_id', '=', admin.accountId).executeTakeFirstOrThrow()
    expect(row.status).toBe('active')
    const missing = await authed(admin.accessToken, 'POST', '/v1/admin/users/does-not-exist/suspend')
    expect(missing.statusCode).toBe(404)
  })
})
