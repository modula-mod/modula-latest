// Finds 488/489: the recently-cleared and snoozed notification tray,
// and zero-results search recovery counted only after authorisation.
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {SearchRepository} from '../src/domains/search/repository.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('notification tray and search recovery (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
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

  async function insert(values: Record<string, unknown> = {}): Promise<string> {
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

  const listIds = async () => (await authed(alice, 'GET', '/v1/notifications?limit=50')).json().data.items.map((n: any) => n.id)
  const tray = async () => (await authed(alice, 'GET', '/v1/notifications/tray')).json().data

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4042'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4042'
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
    alice = await createVerifiedUser(`tra${suffix}`.slice(0, 20), 'Tray Alice')
    bob = await createVerifiedUser(`trb${suffix}`.slice(0, 20), 'Tray Bob')
    carol = await createVerifiedUser(`trc${suffix}`.slice(0, 20), 'Tray Carol')
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('clears to the tray, restores, snoozes one row, and stays recipient-scoped', async () => {
    const cleared = await insert()
    const snoozed = await insert({body: 'snooze me'})
    const kept = await insert({body: 'keep me'})

    const dismiss = await authed(alice, 'POST', `/v1/notifications/${cleared}/dismiss`, {})
    expect(dismiss.statusCode).toBe(200)
    expect(dismiss.json().data).toMatchObject({dismissed: true, retained: true})
    const snooze = await authed(alice, 'POST', `/v1/notifications/${snoozed}/snooze`, {hours: 5})
    expect(snooze.statusCode).toBe(200)
    expect(Date.parse(snooze.json().data.snoozedUntil)).toBeGreaterThan(Date.now())

    expect(await listIds()).toContain(kept)
    expect(await listIds()).not.toContain(cleared)
    expect(await listIds()).not.toContain(snoozed)
    const first = await tray()
    expect(first.historyEnabled).toBe(true)
    expect(first.retentionHours).toBe(24)
    expect(first.recentlyCleared.map((n: any) => n.id)).toEqual([cleared])
    expect(first.recentlyCleared[0].dismissedAt).toBeTruthy()
    expect(first.snoozed.map((n: any) => n.id)).toEqual([snoozed])

    // Bob can neither see nor move Alice's tray rows.
    expect((await authed(bob, 'GET', '/v1/notifications/tray')).json().data.recentlyCleared).toEqual([])
    expect((await authed(bob, 'POST', `/v1/notifications/${cleared}/restore`, {})).statusCode).toBe(404)
    expect((await authed(bob, 'POST', `/v1/notifications/${kept}/dismiss`, {})).statusCode).toBe(404)
    expect((await authed(alice, 'POST', `/v1/notifications/${kept}/snooze`, {hours: 0})).statusCode).toBe(400)

    expect((await authed(alice, 'POST', `/v1/notifications/${cleared}/restore`, {})).statusCode).toBe(200)
    expect((await authed(alice, 'POST', `/v1/notifications/${snoozed}/unsnooze`, {})).statusCode).toBe(200)
    expect(await listIds()).toEqual(expect.arrayContaining([cleared, snoozed, kept]))
    expect((await tray()).recentlyCleared).toEqual([])
  })

  it('limits purge privileges and redacts unsupported types in the tray', async () => {
    const acl = await sql`SELECT
      has_table_privilege('modula_api', 'public.notifications', 'DELETE') AS direct,
      has_function_privilege('modula_api', 'public.greenfield_purge_notification_tray(text)', 'EXECUTE') AS api,
      has_function_privilege('modula_worker', 'public.greenfield_purge_notification_tray(text)', 'EXECUTE') AS worker`.execute(db)
    expect(acl.rows[0]).toEqual({direct: false, api: true, worker: false})
    const id = await insert({body: 'do not expose', deep_link: 'modula://post/private'})
    expect((await authed(alice, 'POST', `/v1/notifications/${id}/dismiss`, {})).statusCode).toBe(200)
    const result = await authed(alice, 'GET', '/v1/notifications/tray?supportedTypes=like')
    const row = result.json().data.recentlyCleared.find((item: any) => item.id === id)
    expect(row).toMatchObject({type: 'fallback', dismissedAt: expect.any(String)})
    expect(JSON.stringify(row)).not.toContain('do not expose')
    expect(JSON.stringify(row)).not.toContain('modula://post/private')
    expect((await authed(alice, 'POST', `/v1/notifications/${id}/restore`, {})).statusCode).toBe(200)
  })

  it('deletes cleared rows after the window, and at once when history goes off', async () => {
    const old = await insert({body: 'old cleared', deep_link: 'modula://post/secret'})
    await db.insertInto('push_deliveries').values({
      id: randomUUID(), recipient_actor_id: alice.actorId, notification_id: old, category: 'mentions',
      actor_id: bob.actorId, title: null, body: 'old cleared', deep_link: 'modula://post/secret',
      thread_id: null, data: {}, admin_send_id: null, status: 'queued', attempts: 0,
      next_attempt_at: new Date(), lease_expires_at: null, last_error: null, sent_count: 0,
      created_at: new Date(), updated_at: new Date()}).execute()
    await authed(alice, 'POST', `/v1/notifications/${old}/dismiss`, {})
    await sql`UPDATE notifications SET dismissed_at = NOW() - INTERVAL '25 hours' WHERE id = ${old}`.execute(db)
    // The next read deletes it; it is not an archive and cannot be restored.
    expect((await tray()).recentlyCleared.map((n: any) => n.id)).not.toContain(old)
    expect((await authed(alice, 'POST', `/v1/notifications/${old}/restore`, {})).statusCode).toBe(404)
    // Gone, not soft-deleted: no notification row, no push copy of it.
    expect(await db.selectFrom('notifications').select('id').where('id', '=', old).executeTakeFirst()).toBeUndefined()
    expect(await db.selectFrom('push_deliveries').select('id').where('notification_id', '=', old).executeTakeFirst()).toBeUndefined()

    const cleared = await insert({body: 'cleared before off'})
    const snoozed = await insert({body: 'still waiting'})
    await authed(alice, 'POST', `/v1/notifications/${cleared}/dismiss`, {})
    await authed(alice, 'POST', `/v1/notifications/${snoozed}/snooze`, {hours: 3})
    const off = await authed(alice, 'PATCH', '/v1/notifications/tray/preferences', {historyEnabled: false})
    expect(off.statusCode).toBe(200)
    const afterOff = await tray()
    expect(afterOff.historyEnabled).toBe(false)
    expect(afterOff.recentlyCleared).toEqual([])
    // A snoozed row is active, not history: it survives history off.
    expect(afterOff.snoozed.map((n: any) => n.id)).toContain(snoozed)
    expect((await authed(alice, 'POST', `/v1/notifications/${cleared}/restore`, {})).statusCode).toBe(404)
    expect(await db.selectFrom('notifications').select('id').where('id', '=', cleared).executeTakeFirst()).toBeUndefined()

    const later = await insert({body: 'cleared while off'})
    const dismiss = await authed(alice, 'POST', `/v1/notifications/${later}/dismiss`, {})
    expect(dismiss.json().data).toMatchObject({dismissed: true, retained: false})
    expect(await db.selectFrom('notifications').select('id').where('id', '=', later).executeTakeFirst()).toBeUndefined()
    await authed(alice, 'PATCH', '/v1/notifications/tray/preferences', {historyEnabled: true})
    expect((await tray()).recentlyCleared).toEqual([])
  })

  it('re-checks blocks in the tray at read time', async () => {
    const fromCarol = await insert({actor_id: carol.actorId, body: 'carol cleared'})
    await authed(alice, 'POST', `/v1/notifications/${fromCarol}/dismiss`, {})
    expect((await tray()).recentlyCleared.map((n: any) => n.id)).toContain(fromCarol)
    const now = new Date()
    await db.insertInto('blocks').values({
      id: `tray-b-${suffix}`, blocker_actor_id: alice.actorId, blocked_actor_id: carol.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    expect((await tray()).recentlyCleared.map((n: any) => n.id)).not.toContain(fromCarol)
  })

  it('counts search recovery only after audience, block and entitlement checks', async () => {
    const token = `recoverytoken${suffix}`
    const now = new Date().toISOString()
    const repository = new SearchRepository(db)
    const seed = (entityType: any, entityId: string, owner: TestUser, visibility: any, metadata: Record<string, unknown> = {}) =>
      repository.upsertDocument({
        documentId: `${entityType}:${entityId}`, schemaVersion: '1.0.0', entityType, entityId,
        sourceVersion: 1, accountId: owner.accountId, ownerId: owner.actorId,
        title: `${token} title`, body: `${token} body`, summary: undefined,
        keywords: [token], tags: [], visibility, status: 'active', language: 'en', metadata,
        createdAt: now, updatedAt: now, indexedAt: now,
      })
    await seed('post', `rec-public-${suffix}`, bob, 'public')
    // Carol is blocked by Alice (previous test): public, but must not count.
    await seed('post', `rec-blocked-${suffix}`, carol, 'public')
    await seed('post', `rec-private-${suffix}`, bob, 'private')
    // A module record Alice has no installation, share or grant for.
    await seed('module-record', `rec-record-${suffix}`, bob, 'public',
      {moduleId: 'digital.modula.absent', recordType: 'notes', recordId: `rec-${suffix}`})

    // Notes hold nothing for this token: a true zero with one way back.
    const zero = await authed(alice, 'GET', `/v1/search?q=${token}&entityType=note&limit=20`)
    expect(zero.statusCode).toBe(200)
    const data = zero.json().data
    expect(data.results).toEqual([])
    expect(data.recovery.query).toBe(token)
    expect(data.recovery.options).toEqual([
      {remove: 'entityTypes', count: 1, countIsExact: true},
    ])
    // Totals on the recovery response are post-authorisation too: the
    // blocked public post and the unentitled module record move nothing.
    expect(data.totals.post).toBe(1)
    expect(data.totals['module-record']).toBe(0)
    expect(data.totals.note).toBe(0)

    // A search that finds something carries no recovery claim.
    const found = await authed(alice, 'GET', `/v1/search?q=${token}&limit=20`)
    expect(found.json().data.results.map((r: any) => r.entityId)).toContain(`rec-public-${suffix}`)
    expect(found.json().data.recovery).toBeUndefined()

    // Nothing anywhere: recovery is present but empty, never a hint
    // that hidden records exist.
    const none = await authed(alice, 'GET', `/v1/search?q=absent${token}&entityType=note&limit=20`)
    expect(none.json().data.recovery.options).toEqual([])
    expect(Object.values(none.json().data.totals).every((n: any) => n === 0)).toBe(true)
  })
})
