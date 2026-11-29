import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {enqueuePush} from '../src/domains/push/service.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('admin push sends (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let admin: TestUser
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
  let dave: TestUser
  const suffix = Date.now().toString(36)
  const adminHandle = `psadmin${suffix}`.slice(0, 20)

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

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }

  async function registerDevice(user: TestUser, token: string) {
    const res = await authed(user.accessToken, 'POST', '/v1/push/devices', {token, environment: 'development'})
    expect(res.statusCode).toBe(201)
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4031'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4031'
process.env.MODULA_DATABASE_URL=<redacted>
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
    admin = await createVerifiedUser(adminHandle, 'Push Admin')
    alice = await createVerifiedUser(`psa${suffix}`.slice(0, 20), 'Push Alice')
    bob = await createVerifiedUser(`psb${suffix}`.slice(0, 20), 'Push Bob')
    carol = await createVerifiedUser(`psc${suffix}`.slice(0, 20), 'Push Carol')
    dave = await createVerifiedUser(`psd${suffix}`.slice(0, 20), 'Push Dave')
    // Admin, Alice and Carol have active devices. Bob opted out. Dave has no device.
    // Carol has no preferences row (device registered without a timezone, so no
    // row is seeded) and therefore counts as push-enabled.
    await registerDevice(admin, randomBytes(32).toString('hex'))
    await registerDevice(alice, randomBytes(32).toString('hex'))
    await registerDevice(bob, randomBytes(32).toString('hex'))
    await registerDevice(carol, randomBytes(32).toString('hex'))
    await db.insertInto('push_notification_preferences').values({actor_id: bob.actorId, push_enabled: false} as any).execute()
  })

  afterAll(async () => {
    if (db) {
      const actorIds = [admin, alice, bob, carol, dave].map(u => u.actorId)
      await db.deleteFrom('push_deliveries').where('recipient_actor_id', 'in', actorIds).execute().catch(() => {})
      await db.deleteFrom('push_admin_sends').where('sender_account_id', '=', admin.accountId).execute().catch(() => {})
      await db.deleteFrom('push_device_tokens').where('actor_id', 'in', actorIds).execute().catch(() => {})
      await db.deleteFrom('push_notification_preferences').where('actor_id', 'in', actorIds).execute().catch(() => {})
    }
    await app?.close()
    await db?.destroy()
  })

  it('requires authentication and admin for sends', async () => {
    const unauth = await app.inject({method: 'POST', url: '/v1/admin/push/sends', payload: {title: 'Hi', body: 'Hello', audience: {type: 'all'}}})
    expect(unauth.statusCode).toBe(401)
    const nonAdmin = await authed(alice.accessToken, 'POST', '/v1/admin/push/sends', {title: 'Hi', body: 'Hello', audience: {type: 'all'}})
    expect(nonAdmin.statusCode).toBe(403)
    const ok = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {title: 'Hi', body: 'Hello', audience: {type: 'accounts', accounts: [alice.handle]}})
    expect(ok.statusCode).toBe(201)
    expect(ok.json().data.sendId).toBeTruthy()

    const unauthList = await app.inject({method: 'GET', url: '/v1/admin/push/sends'})
    expect(unauthList.statusCode).toBe(401)
    const nonAdminList = await authed(alice.accessToken, 'GET', '/v1/admin/push/sends')
    expect(nonAdminList.statusCode).toBe(403)
    const adminList = await authed(admin.accessToken, 'GET', '/v1/admin/push/sends')
    expect(adminList.statusCode).toBe(200)
    expect(Array.isArray(adminList.json().data.sends)).toBe(true)

    const unknown = await authed(admin.accessToken, 'GET', '/v1/admin/push/sends/does-not-exist')
    expect(unknown.statusCode).toBe(404)
  })

  it('validates the send body', async () => {
    const cases: unknown[] = [
      {},
      {title: '', body: 'Hello', audience: {type: 'all'}},
      {title: 'Hi', body: '', audience: {type: 'all'}},
      {title: 'x'.repeat(121), body: 'Hello', audience: {type: 'all'}},
      {title: 'Hi', body: 'x'.repeat(1001), audience: {type: 'all'}},
      {title: 'Hi', body: 'Hello', deepLink: 'https://example.com/x', audience: {type: 'all'}},
      {title: 'Hi', body: 'Hello', deepLink: `modula://${'x'.repeat(500)}`, audience: {type: 'all'}},
      {title: 'Hi', body: 'Hello', audience: {type: 'nobody'}},
      {title: 'Hi', body: 'Hello', audience: {type: 'accounts', accounts: []}},
      {title: 'Hi', body: 'Hello', audience: {type: 'accounts', accounts: Array.from({length: 101}, (_, i) => `user-${i}`)}},
      {title: 'Hi', body: 'Hello', audience: {type: 'accounts', accounts: ['ok', '']}},
    ]
    for (const payload of cases) {
      const res = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', payload)
      expect(res.statusCode).toBe(400)
    }
    const okDeepLink = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {title: 'Hi', body: 'Hello', deepLink: 'modula://activity', audience: {type: 'accounts', accounts: [alice.handle]}})
    expect(okDeepLink.statusCode).toBe(201)
  })

  it("resolves 'all' to device owners with push on, and links deliveries", async () => {
    const res = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {title: 'All hands', body: 'Hello everyone', deepLink: 'modula://activity', audience: {type: 'all'}})
    expect(res.statusCode).toBe(201)
    const data = res.json().data
    // Admin, Alice and Carol resolve and all three are enqueued — the
    // sender receives their own admin broadcast (allowSelf). Bob opted
    // out, Dave has no device.
    // Other suites share this test database and may leave devices behind, so
    // the counts are asserted relative to the deliveries this send produced
    // rather than as absolute totals.
    expect(data.audienceCount).toBe(data.enqueuedCount + data.skippedCount)
    expect(data.enqueuedCount).toBeGreaterThanOrEqual(3)
    expect(data.unresolved).toEqual([])
    const deliveries = await db.selectFrom('push_deliveries').selectAll().where('admin_send_id', '=', data.sendId).execute()
    const recipientIds = deliveries.map(d => d.recipient_actor_id)
    expect(recipientIds).toContain(alice.actorId)
    expect(recipientIds).toContain(carol.actorId)
    expect(recipientIds).toContain(admin.actorId)
    expect(recipientIds).not.toContain(bob.actorId)
    expect(recipientIds).not.toContain(dave.actorId)
    expect(data.enqueuedCount).toBeGreaterThanOrEqual(deliveries.length)
    for (const row of deliveries) {
      expect(row.category).toBe('system')
      expect(row.actor_id).toBe(admin.actorId)
      expect(row.title).toBe('All hands')
      expect(row.body).toBe('Hello everyone')
      expect(row.deep_link).toBe('modula://activity')
      expect(row.status).toBe('queued')
      expect((row.data as any).adminSendId).toBe(data.sendId)
      expect((row.data as any).source).toBe('admin-send')
    }
    const audit = await db.selectFrom('audit_events').selectAll().where('event_type', '=', 'push.admin_send').where('resource_id', '=', data.sendId).executeTakeFirstOrThrow()
    expect(audit.account_id).toBe(admin.accountId)
    expect(audit.actor_id).toBe(admin.actorId)
    const expectedHash = createHash('sha256').update('All hands\nHello everyone\nmodula://activity').digest('hex')
    expect((audit.metadata as any).contentHash).toBe(expectedHash)
    expect((audit.metadata as any).audienceCount).toBe(data.audienceCount)
    expect((audit.metadata as any).enqueuedCount).toBe(data.enqueuedCount)
  })

  it('includes the sender themself in an admin send', async () => {
    const res = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {title: 'To me too', body: 'The sender gets this', audience: {type: 'accounts', accounts: [admin.handle]}})
    expect(res.statusCode).toBe(201)
    const data = res.json().data
    expect(data.audienceCount).toBe(1)
    expect(data.enqueuedCount).toBe(1)
    expect(data.skippedCount).toBe(0)
    const deliveries = await db.selectFrom('push_deliveries').selectAll().where('admin_send_id', '=', data.sendId).execute()
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].recipient_actor_id).toBe(admin.actorId)
    expect(deliveries[0].category).toBe('system')
    expect(deliveries[0].status).toBe('queued')
  })

  it('enqueuePush still suppresses self-sends unless allowSelf is set', async () => {
    const selfDefault = await enqueuePush(db, {recipientActorId: alice.actorId, category: 'messages', actorId: alice.actorId, body: 'to myself'})
    expect(selfDefault).toBe(false)
    const selfAllowed = await enqueuePush(db, {recipientActorId: alice.actorId, category: 'messages', actorId: alice.actorId, body: 'to myself', allowSelf: true})
    expect(selfAllowed).toBe(true)
    const rows = await db.selectFrom('push_deliveries').selectAll().where('recipient_actor_id', '=', alice.actorId).where('body', '=', 'to myself').execute()
    expect(rows).toHaveLength(1)
    expect(rows[0].category).toBe('messages')
    await db.deleteFrom('push_deliveries').where('id', '=', rows[0].id).execute()
  })

  it('resolves specific accounts by handle and by account id, and reports unresolved', async () => {
    const res = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {
      title: 'For you',
      body: 'A personal note',
      audience: {type: 'accounts', accounts: [bob.handle, carol.accountId, alice.handle, alice.handle, 'ghost-handle', '00000000-0000-0000-0000-000000000000']},
    })
    expect(res.statusCode).toBe(201)
    const data = res.json().data
    // Bob (opted out) still enqueues for specific sends — runPushPass
    // suppresses at delivery time. Duplicates are de-duplicated.
    expect(data.audienceCount).toBe(3)
    expect(data.enqueuedCount).toBe(3)
    expect(data.skippedCount).toBe(0)
    expect(data.unresolved).toEqual(['ghost-handle', '00000000-0000-0000-0000-000000000000'])
    const deliveries = await db.selectFrom('push_deliveries').selectAll().where('admin_send_id', '=', data.sendId).execute()
    expect(deliveries.map(d => d.recipient_actor_id).sort()).toEqual([alice.actorId, bob.actorId, carol.actorId].sort())
  })

  it('mirrors each resolved recipient into the in-app Activity feed', async () => {
    const res = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {
      title: 'Mirror me',
      body: 'You should see this in Activity',
      deepLink: 'modula://activity',
      audience: {type: 'accounts', accounts: [alice.handle, dave.handle, 'ghost-handle']},
    })
    expect(res.statusCode).toBe(201)
    const data = res.json().data
    expect(data.audienceCount).toBe(2)
    // Dave has no device, so his push is skipped — but the Activity mirror
    // still reaches him. The ghost handle resolves to nobody.
    expect(data.enqueuedCount).toBe(1)
    expect(data.skippedCount).toBe(1)
    expect(data.unresolved).toEqual(['ghost-handle'])
    const mirrored = await db
      .selectFrom('outbox_events')
      .selectAll()
      .where('event_type', '=', 'notification.create')
      .where('aggregate_type', '=', 'admin_send')
      .where('aggregate_id', '=', data.sendId)
      .execute()
    expect(mirrored).toHaveLength(2)
    const byRecipient = new Map(mirrored.map(row => [(row.payload as any).recipientActorId, row.payload as any]))
    for (const recipientActorId of [alice.actorId, dave.actorId]) {
      const payload = byRecipient.get(recipientActorId)
      expect(payload).toMatchObject({
        type: 'admin_announcement',
        actorId: admin.actorId,
        recipientActorId,
        resourceType: 'admin_send',
        resourceId: data.sendId,
        dedupeKey: 'admin-send:' + data.sendId + ':' + recipientActorId,
        body: 'You should see this in Activity',
        title: 'Mirror me',
        deepLink: 'modula://activity',
        category: 'system',
        channels: ['in-app'],
        deliveryMode: 'idempotent',
      })
    }
    const audit = await db.selectFrom('audit_events').selectAll().where('event_type', '=', 'push.admin_send').where('resource_id', '=', data.sendId).executeTakeFirstOrThrow()
    expect((audit.metadata as any).activityMirroredCount).toBe(2)
  })

  it('lists sends newest first and details delivery summary counts', async () => {
    const first = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {title: 'First', body: 'One', audience: {type: 'accounts', accounts: [alice.handle]}})
    const second = await authed(admin.accessToken, 'POST', '/v1/admin/push/sends', {title: 'Second', body: 'Two', audience: {type: 'accounts', accounts: [alice.handle, carol.handle]}})
    const sendId = second.json().data.sendId as string
    const list = await authed(admin.accessToken, 'GET', '/v1/admin/push/sends?limit=2')
    expect(list.statusCode).toBe(200)
    const sends = list.json().data.sends
    expect(sends).toHaveLength(2)
    expect(sends[0].id).toBe(sendId)
    expect(sends[1].id).toBe(first.json().data.sendId)
    expect(sends[0].title).toBe('Second')

    // Seed one delivery in every status for the second send.
    const statuses = ['queued', 'sending', 'sent', 'suppressed', 'failed', 'dead_letter'] as const
    for (const status of statuses) {
      await db.insertInto('push_deliveries').values({
        id: randomUUID(), recipient_actor_id: alice.actorId, category: 'system', actor_id: admin.actorId,
        title: 'Second', body: 'Two', deep_link: null, thread_id: null, data: {}, admin_send_id: sendId,
        status, attempts: 0, next_attempt_at: new Date(), lease_expires_at: null, last_error: null, sent_count: 0,
        created_at: new Date(), updated_at: new Date(),
      } as any).execute()
    }
    const detail = await authed(admin.accessToken, 'GET', `/v1/admin/push/sends/${sendId}`)
    expect(detail.statusCode).toBe(200)
    const send = detail.json().data.send
    expect(send.title).toBe('Second')
    expect(send.audienceCount).toBe(2)
    // Two real enqueued rows (queued) plus one seeded row per status.
    expect(send.deliveries).toEqual({queued: 3, sending: 1, sent: 1, suppressed: 1, failed: 1, dead_letter: 1, total: 8})
  })
})

describeIf('admin push sends rate limit (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let adminToken: string
  let aliceHandle: string

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4032'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4032'
process.env.MODULA_DATABASE_URL=<redacted>
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    // Reuse the admin account created by the main suite above: its handle is
    // still in MODULA_ADMIN_HANDLES from that suite's setup.
    const adminHandle = process.env.MODULA_ADMIN_HANDLES!
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email: `${adminHandle}@example.com`, password: 'secure-pass-word-1'}})
    expect(session.statusCode).toBe(200)
    adminToken = session.json().data.accessToken as string
    // Send to the admin themself: admin sends include the sender
    // (allowSelf), so each send is a 201 with enqueued 1 — the route
    // still runs fully, which is all the rate-limit check needs.
    // (Registering a fresh recipient here would hit the DB-backed
    // email-challenge ip rate limit: the main suite already registered
    // five accounts from this IP.)
    aliceHandle = adminHandle
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('allows 10 sends per minute, then 429s', async () => {
    const codes: number[] = []
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({method: 'POST', url: '/v1/admin/push/sends', headers: {authorization: `Bearer ${adminToken}`}, payload: {title: `Rate ${i}`, body: 'Hello', audience: {type: 'accounts', accounts: [aliceHandle]}}})
      codes.push(res.statusCode)
    }
    expect(codes.slice(0, 10)).toEqual(Array(10).fill(201))
    expect(codes[10]).toBe(429)
  })
})
