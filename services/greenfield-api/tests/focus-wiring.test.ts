// Tab-bar Focus wiring (S2a + S2b, migration 169).
//
// S2a: manual activation of the canonical Quiet Hours store through the
// push-preferences API — the same store and DTO shape the scheduled
// window uses, with an effective state (activeNow / effectiveEndsAt)
// the client mirror can consume.
//
// S2b: end-to-end presence masking. A Focus-masked (Invisible) account
// reads as plain offline — never "hidden", no last-seen — on the
// presence endpoint that feeds contact/friend lists, conversation
// headers and conversation lists; its typing signal is never stored or
// broadcast; realtime presence recipients are empty; and its own
// sending, delivery and presence reads are unaffected (the mask is NOT
// reciprocal, unlike the older presenceVisibility=nobody setting, whose
// behaviour is unchanged). Pinned Idle downgrades an online readout to
// idle and nothing else.
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

type User = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('focus wiring: manual quiet hours + presence masking (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let counter = 0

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
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    runSuffix = Date.now().toString(36).slice(-6)
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  // ---- S2b: presence masking ------------------------------------------

  it('masks a Focus-invisible account as offline on every presence surface, typing included', async () => {
    const [a, b] = [await user('fa'), await user('fb')]
    await follow(b, a)
    const convo = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})).json().data.conversation
    await authed(a.accessToken, 'POST', '/v1/presence/heartbeat', {})
    await authed(b.accessToken, 'POST', '/v1/presence/heartbeat', {})

    // Baseline: b reads online with a last-seen, and typing shows.
    let items = (await authed(a.accessToken, 'GET', `/v1/presence?actorIds=${b.actorId}`)).json().data.items
    expect(items[0]).toMatchObject({actorId: b.actorId, status: 'online'})
    expect(items[0].lastActiveAt).not.toBeNull()
    const typed = await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/typing`, {})
    expect(typed.json().data.published).toBe(true)
    expect((await authed(a.accessToken, 'GET', `/v1/conversations/${convo.id}/typing`)).json().data.typing).toHaveLength(1)

    // b goes Invisible.
    const focus = (await authed(b.accessToken, 'PATCH', '/v1/presence/focus', {invisible: true})).json().data
    expect(focus).toMatchObject({invisible: true, idlePinned: false, effectiveStatus: 'invisible'})

    // Presence readout: plain offline, no last-seen leak, not "hidden".
    items = (await authed(a.accessToken, 'GET', `/v1/presence?actorIds=${b.actorId}`)).json().data.items
    expect(items[0]).toEqual({actorId: b.actorId, status: 'offline', lastActiveAt: null})

    // The live typing signal from before the mask is withdrawn, and a
    // masked actor publishes no new typing signal.
    expect((await authed(a.accessToken, 'GET', `/v1/conversations/${convo.id}/typing`)).json().data.typing).toHaveLength(0)
    const typedMasked = await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/typing`, {})
    expect(typedMasked.json().data.published).toBe(false)
    expect((await authed(a.accessToken, 'GET', `/v1/conversations/${convo.id}/typing`)).json().data.typing).toHaveLength(0)

    // Masked sending and delivery are unaffected: b's message arrives.
    const sent = await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {text: 'still here, just invisible'})
    expect(sent.statusCode).toBe(201)
    const thread = (await authed(a.accessToken, 'GET', `/v1/conversations/${convo.id}/messages`)).json().data.items
    expect(thread.some((m: any) => m.body === 'still here, just invisible')).toBe(true)

    // The mask is not reciprocal: b still reads a's presence normally,
    // and b's own conversation list/read state work.
    const bView = (await authed(b.accessToken, 'GET', `/v1/presence?actorIds=${a.actorId}`)).json().data.items
    expect(bView[0]).toMatchObject({actorId: a.actorId, status: 'online'})
    const bList = (await authed(b.accessToken, 'GET', '/v1/conversations')).json().data
    expect(JSON.stringify(bList)).toContain(convo.id)
    expect((await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/read`, {})).statusCode).toBe(200)

    // Unmasking restores the normal readout.
    await authed(b.accessToken, 'PATCH', '/v1/presence/focus', {invisible: false})
    await authed(b.accessToken, 'POST', '/v1/presence/heartbeat', {})
    items = (await authed(a.accessToken, 'GET', `/v1/presence?actorIds=${b.actorId}`)).json().data.items
    expect(items[0]).toMatchObject({actorId: b.actorId, status: 'online'})
  })

  it('pins Idle over an online readout, and only over an online readout', async () => {
    const [a, b] = [await user('ia'), await user('ib')]
    await follow(b, a)
    await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})
    await authed(b.accessToken, 'POST', '/v1/presence/heartbeat', {})
    const focus = (await authed(b.accessToken, 'PATCH', '/v1/presence/focus', {idlePinned: true})).json().data
    expect(focus).toMatchObject({invisible: false, idlePinned: true, effectiveStatus: 'idle'})
    const items = (await authed(a.accessToken, 'GET', `/v1/presence?actorIds=${b.actorId}`)).json().data.items
    expect(items[0]).toMatchObject({actorId: b.actorId, status: 'idle'})
    expect(items[0].lastActiveAt).not.toBeNull()
    await authed(b.accessToken, 'PATCH', '/v1/presence/focus', {idlePinned: false})
    const after = (await authed(a.accessToken, 'GET', `/v1/presence?actorIds=${b.actorId}`)).json().data.items
    expect(after[0]).toMatchObject({actorId: b.actorId, status: 'online'})
  })

  it('guards the focus endpoints: auth required, unknown fields and non-booleans rejected', async () => {
    const a = await user('ga')
    expect((await app.inject({method: 'GET', url: '/v1/presence/focus'})).statusCode).toBe(401)
    expect((await authed(a.accessToken, 'PATCH', '/v1/presence/focus', {bogus: true})).statusCode).toBe(400)
    expect((await authed(a.accessToken, 'PATCH', '/v1/presence/focus', {invisible: 'yes'})).statusCode).toBe(400)
    const own = (await authed(a.accessToken, 'GET', '/v1/presence/focus')).json().data
    expect(own).toMatchObject({invisible: false, idlePinned: false})
  })

  // ---- S2a: manual Quiet Hours activation ------------------------------

  it('activates manual quiet hours with a real end time and reads the effective state on both endpoints', async () => {
    const a = await user('qa')
    const until = new Date(Date.now() + 2 * 60 * 60_000)
    const patched = await authed(a.accessToken, 'PATCH', '/v1/push/preferences', {
      quietHours: {manualActive: true, manualUntil: until.toISOString()},
    })
    expect(patched.statusCode, patched.body).toBe(200)
    const quiet = patched.json().data.quietHours
    expect(quiet.manualActive).toBe(true)
    expect(quiet.manualUntil).toBe(until.toISOString())
    expect(quiet.activeNow).toBe(true)
    expect(quiet.effectiveEndsAt).toBe(until.toISOString())

    // The notification-preferences endpoint composes the same truth.
    const notif = (await authed(a.accessToken, 'GET', '/v1/accounts/me/notification-preferences')).json().data
    expect(notif.quietHours).toMatchObject({manualActive: true, manualUntil: until.toISOString(), activeNow: true, effectiveEndsAt: until.toISOString()})

    // "Until I turn it off": no end, still active, no effective end.
    const cleared = await authed(a.accessToken, 'PATCH', '/v1/push/preferences', {
      quietHours: {manualActive: true, manualUntil: null},
    })
    expect(cleared.json().data.quietHours).toMatchObject({manualActive: true, manualUntil: null, activeNow: true, effectiveEndsAt: null})

    // Turning it off restores the inactive state.
    const off = await authed(a.accessToken, 'PATCH', '/v1/push/preferences', {
      quietHours: {manualActive: false},
    })
    expect(off.json().data.quietHours).toMatchObject({manualActive: false, manualUntil: null, activeNow: false, effectiveEndsAt: null})
  })

  it('treats an expired manual activation as inactive (expiry restores delivery state)', async () => {
    const a = await user('qe')
    const until = new Date(Date.now() + 60 * 60_000)
    await authed(a.accessToken, 'PATCH', '/v1/push/preferences', {
      quietHours: {manualActive: true, manualUntil: until.toISOString()},
    })
    // Time passes: the stored end is now in the past.
    await db.updateTable('push_notification_preferences')
      .set({quiet_hours_manual_until: new Date(Date.now() - 60_000)} as any)
      .where('actor_id', '=', a.actorId)
      .execute()
    const quiet = (await authed(a.accessToken, 'GET', '/v1/push/preferences')).json().data.quietHours
    expect(quiet.manualActive).toBe(false)
    expect(quiet.activeNow).toBe(false)
    expect(quiet.effectiveEndsAt).toBeNull()
  })

  it('rejects malformed or past manual end times', async () => {
    const a = await user('qv')
    const badDate = await authed(a.accessToken, 'PATCH', '/v1/push/preferences', {
      quietHours: {manualActive: true, manualUntil: 'not-a-date'},
    })
    expect(badDate.statusCode).toBe(400)
    const past = await authed(a.accessToken, 'PATCH', '/v1/push/preferences', {
      quietHours: {manualActive: true, manualUntil: new Date(Date.now() - 60_000).toISOString()},
    })
    expect(past.statusCode).toBe(400)
    const notBool = await authed(a.accessToken, 'PATCH', '/v1/push/preferences', {
      quietHours: {manualActive: 'yes'},
    })
    expect(notBool.statusCode).toBe(400)
  })

  // ---- helpers ----------------------------------------------------------

  async function user(prefix: string): Promise<User> {
    counter += 1
    const handle = `${prefix}${runSuffix}${counter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const accountId = register.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken}
  }

  async function follow(follower: User, followed: User) {
    const now = new Date()
    await db.insertInto('follows').values({id: `f-${follower.actorId}-${followed.actorId}`, follower_actor_id: follower.actorId, followed_actor_id: followed.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }
})
