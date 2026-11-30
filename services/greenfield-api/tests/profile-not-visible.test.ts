import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

describeIfDb('GET /v1/profiles/:handle distinguishes not-visible from missing', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let registrationIp = 1

  beforeAll(async () => {
    configureTestEnv()
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('answers 403 PROFILE_NOT_VISIBLE for a private profile viewed by someone else', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const owner = await createVerifiedUser(`pnvo${suffix}`.slice(0, 20), `profile-not-visible-owner-${suffix}@example.com`, 'Not Visible Owner')
    const viewer = await createVerifiedUser(`pnvv${suffix}`.slice(0, 20), `profile-not-visible-viewer-${suffix}@example.com`, 'Not Visible Viewer')
    const makePrivate = await authed(owner.accessToken, 'PATCH', '/v1/profiles/me', {visibility: 'private'})
    expect(makePrivate.statusCode, makePrivate.body).toBe(200)
    expect(makePrivate.json().data.visibility).toBe('private')

    const denied = await authed(viewer.accessToken, 'GET', `/v1/profiles/${owner.handle}`)
    expect(denied.statusCode, denied.body).toBe(403)
    expect(denied.json().error.code).toBe('PROFILE_NOT_VISIBLE')

    const anonymous = await app.inject({method: 'GET', url: `/v1/profiles/${owner.handle}`})
    expect(anonymous.statusCode, anonymous.body).toBe(403)
    expect(anonymous.json().error.code).toBe('PROFILE_NOT_VISIBLE')
  })

  it('keeps 404 NOT_FOUND for a handle with no profile row', async () => {
    const missing = await app.inject({method: 'GET', url: '/v1/profiles/missing.modula'})
    expect(missing.statusCode, missing.body).toBe(404)
    expect(missing.json().error.code).toBe('NOT_FOUND')
  })

  it('lets the owner view their own private profile', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const owner = await createVerifiedUser(`pnvs${suffix}`.slice(0, 20), `profile-not-visible-self-${suffix}@example.com`, 'Not Visible Self')
    const makePrivate = await authed(owner.accessToken, 'PATCH', '/v1/profiles/me', {visibility: 'private'})
    expect(makePrivate.statusCode, makePrivate.body).toBe(200)

    const own = await authed(owner.accessToken, 'GET', `/v1/profiles/${owner.handle}`)
    expect(own.statusCode, own.body).toBe(200)
    expect(own.json().data.handle).toBe(owner.handle)
  })

  it('lets anyone view a public profile', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const owner = await createVerifiedUser(`pnvp${suffix}`.slice(0, 20), `profile-not-visible-public-${suffix}@example.com`, 'Not Visible Public')
    const viewer = await createVerifiedUser(`pnvq${suffix}`.slice(0, 20), `profile-not-visible-public-viewer-${suffix}@example.com`, 'Not Visible Public Viewer')

    const open = await authed(viewer.accessToken, 'GET', `/v1/profiles/${owner.handle}`)
    expect(open.statusCode, open.body).toBe(200)
    expect(open.json().data.handle).toBe(owner.handle)
  })

  async function createVerifiedUser(handle: string, email: string, displayName: string): Promise<TestUser> {
    const password = `ProfileNV-${handle}-password`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      // The verification challenge has a DB-backed per-IP limit shared by the
      // entire integration suite; give each independent account its own IP.
      remoteAddress: `198.18.0.${registrationIp++}`,
      payload: {email, password, handle, displayName, acceptedTerms: true},
    })
    expect(register.statusCode).toBe(201)
    const verificationToken = register.json().data.verificationToken
    expect(verificationToken).toBeTruthy()
    const verified = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {token: verificationToken},
    })
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      payload: {email, password},
    })
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({
      method: 'GET',
      url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`},
    })
    expect(me.statusCode).toBe(200)
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.id as actor_id', 'profiles.id as profile_id'])
      .where('actors.account_id', '=', me.json().data.accountId)
      .executeTakeFirstOrThrow()
    return {
      accountId: me.json().data.accountId as string,
      actorId: profile.actor_id,
      profileId: profile.profile_id,
      handle,
      accessToken: accessToken as string,
    }
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any,
      url,
      headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }
})

function configureTestEnv() {
  process.env.NODE_ENV = 'test'
  process.env.MODULA_ENVIRONMENT = 'development'
  process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
  process.env.MODULA_API_HOST = '127.0.0.1'
  process.env.MODULA_API_PORT = '4037'
  process.env.MODULA_PUBLIC_API_URL = process.env.MODULA_PUBLIC_API_URL ?? 'http://127.0.0.1:4022'
  process.env.MODULA_ALLOWED_ORIGINS =
    process.env.MODULA_ALLOWED_ORIGINS ?? 'http://127.0.0.1:4174,http://localhost:4174'
  process.env.MODULA_DATABASE_URL = databaseUrl!
  process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
  process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
  process.env.MODULA_REGISTRATION_MODE = 'open'
  delete process.env.MODULA_REGISTRATION_INVITE_CODES
  process.env.MODULA_INVITE_ONLY = 'false'
  process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
}
