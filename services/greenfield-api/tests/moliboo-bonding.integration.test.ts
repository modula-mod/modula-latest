import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  bondLevelForTotalCareDays,
  computeBonding,
  type CareAction,
} from '../src/domains/moliboo-bonding/service.js'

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

/** UTC calendar day, 'YYYY-MM-DD', offset days from today. */
function utcDay(offset: number): string {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
}

describe('Moliboo bonding pure logic', () => {
  const today = '2026-11-29'

  it('computes streaks from distinct UTC days', () => {
    const bonding = computeBonding(['2026-11-27', '2026-11-28', '2026-11-29'], 5, today)
    expect(bonding).toEqual({
      currentStreak: 3,
      longestStreak: 3,
      totalCareDays: 3,
      totalCareActions: 5,
      lastCareDate: '2026-11-29',
      bondLevel: 1,
    })
  })

  it('counts yesterday as current when today has no care yet', () => {
    const bonding = computeBonding(['2026-11-27', '2026-11-28'], 2, today)
    expect(bonding.currentStreak).toBe(2)
    expect(bonding.longestStreak).toBe(2)
    expect(bonding.lastCareDate).toBe('2026-11-28')
  })

  it('breaks the current streak on a gap but keeps the longest', () => {
    const bonding = computeBonding(['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-29'], 4, today)
    expect(bonding.currentStreak).toBe(1)
    expect(bonding.longestStreak).toBe(3)
    expect(bonding.totalCareDays).toBe(4)
  })

  it('leaves the current streak at zero when the last care day is stale', () => {
    const bonding = computeBonding(['2026-11-24'], 1, today)
    expect(bonding.currentStreak).toBe(0)
    expect(bonding.longestStreak).toBe(1)
    expect(bonding.lastCareDate).toBe('2026-11-24')
  })

  it('returns empty bonding with no care history', () => {
    expect(computeBonding([], 0, today)).toEqual({
      currentStreak: 0,
      longestStreak: 0,
      totalCareDays: 0,
      totalCareActions: 0,
      lastCareDate: null,
      bondLevel: 1,
    })
  })

  it('derives bond levels from total care days', () => {
    expect(bondLevelForTotalCareDays(0)).toBe(1)
    expect(bondLevelForTotalCareDays(6)).toBe(1)
    expect(bondLevelForTotalCareDays(7)).toBe(2)
    expect(bondLevelForTotalCareDays(29)).toBe(2)
    expect(bondLevelForTotalCareDays(30)).toBe(3)
    expect(bondLevelForTotalCareDays(89)).toBe(3)
    expect(bondLevelForTotalCareDays(90)).toBe(4)
    expect(bondLevelForTotalCareDays(400)).toBe(4)
  })
})

describeIfDb('Moliboo bonding integration', () => {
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

  async function createCompanion(account: {accessToken: string}) {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me/moliboo/genesis',
      headers: {authorization: `Bearer ${account.accessToken}`},
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.instanceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    return res.json().data.instanceId as string
  }

  async function seedCare(accountId: string, instanceId: string, days: string[], action: CareAction = 'feed') {
    if (!days.length) return
    await db.insertInto('greenfield_moliboo_care_actions').values(days.map(day => ({
      account_id: accountId,
      moliboo_instance_id: instanceId,
      action,
      performed_at: new Date(`${day}T00:00:00.000Z`),
      created_at: new Date(),
    }))).execute()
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

  it('advertises the molibooBonding capability in /v1/meta', async () => {
    const res = await app.inject({method: 'GET', url: '/v1/meta'})
    expect(res.statusCode).toBe(200)
    expect(res.json().data.capabilities.molibooBonding).toBe(true)
  })

  it('records a care action and returns the derived bonding state', async () => {
    const account = await createVerifiedAccount('bond-record-')
    const instanceId = await createCompanion(account)
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const res = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/${instanceId}/care`, headers, payload: {action: 'feed'},
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().data).toMatchObject({
      instanceId,
      action: 'feed',
      performedAt: utcDay(0),
      created: true,
      bonding: {currentStreak: 1, longestStreak: 1, totalCareDays: 1, totalCareActions: 1, lastCareDate: utcDay(0), bondLevel: 1},
    })
  })

  it('is idempotent per day per action and counts a second action the same day', async () => {
    const account = await createVerifiedAccount('bond-idem-')
    const instanceId = await createCompanion(account)
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const url = `/v1/me/moliboos/${instanceId}/care`
    const first = await app.inject({method: 'POST', url, headers, payload: {action: 'play'}})
    expect(first.statusCode).toBe(201)
    expect(first.json().data.created).toBe(true)
    const repeat = await app.inject({method: 'POST', url, headers, payload: {action: 'play'}})
    expect(repeat.statusCode).toBe(200)
    expect(repeat.json().data.created).toBe(false)
    expect(repeat.json().data.bonding.totalCareActions).toBe(1)
    const other = await app.inject({method: 'POST', url, headers, payload: {action: 'groom'}})
    expect(other.statusCode).toBe(201)
    expect(other.json().data.bonding.totalCareDays).toBe(1)
    expect(other.json().data.bonding.totalCareActions).toBe(2)
    const rows = await db.selectFrom('greenfield_moliboo_care_actions')
      .select(['action']).where('moliboo_instance_id', '=', instanceId).execute()
    expect(rows).toHaveLength(2)
  })

  it('returns 404 for an unknown instance and 403 for another account’s instance', async () => {
    const account = await createVerifiedAccount('bond-owner-')
    const other = await createVerifiedAccount('bond-other-')
    const instanceId = await createCompanion(account)
    const unknown = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${randomUUID()}/bonding`,
      headers: {authorization: `Bearer ${account.accessToken}`},
    })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json().error.code).toBe('NOT_FOUND')
    const forbidden = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${instanceId}/bonding`,
      headers: {authorization: `Bearer ${other.accessToken}`},
    })
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json().error.code).toBe('FORBIDDEN')
    const forbiddenPost = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/${instanceId}/care`,
      headers: {authorization: `Bearer ${other.accessToken}`}, payload: {action: 'feed'},
    })
    expect(forbiddenPost.statusCode).toBe(403)
  })

  it('rejects an invalid action and unauthenticated reads', async () => {
    const account = await createVerifiedAccount('bond-bad-')
    const instanceId = await createCompanion(account)
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const bad = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/${instanceId}/care`, headers, payload: {action: 'dance'},
    })
    expect(bad.statusCode).toBe(400)
    const anon = await app.inject({method: 'GET', url: `/v1/me/moliboos/${instanceId}/bonding`})
    expect(anon.statusCode).toBe(401)
  })

  it('returns empty bonding for a companion with no care history', async () => {
    const account = await createVerifiedAccount('bond-empty-')
    const instanceId = await createCompanion(account)
    const res = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${instanceId}/bonding`,
      headers: {authorization: `Bearer ${account.accessToken}`},
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual({
      instanceId,
      currentStreak: 0,
      longestStreak: 0,
      totalCareDays: 0,
      totalCareActions: 0,
      lastCareDate: null,
      bondLevel: 1,
    })
  })

  it('counts consecutive days, keeps yesterday current, and breaks on a gap', async () => {
    const account = await createVerifiedAccount('bond-streak-')
    const instanceId = await createCompanion(account)
    const headers = {authorization: `Bearer ${account.accessToken}`}
    await seedCare(account.accountId, instanceId, [utcDay(-4), utcDay(-3), utcDay(-1), utcDay(0)])
    const res = await app.inject({method: 'GET', url: `/v1/me/moliboos/${instanceId}/bonding`, headers})
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({
      currentStreak: 2, longestStreak: 2, totalCareDays: 4, totalCareActions: 4, lastCareDate: utcDay(0),
    })

    const other = await createVerifiedAccount('bond-streak2-')
    const otherInstance = await createCompanion(other)
    await seedCare(other.accountId, otherInstance, [utcDay(-2), utcDay(-1)])
    const yesterday = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${otherInstance}/bonding`,
      headers: {authorization: `Bearer ${other.accessToken}`},
    })
    expect(yesterday.json().data).toMatchObject({currentStreak: 2, longestStreak: 2, lastCareDate: utcDay(-1)})

    const stale = await createVerifiedAccount('bond-stale-')
    const staleInstance = await createCompanion(stale)
    await seedCare(stale.accountId, staleInstance, [utcDay(-5)])
    const staleRes = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${staleInstance}/bonding`,
      headers: {authorization: `Bearer ${stale.accessToken}`},
    })
    expect(staleRes.json().data).toMatchObject({currentStreak: 0, longestStreak: 1, lastCareDate: utcDay(-5)})
  })

  it('derives bond levels from total care days', async () => {
    const account = await createVerifiedAccount('bond-level-')
    const instanceId = await createCompanion(account)
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const days = Array.from({length: 90}, (_, index) => utcDay(-index))
    await seedCare(account.accountId, instanceId, days)
    const res = await app.inject({method: 'GET', url: `/v1/me/moliboos/${instanceId}/bonding`, headers})
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({totalCareDays: 90, totalCareActions: 90, currentStreak: 90, longestStreak: 90, bondLevel: 4})
  })

  it('lists care history newest first with cursor pagination', async () => {
    const account = await createVerifiedAccount('bond-hist-')
    const instanceId = await createCompanion(account)
    const headers = {authorization: `Bearer ${account.accessToken}`}
    await seedCare(account.accountId, instanceId, [utcDay(-2)], 'feed')
    await seedCare(account.accountId, instanceId, [utcDay(-1)], 'feed')
    await seedCare(account.accountId, instanceId, [utcDay(-1)], 'play')
    await seedCare(account.accountId, instanceId, [utcDay(0)], 'feed')
    await seedCare(account.accountId, instanceId, [utcDay(0)], 'groom')
    await seedCare(account.accountId, instanceId, [utcDay(0)], 'chat')
    const first = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${instanceId}/care?limit=2`, headers,
    })
    expect(first.statusCode).toBe(200)
    expect(first.json().data.actions).toEqual([
      {action: 'chat', performedAt: utcDay(0), createdAt: expect.any(String)},
      {action: 'feed', performedAt: utcDay(0), createdAt: expect.any(String)},
    ])
    expect(first.json().data.hasMore).toBe(true)
    expect(first.json().data.nextCursor).toBeTruthy()
    const second = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${instanceId}/care?limit=2&cursor=${first.json().data.nextCursor}`, headers,
    })
    expect(second.json().data.actions.map((row: {action: string}) => row.action)).toEqual(['groom', 'feed'])
    expect(second.json().data.actions[1]?.performedAt).toBe(utcDay(-1))
    expect(second.json().data.hasMore).toBe(true)
    const third = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${instanceId}/care?limit=2&cursor=${second.json().data.nextCursor}`, headers,
    })
    expect(third.json().data.actions.map((row: {action: string}) => row.action)).toEqual(['play', 'feed'])
    expect(third.json().data.hasMore).toBe(false)
    expect(third.json().data.nextCursor).toBeNull()
    const bad = await app.inject({
      method: 'GET', url: `/v1/me/moliboos/${instanceId}/care?cursor=not-a-cursor`, headers,
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('INVALID_CURSOR')
  })
})
