// Find 30 (migration 186): recorded tiers/reasons, module digest-by-default
// with no self-declared critical, and explicit per-identity corrections.
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('explainable notifications (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let alice: TestUser
  let bob: TestUser
  const suffix = Date.now().toString(36)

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

  const authed = (user: TestUser, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`}, ...(payload === undefined ? {} : {payload})})

  async function insert(values: Record<string, unknown>): Promise<string> {
    const id = randomUUID()
    await db.insertInto('notifications').values({
      id, recipient_actor_id: alice.actorId, actor_id: bob.actorId, type: 'mention',
      category: 'social', channels: JSON.stringify(['in-app']), dedupe_key: null, aggregate_count: 1,
      aggregate_window_started_at: null, last_aggregated_at: null, resource_type: 'post',
      resource_id: randomUUID(), body: 'mentioned you', title: null, deep_link: null,
      read_at: null, created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
      priority_tier: null, priority_reason: null, priority_scope: null, digest_due_at: null, digest_bundled_at: null,
      ...values,
    } as any).execute()
    return id
  }

  const row = async (id: string) => (await sql<any>`SELECT priority_tier, priority_reason, priority_scope, digest_due_at FROM notifications WHERE id = ${id}`.execute(db)).rows[0]

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4041'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4041'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    alice = await createVerifiedUser(`ena${suffix}`.slice(0, 20), 'Explain Alice')
    bob = await createVerifiedUser(`enb${suffix}`.slice(0, 20), 'Explain Bob')
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('records tier and plain-language reason; a module cannot self-declare critical', async () => {
    const mention = await insert({})
    expect(await row(mention)).toMatchObject({priority_tier: 'interrupt'})
    expect((await row(mention)).priority_reason).toContain('mentioned you directly')

    const like = await insert({type: 'like', body: 'liked your post'})
    expect((await row(like)).priority_tier).toBe('standard')

    // The producer writes always_interrupt itself; the classifier discards it.
    const moduleRow = await insert({
      type: 'module_event', category: 'module', actor_id: null, resource_type: 'timer',
      body: 'timer finished', priority_tier: 'always_interrupt', priority_reason: 'CRITICAL',
    })
    const classified = await row(moduleRow)
    expect(classified.priority_tier).toBe('digest')
    expect(classified.priority_reason).toContain('module notifications wait')
    expect(classified.digest_due_at).not.toBeNull()

    const list = await authed(alice, 'GET', '/v1/notifications?limit=10')
    expect(list.statusCode).toBe(200)
    const item = list.json().data.items.find((n: any) => n.id === moduleRow)
    expect(item.priorityTier).toBe('digest')
    expect(item.priorityReason).toBe(classified.priority_reason)
    expect(item.digestDueAt).toBeTruthy()

    // Review regression (6310587329): an admin announcement is the in-app
    // mirror of a broadcast already pushed directly -- standard, no
    // digest date, and no do-nothing priority rule can be made for it.
    const announcement = await insert({
      type: 'admin_announcement', category: 'system', actor_id: bob.actorId,
      resource_type: 'admin_send', body: 'announcement',
    })
    const mirror = await row(announcement)
    expect(mirror.priority_tier).toBe('standard')
    expect(mirror.digest_due_at).toBeNull()
    expect(mirror.priority_reason).toContain('never sends another push or joins your digest')
    expect((await authed(alice, 'POST', `/v1/notifications/${announcement}/priority-correction`, {action: 'always_interrupt'})).statusCode).toBe(400)
    expect((await authed(alice, 'GET', '/v1/notifications/priority-rules')).json().data.rules).toEqual([])
  })

  it('less-like-this, always-interrupt and snooze change future rows only, per identity', async () => {
    const mention = await insert({})
    const corrected = await authed(alice, 'POST', `/v1/notifications/${mention}/priority-correction`, {action: 'less_like_this'})
    expect(corrected.statusCode).toBe(200)
    expect(corrected.json().data.rule.action).toBe('digest')
    expect((await row(mention)).priority_tier).toBe('interrupt') // arrived row keeps its truth
    const next = await insert({})
    expect((await row(next)).priority_tier).toBe('digest')
    expect((await row(next)).priority_reason).toContain('fewer notifications like this')

    // Bob cannot correct Alice's notification or see her rules.
    expect((await authed(bob, 'POST', `/v1/notifications/${mention}/priority-correction`, {action: 'snooze'})).statusCode).toBe(404)
    expect((await authed(bob, 'GET', '/v1/notifications/priority-rules')).json().data.rules).toEqual([])

    const promoted = await authed(alice, 'POST', `/v1/notifications/${next}/priority-correction`, {action: 'always_interrupt'})
    expect(promoted.statusCode).toBe(200)
    const after = await insert({})
    expect((await row(after)).priority_tier).toBe('always_interrupt')
    expect((await row(after)).priority_reason).toContain('Focus, quiet hours and iOS settings still apply')

    const snoozed = await authed(alice, 'POST', `/v1/notifications/${after}/priority-correction`, {action: 'snooze', snoozeHours: 2})
    expect(snoozed.statusCode).toBe(200)
    const held = await row(await insert({}))
    expect(held.priority_tier).toBe('held')
    expect(held.digest_due_at).not.toBeNull()

    expect((await authed(alice, 'POST', `/v1/notifications/${after}/priority-correction`, {action: 'snooze', snoozeHours: 99999})).statusCode).toBe(400)
    expect((await authed(alice, 'POST', `/v1/notifications/${after}/priority-correction`, {action: 'critical'})).statusCode).toBe(400)

    const rules = (await authed(alice, 'GET', '/v1/notifications/priority-rules')).json().data.rules
    expect(rules).toHaveLength(1)
    expect(rules[0].scopeLabel).toContain('mention from')
    expect((await authed(bob, 'DELETE', `/v1/notifications/priority-rules/${rules[0].id}`)).statusCode).toBe(404)
    expect((await authed(alice, 'DELETE', `/v1/notifications/priority-rules/${rules[0].id}`)).statusCode).toBe(200)
    expect((await row(await insert({}))).priority_tier).toBe('interrupt')
  })
})
