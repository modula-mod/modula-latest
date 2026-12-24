import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  buildClearedWebRefreshCookie,
  buildWebRefreshCookie,
  checkWebSessionRequest,
  readWebRefreshCookie,
  WEB_REFRESH_COOKIE_NAME,
} from '../src/sessions/web-cookie.js'

// Web HttpOnly refresh cookie (SESSION.md 2026-12-15). The refresh
// credential exists only in the cookie; JSON carries the memory-only access
// token. Native JSON flow unchanged, rotation/reuse unchanged, step-up
// unchanged. No migration: platform/client stamp + created_at cap.
const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
const WEB_ORIGIN = 'https://app.modula.digital'
const TOKEN = 'a'.repeat(64)

describe('web session cookie units', () => {
  it('builds a host-only Secure HttpOnly Strict cookie on the narrow path, and clears it the same way', () => {
    const expires = new Date('2027-01-15T00:00:00Z')
    const cookie = buildWebRefreshCookie(TOKEN, expires, new Date('2026-12-16T00:00:00Z'))
    expect(cookie).toBe(
      `${WEB_REFRESH_COOKIE_NAME}=${TOKEN}; Path=/v1/sessions/web; Secure; HttpOnly; SameSite=Strict; ` +
        `Max-Age=${30 * 86_400}; Expires=${expires.toUTCString()}`,
    )
    expect(cookie).not.toContain('Domain=')
    const cleared = buildClearedWebRefreshCookie()
    expect(cleared).toContain(`${WEB_REFRESH_COOKIE_NAME}=; Path=/v1/sessions/web; Secure; HttpOnly; SameSite=Strict; Max-Age=0`)
  })

  it('reads one well-formed cookie and fails closed on duplicates, junk and absence', () => {
    expect(readWebRefreshCookie(`other=1; ${WEB_REFRESH_COOKIE_NAME}=${TOKEN}`)).toBe(TOKEN)
    expect(readWebRefreshCookie(undefined)).toBeNull()
    expect(readWebRefreshCookie(`${WEB_REFRESH_COOKIE_NAME}=`)).toBeNull()
    expect(readWebRefreshCookie(`${WEB_REFRESH_COOKIE_NAME}=not a token!!`)).toBeNull()
    // A tossed Domain= cookie from a sibling presents as a duplicate name.
    expect(readWebRefreshCookie(`${WEB_REFRESH_COOKIE_NAME}=${TOKEN}; ${WEB_REFRESH_COOKIE_NAME}=${'b'.repeat(64)}`)).toBeNull()
  })

  it('gate: disabled without config, exact origin and custom header both required', () => {
    const good = {origin: WEB_ORIGIN, 'x-modula-web-session': '1'}
    expect(checkWebSessionRequest(good, null)).toEqual({ok: false, reason: 'disabled'})
    expect(checkWebSessionRequest(good, WEB_ORIGIN)).toEqual({ok: true})
    expect(checkWebSessionRequest({...good, origin: 'https://modula.digital'}, WEB_ORIGIN)).toEqual({ok: false, reason: 'origin'})
    expect(checkWebSessionRequest({origin: WEB_ORIGIN}, WEB_ORIGIN)).toEqual({ok: false, reason: 'header'})
    expect(checkWebSessionRequest({...good, 'x-modula-web-session': 'yes'}, WEB_ORIGIN)).toEqual({ok: false, reason: 'header'})
  })

  it('config refuses a wildcard-ish, non-allowlisted, path-carrying or plain-http web origin', () => {
    const base = {
      NODE_ENV: 'test',
      MODULA_ENVIRONMENT: 'development',
      MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4022',
      MODULA_DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db',
      MODULA_ALLOWED_ORIGINS: `${WEB_ORIGIN},https://modula.digital`,
    } as NodeJS.ProcessEnv
    expect(loadConfig({...base}).webSessionOrigin).toBeNull()
    expect(loadConfig({...base, MODULA_WEB_SESSION_ORIGIN: WEB_ORIGIN}).webSessionOrigin).toBe(WEB_ORIGIN)
    for (const bad of [
      'https://evil.example',
      `${WEB_ORIGIN}/`,
      `${WEB_ORIGIN}/app`,
      '*',
      'http://app.modula.digital',
    ]) {
      expect(() => loadConfig({...base, MODULA_WEB_SESSION_ORIGIN: bad}), bad).toThrow()
    }
    expect(() =>
      loadConfig({...base, MODULA_ENVIRONMENT: 'production', NODE_ENV: 'production', MODULA_PUBLIC_API_URL: 'https://api.modula.digital', MODULA_WEB_SESSION_ORIGIN: 'http://localhost:8081', MODULA_ALLOWED_ORIGINS: 'http://localhost:8081'}),
    ).toThrow()
  })
})

describeIf('web session cookie integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let ipCounter = 0
  const freshIp = () => `203.0.113.${(++ipCounter % 250) + 1}`
  const unique = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 20)
  const password = 'secure-pass-word-1'
  const webHeaders = {origin: WEB_ORIGIN, 'x-modula-web-session': '1'}

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4022'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4022'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = `${WEB_ORIGIN},https://modula.digital,http://localhost:8081`
    process.env.MODULA_WEB_SESSION_ORIGIN = WEB_ORIGIN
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
  })

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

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

  async function verifiedAccount(prefix: string) {
    const handle = unique(prefix).replace(/[^a-z0-9-]/g, '')
    const email = `${handle}@example.com`
    const response = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      remoteAddress: freshIp(),
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(response.statusCode, response.body).toBe(201)
    const accountId = response.json().data.accountId as string
    const code = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: response.json().data.verificationChallengeId, code},
    })
    expect(verify.statusCode, verify.body).toBe(200)
    return {email, handle, accountId}
  }

  const cookieOf = (response: {headers: Record<string, unknown>}) => {
    const raw = response.headers['set-cookie']
    const value = Array.isArray(raw) ? raw[0] : (raw as string | undefined)
    return value ?? ''
  }
  const cookiePair = (response: {headers: Record<string, unknown>}) => cookieOf(response).split(';')[0]!
  const webLogin = (email: string, headers: Record<string, string> = webHeaders) =>
    app.inject({method: 'POST', url: '/v1/sessions/web', remoteAddress: freshIp(), headers, payload: {email, password}})
  const webRefresh = (cookie: string, headers: Record<string, string> = webHeaders) =>
    app.inject({method: 'POST', url: '/v1/sessions/web/refresh', headers: {...headers, cookie}})
  const me = (accessToken: string) =>
    app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})

  it('password sign-in: refresh only in the cookie, access in JSON, session stamped web', async () => {
    const account = await verifiedAccount('weba')
    const login = await webLogin(account.email)
    expect(login.statusCode, login.body).toBe(200)
    const data = login.json().data
    expect(data.refreshToken).toBeUndefined()
    expect(data.sessionMode).toBe('web-cookie')
    expect(login.body).not.toContain(cookiePair(login).split('=')[1]!)
    const cookie = cookieOf(login)
    for (const attr of ['Path=/v1/sessions/web', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Max-Age=']) {
      expect(cookie, attr).toContain(attr)
    }
    expect(cookie).not.toContain('Domain=')
    expect(login.headers['cache-control']).toBe('no-store')
    expect((await me(data.accessToken)).statusCode).toBe(200)
    const row = await db.selectFrom('greenfield_sessions').selectAll().where('session_id', '=', data.sessionId).executeTakeFirstOrThrow()
    expect(row.platform).toBe('web')
    expect(row.client_name).toBe('modula-web')
  })

  it('refuses wrong/sibling/missing Origin and missing custom header; CORS credentials only for exact origins', async () => {
    const account = await verifiedAccount('webb')
    for (const headers of [
      {origin: 'https://modula.digital', 'x-modula-web-session': '1'},
      {origin: 'https://evil.example', 'x-modula-web-session': '1'},
      {origin: WEB_ORIGIN},
      {'x-modula-web-session': '1'},
      {},
    ]) {
      const refused = await webLogin(account.email, headers)
      expect(refused.statusCode, JSON.stringify(headers)).toBe(403)
      expect(cookieOf(refused)).toBe('')
    }
    const login = await webLogin(account.email)
    const cookie = cookiePair(login)
    expect((await webRefresh(cookie, {origin: 'https://modula.digital', 'x-modula-web-session': '1'})).statusCode).toBe(403)
    expect((await webRefresh(cookie, {origin: WEB_ORIGIN})).statusCode).toBe(403)
    // The refused attempts consumed nothing: the real refresh still works.
    expect((await webRefresh(cookie)).statusCode).toBe(200)

    const preflight = (origin: string) =>
      app.inject({
        method: 'OPTIONS',
        url: '/v1/sessions/web/refresh',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'x-modula-web-session,content-type',
        },
      })
    const allowed = await preflight(WEB_ORIGIN)
    expect(allowed.headers['access-control-allow-origin']).toBe(WEB_ORIGIN)
    expect(allowed.headers['access-control-allow-credentials']).toBe('true')
    expect(String(allowed.headers['access-control-allow-headers']).toLowerCase()).toContain('x-modula-web-session')
    const unlisted = await preflight('https://evil.example')
    expect(unlisted.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('refresh rotates single-use; reuse of the old cookie revokes the family and clears', async () => {
    const account = await verifiedAccount('webc')
    const login = await webLogin(account.email)
    const first = cookiePair(login)
    const refreshed = await webRefresh(first)
    expect(refreshed.statusCode, refreshed.body).toBe(200)
    expect(refreshed.json().data.refreshToken).toBeUndefined()
    const second = cookiePair(refreshed)
    expect(second).not.toBe(first)
    expect((await me(refreshed.json().data.accessToken)).statusCode).toBe(200)
    expect((await me(login.json().data.accessToken)).statusCode).toBe(401)

    const reuse = await webRefresh(first)
    expect(reuse.statusCode).toBe(401)
    expect(cookieOf(reuse)).toContain('Max-Age=0')
    expect((await webRefresh(second)).statusCode).toBe(401)
    expect((await me(refreshed.json().data.accessToken)).statusCode).toBe(401)
  })

  it('channel binding: cookie session never refreshes as JSON, native token never as cookie', async () => {
    const account = await verifiedAccount('webd')
    const login = await webLogin(account.email)
    const cookie = cookiePair(login)
    const webToken = cookie.split('=')[1]!
    const asJson = await app.inject({method: 'POST', url: '/v1/sessions/refresh', payload: {refreshToken: webToken}})
    expect(asJson.statusCode).toBe(401)
    // Not consumed, not revoked: the cookie transport still works.
    expect((await webRefresh(cookie)).statusCode).toBe(200)

    const native = await app.inject({method: 'POST', url: '/v1/sessions', remoteAddress: freshIp(), payload: {email: account.email, password}})
    expect(native.statusCode).toBe(200)
    const planted = await webRefresh(`${WEB_REFRESH_COOKIE_NAME}=${native.json().data.refreshToken}`)
    expect(planted.statusCode).toBe(401)
    const nativeRefresh = await app.inject({
      method: 'POST',
      url: '/v1/sessions/refresh',
      payload: {refreshToken: native.json().data.refreshToken},
    })
    expect(nativeRefresh.statusCode, nativeRefresh.body).toBe(200)
  })

  it('sign-out by cookie revokes and clears, needs no access token, and is idempotent', async () => {
    const account = await verifiedAccount('webe')
    const login = await webLogin(account.email)
    const cookie = cookiePair(login)
    const out = await app.inject({method: 'DELETE', url: '/v1/sessions/web/current', headers: {...webHeaders, cookie}})
    expect(out.statusCode, out.body).toBe(200)
    expect(out.json().data).toEqual({revoked: true})
    expect(cookieOf(out)).toContain('Max-Age=0')
    expect((await me(login.json().data.accessToken)).statusCode).toBe(401)
    expect((await webRefresh(cookie)).statusCode).toBe(401)
    const again = await app.inject({method: 'DELETE', url: '/v1/sessions/web/current', headers: webHeaders})
    expect(again.statusCode).toBe(200)
    expect(again.json().data).toEqual({revoked: false})
    // CSRF gate applies to logout too.
    expect((await app.inject({method: 'DELETE', url: '/v1/sessions/web/current', headers: {origin: WEB_ORIGIN}})).statusCode).toBe(403)
  })

  it('native flow unchanged: JSON pair, no cookie, JSON rotation', async () => {
    const account = await verifiedAccount('webf')
    const login = await app.inject({method: 'POST', url: '/v1/sessions', remoteAddress: freshIp(), payload: {email: account.email, password}})
    expect(login.statusCode).toBe(200)
    expect(cookieOf(login)).toBe('')
    expect(login.json().data.refreshToken).toBeTruthy()
    expect(login.json().data.sessionMode).toBeUndefined()
    const refreshed = await app.inject({method: 'POST', url: '/v1/sessions/refresh', payload: {refreshToken: login.json().data.refreshToken}})
    expect(refreshed.statusCode).toBe(200)
    expect(cookieOf(refreshed)).toBe('')
  })

  it('absolute cap: renewal clamps to creation + 30 days and past it the family is revoked', async () => {
    const account = await verifiedAccount('webg')
    const login = await webLogin(account.email)
    const sessionId = login.json().data.sessionId as string
    const created = new Date(Date.now() - 29 * 86_400_000)
    await db.updateTable('greenfield_sessions').set({created_at: created}).where('session_id', '=', sessionId).execute()
    const refreshed = await webRefresh(cookiePair(login))
    expect(refreshed.statusCode, refreshed.body).toBe(200)
    const cap = created.getTime() + 30 * 86_400_000
    expect(new Date(refreshed.json().data.refreshExpiresAt).getTime()).toBe(cap)

    await db
      .updateTable('greenfield_sessions')
      .set({created_at: new Date(Date.now() - 31 * 86_400_000)})
      .where('session_id', '=', sessionId)
      .execute()
    // The live refresh token itself is still unexpired; the cap is what refuses.
    await db
      .updateTable('greenfield_session_tokens')
      .set({expires_at: new Date(Date.now() + 86_400_000)})
      .where('session_id', '=', sessionId)
      .where('kind', '=', 'refresh')
      .where('revoked_at', 'is', null)
      .execute()
    const capped = await webRefresh(cookiePair(refreshed))
    expect(capped.statusCode).toBe(401)
    expect(cookieOf(capped)).toContain('Max-Age=0')
    const row = await db.selectFrom('greenfield_sessions').selectAll().where('session_id', '=', sessionId).executeTakeFirstOrThrow()
    expect(row.status).toBe('revoked')
  })

  it('two tabs racing one cookie: exactly one wins and reuse revokes the family (client must serialise)', async () => {
    const account = await verifiedAccount('webh')
    const login = await webLogin(account.email)
    const cookie = cookiePair(login)
    const [a, b] = await Promise.all([webRefresh(cookie), webRefresh(cookie)])
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401])
    const winner = a.statusCode === 200 ? a : b
    // No grace window: the loser's reuse revoked the family, so even the
    // winner's fresh cookie is dead. This is why the client contract is
    // Web Locks serialisation before enabling the shared cookie.
    expect((await webRefresh(cookiePair(winner))).statusCode).toBe(401)
  })

  it('refresh does not weaken step-up: stale recent-auth stays stale across rotation', async () => {
    const account = await verifiedAccount('webi')
    const login = await webLogin(account.email)
    await db
      .updateTable('greenfield_sessions')
      .set({recent_authentication_at: new Date(Date.now() - 7 * 86_400_000)})
      .where('session_id', '=', login.json().data.sessionId)
      .execute()
    const refreshed = await webRefresh(cookiePair(login))
    expect(refreshed.statusCode).toBe(200)
    const sensitive = await app.inject({
      method: 'DELETE',
      url: '/v1/accounts/me/sessions',
      headers: {authorization: `Bearer ${refreshed.json().data.accessToken}`},
    })
    expect(sensitive.statusCode).toBe(401)
    expect(sensitive.json().error.code).toBe('STEP_UP_REQUIRED')
  })

  it('email-code sign-in shares the cookie transport', async () => {
    const account = await verifiedAccount('webj')
    const requested = await app.inject({
      method: 'POST',
      url: '/v1/sessions/email-code/request',
      remoteAddress: freshIp(),
      payload: {email: account.email},
    })
    expect(requested.statusCode, requested.body).toBe(200)
    const code = await latestMailCode(account.accountId, 'passwordless-login')
    const login = await app.inject({
      method: 'POST',
      url: '/v1/sessions/web/email-code',
      remoteAddress: freshIp(),
      headers: webHeaders,
      payload: {email: account.email, challengeId: requested.json().data.challengeId, code},
    })
    expect(login.statusCode, login.body).toBe(200)
    expect(login.json().data.refreshToken).toBeUndefined()
    expect(cookieOf(login)).toContain('HttpOnly')
    expect((await webRefresh(cookiePair(login))).statusCode).toBe(200)
  })
})
