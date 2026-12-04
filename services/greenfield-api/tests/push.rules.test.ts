import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('admin push rules (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let admin: TestUser
  let alice: TestUser
  const suffix = Date.now().toString(36)
  const adminHandle = `pradmin${suffix}`.slice(0, 20)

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

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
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
    admin = await createVerifiedUser(adminHandle, 'Rules Admin')
    alice = await createVerifiedUser(`pra${suffix}`.slice(0, 20), 'Rules Alice')
  })

  afterAll(async () => {
    if (db) {
      await db.deleteFrom('notification_rule_fires').where('account_id', 'in', [admin.accountId, alice.accountId]).execute().catch(() => {})
      await db.deleteFrom('push_deliveries').where('recipient_actor_id', 'in', [admin.actorId, alice.actorId]).execute().catch(() => {})
      // Restore the seeded rule to its shipped defaults (the PATCH test edits it).
      await db.updateTable('notification_rules').set({enabled: true, config: JSON.stringify({cooldownDays: 7, maxFires: 3})} as any).where('key', '=', 'no_profile_picture').execute().catch(() => {})
    }
    await app?.close()
    await db?.destroy()
  })

  it('requires authentication and admin for rules', async () => {
    const unauth = await app.inject({method: 'GET', url: '/v1/admin/push/rules'})
    expect(unauth.statusCode).toBe(401)
    const nonAdmin = await authed(alice.accessToken, 'GET', '/v1/admin/push/rules')
    expect(nonAdmin.statusCode).toBe(403)
    const ok = await authed(admin.accessToken, 'GET', '/v1/admin/push/rules')
    expect(ok.statusCode).toBe(200)
    expect(Array.isArray(ok.json().data.rules)).toBe(true)

    const unauthPatch = await app.inject({method: 'PATCH', url: '/v1/admin/push/rules/no_profile_picture', payload: {enabled: false}})
    expect(unauthPatch.statusCode).toBe(401)
    const nonAdminPatch = await authed(alice.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {enabled: false})
    expect(nonAdminPatch.statusCode).toBe(403)

    const unauthFires = await app.inject({method: 'GET', url: '/v1/admin/push/rules/no_profile_picture/fires'})
    expect(unauthFires.statusCode).toBe(401)
    const nonAdminFires = await authed(alice.accessToken, 'GET', '/v1/admin/push/rules/no_profile_picture/fires')
    expect(nonAdminFires.statusCode).toBe(403)
  })

  it('lists the seeded no_profile_picture rule', async () => {
    const res = await authed(admin.accessToken, 'GET', '/v1/admin/push/rules')
    expect(res.statusCode).toBe(200)
    const rules = res.json().data.rules as Array<Record<string, unknown>>
    const rule = rules.find(r => r.key === 'no_profile_picture')
    expect(rule).toBeTruthy()
    expect(rule!.enabled).toBe(true)
    expect(rule!.config).toMatchObject({cooldownDays: 7, maxFires: 3})
    expect(rule!.lastFiredAt).toBeNull()
    expect(rule!.totalFires).toBe(0)
  })

  it('updates enable/disable and merges config, and validates input', async () => {
    const unknown = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_such_rule', {enabled: false})
    expect(unknown.statusCode).toBe(404)
    const empty = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {})
    expect(empty.statusCode).toBe(400)
    const badCooldown = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {config: {cooldownDays: 0}})
    expect(badCooldown.statusCode).toBe(400)
    const badMax = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {config: {maxFires: 0}})
    expect(badMax.statusCode).toBe(400)
    // Fastify's default AJV strips unknown properties before the handler, so
    // an unknown config key is dropped, not rejected: the PATCH succeeds and
    // the stored config never contains it.
    const unknownKey = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {config: {surprise: true}})
    expect(unknownKey.statusCode).toBe(200)
    expect(unknownKey.json().data.rule.config.surprise).toBeUndefined()
    const badLink = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {config: {deepLink: 'https://example.com/x'}})
    expect(badLink.statusCode).toBe(400)

    const disabled = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {enabled: false})
    expect(disabled.statusCode).toBe(200)
    expect(disabled.json().data.rule.enabled).toBe(false)

    // Config merges over the stored config instead of replacing it.
    const merged = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {config: {cooldownDays: 14}})
    expect(merged.statusCode).toBe(200)
    expect(merged.json().data.rule.config).toMatchObject({cooldownDays: 14, maxFires: 3})

    const restored = await authed(admin.accessToken, 'PATCH', '/v1/admin/push/rules/no_profile_picture', {enabled: true, config: {cooldownDays: 7, maxFires: 3}})
    expect(restored.statusCode).toBe(200)
    expect(restored.json().data.rule.enabled).toBe(true)
    expect(restored.json().data.rule.config).toMatchObject({cooldownDays: 7, maxFires: 3})
  })

  it('lists fires for a rule, with delivery status and pagination', async () => {
    const unknown = await authed(admin.accessToken, 'GET', '/v1/admin/push/rules/no_such_rule/fires')
    expect(unknown.statusCode).toBe(404)
    const empty = await authed(admin.accessToken, 'GET', '/v1/admin/push/rules/no_profile_picture/fires')
    expect(empty.statusCode).toBe(200)
    expect(empty.json().data).toMatchObject({fires: [], total: 0})

    const now = new Date()
    const deliveryIds = [randomUUID(), randomUUID(), randomUUID()]
    for (const deliveryId of deliveryIds) {
      await db.insertInto('push_deliveries').values({
        id: deliveryId, recipient_actor_id: alice.actorId, category: 'system', actor_id: null,
        title: 'Add a profile picture', body: 'Add a photo so people recognise you.',
        deep_link: `modula://profile/${alice.handle}`, thread_id: 'notification-rule:no_profile_picture',
        data: {source: 'notification-rule', ruleKey: 'no_profile_picture'},
      } as any).execute()
    }
    for (let i = 0; i < 3; i++) {
      await db.insertInto('notification_rule_fires').values({
        id: randomUUID(), rule_key: 'no_profile_picture', account_id: alice.accountId, actor_id: alice.actorId,
        channel: 'apns', title: 'Add a profile picture', body: 'Add a photo so people recognise you.',
        deep_link: `modula://profile/${alice.handle}`, delivery_id: deliveryIds[i]!,
        fired_at: new Date(now.getTime() - i * 24 * 60 * 60_000),
      } as any).execute()
    }

    const page1 = await authed(admin.accessToken, 'GET', '/v1/admin/push/rules/no_profile_picture/fires?limit=2')
    expect(page1.statusCode).toBe(200)
    expect(page1.json().data.total).toBe(3)
    expect(page1.json().data.fires).toHaveLength(2)
    expect(page1.json().data.fires[0].deliveryStatus).toBe('queued')
    expect(page1.json().data.fires[0].deliveryId).toBe(deliveryIds[0])
    const page2 = await authed(admin.accessToken, 'GET', '/v1/admin/push/rules/no_profile_picture/fires?limit=2&offset=2')
    expect(page2.json().data.fires).toHaveLength(1)
    expect(page2.json().data.fires[0].deliveryId).toBe(deliveryIds[2])
  })
})
