import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {BotWebhookInspectorService} from '../src/domains/miniapps/webhook-inspector.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Find 155 slice B: owner webhook delivery inspector + safe manual
// redelivery over the rows slice A already stores. Route tests cover auth,
// redaction, filters, cursor and every refusal; the one successful
// redelivery runs at service level with an injected deliverer, because the
// real deliverer is SSRF-hardened and rightly refuses a localhost receiver
// (its own behaviour is covered by bot-webhook-ssrf.test.ts).
describeIfDb('find 155 bot webhook inspector', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-f155-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4052'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4052'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  type User = {accountId: string; actorId: string; accessToken: string}

  async function createVerifiedUser(handle: string): Promise<User> {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select(['id as actor_id'])
      .where('actors.account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.actor_id, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, headers: {authorization: `Bearer ${user.accessToken}`}, ...(payload === undefined ? {} : {payload})})

  async function makeBot(owner: User, handle: string, webhook = true) {
    const res = await authed(owner, 'POST', '/v1/bots', {
      handle, displayName: 'Inspector Bot',
      ...(webhook ? {webhookUrl: 'https://hooks.example.com/modula'} : {}),
    })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data.botId as string
  }

  async function seedEvent(botId: string, status: string | null, at: string, payload: Record<string, unknown> = {callbackData: 'secret-tap-value'}, type = 'callback') {
    const eventId = randomUUID()
    await db.insertInto('greenfield_bot_events').values({
      event_id: eventId, bot_id: botId, event_type: type,
      conversation_id: null, actor_id: null, message_id: null,
      // The string goes to Postgres untouched: new Date(at) would truncate microseconds.
      payload: JSON.stringify(payload), webhook_status: status, created_at: at,
    } as never).execute()
    return eventId
  }

  it('lists only the owner rows, redacted, filtered, counted and cursored', async () => {
    const owner = await createVerifiedUser(`f155owner${suffix}`)
    const other = await createVerifiedUser(`f155other${suffix}`)
    const botId = await makeBot(owner, `f155bot${suffix}`)
    const failedOld = await seedEvent(botId, 'failed', '2026-12-16T10:00:00Z')
    const delivered = await seedEvent(botId, 'delivered', '2026-12-16T11:00:00Z')
    const noOutcome = await seedEvent(botId, null, '2026-12-16T12:00:00Z')
    const failedNew = await seedEvent(botId, 'failed', '2026-12-16T13:00:00Z', {callbackData: 'secret-tap-value', answered: true})

    const forbidden = await authed(other, 'GET', `/v1/bots/${botId}/webhook-deliveries`)
    expect(forbidden.statusCode).toBe(403)
    const missing = await authed(owner, 'GET', `/v1/bots/${randomUUID()}/webhook-deliveries`)
    expect(missing.statusCode).toBe(404)

    const res = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.body).not.toContain('secret-tap-value')
    const data = res.json().data
    expect(data.counts).toEqual({failed: 2, delivered: 1, noOutcomeRecorded: 1})
    expect(data.webhookConfigured).toBe(true)
    expect(data.deliveries.map((d: any) => d.eventId)).toEqual([failedNew, noOutcome, delivered, failedOld])
    expect(data.deliveries[0]).toMatchObject({status: 'failed', redeliverable: true, payloadKeys: ['answered', 'callbackData']})
    // NULL is only ever no_outcome_recorded: a webhook IS configured on
    // this bot, so the row could equally be in flight or interrupted.
    expect(data.deliveries[1]).toMatchObject({status: 'no_outcome_recorded', redeliverable: false})
    expect(data.unavailable.note).toContain('still be in flight')
    expect(data.unavailable.note).toContain('interrupted')
    const noOutcomeOnly = (await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?status=no_outcome_recorded`)).json().data
    expect(noOutcomeOnly.deliveries.map((d: any) => d.eventId)).toEqual([noOutcome])
    expect(data.deliveries[2]).toMatchObject({status: 'delivered', redeliverable: false})
    expect(data.unavailable).toMatchObject({attemptHistory: false, automaticRetries: false, nextRetryAt: null})
    expect(data.nextCursor).toBeNull()

    const filtered = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?status=failed&limit=1`)
    const page1 = filtered.json().data
    expect(page1.deliveries.map((d: any) => d.eventId)).toEqual([failedNew])
    expect(page1.nextCursor).toBeTruthy()
    const page2 = (await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?status=failed&limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`)).json().data
    expect(page2.deliveries.map((d: any) => d.eventId)).toEqual([failedOld])
    expect(page2.nextCursor).toBeNull()

    for (const bad of ['status=pending', 'status=not_attempted', 'limit=0', 'limit=101', 'limit=abc', 'cursor=not-a-cursor']) {
      const refused = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?${bad}`)
      expect(refused.statusCode, bad).toBe(400)
    }
  })

  it('refuses every unsafe redelivery and redelivers a failed event once, same eventId', async () => {
    const owner = await createVerifiedUser(`f155retry${suffix}`)
    const other = await createVerifiedUser(`f155stranger${suffix}`)
    const botId = await makeBot(owner, `f155retrybot${suffix}`)
    const bareBotId = await makeBot(owner, `f155barebot${suffix}`, false)
    const failed = await seedEvent(botId, 'failed', '2026-12-16T10:00:00Z', {callbackData: 'tap-1', answered: true})
    const delivered = await seedEvent(botId, 'delivered', '2026-12-16T11:00:00Z')
    const noOutcome = await seedEvent(botId, null, '2026-12-16T12:00:00Z')
    const bareFailed = await seedEvent(bareBotId, 'failed', '2026-12-16T10:00:00Z')
    const url = (bot: string, event: string) => `/v1/bots/${bot}/webhook-deliveries/${event}/redeliver`
    const confirm = {confirmDuplicateRisk: true}

    expect((await authed(owner, 'POST', url(botId, failed), {})).statusCode).toBe(400)
    expect((await authed(owner, 'POST', url(botId, failed), {confirmDuplicateRisk: true, force: true})).statusCode).toBe(400)
    expect((await authed(other, 'POST', url(botId, failed), confirm)).statusCode).toBe(403)
    expect((await authed(owner, 'POST', url(botId, delivered), confirm)).statusCode).toBe(409)
    const noOutcomeRefusal = await authed(owner, 'POST', url(botId, noOutcome), confirm)
    expect(noOutcomeRefusal.statusCode).toBe(409)
    expect(noOutcomeRefusal.body).toContain('no outcome recorded')
    expect(noOutcomeRefusal.body).toContain('still be in flight')
    expect(noOutcomeRefusal.body).not.toContain('never attempted')
    expect((await authed(owner, 'POST', url(bareBotId, bareFailed), confirm)).statusCode).toBe(409)
    expect((await authed(owner, 'POST', url(botId, randomUUID()), confirm)).statusCode).toBe(404)
    // Another bot of the same owner cannot claim this bot's event.
    const siblingBotId = await makeBot(owner, `f155sibling${suffix}`)
    expect((await authed(owner, 'POST', url(siblingBotId, failed), confirm)).statusCode).toBe(404)

    const sent: Array<Record<string, unknown>> = []
    const service = new BotWebhookInspectorService(db, async (_bot, event) => {
      sent.push(event)
      return 'delivered'
    })
    const result = await service.redeliver(owner.accountId, botId, failed, confirm)
    expect(result).toMatchObject({botId, eventId: failed, status: 'delivered'})
    expect(result.duplicateWarning).toContain('same eventId')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({eventId: failed, type: 'callback', payload: {callbackData: 'tap-1'}})
    expect((sent[0]!.payload as Record<string, unknown>).answered).toBeUndefined()
    const row = await db.selectFrom('greenfield_bot_events').select('webhook_status')
      .where('event_id', '=', failed).executeTakeFirstOrThrow()
    expect(row.webhook_status).toBe('delivered')
    // Now delivered, a second redelivery is refused and nothing is sent.
    await expect(service.redeliver(owner.accountId, botId, failed, confirm)).rejects.toMatchObject({code: 'CONFLICT'})
    expect(sent).toHaveLength(1)
  })

  it('a redelivery that fails again stays failed and suspended bots cannot redeliver', async () => {
    const owner = await createVerifiedUser(`f155again${suffix}`)
    const botId = await makeBot(owner, `f155againbot${suffix}`)
    const failed = await seedEvent(botId, 'failed', '2026-12-16T10:00:00Z')
    const service = new BotWebhookInspectorService(db, async () => 'failed')
    const result = await service.redeliver(owner.accountId, botId, failed, {confirmDuplicateRisk: true})
    expect(result.status).toBe('failed')

    await db.updateTable('greenfield_bots').set({status: 'suspended'} as never).where('bot_id', '=', botId).execute()
    await expect(service.redeliver(owner.accountId, botId, failed, {confirmDuplicateRisk: true}))
      .rejects.toMatchObject({code: 'FORBIDDEN'})
    const listed = (await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries`)).json().data
    expect(listed.deliveries[0]).toMatchObject({status: 'failed', redeliverable: false})
  })

  it('a limit=1 cursor walk returns every delivery in the same millisecond', async () => {
    const owner = await createVerifiedUser(`f155cursor${suffix}`)
    const botId = await makeBot(owner, `f155cursorbot${suffix}`)
    // The review probe exactly: TIMESTAMPTZ keeps microseconds, so a
    // millisecond-truncated cursor after .123456 skipped .123123 entirely.
    const newest = await seedEvent(botId, 'failed', '2026-12-16T10:00:00.123456Z')
    const middle = await seedEvent(botId, 'failed', '2026-12-16T10:00:00.123123Z')
    const oldest = await seedEvent(botId, 'failed', '2026-12-16T10:00:00.100000Z')

    const seen: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 10; page++) {
      const query = cursor ? `?status=failed&limit=1&cursor=${encodeURIComponent(cursor)}` : '?status=failed&limit=1'
      const res = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries${query}`)
      expect(res.statusCode, res.body).toBe(200)
      const data = res.json().data
      seen.push(...data.deliveries.map((d: any) => d.eventId))
      cursor = data.nextCursor
      if (!cursor) break
    }
    expect(cursor).toBeNull()
    expect(seen).toEqual([newest, middle, oldest])

    // A crafted cursor without full precision, or naming no real instant,
    // is refused rather than truncated or left to fail in the database.
    for (const createdAt of ['2026-12-16T10:00:00.123Z', '2026-02-30T10:00:00.123456Z', '2026-12-16T25:00:00.123456Z']) {
      const crafted = Buffer.from(JSON.stringify([createdAt, newest])).toString('base64url')
      const refused = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?cursor=${encodeURIComponent(crafted)}`)
      expect(refused.statusCode, createdAt).toBe(400)
    }

    // Review 6378182033 regressions: these reached the database and
    // returned 500. Year 0000 is a valid JS Date (leap day included)
    // that Postgres timestamptz rejects, and a NUL in the event id
    // makes the bound parameter invalid; every control character is
    // refused the same way, before any query runs.
    const cursorFor = (createdAt: string, eventId: string) =>
      Buffer.from(JSON.stringify([createdAt, eventId])).toString('base64url')
    for (const createdAt of ['0000-01-01T00:00:00.000000Z', '0000-02-29T00:00:00.000000Z']) {
      const refused = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?cursor=${encodeURIComponent(cursorFor(createdAt, newest))}`)
      expect(refused.statusCode, createdAt).toBe(400)
    }
    for (const eventId of ['a\u0000b', 'a\nb', 'a\u001fb', 'a\u007fb', 'a\u0085b']) {
      const refused = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?cursor=${encodeURIComponent(cursorFor('2026-12-16T10:00:00.123456Z', eventId))}`)
      expect(refused.statusCode, JSON.stringify(eventId)).toBe(400)
    }
    // The bounds either side stay valid cursors, not collateral damage:
    // 0001 pages past every row, 9999 pages from before all of them.
    const earliest = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?cursor=${encodeURIComponent(cursorFor('0001-01-01T00:00:00.000000Z', newest))}`)
    expect(earliest.statusCode, earliest.body).toBe(200)
    expect(earliest.json().data.deliveries).toEqual([])
    const latest = await authed(owner, 'GET', `/v1/bots/${botId}/webhook-deliveries?cursor=${encodeURIComponent(cursorFor('9999-12-31T23:59:59.999999Z', newest))}`)
    expect(latest.statusCode, latest.body).toBe(200)
    expect(latest.json().data.deliveries.map((d: any) => d.eventId)).toEqual([newest, middle, oldest])
  })
})
