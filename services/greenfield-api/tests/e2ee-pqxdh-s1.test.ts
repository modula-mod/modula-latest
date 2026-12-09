import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// TEST FIXTURES ONLY: deterministic stand-ins for public key material.
// The KEM public key is exactly 1568 bytes (ML-KEM-1024 public key size)
// and the signature exactly 64 bytes (Ed25519), as the S1 shape rules
// require. They are not real keys and protect nothing.
const fixtureKey = (byte: number) => Buffer.alloc(32, byte).toString('base64')
const fixtureKemPublic = (byte: number) => Buffer.alloc(1568, byte).toString('base64')
const fixtureSignature = Buffer.alloc(64, 7).toString('base64')

// PQXDH S1 (design PQXDH-DESIGN.md sections 3.2, 5.2, 8): the KEM prekey
// is a signed, structured triple; fetches never consume it; malformed
// triples are rejected at upload; the e2eePq capability is flag-driven
// and off by default.
describeIfDb('PQXDH S1 server: signed structured KEM prekey', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-pqxdh-s1-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4064'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4064'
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
    process.env.MODULA_E2EE_DMS_ENABLED = 'true'
    // MODULA_E2EE_PQ_ENABLED deliberately unset: the flag defaults OFF.
    delete process.env.MODULA_E2EE_PQ_ENABLED
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; actorId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, headers: {authorization: `Bearer ${user.accessToken}`}, ...(payload === undefined ? {} : {payload})})

  const bundle = (byte: number, kem?: {keyId: number; publicKey: string; signature: string} | null) => ({
    deviceId: `device-${byte}`,
    identityKeyPublic: fixtureKey(byte),
    identitySigningPublic: fixtureKey(byte + 40),
    signedPrekey: {keyId: 1, publicKey: fixtureKey(byte + 10), signature: fixtureSignature},
    oneTimePrekeys: Array.from({length: 3}, (_, i) => ({keyId: i + 1, publicKey: fixtureKey(byte + 20 + i)})),
    ...(kem === null || kem === undefined
      ? {}
      : {kemPublicKey: kem.publicKey, kemKeyId: kem.keyId, kemSignature: kem.signature}),
  })

  const kemA = {keyId: 3, publicKey: fixtureKemPublic(11), signature: fixtureSignature}
  const kemB = {keyId: 4, publicKey: fixtureKemPublic(12), signature: Buffer.alloc(64, 9).toString('base64')}

  it('round-trips the full KEM triple and keeps the legacy flat field', async () => {
    const alice = await createVerifiedUser(`pqa${suffix}`)
    const bob = await createVerifiedUser(`pqb${suffix}`)
    const upload = await authed(bob, 'POST', '/v1/e2ee/keys', bundle(2, kemA))
    expect(upload.statusCode, upload.body).toBe(201)

    const stored = await db.selectFrom('e2ee_device_keys').selectAll().where('actor_id', '=', bob.actorId).executeTakeFirstOrThrow()
    expect(stored.kem_public).toBe(kemA.publicKey)
    expect(stored.kem_key_id).toBe(kemA.keyId)
    expect(stored.kem_signature).toBe(kemA.signature)

    const fetched = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}/peek`)
    expect(fetched.statusCode, fetched.body).toBe(200)
    const device = fetched.json().data.devices[0]
    expect(device.kemPrekey).toEqual({keyId: kemA.keyId, publicKey: kemA.publicKey, signature: kemA.signature})
    expect(device.kemPublicKey).toBe(kemA.publicKey)
  })

  it('a v1-only device (no KEM fields) reports kemPrekey null and a null legacy field', async () => {
    const alice = await createVerifiedUser(`pqc${suffix}`)
    const bob = await createVerifiedUser(`pqd${suffix}`)
    const upload = await authed(bob, 'POST', '/v1/e2ee/keys', bundle(3))
    expect(upload.statusCode, upload.body).toBe(201)
    const fetched = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}/peek`)
    const device = fetched.json().data.devices[0]
    expect(device.kemPrekey).toBeNull()
    expect(device.kemPublicKey).toBeNull()
  })

  it('rotation replaces the triple whole, and a bare rotation carries it forward', async () => {
    const alice = await createVerifiedUser(`pqe${suffix}`)
    const bob = await createVerifiedUser(`pqf${suffix}`)
    expect((await authed(bob, 'POST', '/v1/e2ee/keys', bundle(4, kemA))).statusCode).toBe(201)

    const rotated = await authed(bob, 'POST', '/v1/e2ee/keys/rotate', {
      deviceId: 'device-4',
      kemPublicKey: kemB.publicKey,
      kemKeyId: kemB.keyId,
      kemSignature: kemB.signature,
    })
    expect(rotated.statusCode, rotated.body).toBe(200)
    const stored = await db.selectFrom('e2ee_device_keys').selectAll().where('actor_id', '=', bob.actorId).executeTakeFirstOrThrow()
    // The stored triple is self-consistent: id, key and signature together.
    expect({keyId: stored.kem_key_id, publicKey: stored.kem_public, signature: stored.kem_signature}).toEqual(kemB)

    const bare = await authed(bob, 'POST', '/v1/e2ee/keys/rotate', {deviceId: 'device-4', oneTimePrekeys: [{keyId: 50, publicKey: fixtureKey(60)}]})
    expect(bare.statusCode, bare.body).toBe(200)
    const fetched = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}/peek`)
    expect(fetched.json().data.devices[0].kemPrekey).toEqual(kemB)
  })

  it('fetch never consumes the KEM prekey; OPK consumption is unchanged', async () => {
    const alice = await createVerifiedUser(`pqg${suffix}`)
    const bob = await createVerifiedUser(`pqh${suffix}`)
    expect((await authed(bob, 'POST', '/v1/e2ee/keys', bundle(5, kemA))).statusCode).toBe(201)

    for (let i = 0; i < 5; i++) {
      const peek = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}/peek`)
      expect(peek.json().data.devices[0].kemPrekey).toEqual({keyId: kemA.keyId, publicKey: kemA.publicKey, signature: kemA.signature})
      expect(peek.json().data.devices[0].oneTimePrekey).toBeNull()
    }
    const countAfterPeeks = await authed(bob, 'GET', '/v1/e2ee/keys/count?deviceId=device-5')
    expect(countAfterPeeks.json().data.oneTimePrekeysRemaining).toBe(3)

    for (let i = 0; i < 2; i++) {
      const consuming = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)
      expect(consuming.json().data.devices[0].kemPrekey).toEqual({keyId: kemA.keyId, publicKey: kemA.publicKey, signature: kemA.signature})
      expect(consuming.json().data.devices[0].oneTimePrekey).not.toBeNull()
    }
    const countAfterConsume = await authed(bob, 'GET', '/v1/e2ee/keys/count?deviceId=device-5')
    expect(countAfterConsume.json().data.oneTimePrekeysRemaining).toBe(1)
  })

  it('rejects malformed KEM material at upload with a 4xx and stores nothing', async () => {
    const bob = await createVerifiedUser(`pqi${suffix}`)
    const base = bundle(6, kemA)
    const cases: Array<[string, Record<string, unknown>]> = [
      ['kem public key too short (1567 bytes)', {...base, kemPublicKey: Buffer.alloc(1567, 3).toString('base64')}],
      ['kem public key is a 32-byte X25519 key (key-type confusion)', {...base, kemPublicKey: fixtureKey(9)}],
      ['signature wrong length (63 bytes)', {...base, kemSignature: Buffer.alloc(63, 3).toString('base64')}],
      ['negative key id', {...base, kemKeyId: -1}],
      ['key id above the INTEGER range', {...base, kemKeyId: 2_147_483_648}],
      ['non-integer key id', {...base, kemKeyId: 1.5}],
      ['partial triple: public key only', {...base, kemKeyId: undefined, kemSignature: undefined}],
      ['partial triple: public key + id, no signature', {...base, kemSignature: undefined}],
      ['partial triple: id + signature, no public key', {...base, kemPublicKey: undefined}],
    ]
    for (const [name, payload] of cases) {
      const res = await authed(bob, 'POST', '/v1/e2ee/keys', payload)
      expect(res.statusCode, `${name}: ${res.body}`).toBe(400)
    }
    const stored = await db.selectFrom('e2ee_device_keys').selectAll().where('actor_id', '=', bob.actorId).execute()
    expect(stored).toHaveLength(0)
    const fetched = await authed(bob, 'GET', `/v1/e2ee/keys/${bob.actorId}/peek`)
    expect(fetched.statusCode).toBe(404)
  })

  it('capability flag off: e2eePq is advertised disabled with the ML-KEM-1024 label', async () => {
    const user = await createVerifiedUser(`pqj${suffix}`)
    const caps = await authed(user, 'GET', '/v1/messaging/capabilities')
    expect(caps.statusCode, caps.body).toBe(200)
    expect(caps.json().data.e2eePq).toEqual({enabled: false, kem: 'ML-KEM-1024'})
    const meta = await app.inject({method: 'GET', url: '/v1/meta'})
    expect(meta.statusCode, meta.body).toBe(200)
    expect(meta.json().data.capabilities.e2eePq).toEqual({enabled: false, kem: 'ML-KEM-1024'})
  })
})
