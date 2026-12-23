import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {decodeLiveKitToken} from '../src/domains/live/livekit.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const LIVEKIT_KEY = 'test-livekit-key'
const LIVEKIT_SECRET = 'test-livekit-secret-0123456789abcdef'

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describeIfDb('P1 LIVE: lifecycle, eligibility, tokens, presence, chat, reactions, moderation', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let counter = 0
  let keyCounter = 0

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4034'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4034'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-live-${process.pid}`
    process.env.MODULA_LIVE_ENABLED = 'true'
    process.env.MODULA_LIVEKIT_URL = 'wss://livekit.example.test'
    process.env.MODULA_LIVEKIT_API_KEY = LIVEKIT_KEY
    process.env.MODULA_LIVEKIT_API_SECRET = LIVEKIT_SECRET
    process.env.MODULA_LIVE_MIN_FOLLOWERS = '2'
    process.env.MODULA_LIVE_MAX_VIEWERS = '3'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.listen({host: '127.0.0.1', port: 0})
    runSuffix = Date.now().toString(36).slice(-6)
  })

  afterAll(async () => {
    for (const key of Object.keys(process.env)) if (key.startsWith('MODULA_LIVE')) delete process.env[key]
    await app.close()
    await db.destroy()
  })

  // ---- helpers -----------------------------------------------------------

  function idem() {
    keyCounter += 1
    return `idem-${runSuffix}-${keyCounter}`
  }

  function expectReason(res: any, status: number, reason: string) {
    expect(res.statusCode, res.body).toBe(status)
    expect(res.json().error.details?.reason).toBe(reason)
  }

  async function user(prefix: string) {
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

  async function follow(follower: {actorId: string}, followed: {actorId: string}) {
    const now = new Date()
    await db.insertInto('follows').values({id: `f-${follower.actorId}-${followed.actorId}`, follower_actor_id: follower.actorId, followed_actor_id: followed.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1} as any)
      .onConflict(oc => oc.doNothing()).execute()
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown, idempotencyKey?: string) {
    return app.inject({
      method: method as any, url,
      headers: {authorization: `Bearer ${accessToken}`, ...(idempotencyKey ? {'idempotency-key': idempotencyKey} : {})},
      ...(payload === undefined ? {} : {payload}),
    })
  }

  /** A host with the 2 seeded followers the suite's threshold needs, live. */
  async function liveHost(prefix: string, title = 'Test live'): Promise<{host: Awaited<ReturnType<typeof user>>; stream: any}> {
    const host = await user(prefix)
    const f1 = await user(`${prefix}f1`)
    const f2 = await user(`${prefix}f2`)
    await follow(f1, host)
    await follow(f2, host)
    const created = await authed(host.accessToken, 'POST', '/v1/live/streams', {title})
    expect(created.statusCode, created.body).toBe(201)
    const stream = created.json().data.stream
    const wentLive = await authed(host.accessToken, 'POST', `/v1/live/streams/${stream.id}/go-live`, {birthdate: '1990-05-01'})
    expect(wentLive.statusCode, wentLive.body).toBe(200)
    return {host, stream: wentLive.json().data.stream}
  }

  // ---- capability + auth ---------------------------------------------------

  it('requires authentication on every live route and advertises the live capability', async () => {
    const id = '01900000-0000-7000-8000-000000000000'
    const routes: Array<[string, string]> = [
      ['GET', '/v1/live/capabilities'],
      ['POST', '/v1/live/streams'], ['GET', '/v1/live/streams'], ['GET', `/v1/live/streams/${id}`],
      ['PATCH', `/v1/live/streams/${id}`], ['POST', `/v1/live/streams/${id}/go-live`], ['POST', `/v1/live/streams/${id}/end`],
      ['POST', `/v1/live/streams/${id}/cancel`], ['POST', `/v1/live/streams/${id}/token`],
      ['POST', `/v1/live/streams/${id}/join`], ['POST', `/v1/live/streams/${id}/leave`], ['POST', `/v1/live/streams/${id}/heartbeat`],
      ['GET', `/v1/live/streams/${id}/viewers`], ['POST', `/v1/live/streams/${id}/chat`], ['GET', `/v1/live/streams/${id}/chat`],
      ['DELETE', `/v1/live/streams/${id}/chat/${id}`], ['POST', `/v1/live/streams/${id}/reactions`], ['GET', `/v1/live/streams/${id}/reactions`],
      ['GET', `/v1/live/streams/${id}/moderators`], ['POST', `/v1/live/streams/${id}/moderators`],
      ['DELETE', `/v1/live/streams/${id}/moderators/${id}`], ['POST', `/v1/live/streams/${id}/mute`],
      ['POST', `/v1/live/streams/${id}/ban`], ['POST', `/v1/live/streams/${id}/unban`],
      ['GET', `/v1/live/streams/${id}/keyword-filters`], ['POST', `/v1/live/streams/${id}/keyword-filters`],
      ['POST', `/v1/live/streams/${id}/report`],
    ]
    for (const [method, url] of routes) {
      const res = await app.inject({method: method as any, url, payload: method === 'GET' || method === 'DELETE' ? undefined : {}})
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }
    const u = await user('cap')
    const caps = (await authed(u.accessToken, 'GET', '/v1/live/capabilities')).json().data.live
    expect(caps).toMatchObject({enabled: true, maxDurationMinutes: 240, maxCoHosts: 3, minFollowers: 2, minAge: 18, maxViewers: 3, ingestModes: ['livekit'], livekitUrl: 'wss://livekit.example.test'})
    // P2 built the gift endpoint on main (monetisation/routes.ts), so it no
    // longer 404s: with monetisation disabled in this suite it answers 403
    // (CAPABILITY_DISABLED) before it ever looks the stream up.
    expect((await authed(u.accessToken, 'POST', `/v1/live/streams/${id}/gifts`, {})).statusCode).toBe(403)
  })

  it('reports live as disabled and 503s every live route when the flag is off', async () => {
    process.env.MODULA_LIVE_ENABLED = 'false'
    const off = await createServer(loadConfig())
    try {
      const u = await user('off')
      const caps = await off.app.inject({method: 'GET', url: '/v1/live/capabilities', headers: {authorization: `Bearer ${u.accessToken}`}})
      expect(caps.json().data.live.enabled).toBe(false)
      const res = await off.app.inject({method: 'POST', url: '/v1/live/streams', headers: {authorization: `Bearer ${u.accessToken}`}, payload: {title: 'x'}})
      expect(res.statusCode).toBe(503)
      expect(res.json().error.details.reason).toBe('LIVE_UNAVAILABLE')
    } finally {
      process.env.MODULA_LIVE_ENABLED = 'true'
      await off.app.close()
      await off.db.destroy()
    }
  })

  // ---- create + schedule -----------------------------------------------------

  it('validates stream creation (title, schedule window, audience)', async () => {
    const u = await user('crt')
    expect((await authed(u.accessToken, 'POST', '/v1/live/streams', {})).statusCode).toBe(400)
    expect((await authed(u.accessToken, 'POST', '/v1/live/streams', {title: ''})).statusCode).toBe(400)
    expect((await authed(u.accessToken, 'POST', '/v1/live/streams', {title: 'x'.repeat(141)})).statusCode).toBe(400)
    expect((await authed(u.accessToken, 'POST', '/v1/live/streams', {title: 'ok', audience: 'close-friends'})).statusCode).toBe(400)
    expect((await authed(u.accessToken, 'POST', '/v1/live/streams', {title: 'ok', scheduledFor: new Date(Date.now() - 1000).toISOString()})).statusCode).toBe(400)
    expect((await authed(u.accessToken, 'POST', '/v1/live/streams', {title: 'ok', scheduledFor: new Date(Date.now() + 91 * 24 * 3600_000).toISOString()})).statusCode).toBe(400)
    expect((await authed(u.accessToken, 'POST', '/v1/live/streams', {title: 'ok', scheduledFor: 'not-a-date'})).statusCode).toBe(400)
    const created = await authed(u.accessToken, 'POST', '/v1/live/streams', {title: 'Tonight', scheduledFor: new Date(Date.now() + 3600_000).toISOString()})
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json().data.stream).toMatchObject({title: 'Tonight', status: 'scheduled', audience: 'public', viewerCount: 0, replayReelId: null})
    const events = await db.selectFrom('outbox_events').select('event_type').where('aggregate_id', '=', created.json().data.stream.id).execute()
    expect(events.map(e => e.event_type)).toContain('live.scheduled')
    const cancelled = await authed(u.accessToken, 'POST', `/v1/live/streams/${created.json().data.stream.id}/cancel`, {})
    expect(cancelled.json().data.stream.status).toBe('cancelled')
    expect((await authed(u.accessToken, 'POST', `/v1/live/streams/${created.json().data.stream.id}/cancel`, {})).statusCode).toBe(409)
  })

  // ---- go-live eligibility -----------------------------------------------------

  it('enforces the 18+ self-declared birthdate and the follower threshold at go-live', async () => {
    const host = await user('age')
    const created = await authed(host.accessToken, 'POST', '/v1/live/streams', {title: 'Age gate'})
    const id = created.json().data.stream.id
    expectReason(await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/go-live`, {}), 400, 'LIVE_AGE_DECLARATION_REQUIRED')
    expectReason(await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/go-live`, {birthdate: 'not-a-date'}), 400, 'LIVE_AGE_DECLARATION_INVALID')
    expectReason(await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/go-live`, {birthdate: '2015-06-01'}), 403, 'LIVE_UNDERAGE')
    // The declaration is immutable: a different birthdate afterwards is a conflict.
    expectReason(await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/go-live`, {birthdate: '1990-01-01'}), 409, 'LIVE_AGE_DECLARATION_EXISTS')
    const declared = await db.selectFrom('live_age_declarations').selectAll().where('actor_id', '=', host.actorId).executeTakeFirstOrThrow()
    // DATE columns arrive as local midnight; compare the calendar day in
    // local parts, not via toISOString (DST shifts June dates by a day
    // on a Europe/London host). The service normalises the same way.
    expect([declared.birthdate.getFullYear(), declared.birthdate.getMonth() + 1, declared.birthdate.getDate()]).toEqual([2015, 6, 1])

    // Adult but under the follower threshold.
    const host2 = await user('thr')
    const created2 = await authed(host2.accessToken, 'POST', '/v1/live/streams', {title: 'Threshold'})
    const id2 = created2.json().data.stream.id
    const f1 = await user('thrf1')
    await follow(f1, host2)
    const res = await authed(host2.accessToken, 'POST', `/v1/live/streams/${id2}/go-live`, {birthdate: '1990-01-01'})
    expect(res.statusCode).toBe(403)
    expect(res.json().error.details).toMatchObject({reason: 'LIVE_MIN_FOLLOWERS', followers: 1, minFollowers: 2})
    const f2 = await user('thrf2')
    await follow(f2, host2)
    const wentLive = await authed(host2.accessToken, 'POST', `/v1/live/streams/${id2}/go-live`, {})
    expect(wentLive.statusCode, wentLive.body).toBe(200)
    expect(wentLive.json().data.stream).toMatchObject({status: 'live'})
    expect(wentLive.json().data.stream.startedAt).toBeTruthy()
    const events = await db.selectFrom('outbox_events').select('event_type').where('aggregate_id', '=', id2).execute()
    expect(events.map(e => e.event_type)).toContain('live.started')
    // One live per host at a time.
    const second = await authed(host2.accessToken, 'POST', '/v1/live/streams', {title: 'Second'})
    expectReason(await authed(host2.accessToken, 'POST', `/v1/live/streams/${second.json().data.stream.id}/go-live`, {}), 409, 'LIVE_ALREADY_ACTIVE')
  })

  // ---- tokens -------------------------------------------------------------------

  it('mints scoped LiveKit tokens: publisher for the host, subscriber for viewers', async () => {
    const {host, stream} = await liveHost('tok')
    const viewer = await user('tokv')
    const publisher = await authed(host.accessToken, 'POST', `/v1/live/streams/${stream.id}/token`, {role: 'publisher'})
    expect(publisher.statusCode, publisher.body).toBe(200)
    expect(publisher.headers['cache-control']).toBe('no-store')
    const pub = publisher.json().data.token
    expect(pub.url).toBe('wss://livekit.example.test')
    expect(pub.room).toBe(`live-${stream.id}`)
    expect(pub.role).toBe('publisher')
    const pubClaims = decodeLiveKitToken(pub.token)!
    expect(pubClaims.iss).toBe(LIVEKIT_KEY)
    expect(pubClaims.sub).toBe(host.actorId)
    expect(pubClaims.video).toMatchObject({room: `live-${stream.id}`, roomJoin: true, canPublish: true, canSubscribe: true})
    expect(JSON.stringify(pub)).not.toContain(LIVEKIT_SECRET)
    const subscriber = await authed(viewer.accessToken, 'POST', `/v1/live/streams/${stream.id}/token`, {role: 'subscriber'})
    expect(subscriber.statusCode, subscriber.body).toBe(200)
    const subClaims = decodeLiveKitToken(subscriber.json().data.token.token)!
    expect(subClaims.video).toMatchObject({canPublish: false, canSubscribe: true})
    expectReason(await authed(viewer.accessToken, 'POST', `/v1/live/streams/${stream.id}/token`, {role: 'publisher'}), 403, 'LIVE_CHAT_FORBIDDEN')
    expect((await authed(viewer.accessToken, 'POST', `/v1/live/streams/${stream.id}/token`, {role: 'admin'})).statusCode).toBe(400)
    // Subscriber tokens need a live stream.
    const scheduled = await authed(host.accessToken, 'POST', '/v1/live/streams', {title: 'Not live yet'})
    expectReason(await authed(viewer.accessToken, 'POST', `/v1/live/streams/${scheduled.json().data.stream.id}/token`, {role: 'subscriber'}), 409, 'LIVE_INVALID_STATE')
  })

  // ---- presence -------------------------------------------------------------------

  it('counts viewers from heartbeats, samples the viewer list, and enforces the room cap', async () => {
    const {host, stream} = await liveHost('prs')
    const [v1, v2, v3, v4] = [await user('prsv1'), await user('prsv2'), await user('prsv3'), await user('prsv4')]
    await follow(v1, host)
    expect((await authed(v1.accessToken, 'POST', `/v1/live/streams/${stream.id}/join`, {})).json().data.presence.viewerCount).toBe(1)
    expect((await authed(v2.accessToken, 'POST', `/v1/live/streams/${stream.id}/join`, {})).json().data.presence.viewerCount).toBe(2)
    expect((await authed(v3.accessToken, 'POST', `/v1/live/streams/${stream.id}/join`, {})).json().data.presence.viewerCount).toBe(3)
    expectReason(await authed(v4.accessToken, 'POST', `/v1/live/streams/${stream.id}/join`, {}), 403, 'LIVE_VIEWER_LIMIT')
    const listed = (await authed(v1.accessToken, 'GET', `/v1/live/streams/${stream.id}/viewers`)).json().data
    expect(listed.viewerCount).toBe(3)
    expect(listed.peakViewers).toBe(3)
    expect(listed.items).toHaveLength(3)
    // Followers first in the sampled list.
    expect(listed.items[0].actorId).toBe(v1.actorId)
    expect(listed.items[0].isFollower).toBe(true)
    // Heartbeat keeps the count; leave drops it.
    const beat = await authed(v1.accessToken, 'POST', `/v1/live/streams/${stream.id}/heartbeat`, {})
    expect(beat.json().data.presence.viewerCount).toBe(3)
    expect((await authed(v2.accessToken, 'POST', `/v1/live/streams/${stream.id}/leave`, {})).json().data.presence.viewerCount).toBe(2)
    expect((await authed(v4.accessToken, 'POST', `/v1/live/streams/${stream.id}/join`, {})).json().data.presence.viewerCount).toBe(3)
  })

  // ---- chat + moderation ----------------------------------------------------------

  it('runs chat with slow mode, keyword filters, mute/ban and moderator delete', async () => {
    const {host, stream} = await liveHost('cht')
    const viewer = await user('chtv')
    const follower = await user('chtf')
    const mod = await user('chtm')
    await follow(follower, host)
    const id = stream.id
    // Open chat: anyone can send; a second message inside 2 s is rate-limited.
    const first = await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'hello'})
    expect(first.statusCode, first.body).toBe(201)
    expect(first.json().data.message).toMatchObject({body: 'hello', streamId: id})
    expect((await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'too soon'})).statusCode).toBe(429)
    expect((await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: ''})).statusCode).toBe(400)
    expect((await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'x'.repeat(501)})).statusCode).toBe(400)
    // Slow mode: a fresh viewer gets one message, then the 10 s window bites.
    await authed(host.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'slow'})
    const slow1 = await authed(follower.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'slow one'})
    expect(slow1.statusCode, slow1.body).toBe(201)
    expectReason(await authed(follower.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'slow two'}), 429, 'LIVE_CHAT_SLOW_MODE')
    // Keyword filter blocks at send time.
    await authed(host.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'open'})
    await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/keyword-filters`, {keywords: ['spam']})
    expectReason(await authed(follower.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'buy SPAM now'}), 403, 'LIVE_CHAT_FORBIDDEN')
    // Followers-only mode.
    await authed(host.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'followers'})
    const stranger = await user('chts')
    expectReason(await authed(stranger.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'let me in'}), 403, 'LIVE_CHAT_FORBIDDEN')
    await authed(host.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'open'})
    // Mute then ban.
    await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/mute`, {actorId: viewer.actorId, minutes: 10})
    expectReason(await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'muted?'}), 403, 'LIVE_CHAT_FORBIDDEN')
    await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/ban`, {actorId: stranger.actorId, reason: 'spam'})
    expectReason(await authed(stranger.accessToken, 'POST', `/v1/live/streams/${id}/join`, {}), 403, 'LIVE_VIEWER_BANNED')
    expectReason(await authed(stranger.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'banned?'}), 403, 'LIVE_VIEWER_BANNED')
    await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/unban`, {actorId: stranger.actorId})
    expect((await authed(stranger.accessToken, 'POST', `/v1/live/streams/${id}/join`, {})).statusCode).toBe(200)
    // Moderators: host appoints, mod deletes, non-host cannot appoint.
    expectReason(await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/moderators`, {actorId: mod.actorId}), 403, 'LIVE_CHAT_FORBIDDEN')
    const mods = await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/moderators`, {actorId: mod.actorId})
    expect(mods.statusCode, mods.body).toBe(201)
    expect(mods.json().data.moderators.map((m: any) => m.actorId)).toContain(mod.actorId)
    const toDelete = (await authed(follower.accessToken, 'GET', `/v1/live/streams/${id}/chat`)).json().data.items[0]
    expectReason(await authed(viewer.accessToken, 'DELETE', `/v1/live/streams/${id}/chat/${toDelete.id}`, undefined), 403, 'LIVE_CHAT_FORBIDDEN')
    expect((await authed(mod.accessToken, 'DELETE', `/v1/live/streams/${id}/chat/${toDelete.id}`, undefined)).statusCode).toBe(200)
    const after = (await authed(follower.accessToken, 'GET', `/v1/live/streams/${id}/chat`)).json().data.items
    expect(after.map((m: any) => m.id)).not.toContain(toDelete.id)
    // Find 431: a moderator can pause and restore chat mid-stream without
    // the host, but the title stays the host's and outsiders see a 404.
    expectReason(await authed(mod.accessToken, 'PATCH', `/v1/live/streams/${id}`, {title: 'mod title'}), 403, 'LIVE_CHAT_FORBIDDEN')
    expect((await authed(viewer.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'off'})).statusCode).toBe(404)
    const paused = await authed(mod.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'off'})
    expect(paused.statusCode, paused.body).toBe(200)
    expect(paused.json().data.stream.chatMode).toBe('off')
    expectReason(await authed(follower.accessToken, 'POST', `/v1/live/streams/${id}/chat`, {body: 'raid'}), 403, 'LIVE_CHAT_OFF')
    const restored = await authed(mod.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'slow'})
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json().data.stream.chatMode).toBe('slow')
    await authed(host.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'open'})
    const removed = await authed(host.accessToken, 'DELETE', `/v1/live/streams/${id}/moderators/${mod.actorId}`)
    expect(removed.json().data.moderators).toHaveLength(0)
    // Removal takes the chat control with it.
    expect((await authed(mod.accessToken, 'PATCH', `/v1/live/streams/${id}`, {chatMode: 'off'})).statusCode).toBe(404)
    // Report goes to the moderation repository as a live-stream report.
    const report = await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/report`, {category: 'spam', details: 'spammy stream'})
    expect(report.statusCode, report.body).toBe(201)
    expect(report.json().data.report.targetType).toBe('live-stream')
  })

  // ---- reactions -------------------------------------------------------------------

  it('aggregates reactions per emoji and rejects off-list emoji', async () => {
    const {host, stream} = await liveHost('rct')
    const viewer = await user('rctv')
    const id = stream.id
    expectReason(await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/reactions`, {emoji: '💎'}), 400, 'LIVE_INVALID_EMOJI')
    const first = await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/reactions`, {emoji: '❤️'})
    expect(first.json().data.reaction).toMatchObject({emoji: '❤️', total: 1, burstCount: 1})
    expect((await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/reactions`, {emoji: '❤️'})).statusCode).toBe(429)
    await sleep(600)
    const second = await authed(viewer.accessToken, 'POST', `/v1/live/streams/${id}/reactions`, {emoji: '❤️'})
    expect(second.json().data.reaction).toMatchObject({total: 2})
    await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/reactions`, {emoji: '🔥'})
    const totals = (await authed(viewer.accessToken, 'GET', `/v1/live/streams/${id}/reactions`)).json().data.reactions
    expect(totals).toEqual(expect.arrayContaining([{emoji: '❤️', count: 2}, {emoji: '🔥', count: 1}]))
  })

  // ---- discovery, profile badge, end --------------------------------------------------

  it('surfaces live streams in Discover and on the host profile, then ends cleanly', async () => {
    const {host, stream} = await liveHost('dsc', 'Discover me')
    const viewer = await user('dscv')
    const id = stream.id
    const discover = (await authed(viewer.accessToken, 'GET', '/v1/feeds/discover/items?limit=50')).json().data
    const liveItem = discover.items.find((item: any) => item.kind === 'live' && item.id === id)
    expect(liveItem).toBeTruthy()
    expect(liveItem.payload).toMatchObject({title: 'Discover me', status: 'live'})
    const profile = (await authed(viewer.accessToken, 'GET', `/v1/profiles/${host.handle}`)).json().data
    expect(profile.liveStreamId).toBe(id)
    const liveList = (await authed(viewer.accessToken, 'GET', '/v1/live/streams?status=live')).json().data
    expect(liveList.items.map((s: any) => s.id)).toContain(id)
    const ended = await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/end`, {})
    expect(ended.json().data.stream).toMatchObject({status: 'ended'})
    expect(ended.json().data.stream.endedAt).toBeTruthy()
    expect(ended.json().data.stream.replayReelId).toBeNull()
    const events = await db.selectFrom('outbox_events').select('event_type').where('aggregate_id', '=', id).execute()
    expect(events.map(e => e.event_type)).toContain('live.ended')
    expect((await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/end`, {})).statusCode).toBe(409)
    expectReason(await authed(host.accessToken, 'POST', `/v1/live/streams/${id}/go-live`, {}), 409, 'LIVE_INVALID_STATE')
    const discoverAfter = (await authed(viewer.accessToken, 'GET', '/v1/feeds/discover/items?limit=50')).json().data
    expect(discoverAfter.items.some((item: any) => item.kind === 'live' && item.id === id)).toBe(false)
    const profileAfter = (await authed(viewer.accessToken, 'GET', `/v1/profiles/${host.handle}`)).json().data
    expect(profileAfter.liveStreamId).toBeNull()
    const endedList = (await authed(viewer.accessToken, 'GET', '/v1/live/streams?status=ended')).json().data
    expect(endedList.items.map((s: any) => s.id)).toContain(id)
    // Chat history survives the end (24 h retention window).
    const chat = (await authed(viewer.accessToken, 'GET', `/v1/live/streams/${id}/chat`)).json().data
    expect(chat.items).toBeDefined()
  })
})
