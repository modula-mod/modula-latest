// Finds 471/472/478 (migration 188): safety review with an enforced
// emergency reset and receipt, burst calming in the push-enqueue trigger,
// and the Moliboo stop ladder against the real mission runtime.
import {randomBytes, randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
type TestUser = {accountId: string; actorId: string; handle: string; email: string; accessToken: string}

describeIf('safety review, burst calming, stop ladder (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let alice: TestUser
  let bob: TestUser
  const suffix = Date.now().toString(36)
  const password = 'secure-pass-word-1'

  async function createVerifiedUser(handle: string, displayName: string): Promise<TestUser> {
    const email = `${handle}@example.com`
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, email, accessToken}
  }

  const authed = (user: TestUser, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`, ...headers}, ...(payload === undefined ? {} : {payload})})

  async function insertNotification(values: Record<string, unknown>): Promise<string> {
    const id = randomUUID()
    await db.insertInto('notifications').values({
      id, recipient_actor_id: alice.actorId, actor_id: bob.actorId, type: 'like',
      category: 'social', channels: JSON.stringify(['in-app']), dedupe_key: null, aggregate_count: 1,
      aggregate_window_started_at: null, last_aggregated_at: null, resource_type: 'post',
      resource_id: randomUUID(), body: 'liked your post', title: null, deep_link: null,
      read_at: null, created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
      priority_tier: null, priority_reason: null, priority_scope: null, digest_due_at: null, digest_bundled_at: null,
      ...values,
    } as any).execute()
    return id
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4047'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4047'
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
    alice = await createVerifiedUser(`sca${suffix}`.slice(0, 20), 'Safety Alice')
    bob = await createVerifiedUser(`scb${suffix}`.slice(0, 20), 'Safety Bob')
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('472: standard bursts coalesce into one summary; mentions and the inbox are untouched; end-now flushes', async () => {
    await sql`INSERT INTO push_device_tokens (id, account_id, actor_id, token, bundle_id)
      VALUES (${randomUUID()}, ${alice.accountId}, ${alice.actorId}, ${randomBytes(32).toString('hex')}, 'digital.modula.test')`.execute(db)
    expect((await authed(alice, 'PUT', '/v1/notifications/burst-calming', {enabled: true})).statusCode).toBe(200)
    for (let i = 0; i < 5; i++) await insertNotification({})
    await insertNotification({type: 'mention', body: 'mentioned you'})

    const deliveries = (await sql<any>`
      SELECT category, notification_id, body, data, next_attempt_at FROM push_deliveries
      WHERE recipient_actor_id = ${alice.actorId} ORDER BY created_at, id`.execute(db)).rows
    const likes = deliveries.filter((row: any) => row.category === 'likes')
    expect(likes.filter((row: any) => row.notification_id)).toHaveLength(3)
    const summary = likes.find((row: any) => !row.notification_id)
    expect(summary.data).toMatchObject({kind: 'notification-burst-summary', count: 2})
    expect(new Date(summary.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 60_000)
    expect(deliveries.filter((row: any) => row.category === 'mentions')).toHaveLength(1)
    // Activity stays complete: all six notification rows exist.
    const inbox = (await sql<any>`SELECT count(*)::int AS c FROM notifications WHERE recipient_actor_id = ${alice.actorId}`.execute(db)).rows[0]
    expect(inbox.c).toBe(6)

    const status = await authed(alice, 'GET', '/v1/notifications/burst-calming')
    expect(status.json().data).toMatchObject({enabled: true, calming: [{category: 'likes', coalescedCount: 2}]})
    // Bob has his own switch, off, and sees none of Alice's calming.
    expect((await authed(bob, 'GET', '/v1/notifications/burst-calming')).json().data).toMatchObject({enabled: false, calming: []})

    const ended = await authed(alice, 'POST', '/v1/notifications/burst-calming/end')
    expect(ended.json().data.calming).toEqual([])
    const flushed = (await sql<any>`SELECT next_attempt_at FROM push_deliveries
      WHERE recipient_actor_id = ${alice.actorId} AND data->>'kind' = 'notification-burst-summary'`.execute(db)).rows[0]
    expect(new Date(flushed.next_attempt_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    // The same burst does not immediately re-trigger.
    await insertNotification({})
    const after = (await sql<any>`SELECT count(*)::int AS c FROM push_deliveries
      WHERE recipient_actor_id = ${alice.actorId} AND category = 'likes' AND notification_id IS NOT NULL`.execute(db)).rows[0]
    expect(after.c).toBe(4)
  })

  it('471: inventory is own-account only and the emergency reset really revokes, with a receipt', async () => {
    const shareId = randomUUID()
    await sql`INSERT INTO greenfield_module_record_shares
      (share_id, owner_account_id, recipient_account_id, module_id, record_type, record_id, permission, mutation_id, payload_hash)
      VALUES (${shareId}, ${alice.accountId}, ${bob.accountId}, 'vault-notes', 'note', 'n1', 'read', ${randomUUID()}, ${randomBytes(32).toString('hex')})`.execute(db)
    await sql`INSERT INTO greenfield_gubic_activity_sharing (account_id, share_recently_played, share_achievements)
      VALUES (${alice.accountId}, TRUE, TRUE)`.execute(db)
    await sql`INSERT INTO intelligence_autonomy_grants (grant_id, owner_account_id, capabilities, max_tier, max_steps, expires_at)
      VALUES (${randomUUID()}, ${alice.accountId}, '["records:read"]'::jsonb, 'T0', 2, NOW() + INTERVAL '1 day')`.execute(db)
    const providerId = `p-${suffix}`
    await sql`INSERT INTO greenfield_connector_providers (provider_id, display_name, provider_type, authorisation_method, icon_ref, privacy_summary, data_access_summary)
      VALUES (${providerId}, 'Test Provider', 'generic', 'oauth2', 'icon', 'privacy', 'data')`.execute(db)
    const connectionId = randomUUID()
    await sql`INSERT INTO greenfield_connections (connection_id, account_id, provider_id, display_name, state, enabled)
      VALUES (${connectionId}, ${alice.accountId}, ${providerId}, 'Test', 'connected', TRUE)`.execute(db)
    await sql`INSERT INTO greenfield_connection_credentials (credential_id, connection_id, key_version, encrypted_access_token)
      VALUES (${randomUUID()}, ${connectionId}, 'v1', decode('abcd', 'hex'))`.execute(db)
    // A disconnected connection still holding a credential, and live push
    // registrations (device token seeded in the 472 test, web here).
    const deadConnectionId = randomUUID()
    await sql`INSERT INTO greenfield_connections (connection_id, account_id, provider_id, display_name, state, enabled)
      VALUES (${deadConnectionId}, ${alice.accountId}, ${providerId}, 'Old', 'disconnected', FALSE)`.execute(db)
    await sql`INSERT INTO greenfield_connection_credentials (credential_id, connection_id, key_version, encrypted_access_token)
      VALUES (${randomUUID()}, ${deadConnectionId}, 'v1', decode('ef01', 'hex'))`.execute(db)
    await sql`INSERT INTO web_push_subscriptions (id, account_id, actor_id, endpoint, p256dh, auth)
      VALUES (${randomUUID()}, ${alice.accountId}, ${alice.actorId}, ${'https://push.example.test/' + suffix}, 'p256dh-test', 'auth-test')`.execute(db)
    // A second live session for Alice.
    const second = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email: alice.email, password}})
    const secondToken = second.json().data.accessToken as string
    expect((await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${secondToken}`}})).statusCode).toBe(200)

    const review = await authed(alice, 'GET', '/v1/me/safety-review')
    expect(review.statusCode).toBe(200)
    expect(review.json().data.people).toHaveLength(1)
    expect(review.json().data.people[0]).toMatchObject({id: shareId, recipientHandle: bob.handle})
    expect(review.json().data.information.connections).toHaveLength(1)
    expect(review.json().data.sessions.length).toBeGreaterThanOrEqual(2)
    expect(review.json().data.notPresent.join(' ')).toContain('no live-location')
    // No cross-account leak, and no acting-as-Page silent reset.
    expect((await authed(bob, 'GET', '/v1/me/safety-review')).json().data.people).toEqual([])
    expect((await authed(bob, 'POST', '/v1/me/safety-review/revoke', {kind: 'record_share', id: shareId})).statusCode).toBe(404)
    expect((await authed(alice, 'GET', '/v1/me/safety-review', undefined, {'x-acting-actor': bob.actorId})).statusCode).toBe(409)
    expect((await authed(alice, 'POST', '/v1/me/safety-review/stop-sharing-now', {})).statusCode).toBe(400)

    const reset = await authed(alice, 'POST', '/v1/me/safety-review/stop-sharing-now', {confirm: true})
    expect(reset.statusCode).toBe(200)
    const receipt = reset.json().data.receipt
    expect(receipt.stopped).toMatchObject({recordShares: 1, connections: 1, connectorCredentialsDeleted: 2, autonomyGrants: 1, gubicActivitySharing: true})
    expect(receipt.stopped.pushRegistrations).toMatchObject({deviceTokens: 1, webSubscriptions: 1, currentDeviceMustReRegister: true})
    expect(receipt.remains.join(' ')).toContain('must re-register')
    expect(receipt.stopped.otherSessions).toBeGreaterThanOrEqual(1)
    expect(receipt.remains.join(' ')).toContain('Screenshots')

    const share = (await sql<any>`SELECT revoked_at FROM greenfield_module_record_shares WHERE share_id = ${shareId}`.execute(db)).rows[0]
    expect(share.revoked_at).not.toBeNull()
    const credentials = (await sql<any>`SELECT count(*)::int AS c FROM greenfield_connection_credentials WHERE connection_id = ${connectionId}`.execute(db)).rows[0]
    expect(credentials.c).toBe(0)
    const deadCredentials = (await sql<any>`SELECT count(*)::int AS c FROM greenfield_connection_credentials WHERE connection_id = ${deadConnectionId}`.execute(db)).rows[0]
    expect(deadCredentials.c).toBe(0)
    // No enabled push registration remains for the worker to dispatch to.
    const livePush = (await sql<any>`SELECT
      (SELECT count(*)::int FROM push_device_tokens WHERE account_id = ${alice.accountId} AND disabled_at IS NULL) AS device,
      (SELECT count(*)::int FROM web_push_subscriptions WHERE account_id = ${alice.accountId} AND disabled_at IS NULL) AS web,
      (SELECT count(*)::int FROM greenfield_call_push_tokens WHERE account_id = ${alice.accountId} AND disabled_at IS NULL) AS voip`.execute(db)).rows[0]
    expect(livePush).toMatchObject({device: 0, web: 0, voip: 0})
    // The other session is really signed out; this one still works.
    expect((await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${secondToken}`}})).statusCode).toBe(401)
    expect((await authed(alice, 'GET', '/v1/me/safety-review')).statusCode).toBe(200)
    expect((await authed(alice, 'GET', '/v1/me/safety-review/receipts')).json().data.receipts).toHaveLength(1)
    expect((await authed(bob, 'GET', '/v1/me/safety-review/receipts')).json().data.receipts).toEqual([])
  })

  it('478: steer a draft, pause blocks dispatch without touching approvals, answer now is honest', async () => {
    const created = await authed(alice, 'POST', '/v1/intelligence/missions', {objective: 'Summarise my recent notes.'})
    expect(created.statusCode).toBe(201)
    const missionId = created.json().data.id

    const steered = await authed(alice, 'POST', `/v1/intelligence/missions/${missionId}/steer`, {note: 'Only this week.'})
    expect(steered.statusCode).toBe(200)
    expect(steered.json().data.objective).toContain('Steer: Only this week.')
    // Concurrent steers serialise on the mission row; neither note is lost.
    const [s1, s2] = await Promise.all([
      authed(alice, 'POST', `/v1/intelligence/missions/${missionId}/steer`, {note: 'Keep it short.'}),
      authed(alice, 'POST', `/v1/intelligence/missions/${missionId}/steer`, {note: 'Name sources.'}),
    ])
    expect([s1.statusCode, s2.statusCode]).toEqual([200, 200])
    const objective = (await sql<any>`SELECT objective FROM intelligence_missions WHERE mission_id = ${missionId}`.execute(db)).rows[0].objective
    expect(objective).toContain('Steer: Keep it short.')
    expect(objective).toContain('Steer: Name sources.')

    expect((await authed(alice, 'POST', '/v1/intelligence/pause-everything')).json().data.paused).toBe(true)
    const blocked = await authed(alice, 'POST', `/v1/intelligence/missions/${missionId}/start`)
    expect(blocked.statusCode).toBe(409)
    // Still a draft: pausing consumed and approved nothing.
    const row = (await sql<any>`SELECT status FROM intelligence_missions WHERE mission_id = ${missionId}`.execute(db)).rows[0]
    expect(row.status).toBe('draft')
    // Bob is not paused by Alice's pause.
    expect((await authed(bob, 'GET', '/v1/intelligence/dispatch-control')).json().data.paused).toBe(false)

    expect((await authed(alice, 'POST', '/v1/intelligence/resume-everything')).json().data.paused).toBe(false)
    const answer = await authed(alice, 'POST', `/v1/intelligence/missions/${missionId}/answer-now`)
    expect(answer.statusCode).toBe(200)
    expect(answer.json().data).toMatchObject({status: 'cancelled', cancelledWhatRemained: true, partialResults: [], inFlightMayStillComplete: []})
    expect(answer.json().data.honesty).toContain('Nothing was in flight')
    // A cancelled mission cannot be steered with a note nothing reads.
    expect((await authed(alice, 'POST', `/v1/intelligence/missions/${missionId}/steer`, {note: 'again'})).statusCode).toBe(409)
  })
})
