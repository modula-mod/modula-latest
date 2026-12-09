import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4024',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4024',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  }
}

describeIfDb('Moliboo celebration events integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  async function latestMailCode(accountId: string, templateId: string): Promise<string> {
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', templateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error(`No OTP code found for ${templateId}`)
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const verificationCode = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: verificationCode},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, email, handle, accessToken: login.json().data.accessToken as string}
  }

  function auth(account: {accessToken: string}) {
    return {authorization: `Bearer ${account.accessToken}`}
  }

  async function countEvents(accountId: string, idempotencyKey: string) {
    const rows = await db.selectFrom('greenfield_moliboo_events')
      .select(['event_id'])
      .where('account_id', '=', accountId)
      .where('idempotency_key', '=', idempotencyKey)
      .execute()
    return rows.length
  }

  beforeAll(async () => {
    const env = configEnv()
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
  }, 120_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('records a celebration event (201) and lists it back', async () => {
    const account = await createVerifiedAccount('celeb-record-')
    const payload = {
      eventType: 'celebration:bond_level_up',
      characterId: 'moliboo.pip',
      detail: {level: 2},
      idempotencyKey: 'celebration:bond-1',
    }
    const res = await app.inject({method: 'POST', url: '/v1/me/moliboo/events', headers: auth(account), payload})
    expect(res.statusCode).toBe(201)
    expect(res.json().data).toMatchObject({
      eventId: expect.stringMatching(/^mev_/),
      eventType: 'celebration:bond_level_up',
      characterId: 'moliboo.pip',
      detail: {level: 2},
      idempotencyKey: 'celebration:bond-1',
      created: true,
    })
    expect(res.json().data.occurredAt).toEqual(expect.any(String))

    const list = await app.inject({method: 'GET', url: '/v1/me/moliboo/events', headers: auth(account)})
    expect(list.statusCode).toBe(200)
    expect(list.json().data.events).toHaveLength(1)
    expect(list.json().data.events[0]).toMatchObject({
      eventId: res.json().data.eventId,
      eventType: 'celebration:bond_level_up',
      idempotencyKey: 'celebration:bond-1',
    })
  })

  it('replays the same idempotency key as the same record (200, one row)', async () => {
    const account = await createVerifiedAccount('celeb-replay-')
    const payload = {eventType: 'celebration:first_care', idempotencyKey: 'celebration:replay-1'}
    const first = await app.inject({method: 'POST', url: '/v1/me/moliboo/events', headers: auth(account), payload})
    expect(first.statusCode).toBe(201)
    expect(first.json().data.created).toBe(true)
    const replay = await app.inject({method: 'POST', url: '/v1/me/moliboo/events', headers: auth(account), payload})
    expect(replay.statusCode).toBe(200)
    expect(replay.json().data.created).toBe(false)
    expect(replay.json().data.eventId).toBe(first.json().data.eventId)
    expect(replay.json().data.occurredAt).toBe(first.json().data.occurredAt)
    expect(await countEvents(account.accountId, 'celebration:replay-1')).toBe(1)
  })

  it('rejects non-celebration event types and idempotency keys with 400', async () => {
    const account = await createVerifiedAccount('celeb-fence-')
    const badType = await app.inject({
      method: 'POST', url: '/v1/me/moliboo/events', headers: auth(account),
      payload: {eventType: 'skill_use', idempotencyKey: 'celebration:ok-1'},
    })
    expect(badType.statusCode).toBe(400)
    expect(badType.json().error.code).toBe('VALIDATION_FAILED')
    const badKey = await app.inject({
      method: 'POST', url: '/v1/me/moliboo/events', headers: auth(account),
      payload: {eventType: 'celebration:ok', idempotencyKey: 'skill:abc'},
    })
    expect(badKey.statusCode).toBe(400)
    expect(badKey.json().error.code).toBe('VALIDATION_FAILED')
    const careType = await app.inject({
      method: 'POST', url: '/v1/me/moliboo/events', headers: auth(account),
      payload: {eventType: 'care', idempotencyKey: 'care:1'},
    })
    expect(careType.statusCode).toBe(400)
    const rows = await db.selectFrom('greenfield_moliboo_events')
      .select(['event_id']).where('account_id', '=', account.accountId).execute()
    expect(rows).toHaveLength(0)
  })

  it('isolates accounts: B cannot see A’s events and the same key under B is distinct', async () => {
    const a = await createVerifiedAccount('celeb-iso-a-')
    const b = await createVerifiedAccount('celeb-iso-b-')
    const payload = {eventType: 'celebration:shared_key', idempotencyKey: 'celebration:same-key'}
    const createdA = await app.inject({method: 'POST', url: '/v1/me/moliboo/events', headers: auth(a), payload})
    expect(createdA.statusCode).toBe(201)

    const listB = await app.inject({method: 'GET', url: '/v1/me/moliboo/events', headers: auth(b)})
    expect(listB.statusCode).toBe(200)
    expect(listB.json().data.events).toHaveLength(0)

    const createdB = await app.inject({method: 'POST', url: '/v1/me/moliboo/events', headers: auth(b), payload})
    expect(createdB.statusCode).toBe(201)
    expect(createdB.json().data.created).toBe(true)
    expect(createdB.json().data.eventId).not.toBe(createdA.json().data.eventId)
    expect(await countEvents(b.accountId, 'celebration:same-key')).toBe(1)
  })

  it('rejects unauthenticated calls with 401', async () => {
    const post = await app.inject({
      method: 'POST', url: '/v1/me/moliboo/events',
      payload: {eventType: 'celebration:x', idempotencyKey: 'celebration:x'},
    })
    expect(post.statusCode).toBe(401)
    const get = await app.inject({method: 'GET', url: '/v1/me/moliboo/events'})
    expect(get.statusCode).toBe(401)
  })

  it('GET returns only celebration:* rows when care/skill_use rows also exist', async () => {
    const account = await createVerifiedAccount('celeb-filter-')
    await db.insertInto('greenfield_moliboo_events').values([
      {
        event_id: `mev_${randomUUID()}`,
        account_id: account.accountId,
        event_type: 'care',
        character_id: null,
        detail: {},
        idempotency_key: 'care:seed-1',
        occurred_at: new Date(),
      },
      {
        event_id: `mev_${randomUUID()}`,
        account_id: account.accountId,
        event_type: 'skill_use',
        character_id: null,
        detail: {},
        idempotency_key: 'skill:seed-1',
        occurred_at: new Date(),
      },
    ]).execute()
    const created = await app.inject({
      method: 'POST', url: '/v1/me/moliboo/events', headers: auth(account),
      payload: {eventType: 'celebration:only_one', idempotencyKey: 'celebration:only-1'},
    })
    expect(created.statusCode).toBe(201)
    const list = await app.inject({method: 'GET', url: '/v1/me/moliboo/events', headers: auth(account)})
    expect(list.statusCode).toBe(200)
    expect(list.json().data.events).toHaveLength(1)
    expect(list.json().data.events[0].eventType).toBe('celebration:only_one')
  })
})
