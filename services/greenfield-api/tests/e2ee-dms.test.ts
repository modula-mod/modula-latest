import {randomUUID} from 'node:crypto'
import {mkdtemp, rm, readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {E2eeService, identityFingerprint} from '../src/domains/e2ee/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// TEST FIXTURES ONLY: these base64 strings are deterministic stand-ins for
// public key material, generated for this test. They are not real keys and
// protect nothing.
const fixtureKey = (byte: number) => Buffer.alloc(32, byte).toString('base64')
const fixtureSignature = Buffer.alloc(64, 7).toString('base64')
// TEST FIXTURE ciphertext: opaque bytes standing in for a ratchet message.
const fixtureCiphertext = (text: string) => Buffer.from(`test-fixture-ciphertext:${text}`, 'utf8').toString('base64')

describe('P14 E2E design invariants (no database needed)', () => {
  it('fingerprints are SHA-256 over the identity public key', () => {
    expect(identityFingerprint(fixtureKey(1))).toMatch(/^[0-9a-f]{64}$/)
    expect(identityFingerprint(fixtureKey(1))).not.toBe(identityFingerprint(fixtureKey(2)))
  })

  it('migration 165 stores no plaintext content column on the relay tables', async () => {
    const sql = await readFile(join(process.cwd(), 'migrations/165_p14_e2e_dms.sql'), 'utf8')
    const envelopes = sql.slice(sql.indexOf('CREATE TABLE e2ee_envelopes'), sql.indexOf('CREATE TABLE e2ee_tombstones'))
    expect(envelopes).toContain('ciphertext TEXT NOT NULL')
    expect(envelopes).not.toMatch(/\bbody\b|\bsubject\b|\bplaintext\b/)
    const keys = sql.slice(sql.indexOf('CREATE TABLE e2ee_device_keys'), sql.indexOf('CREATE TABLE e2ee_one_time_prekeys'))
    expect(keys).not.toMatch(/private/)
    expect(sql).not.toMatch(/private_key/i)
  })
})

// P14 E2E DMs (migration 165): key server (public material only), opaque
// relay (ciphertext only), disappearing timers, edit/delete envelopes,
// screenshot-alert relay and consented-disclosure reporting.
describeIfDb('P14 E2E encrypted DMs', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-e2ee-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4063'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4063'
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

  async function directConversation(a: User, b: User, bState: 'active' | 'pending' = 'active'): Promise<string> {
    const conversationId = randomUUID()
    await db.insertInto('greenfield_conversations').values({
      conversation_id: conversationId,
      kind: 'direct',
      subject: null,
      title: null,
      description: null,
      direct_key: [a.actorId, b.actorId].sort().join(':') + ':' + conversationId,
      created_by_actor_id: a.actorId,
    } as never).execute()
    await db.insertInto('greenfield_conversation_members').values([
      {conversation_id: conversationId, actor_id: a.actorId, state: 'active'} as never,
      {conversation_id: conversationId, actor_id: b.actorId, state: bState} as never,
    ]).execute()
    return conversationId
  }

  const bundle = (byte: number, opkCount = 3) => ({
    deviceId: `device-${byte}`,
    identityKeyPublic: fixtureKey(byte),
    identitySigningPublic: fixtureKey(byte + 40),
    signedPrekey: {keyId: 1, publicKey: fixtureKey(byte + 10), signature: fixtureSignature},
    oneTimePrekeys: Array.from({length: opkCount}, (_, i) => ({keyId: i + 1, publicKey: fixtureKey(byte + 20 + i)})),
    kemPublicKey: Buffer.alloc(64, byte).toString('base64'),
  })

  it('key server stores public material only and hands each one-time prekey out once', async () => {
    const alice = await createVerifiedUser(`alice${suffix}`)
    const bob = await createVerifiedUser(`bob${suffix}`)
    const upload = await authed(bob, 'POST', '/v1/e2ee/keys', bundle(2))
    expect(upload.statusCode, upload.body).toBe(201)
    expect(upload.json().data.oneTimePrekeysRemaining).toBe(3)

    // Server-blindness: the stored key rows contain public material only.
    const stored = await db.selectFrom('e2ee_device_keys').selectAll().where('actor_id', '=', bob.actorId).executeTakeFirstOrThrow()
    expect(Object.keys(stored)).not.toContain('identity_key_private')
    expect(JSON.stringify(stored)).not.toContain('secure-pass-word-1')

    const first = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)
    expect(first.statusCode, first.body).toBe(200)
    const firstOpk = first.json().data.devices[0].oneTimePrekey
    expect(firstOpk).not.toBeNull()
    const second = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)
    const secondOpk = second.json().data.devices[0].oneTimePrekey
    expect(secondOpk.keyId).not.toBe(firstOpk.keyId)

    const count = await authed(bob, 'GET', '/v1/e2ee/keys/count')
    expect(count.json().data.oneTimePrekeysRemaining).toBe(1)

    const devices = await authed(alice, 'GET', `/v1/e2ee/devices/${bob.actorId}`)
    expect(devices.json().data.devices[0].identityFingerprint).toBe(identityFingerprint(fixtureKey(2)))

    const rotate = await authed(bob, 'POST', '/v1/e2ee/keys/rotate', {deviceId: 'device-2', oneTimePrekeys: [{keyId: 99, publicKey: fixtureKey(90)}]})
    expect(rotate.statusCode, rotate.body).toBe(200)
    expect(rotate.json().data.oneTimePrekeysRemaining).toBe(2)
  })

  it('relay stores ciphertext only, enforces acceptance, edit/delete and disappearing rules', async () => {
    const alice = await createVerifiedUser(`carol${suffix}`)
    const bob = await createVerifiedUser(`dave${suffix}`)
    const conversationId = await directConversation(alice, bob)

    // Envelope send before the conversation is upgraded to E2E is refused.
    const early = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'message', ciphertext: fixtureCiphertext('early'),
    })
    expect(early.statusCode).toBe(403)

    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.statusCode, enable.body).toBe(200)

    const sent = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'message', ciphertext: fixtureCiphertext('hello'), disappearingSeconds: 300,
    })
    expect(sent.statusCode, sent.body).toBe(201)
    const envelope = sent.json().data
    expect(envelope.ciphertext).toBe(fixtureCiphertext('hello'))
    expect(envelope.text).toBeUndefined()
    expect(envelope.body).toBeUndefined()

    // Server-blindness proof: the raw row holds ciphertext and metadata only;
    // no field contains the fixture plaintext marker outside the ciphertext.
    const row = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', envelope.envelopeId).executeTakeFirstOrThrow()
    expect(row.ciphertext).toBe(fixtureCiphertext('hello'))
    for (const [key, value] of Object.entries(row)) {
      if (key === 'ciphertext') continue
      expect(String(value), key).not.toContain('hello')
    }

    const inbox = await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes`)
    expect(inbox.statusCode, inbox.body).toBe(200)
    expect(inbox.json().data.items).toHaveLength(1)

    // Screenshot alerts ride the same relay as their own kind (section 9).
    const alert = await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-2', contentType: 'screenshot-alert', ciphertext: fixtureCiphertext('screenshot'),
    })
    expect(alert.statusCode, alert.body).toBe(201)

    // Edit within the window (section 8), then delete-for-everyone tombstones.
    const edit = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'edit', ciphertext: fixtureCiphertext('hello-edited'), targetEnvelopeId: envelope.envelopeId,
    })
    expect(edit.statusCode, edit.body).toBe(201)
    const del = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'delete', ciphertext: fixtureCiphertext('delete'), targetEnvelopeId: envelope.envelopeId,
    })
    expect(del.statusCode, del.body).toBe(201)
    const gone = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', envelope.envelopeId).executeTakeFirst()
    expect(gone).toBeUndefined()
    const tombstone = await db.selectFrom('e2ee_tombstones').selectAll().where('envelope_id', '=', envelope.envelopeId).executeTakeFirstOrThrow()
    expect(JSON.stringify(tombstone)).not.toContain('hello')

    // Disappearing: the timer starts on read, and the sweep removes ciphertext.
    const timed = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'message', ciphertext: fixtureCiphertext('timed'), disappearingSeconds: 300,
    })
    const timedId = timed.json().data.envelopeId
    const read = await authed(bob, 'POST', `/v1/e2ee/envelopes/${timedId}/read`)
    expect(read.statusCode, read.body).toBe(200)
    expect(read.json().data.expiresAt).not.toBeNull()
    const service = new E2eeService(db as never)
    const swept = await service.sweepExpired(new Date(Date.now() + 301_000))
    expect(swept).toBeGreaterThanOrEqual(1)
    const sweptRow = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', timedId).executeTakeFirst()
    expect(sweptRow).toBeUndefined()
  })

  it('refuses E2E for a pending message request and stores consented disclosures separately', async () => {
    const alice = await createVerifiedUser(`erin${suffix}`)
    const bob = await createVerifiedUser(`frank${suffix}`)
    const pendingId = await directConversation(alice, bob, 'pending')
    const enable = await authed(alice, 'POST', `/v1/conversations/${pendingId}/e2ee/enable`)
    expect(enable.statusCode).toBe(403)

    const conversationId = await directConversation(alice, bob)
    await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    const disclosure = await authed(alice, 'POST', '/v1/e2ee/reports/disclosure', {
      reportedActorId: bob.actorId,
      conversationId,
      disclosedMessages: [{text: 'test fixture disclosed message', sentAt: new Date().toISOString()}],
    })
    expect(disclosure.statusCode, disclosure.body).toBe(201)
    const stored = await db.selectFrom('e2ee_disclosures').selectAll().where('disclosure_id', '=', disclosure.json().data.disclosureId).executeTakeFirstOrThrow()
    expect(stored.reporter_actor_id).toBe(alice.actorId)
    // The disclosure lives in the reports store, never in the relay table.
    const relayRows = await db.selectFrom('e2ee_envelopes').selectAll().where('conversation_id', '=', conversationId).execute()
    expect(relayRows).toHaveLength(0)
  })

  it('refuses delete-for-everyone by the recipient and allows it for the sender', async () => {
    const alice = await createVerifiedUser(`ivan${suffix}`)
    const bob = await createVerifiedUser(`judy${suffix}`)
    const conversationId = await directConversation(alice, bob)
    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.statusCode, enable.body).toBe(200)
    const sent = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'message', ciphertext: fixtureCiphertext('delete-guard'),
    })
    expect(sent.statusCode, sent.body).toBe(201)
    const envelopeId = sent.json().data.envelopeId
    // B1: the recipient is an active participant but not the sender, so a
    // delete-for-everyone attempt must be refused and leave the envelope intact.
    const refused = await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-2', contentType: 'delete', ciphertext: fixtureCiphertext('delete'), targetEnvelopeId: envelopeId,
    })
    expect(refused.statusCode, refused.body).toBe(403)
    const intact = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', envelopeId).executeTakeFirstOrThrow()
    expect(intact.ciphertext).toBe(fixtureCiphertext('delete-guard'))
    const noTombstone = await db.selectFrom('e2ee_tombstones').selectAll().where('envelope_id', '=', envelopeId).executeTakeFirst()
    expect(noTombstone).toBeUndefined()
    // The sender can delete for everyone: ciphertext is dropped, tombstone kept.
    const del = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'delete', ciphertext: fixtureCiphertext('delete'), targetEnvelopeId: envelopeId,
    })
    expect(del.statusCode, del.body).toBe(201)
    const gone = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', envelopeId).executeTakeFirst()
    expect(gone).toBeUndefined()
    const tombstone = await db.selectFrom('e2ee_tombstones').selectAll().where('envelope_id', '=', envelopeId).executeTakeFirstOrThrow()
    expect(tombstone.deleted_by_actor_id).toBe(alice.actorId)
  })

  it('rejects a disclosure naming a non-participant and accepts the actual counterparty', async () => {
    const alice = await createVerifiedUser(`karl${suffix}`)
    const bob = await createVerifiedUser(`lena${suffix}`)
    const outsider = await createVerifiedUser(`mallory${suffix}`)
    const conversationId = await directConversation(alice, bob)
    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.statusCode, enable.body).toBe(200)
    // B2: the reported actor must be the conversation counterparty (section 10.2).
    const refused = await authed(alice, 'POST', '/v1/e2ee/reports/disclosure', {
      reportedActorId: outsider.actorId,
      conversationId,
      disclosedMessages: [{text: 'test fixture disclosed message', sentAt: new Date().toISOString()}],
    })
    expect(refused.statusCode, refused.body).toBe(400)
    const storedRefused = await db.selectFrom('e2ee_disclosures').selectAll().where('reported_actor_id', '=', outsider.actorId).execute()
    expect(storedRefused).toHaveLength(0)
    // Naming the actual counterparty succeeds.
    const accepted = await authed(alice, 'POST', '/v1/e2ee/reports/disclosure', {
      reportedActorId: bob.actorId,
      conversationId,
      disclosedMessages: [{text: 'test fixture disclosed message', sentAt: new Date().toISOString()}],
    })
    expect(accepted.statusCode, accepted.body).toBe(201)
    const stored = await db.selectFrom('e2ee_disclosures').selectAll().where('disclosure_id', '=', accepted.json().data.disclosureId).executeTakeFirstOrThrow()
    expect(stored.reported_actor_id).toBe(bob.actorId)
    expect(stored.reporter_actor_id).toBe(alice.actorId)
  })

  it('keeps plaintext DM behaviour working alongside the relay', async () => {
    const alice = await createVerifiedUser(`gail${suffix}`)
    const bob = await createVerifiedUser(`hank${suffix}`)
    const started = await authed(alice, 'POST', '/v1/conversations', {handle: bob.handle, text: 'plain hello'})
    expect([200, 201]).toContain(started.statusCode)
    const list = await authed(alice, 'GET', '/v1/conversations')
    expect(list.statusCode, list.body).toBe(200)
  })
})
