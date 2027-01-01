import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('canonical Genesis wardrobe (provisional 187)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let suffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4071'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4071'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_PREMIUM_ENTITLEMENTS_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-genesis-wardrobe-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
    suffix = Date.now().toString(36)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  async function user(handle: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    return session.json().data.accessToken as string
  }
  const call = (token: string, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${token}`}, ...(payload === undefined ? {} : {payload})})

  it('dresses only the caller own Personal, idempotently, with fenced items', async () => {
    expect((await app.inject({method: 'GET', url: '/v1/me/moliboo/genesis/wardrobe'})).statusCode).toBe(401)
    const a = await user(`gwa${suffix}`.slice(0, 20))
    const b = await user(`gwb${suffix}`.slice(0, 20))
    const empty = (await call(a, 'GET', '/v1/me/moliboo/genesis/wardrobe')).json().data
    expect(empty.itemIds).toEqual([])
    expect(empty.revision).toBe(0)
    expect(empty.registryId).toMatch(/^MLB-GEN-/)

    const put = await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {itemIds: ['moliboo.item.cloud_pyjamas', 'moliboo.item.party_cone'], revision: 0})
    expect(put.statusCode).toBe(200)
    expect(put.json().data.revision).toBe(1)
    expect(put.json().data.itemIds).toEqual(['moliboo.item.party_cone', 'moliboo.item.cloud_pyjamas'])
    expect(JSON.stringify(put.json().data)).not.toMatch(/price|rarity/i)

    // Replay is idempotent; a stale revision conflicts.
    const replay = await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {revision: 0, itemIds: ['moliboo.item.party_cone', 'moliboo.item.cloud_pyjamas']})
    expect(replay.json().data.revision).toBe(1)
    expect((await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {itemIds: [], revision: 0})).statusCode).toBe(409)

    // Locked earnable, premium, unknown and client identity all refuse.
    expect((await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {itemIds: ['moliboo.item.leaf_skirt']})).statusCode).toBe(409)
    expect((await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {itemIds: ['moliboo.item.guardian_circlet']})).statusCode).toBe(400)
    expect((await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {itemIds: ['moliboo.item.nope']})).statusCode).toBe(400)
    expect((await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {itemIds: [], instanceId: empty.instanceId})).statusCode).toBe(400)

    // The other account has its own companion and an untouched look.
    const other = (await call(b, 'GET', '/v1/me/moliboo/genesis/wardrobe')).json().data
    expect(other.instanceId).not.toBe(empty.instanceId)
    expect(other.itemIds).toEqual([])

    // DNA and certificate survive dressing byte for byte.
    const before = (await call(a, 'GET', '/v1/me/moliboo/genesis')).json().data
    await call(a, 'PUT', '/v1/me/moliboo/genesis/wardrobe', {itemIds: [], revision: 1})
    const after = (await call(a, 'GET', '/v1/me/moliboo/genesis')).json().data
    expect(after.dna).toEqual(before.dna)
    expect(after.certificate).toEqual(before.certificate)
  })
})
