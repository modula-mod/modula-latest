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
    process.env.MODULA_MESSAGING_SCHEDULED_MESSAGES_ENABLED = 'true'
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
    kemPublicKey: Buffer.alloc(1568, byte).toString('base64'),
    kemKeyId: 7,
    kemSignature: fixtureSignature,
  })

  async function enrol(user: User, byte: number) {
    const upload = await authed(user, 'POST', '/v1/e2ee/keys', bundle(byte))
    expect(upload.statusCode, upload.body).toBe(201)
    return upload.json().data
  }

  // Enabling encryption requires an enrolled device on both sides, so a
  // test that wants an encrypted conversation enrols both identities
  // through the real key-server route first, exactly as clients must.
  async function enrolBoth(a: User, b: User) {
    await enrol(a, 11)
    await enrol(b, 12)
  }

  const encryptionOf = async (conversationId: string) =>
    (await db.selectFrom('greenfield_conversations').select('encryption')
      .where('conversation_id', '=', conversationId).executeTakeFirstOrThrow()).encryption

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

    await enrolBoth(alice, bob)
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
    await enrolBoth(alice, bob)
    const enabled = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enabled.statusCode, enabled.body).toBe(200)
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
    await enrolBoth(alice, bob)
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
    await enrolBoth(alice, bob)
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

  it('R1: surfaces encryption in conversation DTOs and refuses plaintext writes into an e2ee conversation', async () => {
    const alice = await createVerifiedUser(`mia${suffix}`)
    const bob = await createVerifiedUser(`noah${suffix}`)
    const conversationId = await directConversation(alice, bob)

    // Before enablement the DTOs report plaintext and plaintext sends work.
    const started = await authed(alice, 'POST', '/v1/conversations', {handle: bob.handle})
    expect(started.json().data.conversation.encryption).toBe('plaintext')
    const plain = await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'before encryption'})
    expect(plain.statusCode, plain.body).toBe(201)
    const plainMessageId = plain.json().data.message.id

    await enrolBoth(alice, bob)
    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.statusCode, enable.body).toBe(200)

    // The detail builder and the list builder both surface the server-side
    // encryption state as an additive field. The detail builder is
    // exercised on the canonical conversation POST /v1/conversations
    // returns (the helper-inserted conversation above has a synthetic
    // direct_key, so it is a different row): accept bob's request in the
    // DB, enable encryption on it, and read the DTO back.
    const canonicalId = started.json().data.conversation.id
    await db.updateTable('greenfield_conversation_members').set({state: 'active'} as never)
      .where('conversation_id', '=', canonicalId).where('actor_id', '=', bob.actorId).execute()
    const enableCanonical = await authed(alice, 'POST', `/v1/conversations/${canonicalId}/e2ee/enable`)
    expect(enableCanonical.statusCode, enableCanonical.body).toBe(200)
    const detail = await authed(alice, 'POST', '/v1/conversations', {handle: bob.handle})
    expect(detail.json().data.conversation.id).toBe(canonicalId)
    expect(detail.json().data.conversation.encryption).toBe('e2ee')
    const list = await authed(alice, 'GET', '/v1/conversations')
    const listed = list.json().data.items.find((c: any) => c.id === conversationId)
    expect(listed.encryption).toBe('e2ee')

    // Plaintext send is refused with the typed error and stores nothing.
    const refused = await authed(bob, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'must not be stored'})
    expect(refused.statusCode, refused.body).toBe(409)
    expect(refused.json().error.code).toBe('CONVERSATION_ENCRYPTED')
    const stored = await db.selectFrom('greenfield_conversation_messages').selectAll()
      .where('conversation_id', '=', conversationId).where('body', '=', 'must not be stored').execute()
    expect(stored).toHaveLength(0)

    // A voice note rides the same send path and is refused the same way.
    const voice = await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'voice', text: ''})
    expect(voice.statusCode, voice.body).toBe(409)
    expect(voice.json().error.code).toBe('CONVERSATION_ENCRYPTED')

    // Editing the pre-upgrade plaintext message would store new plaintext.
    const edit = await authed(alice, 'PATCH', `/v1/conversations/${conversationId}/messages/${plainMessageId}`, {text: 'edited after upgrade'})
    expect(edit.statusCode, edit.body).toBe(409)
    expect(edit.json().error.code).toBe('CONVERSATION_ENCRYPTED')
    const afterEdit = await db.selectFrom('greenfield_conversation_messages').selectAll()
      .where('message_id', '=', plainMessageId).executeTakeFirstOrThrow()
    expect(afterEdit.body).toBe('before encryption')

    // Adding a reaction stores a plaintext emoji server-side: refused too.
    const reaction = await authed(bob, 'PUT', `/v1/conversations/${conversationId}/messages/${plainMessageId}/reactions`, {emoji: '👍'})
    expect(reaction.statusCode, reaction.body).toBe(409)
    expect(reaction.json().error.code).toBe('CONVERSATION_ENCRYPTED')
    const reactions = await db.selectFrom('greenfield_message_reactions').selectAll()
      .where('message_id', '=', plainMessageId).execute()
    expect(reactions).toHaveLength(0)

    // Scheduling stores the plaintext body server-side until delivery.
    const scheduled = await authed(alice, 'POST', `/v1/conversations/${conversationId}/scheduled`, {
      text: 'scheduled plaintext', sendAt: new Date(Date.now() + 3600_000).toISOString(),
    })
    expect(scheduled.statusCode, scheduled.body).toBe(409)
    expect(scheduled.json().error.code).toBe('CONVERSATION_ENCRYPTED')
    const scheduledRows = await db.selectFrom('greenfield_scheduled_messages').selectAll()
      .where('conversation_id', '=', conversationId).execute()
    expect(scheduledRows).toHaveLength(0)
  })

  it('R3: non-consuming bundle read leaves the one-time prekey count unchanged; consuming fetch decrements by exactly one; replenishment raises it', async () => {
    const alice = await createVerifiedUser(`olga${suffix}`)
    const bob = await createVerifiedUser(`pavel${suffix}`)
    const upload = await authed(bob, 'POST', '/v1/e2ee/keys', bundle(5, 25))
    expect(upload.statusCode, upload.body).toBe(201)
    expect(upload.json().data.oneTimePrekeysRemaining).toBe(25)

    // Non-consuming read: identity material and stock, no OPK handed out,
    // and the count does not move — even on a second read.
    for (let i = 0; i < 2; i++) {
      const peek = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}?consume=false`)
      expect(peek.statusCode, peek.body).toBe(200)
      const device = peek.json().data.devices[0]
      expect(device.oneTimePrekey).toBeNull()
      expect(device.identityKeyPublic).toBe(fixtureKey(5))
      expect(device.identityFingerprint).toBe(identityFingerprint(fixtureKey(5)))
      expect(device.signedPrekey.publicKey).toBe(fixtureKey(15))
      expect(device.oneTimePrekeysRemaining).toBe(25)
      expect(device.oneTimePrekeysLow).toBe(false)
    }
    const countAfterPeeks = await authed(bob, 'GET', '/v1/e2ee/keys/count?deviceId=device-5')
    expect(countAfterPeeks.json().data.oneTimePrekeysRemaining).toBe(25)

    // The dedicated peek route (the exact contract route the native client
    // is built against) behaves the same: full identity material, no OPK
    // handed out, count unmoved.
    const peekRoute = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}/peek`)
    expect(peekRoute.statusCode, peekRoute.body).toBe(200)
    expect(peekRoute.json().data.devices[0].oneTimePrekey).toBeNull()
    expect(peekRoute.json().data.devices[0].identityFingerprint).toBe(identityFingerprint(fixtureKey(5)))
    expect(peekRoute.json().data.devices[0].oneTimePrekeysRemaining).toBe(25)

    // Consuming fetch: exactly one OPK is handed out and the count drops by one.
    const consuming = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)
    expect(consuming.statusCode, consuming.body).toBe(200)
    expect(consuming.json().data.devices[0].oneTimePrekey).not.toBeNull()
    expect(consuming.json().data.devices[0].oneTimePrekeysRemaining).toBe(24)
    const countAfterConsume = await authed(bob, 'GET', '/v1/e2ee/keys/count?deviceId=device-5')
    expect(countAfterConsume.json().data.oneTimePrekeysRemaining).toBe(24)

    // Replenishment through the existing rotate/top-up upload path raises it.
    const topUp = await authed(bob, 'POST', '/v1/e2ee/keys/rotate', {
      deviceId: 'device-5',
      oneTimePrekeys: [{keyId: 50, publicKey: fixtureKey(80)}, {keyId: 51, publicKey: fixtureKey(81)}],
    })
    expect(topUp.statusCode, topUp.body).toBe(200)
    expect(topUp.json().data.oneTimePrekeysRemaining).toBe(26)
  })

  it('R6: envelope listing pages with a cursor, returns every envelope exactly once, and marks only returned envelopes delivered', async () => {
    const alice = await createVerifiedUser(`quinn${suffix}`)
    const bob = await createVerifiedUser(`rosa${suffix}`)
    const conversationId = await directConversation(alice, bob)
    await enrolBoth(alice, bob)
    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.statusCode, enable.body).toBe(200)

    const base = Date.now() - 60_000
    const ids: string[] = []
    for (let i = 0; i < 60; i++) {
      const envelopeId = randomUUID()
      ids.push(envelopeId)
      await db.insertInto('e2ee_envelopes').values({
        envelope_id: envelopeId, conversation_id: conversationId,
        sender_actor_id: alice.actorId, sender_device_id: 'device-1',
        recipient_actor_id: bob.actorId, content_type: 'message',
        ciphertext: fixtureCiphertext(`page-${i}`), ephemeral_public: null,
        target_envelope_id: null, disappearing_seconds: null,
        created_at: new Date(base + i * 1000), delivered_at: null, read_at: null, expires_at: null,
      } as never).execute()
    }

    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const url = `/v1/conversations/${conversationId}/e2ee/envelopes?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const pageRes = await authed(bob, 'GET', url)
      expect(pageRes.statusCode, pageRes.body).toBe(200)
      const data = pageRes.json().data
      pages += 1
      if (pages < 3) expect(data.hasMore).toBe(true)
      for (const item of data.items) {
        expect(seen).not.toContain(item.envelopeId)
        seen.push(item.envelopeId)
      }
      // Honest marking: after each page, exactly the envelopes returned so
      // far are marked delivered — unreturned ones are not.
      const delivered = await db.selectFrom('e2ee_envelopes').select('envelope_id')
        .where('conversation_id', '=', conversationId).where('delivered_at', 'is not', null).execute()
      expect(delivered.map(r => r.envelope_id).sort()).toEqual([...seen].sort())
      cursor = data.nextCursor
    } while (cursor)
    expect(pages).toBe(3)
    expect(seen).toHaveLength(60)
    expect([...seen].sort()).toEqual([...ids].sort())

    // Backwards compatible: no cursor returns the first page as before.
    const firstPage = await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes`)
    expect(firstPage.statusCode, firstPage.body).toBe(200)
    expect(firstPage.json().data.items).toHaveLength(50)

    // A malformed cursor is a typed 400, not a 500.
    const bad = await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes?cursor=not-a-cursor`)
    expect(bad.statusCode, bad.body).toBe(400)
    expect(bad.json().error.code).toBe('INVALID_CURSOR')
  })

  it('enable guard: refuses until both participants have an enrolled device, and the chat stays usable plaintext', async () => {
    const alice = await createVerifiedUser(`tara${suffix}`)
    const bob = await createVerifiedUser(`umar${suffix}`)
    const conversationId = await directConversation(alice, bob)

    // A missing bundle keeps its 404 and gains its own code, on the
    // consuming read and the peek alike. An actor id that does not exist
    // gets the identical refusal, so the key server never says whether
    // the account exists.
    for (const url of [`/v1/e2ee/keys/${bob.actorId}`, `/v1/e2ee/keys/${bob.actorId}/peek`, `/v1/e2ee/keys/${randomUUID()}`]) {
      const missing = await authed(alice, 'GET', url)
      expect(missing.statusCode, missing.body).toBe(404)
      expect(missing.json().error.code).toBe('E2EE_DEVICE_KEYS_NOT_FOUND')
    }

    // Neither side enrolled: the caller is named first, because that is
    // the side the caller can fix. Nothing flips.
    const neither = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(neither.statusCode, neither.body).toBe(409)
    expect(neither.json().error.code).toBe('E2EE_SENDER_KEYS_MISSING')
    expect(await encryptionOf(conversationId)).toBe('plaintext')

    // The production trap, exactly: the caller enrolled, the recipient
    // never has. Refused with the recipient code, the row stays plaintext,
    // and plaintext chat still works instead of being trapped.
    await enrol(alice, 11)
    const refused = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(refused.statusCode, refused.body).toBe(409)
    expect(refused.json().error.code).toBe('E2EE_RECIPIENT_KEYS_MISSING')
    expect(await encryptionOf(conversationId)).toBe('plaintext')
    const plain = await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'still plaintext'})
    expect(plain.statusCode, plain.body).toBe(201)

    // The codes are caller-relative: from the unenrolled side the same
    // conversation refuses as sender-missing, even though the other
    // participant has keys.
    const reverse = await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(reverse.statusCode, reverse.body).toBe(409)
    expect(reverse.json().error.code).toBe('E2EE_SENDER_KEYS_MISSING')
    expect(await encryptionOf(conversationId)).toBe('plaintext')

    // A v1 device with no KEM prekey and an exhausted one-time-prekey pool
    // is still an enrolled device: the guard asks for a device-key row,
    // not for optional material.
    const {kemPublicKey: _kem, kemKeyId: _kemId, kemSignature: _kemSignature, ...v1Bundle} = bundle(12, 0)
    const bobUpload = await authed(bob, 'POST', '/v1/e2ee/keys', v1Bundle)
    expect(bobUpload.statusCode, bobUpload.body).toBe(201)

    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.statusCode, enable.body).toBe(200)
    expect(enable.json().data).toEqual({conversationId, encryption: 'e2ee', changed: true})
    expect(await encryptionOf(conversationId)).toBe('e2ee')
    // And only now does the one-way door close on plaintext.
    const after = await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'must not be stored'})
    expect(after.statusCode, after.body).toBe(409)
    expect(after.json().error.code).toBe('CONVERSATION_ENCRYPTED')
  })

  it('enable guard: a conversation already e2ee without keys stays e2ee until a participant acts, and works once the recipient enrols', async () => {
    const alice = await createVerifiedUser(`vera${suffix}`)
    const bob = await createVerifiedUser(`walt${suffix}`)
    const conversationId = await directConversation(alice, bob)
    // The pre-guard production state, written the way the old enable left
    // it: e2ee, with no device keys on either side.
    await db.updateTable('greenfield_conversations').set({encryption: 'e2ee'})
      .where('conversation_id', '=', conversationId).execute()

    // Enabling again is still the idempotent success it always was, and
    // the row does not move. Deploying the guard un-traps nothing by
    // itself: enrolment below, or the explicit switch to standard in the
    // switch tests, is what frees a chat like this.
    const again = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json().data).toEqual({conversationId, encryption: 'e2ee', changed: false})
    expect(await encryptionOf(conversationId)).toBe('e2ee')

    // No plaintext fallback while the keys are missing.
    const plain = await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'must not be stored'})
    expect(plain.statusCode, plain.body).toBe(409)
    expect(plain.json().error.code).toBe('CONVERSATION_ENCRYPTED')
    const stored = await db.selectFrom('greenfield_conversation_messages').selectAll()
      .where('conversation_id', '=', conversationId).execute()
    expect(stored).toHaveLength(0)
    const missing = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('E2EE_DEVICE_KEYS_NOT_FOUND')

    // Enrolment is the way out: once both devices exist the bundle reads
    // and the relay carries an envelope in the same conversation, with no
    // server-side state change in between.
    await enrolBoth(alice, bob)
    const fetched = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)
    expect(fetched.statusCode, fetched.body).toBe(200)
    expect(fetched.json().data.devices[0].deviceId).toBe('device-12')
    const sent = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-11', contentType: 'message', ciphertext: fixtureCiphertext('recovered'),
    })
    expect(sent.statusCode, sent.body).toBe(201)
    const inbox = await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes`)
    expect(inbox.statusCode, inbox.body).toBe(200)
    expect(inbox.json().data.items).toHaveLength(1)
    expect(inbox.json().data.items[0].ciphertext).toBe(fixtureCiphertext('recovered'))
    expect(await encryptionOf(conversationId)).toBe('e2ee')
  })

  it('two identities end to end: enrol, fetch each other\'s bundle, enable, and relay envelopes both ways', async () => {
    const alice = await createVerifiedUser(`xena${suffix}`)
    const bob = await createVerifiedUser(`yuri${suffix}`)
    const conversationId = await directConversation(alice, bob)

    // Synthetic public material and synthetic ciphertext throughout: this
    // proves the server contract (key server, guard, opaque relay), not
    // the client cryptography, which only real devices can prove.
    await enrol(alice, 21)
    await enrol(bob, 22)

    const bobsBundle = await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)
    expect(bobsBundle.statusCode, bobsBundle.body).toBe(200)
    expect(bobsBundle.json().data.actorId).toBe(bob.actorId)
    expect(bobsBundle.json().data.devices[0]).toMatchObject({
      deviceId: 'device-22',
      identityKeyPublic: fixtureKey(22),
      identityFingerprint: identityFingerprint(fixtureKey(22)),
    })
    expect(bobsBundle.json().data.devices[0].oneTimePrekey).not.toBeNull()
    const alicesBundle = await authed(bob, 'GET', `/v1/e2ee/keys/${alice.actorId}`)
    expect(alicesBundle.statusCode, alicesBundle.body).toBe(200)
    expect(alicesBundle.json().data.devices[0]).toMatchObject({
      deviceId: 'device-21',
      identityKeyPublic: fixtureKey(21),
      identityFingerprint: identityFingerprint(fixtureKey(21)),
    })
    expect(alicesBundle.json().data.devices[0].oneTimePrekey).not.toBeNull()

    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.statusCode, enable.body).toBe(200)
    expect(await encryptionOf(conversationId)).toBe('e2ee')

    const sent = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-21', contentType: 'message', ciphertext: fixtureCiphertext('alice-to-bob'),
    })
    expect(sent.statusCode, sent.body).toBe(201)
    expect(sent.json().data).toMatchObject({
      conversationId, senderActorId: alice.actorId, recipientActorId: bob.actorId,
      senderDeviceId: 'device-21', ciphertext: fixtureCiphertext('alice-to-bob'),
    })
    const bobsInbox = await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes`)
    expect(bobsInbox.statusCode, bobsInbox.body).toBe(200)
    expect(bobsInbox.json().data.items.map((item: any) => item.ciphertext)).toEqual([fixtureCiphertext('alice-to-bob')])

    const reply = await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-22', contentType: 'message', ciphertext: fixtureCiphertext('bob-to-alice'),
    })
    expect(reply.statusCode, reply.body).toBe(201)
    expect(reply.json().data).toMatchObject({senderActorId: bob.actorId, recipientActorId: alice.actorId})
    const alicesInbox = await authed(alice, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes`)
    expect(alicesInbox.statusCode, alicesInbox.body).toBe(200)
    expect(alicesInbox.json().data.items.map((item: any) => item.ciphertext).sort())
      .toEqual([fixtureCiphertext('alice-to-bob'), fixtureCiphertext('bob-to-alice')].sort())
  })

  it('mode switch: encrypted to standard and back is explicit, visible to the other participant, and keeps history', async () => {
    const alice = await createVerifiedUser(`zara${suffix}`)
    const bob = await createVerifiedUser(`adam${suffix}`)
    const outsider = await createVerifiedUser(`beth${suffix}`)
    const conversationId = await directConversation(alice, bob)
    await enrolBoth(alice, bob)

    // The client never has to guess whether this server can switch modes.
    const caps = await authed(alice, 'GET', '/v1/messaging/capabilities')
    expect(caps.json().data.e2ee).toMatchObject({enabled: true, modeSwitch: true})

    expect((await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'before encryption'})).statusCode).toBe(201)
    const enable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(enable.json().data).toEqual({conversationId, encryption: 'e2ee', changed: true})
    const sent = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-11', contentType: 'message', ciphertext: fixtureCiphertext('while-encrypted'),
    })
    expect(sent.statusCode, sent.body).toBe(201)
    expect((await authed(bob, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'must not be stored'})).statusCode).toBe(409)

    // The other participant hears a real switch live on the socket they
    // already refetch on; an outsider hears nothing.
    const open = async (user: User) => {
      const events: any[] = []
      const ws = await (app as any).injectWS('/v1/messaging/socket', {headers: {authorization: `Bearer ${user.accessToken}`}}, {
        onInit: (socket: any) => socket.on('message', (data: Buffer) => events.push(JSON.parse(data.toString()))),
      })
      return {ws, events}
    }
    const waitFor = async (check: () => boolean) => {
      for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 20))
      expect(check()).toBe(true)
    }
    const bobSock = await open(bob)
    const outsiderSock = await open(outsider)
    await waitFor(() => bobSock.events.some(e => e.type === 'hello'))

    try {
      // No session, no switch; a non-participant cannot switch or read
      // the history, and the chat does not move for either attempt.
      expect((await app.inject({method: 'POST', url: `/v1/conversations/${conversationId}/e2ee/disable`})).statusCode).toBe(401)
      expect((await authed(outsider, 'POST', `/v1/conversations/${conversationId}/e2ee/disable`)).statusCode).toBe(404)
      expect((await authed(outsider, 'GET', `/v1/conversations/${conversationId}/e2ee/events`)).statusCode).toBe(404)
      expect(await encryptionOf(conversationId)).toBe('e2ee')

      const disable = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/disable`)
      expect(disable.statusCode, disable.body).toBe(200)
      expect(disable.json().data).toEqual({conversationId, encryption: 'plaintext', changed: true})
      expect(await encryptionOf(conversationId)).toBe('plaintext')
      await waitFor(() => bobSock.events.some(e => e.type === 'conversation.updated' && e.reason === 'encryption' && e.conversationId === conversationId))
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(outsiderSock.events.some(e => e.type === 'conversation.updated')).toBe(false)

      // Durable and visible after the fact, to the other participant:
      // who switched the chat, to what, in order.
      const history = await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/events`)
      expect(history.statusCode, history.body).toBe(200)
      expect(history.json().data.items.map((item: any) => ({encryption: item.encryption, actorId: item.actorId, conversationId: item.conversationId}))).toEqual([
        {encryption: 'e2ee', actorId: alice.actorId, conversationId},
        {encryption: 'plaintext', actorId: alice.actorId, conversationId},
      ])
      expect(history.json().data.items[1].at).toBeTruthy()
      expect(history.json().data.items[1].eventId).toBeTruthy()

      // History is not rewritten: the old envelope is still there, new
      // envelopes are refused in standard mode, and plaintext works only
      // now, after the explicit switch.
      const envelopes = await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes`)
      expect(envelopes.json().data.items.map((item: any) => item.ciphertext)).toEqual([fixtureCiphertext('while-encrypted')])
      expect((await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
        senderDeviceId: 'device-11', contentType: 'message', ciphertext: fixtureCiphertext('too-late'),
      })).statusCode).toBe(403)
      expect((await authed(bob, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'standard again'})).statusCode).toBe(201)

      // Switching to the current mode changes nothing and writes no event.
      const again = await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/disable`)
      expect(again.json().data).toEqual({conversationId, encryption: 'plaintext', changed: false})
      expect((await authed(bob, 'GET', `/v1/conversations/${conversationId}/e2ee/events`)).json().data.items).toHaveLength(2)

      // And back: either participant can choose encrypted again, the
      // key guard still passes, plaintext closes and the relay reopens.
      const reenable = await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
      expect(reenable.json().data).toEqual({conversationId, encryption: 'e2ee', changed: true})
      expect((await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'must not be stored'})).statusCode).toBe(409)
      expect((await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
        senderDeviceId: 'device-12', contentType: 'message', ciphertext: fixtureCiphertext('encrypted-again'),
      })).statusCode).toBe(201)
      const full = await authed(alice, 'GET', `/v1/conversations/${conversationId}/e2ee/events`)
      expect(full.json().data.items.map((item: any) => item.encryption)).toEqual(['e2ee', 'plaintext', 'e2ee'])
      expect(full.json().data.items[2].actorId).toBe(bob.actorId)
    } finally {
      bobSock.ws.terminate()
      outsiderSock.ws.terminate()
    }
  })

  it('mode switch: a chat trapped e2ee with no keys is recoverable by switching to standard, and cannot be re-trapped', async () => {
    const alice = await createVerifiedUser(`cora${suffix}`)
    const bob = await createVerifiedUser(`dan${suffix}`)
    const conversationId = await directConversation(alice, bob)
    // The pre-guard production state: e2ee, zero device keys either side.
    await db.updateTable('greenfield_conversations').set({encryption: 'e2ee'})
      .where('conversation_id', '=', conversationId).execute()
    expect((await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'must not be stored'})).statusCode).toBe(409)
    expect((await authed(alice, 'GET', `/v1/e2ee/keys/${bob.actorId}`)).statusCode).toBe(404)

    // Either participant can free it, including the one with no keys:
    // standard needs no key material, only the explicit call.
    const disable = await authed(bob, 'POST', `/v1/conversations/${conversationId}/e2ee/disable`)
    expect(disable.statusCode, disable.body).toBe(200)
    expect(disable.json().data).toEqual({conversationId, encryption: 'plaintext', changed: true})
    expect((await authed(alice, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'free again'})).statusCode).toBe(201)

    // The switch is on the durable record. The pre-guard enable left no
    // event and none is invented for it.
    const history = await authed(alice, 'GET', `/v1/conversations/${conversationId}/e2ee/events`)
    expect(history.json().data.items.map((item: any) => ({encryption: item.encryption, actorId: item.actorId})))
      .toEqual([{encryption: 'plaintext', actorId: bob.actorId}])

    // No silent fallback and no re-trap: encrypted is still refused
    // until both enrol, and the chat stays usable standard.
    const refused = await authed(alice, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`)
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error.code).toBe('E2EE_SENDER_KEYS_MISSING')
    expect(await encryptionOf(conversationId)).toBe('plaintext')
    expect((await authed(bob, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'still free'})).statusCode).toBe(201)
  })
})
