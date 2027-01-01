import {createHash, randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Signature-valid fixtures, not playable media: the attachment pipeline
// checks magic bytes, size and checksum, and derivative failures are
// deliberately non-fatal.
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1')
const TXT = Buffer.from('plain notes for the chat\n', 'utf8')
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  Buffer.from('IHDR', 'latin1'),
  Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00]),
  Buffer.alloc(32, 3),
])
const iso = (brand: string) => Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from(`ftyp${brand}`, 'latin1'), Buffer.from([0, 0, 0, 0]),
  Buffer.from('isomiso2', 'latin1'), Buffer.alloc(64, 1),
])
const MP4 = iso('isom')
const M4A = iso('M4A ')
// TEST FIXTURE ciphertext and blob bytes: opaque stand-ins, no real keys.
const fixtureCiphertext = (text: string) => Buffer.from(`test-fixture-ciphertext:${text}`, 'utf8').toString('base64')
const BLOB = Buffer.from('test-fixture-encrypted-blob-bytes-0123456789', 'utf8')
// TEST FIXTURES ONLY: deterministic stand-ins for public key material.
const fixtureKey = (byte: number) => Buffer.alloc(32, byte).toString('base64')

describeIfDb('Chat photo, video, file and E2EE media', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  let counter = 0
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-chat-media-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4071'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4071'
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
    process.env.MODULA_MESSAGING_MEDIA_ENABLED = 'true'
    process.env.MODULA_E2EE_DMS_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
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

  async function user(prefix: string): Promise<User> {
    counter += 1
    const handle = `${prefix}${suffix}${counter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const accountId = register.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken}
  }

  const authed = (who: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, headers: {authorization: `Bearer ${who.accessToken}`}, ...(payload === undefined ? {} : {payload})})

  async function follow(follower: User, followed: User) {
    const now = new Date()
    await db.insertInto('follows').values({id: `f-${follower.actorId}-${followed.actorId}`, follower_actor_id: follower.actorId, followed_actor_id: followed.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1} as never).execute()
  }

  async function block(blocker: User, blocked: User) {
    const now = new Date()
    await db.insertInto('blocks').values({id: `b-${blocker.actorId}-${blocked.actorId}`, blocker_actor_id: blocker.actorId, blocked_actor_id: blocked.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
  }

  async function upload(who: User, filename: string, mimeType: string, bytes: Buffer): Promise<string> {
    const checksum = createHash('sha256').update(bytes).digest('hex')
    const created = await authed(who, 'POST', '/v1/attachments/uploads', {filename, mimeType, size: bytes.length, checksum})
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({
      method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${who.accessToken}`, 'content-type': 'application/octet-stream'}, payload: bytes,
    })
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    return session.attachmentId
  }

  async function direct(a: User, b: User): Promise<string> {
    const res = await authed(a, 'POST', '/v1/conversations', {handle: b.handle})
    expect([200, 201]).toContain(res.statusCode)
    return res.json().data.conversation.id
  }

  async function lastPreview(who: User, conversationId: string): Promise<string> {
    const items = (await authed(who, 'GET', '/v1/conversations')).json().data.items
    return items.find((item: any) => item.id === conversationId).lastMessage.body
  }

  it('declares files and e2ee media, sends every plaintext kind, and never previews blank', async () => {
    const [a, b, outsider] = [await user('cma'), await user('cmb'), await user('cmc')]
    const caps = (await authed(a, 'GET', '/v1/messaging/capabilities')).json().data
    expect(caps).toMatchObject({
      photoVideo: true,
      files: true,
      maxAttachmentsPerMessage: 4,
      attachmentMaxBytesByKind: {image: 20 * 1024 * 1024, video: 100 * 1024 * 1024, audio: 50 * 1024 * 1024, pdf: 50 * 1024 * 1024, document: 25 * 1024 * 1024},
      e2ee: {enabled: true, media: true, maxBlobBytes: 50 * 1024 * 1024, maxAttachmentsPerMessage: 4},
    })
    expect(caps.attachmentMimeTypes).toEqual(expect.arrayContaining(['image/jpeg', 'video/mp4', 'audio/mp4', 'application/pdf', 'text/plain', 'application/zip']))
    expect(caps.attachmentMimeTypes).not.toContain('application/octet-stream')
    expect(caps.attachmentMimeTypes).not.toContain('image/gif')

    await follow(b, a)
    const now = new Date()
    await db.insertInto('push_device_tokens').values({
      id: `dev-${b.actorId}`, account_id: b.accountId, actor_id: b.actorId, token: createHash('sha256').update(b.actorId).digest('hex'),
      platform: 'ios', environment: 'development', bundle_id: 'digital.modula.app.native', app_version: null, device_name: null, locale: null, timezone: null,
      created_at: now, updated_at: now, last_seen_at: now, disabled_at: null, disabled_reason: null,
    } as never).execute()
    const conversationId = await direct(a, b)

    const gifId = await upload(a, 'profile.gif', 'image/gif',
      Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'))
    const rejected = await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`,
      {kind: 'media', attachments: [{attachmentId: gifId}]})
    expect(rejected.statusCode, rejected.body).toBe(400)
    const unused = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', gifId).executeTakeFirstOrThrow()
    expect(unused.attached_at).toBeNull()

    const pdfId = await upload(a, 'secret plans.pdf', 'application/pdf', PDF)
    // Waveform is a voice-note rule; the attachment stays unclaimed after it.
    expect((await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'media', attachments: [{attachmentId: pdfId, waveform: [0.5]}]})).statusCode).toBe(400)
    const sent = await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'media', attachments: [{attachmentId: pdfId}]})
    expect(sent.statusCode, sent.body).toBe(201)
    expect(sent.json().data.message.attachments[0]).toMatchObject({
      id: pdfId, kind: 'pdf', mimeType: 'application/pdf', filename: 'secret plans.pdf',
      byteSize: PDF.length, checksum: createHash('sha256').update(PDF).digest('hex'),
      durationMs: null, durationSeconds: null,
    })
    expect(await lastPreview(b, conversationId)).toBe('File')
    const pushes = await db.selectFrom('push_deliveries').select(['title', 'body']).where('recipient_actor_id', '=', b.actorId).execute()
    expect(pushes.map(push => push.body)).toContain('File')
    expect(JSON.stringify(pushes)).not.toContain('secret plans')

    const thread = (await authed(b, 'GET', `/v1/conversations/${conversationId}/messages`)).json().data.items
    expect(thread.at(-1).attachments[0]).toMatchObject({id: pdfId, kind: 'pdf', filename: 'secret plans.pdf'})
    const download = await authed(b, 'GET', `/v1/attachments/${pdfId}/content`)
    expect(download.statusCode).toBe(200)
    expect(download.headers['x-content-type-options']).toBe('nosniff')
    expect(download.headers['content-disposition']).toContain('attachment; filename="secret plans.pdf"')
    expect(download.headers['content-disposition']).toContain("filename*=UTF-8''secret%20plans.pdf")
    expect((await authed(outsider, 'GET', `/v1/attachments/${pdfId}/content`)).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: `/v1/attachments/${pdfId}/content`})).statusCode).toBe(403)

    // Document and an audio file in one media message. The audio duration
    // is past the five-minute voice cap and inside the DB bound.
    const txtId = await upload(a, 'notes.txt', 'text/plain', TXT)
    const audioId = await upload(a, 'song.m4a', 'audio/mp4', M4A)
    const mixed = await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {
      kind: 'media', attachments: [{attachmentId: txtId}, {attachmentId: audioId, durationMs: 600_000}],
    })
    expect(mixed.statusCode, mixed.body).toBe(201)
    expect(mixed.json().data.message.attachments.map((item: any) => item.kind)).toEqual(['document', 'audio'])
    expect(mixed.json().data.message.attachments[1].durationMs).toBe(600_000)
    expect(await lastPreview(b, conversationId)).toBe('File')
    expect((await authed(b, 'GET', `/v1/attachments/${txtId}/content`)).headers['content-disposition']).toContain('notes.txt')

    const videoId = await upload(a, 'clip.mp4', 'video/mp4', MP4)
    const video = await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'media', attachments: [{attachmentId: videoId, durationMs: 900_000}]})
    expect(video.statusCode, video.body).toBe(201)
    expect(await lastPreview(b, conversationId)).toBe('Video')
    const videoDownload = await authed(b, 'GET', `/v1/attachments/${videoId}/content`)
    expect(videoDownload.statusCode).toBe(200)
    expect(videoDownload.headers['content-disposition']).toBeUndefined()
    expect(videoDownload.headers['accept-ranges']).toBe('bytes')

    const photoId = await upload(a, 'photo.png', 'image/png', PNG)
    expect((await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'media', attachments: [{attachmentId: photoId}]})).statusCode).toBe(201)
    expect(await lastPreview(b, conversationId)).toBe('Photo')

    // The opaque blob kind is never plaintext chat media.
    const blobId = await upload(a, 'blob.bin', 'application/octet-stream', BLOB)
    expect((await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'media', attachments: [{attachmentId: blobId}]})).statusCode).toBe(400)

    // Crafted download names: the asterisk is encoded in the RFC 5987
    // form, and a name truncated right at a surrogate pair still answers
    // instead of throwing in encodeURIComponent.
    const starId = await upload(a, 'star*name.pdf', 'application/pdf', PDF)
    expect((await authed(a, 'GET', `/v1/attachments/${starId}/content`)).headers['content-disposition'])
      .toContain("filename*=UTF-8''star%2Aname.pdf")
    const longId = await upload(a, `${'a'.repeat(239)}\u{1F600}.pdf`, 'application/pdf', PDF)
    const longDownload = await authed(a, 'GET', `/v1/attachments/${longId}/content`)
    expect(longDownload.statusCode).toBe(200)
    expect(longDownload.headers['content-disposition']).toContain('%F0%9F%98%80')
  })

  it('holds pending downloads until accept, and respects group and direct blocks', async () => {
    const [a, pending] = [await user('cpa'), await user('cpb')]
    const conversationId = await direct(a, pending)
    const pdfId = await upload(a, 'request.pdf', 'application/pdf', PDF)
    expect((await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'media', attachments: [{attachmentId: pdfId}]})).statusCode).toBe(201)
    const requests = (await authed(pending, 'GET', '/v1/message-requests')).json().data.items
    expect(requests.find((item: any) => item.id === conversationId).preview).toBe('File')
    expect((await authed(pending, 'GET', `/v1/attachments/${pdfId}/content`)).statusCode).toBe(403)
    expect((await authed(pending, 'POST', `/v1/message-requests/${conversationId}/accept`, {})).statusCode).toBe(200)
    expect((await authed(pending, 'GET', `/v1/attachments/${pdfId}/content`)).statusCode).toBe(200)

    const [owner, friend, third] = [await user('cga'), await user('cgb'), await user('cgc')]
    await follow(friend, owner)
    await follow(third, owner)
    const group = (await authed(owner, 'POST', '/v1/groups', {title: 'Files', handles: [friend.handle, third.handle]})).json().data.conversation
    const txtId = await upload(owner, 'group.txt', 'text/plain', TXT)
    const sent = await authed(owner, 'POST', `/v1/conversations/${group.id}/messages`, {kind: 'media', attachments: [{attachmentId: txtId}]})
    expect(sent.statusCode, sent.body).toBe(201)
    const friendThread = (await authed(friend, 'GET', `/v1/conversations/${group.id}/messages`)).json().data.items
    expect(friendThread.at(-1).attachments[0]).toMatchObject({id: txtId, kind: 'document', filename: 'group.txt'})
    expect((await authed(friend, 'GET', `/v1/attachments/${txtId}/content`)).statusCode).toBe(200)
    await block(friend, owner)
    expect((await authed(friend, 'GET', `/v1/attachments/${txtId}/content`)).statusCode).toBe(403)
    expect((await authed(third, 'GET', `/v1/attachments/${txtId}/content`)).statusCode).toBe(200)

    const [x, y] = [await user('cba'), await user('cbb')]
    await follow(y, x)
    const blockedDirect = await direct(x, y)
    await block(y, x)
    const blockedPdf = await upload(x, 'blocked.pdf', 'application/pdf', PDF)
    expect((await authed(x, 'POST', `/v1/conversations/${blockedDirect}/messages`, {kind: 'media', attachments: [{attachmentId: blockedPdf}]})).statusCode).toBe(403)
    const row = await db.selectFrom('attachments').select('attached_at').where('attachment_id', '=', blockedPdf).executeTakeFirstOrThrow()
    expect(row.attached_at).toBeNull()
  })

  // Enabling encryption requires an enrolled device on both sides, so the
  // helper enrols both identities through the real key-server route.
  async function enrolDevice(who: User, byte: number) {
    const upload = await authed(who, 'POST', '/v1/e2ee/keys', {
      deviceId: `device-${byte}`,
      identityKeyPublic: fixtureKey(byte),
      identitySigningPublic: fixtureKey(byte + 40),
      signedPrekey: {keyId: 1, publicKey: fixtureKey(byte + 10), signature: Buffer.alloc(64, 7).toString('base64')},
      oneTimePrekeys: [{keyId: 1, publicKey: fixtureKey(byte + 20)}],
    })
    expect(upload.statusCode, upload.body).toBe(201)
  }

  async function e2eeConversation(a: User, b: User): Promise<string> {
    await follow(b, a)
    const conversationId = await direct(a, b)
    await enrolDevice(a, 11)
    await enrolDevice(b, 12)
    const enabled = await authed(a, 'POST', `/v1/conversations/${conversationId}/e2ee/enable`, {})
    expect(enabled.statusCode, enabled.body).toBe(200)
    return conversationId
  }

  const sendEnvelope = (who: User, conversationId: string, payload: Record<string, unknown>) =>
    authed(who, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {senderDeviceId: 'device-1', contentType: 'message', ...payload})

  it('binds encrypted blobs transactionally, scrubs the name, and makes retries idempotent', async () => {
    const [a, b, outsider] = [await user('cea'), await user('ceb'), await user('cec')]
    const conversationId = await e2eeConversation(a, b)
    const blobId = await upload(a, 'secret-photo.jpg', 'application/octet-stream', BLOB)
    const clientEnvelopeId = randomUUID()
    const payload = {ciphertext: fixtureCiphertext('media-1'), attachmentIds: [blobId], clientEnvelopeId}
    const sent = await sendEnvelope(a, conversationId, payload)
    expect(sent.statusCode, sent.body).toBe(201)
    expect(sent.json().data.envelopeId).toBe(clientEnvelopeId)

    const row = await db.selectFrom('attachments').selectAll().where('attachment_id', '=', blobId).executeTakeFirstOrThrow()
    expect(row.original_filename).toBe('blob.bin')
    expect(row.attached_at).not.toBeNull()
    expect(row.metadata).toEqual({e2eeAttachment: {v: 1, conversationId, envelopeId: clientEnvelopeId, position: 0}})
    expect(JSON.stringify(row)).not.toContain('secret-photo')

    const download = await authed(b, 'GET', `/v1/attachments/${blobId}/content`)
    expect(download.statusCode).toBe(200)
    expect(download.rawPayload).toEqual(BLOB)
    expect(download.headers['x-content-type-options']).toBe('nosniff')
    expect(download.headers['content-disposition']).toContain('filename="blob.bin"')
    expect((await authed(outsider, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: `/v1/attachments/${blobId}/content`})).statusCode).toBe(403)

    const retry = await sendEnvelope(a, conversationId, payload)
    expect(retry.statusCode, retry.body).toBe(201)
    expect(retry.json().data.envelopeId).toBe(clientEnvelopeId)
    expect(retry.json().data.createdAt).toBe(sent.json().data.createdAt)
    const envelopes = await db.selectFrom('e2ee_envelopes').select('envelope_id').where('conversation_id', '=', conversationId).execute()
    expect(envelopes).toHaveLength(1)
    expect((await sendEnvelope(a, conversationId, {...payload, ciphertext: fixtureCiphertext('different')})).statusCode).toBe(409)
    expect((await sendEnvelope(a, conversationId, {...payload, attachmentIds: []})).statusCode).toBe(409)

    // No plaintext downgrade into an encrypted conversation, file or text.
    const plainPdf = await upload(a, 'plain.pdf', 'application/pdf', PDF)
    const downgrade = await authed(a, 'POST', `/v1/conversations/${conversationId}/messages`, {kind: 'media', attachments: [{attachmentId: plainPdf}]})
    expect(downgrade.statusCode).toBe(409)
    expect(downgrade.json().error.code).toBe('CONVERSATION_ENCRYPTED')

    // Every rejection rolls the whole send back: no envelope, and the good
    // blob in the same request stays unclaimed.
    const goodBlob = await upload(a, 'second.bin', 'application/octet-stream', BLOB)
    const badKindId = randomUUID()
    expect((await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('bad-kind'), attachmentIds: [goodBlob, plainPdf], clientEnvelopeId: badKindId})).statusCode).toBe(400)
    const foreignBlob = await upload(outsider, 'foreign.bin', 'application/octet-stream', BLOB)
    const foreignId = randomUUID()
    expect((await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('foreign'), attachmentIds: [goodBlob, foreignBlob], clientEnvelopeId: foreignId})).statusCode).toBe(404)
    const reusedId = randomUUID()
    expect((await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('reused'), attachmentIds: [goodBlob, blobId], clientEnvelopeId: reusedId})).statusCode).toBe(409)
    expect((await authed(a, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'reaction', ciphertext: fixtureCiphertext('reaction'), attachmentIds: [goodBlob],
    })).statusCode).toBe(400)
    for (const envelopeId of [badKindId, foreignId, reusedId]) {
      expect(await db.selectFrom('e2ee_envelopes').select('envelope_id').where('envelope_id', '=', envelopeId).executeTakeFirst()).toBeUndefined()
    }
    const goodRow = await db.selectFrom('attachments').select(['attached_at', 'original_filename']).where('attachment_id', '=', goodBlob).executeTakeFirstOrThrow()
    expect(goodRow).toMatchObject({attached_at: null, original_filename: 'blob.bin'})
    expect((await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('media-2'), attachmentIds: [goodBlob]})).statusCode).toBe(201)
    expect((await authed(b, 'GET', `/v1/attachments/${goodBlob}/content`)).statusCode).toBe(200)
  })


  // Fire sends that provably overlap in flight. An external transaction
  // holds the blob row lock, so the first send blocks on the row (holding
  // the clientEnvelopeId advisory lock) and the second blocks behind it;
  // the holder is only released once Postgres shows both backends waiting
  // on a lock. Before the advisory lock both sends passed the idempotency
  // read and queued on the row, which is exactly the review B1 race.
  async function concurrentSends(blobId: string, fire: () => Promise<any>[]): Promise<any[]> {
    let release!: () => void
    let locked!: () => void
    const released = new Promise<void>(resolve => { release = resolve })
    const isLocked = new Promise<void>(resolve => { locked = resolve })
    const holder = db.transaction().execute(async trx => {
      await trx.selectFrom('attachments').select('attachment_id')
        .where('attachment_id', '=', blobId).forUpdate().executeTakeFirstOrThrow()
      locked()
      await released
    })
    await isLocked
    const pending = fire()
    try {
      const deadline = Date.now() + 10_000
      for (;;) {
        const waiting = await sql<{n: number}>`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()
            and (query ilike '%pg_advisory_xact_lock%'
              or (query ilike '%attachments%' and query ilike '%for update%'))`.execute(db)
        if ((waiting.rows[0]?.n ?? 0) >= 2) break
        if (Date.now() > deadline) throw new Error('concurrent sends never overlapped on a lock')
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    } finally {
      release()
      await holder
    }
    return Promise.all(pending)
  }

  it('returns the winner to a concurrent identical media retry, and 409 to a concurrent different payload', async () => {
    const [a, b] = [await user('cfa'), await user('cfb')]
    const conversationId = await e2eeConversation(a, b)

    const blobId = await upload(a, 'secret-photo.jpg', 'application/octet-stream', BLOB)
    // The client name is gone from the row before any claim.
    const unclaimed = await db.selectFrom('attachments').select('original_filename').where('attachment_id', '=', blobId).executeTakeFirstOrThrow()
    expect(unclaimed.original_filename).toBe('blob.bin')
    const clientEnvelopeId = randomUUID()
    const payload = {ciphertext: fixtureCiphertext('concurrent-media'), attachmentIds: [blobId], clientEnvelopeId}
    const [one, two] = await concurrentSends(blobId, () => [
      sendEnvelope(a, conversationId, payload),
      sendEnvelope(a, conversationId, payload),
    ])
    expect(one.statusCode, one.body).toBe(201)
    expect(two.statusCode, two.body).toBe(201)
    expect(one.json().data.envelopeId).toBe(clientEnvelopeId)
    expect(two.json().data.envelopeId).toBe(clientEnvelopeId)
    expect(two.json().data.createdAt).toBe(one.json().data.createdAt)
    expect(await db.selectFrom('e2ee_envelopes').select('envelope_id').where('envelope_id', '=', clientEnvelopeId).execute()).toHaveLength(1)
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(200)

    // Same id, same blob, different ciphertext, overlapping the same way:
    // exactly one wins and the other still gets the different-payload 409.
    const contestedBlob = await upload(a, 'blob.bin', 'application/octet-stream', BLOB)
    const contestedId = randomUUID()
    const contested = await concurrentSends(contestedBlob, () => [
      sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('contested-1'), attachmentIds: [contestedBlob], clientEnvelopeId: contestedId}),
      sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('contested-2'), attachmentIds: [contestedBlob], clientEnvelopeId: contestedId}),
    ])
    expect(contested.map(res => res.statusCode).sort()).toEqual([201, 409])
    expect(await db.selectFrom('e2ee_envelopes').select('envelope_id').where('envelope_id', '=', contestedId).execute()).toHaveLength(1)

    // Text-only retries ride the same lock.
    const textId = randomUUID()
    const textPayload = {ciphertext: fixtureCiphertext('concurrent-text'), clientEnvelopeId: textId}
    const texts = await Promise.all([sendEnvelope(a, conversationId, textPayload), sendEnvelope(a, conversationId, textPayload)])
    expect(texts.map(res => res.statusCode)).toEqual([201, 201])
    expect(texts[1].json().data.createdAt).toBe(texts[0].json().data.createdAt)
    expect(await db.selectFrom('e2ee_envelopes').select('envelope_id').where('envelope_id', '=', textId).execute()).toHaveLength(1)
  })

  it('denies encrypted blobs when pending, blocked, expired or deleted', async () => {
    const [a, b] = [await user('cda'), await user('cdb')]
    const conversationId = await e2eeConversation(a, b)
    const blobId = await upload(a, 'blob.bin', 'application/octet-stream', BLOB)
    const envelopeId = randomUUID()
    expect((await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('states'), attachmentIds: [blobId], clientEnvelopeId: envelopeId})).statusCode).toBe(201)
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(200)

    await db.updateTable('greenfield_conversation_members').set({state: 'pending'})
      .where('conversation_id', '=', conversationId).where('actor_id', '=', b.actorId).execute()
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(403)
    await db.updateTable('greenfield_conversation_members').set({state: 'active'})
      .where('conversation_id', '=', conversationId).where('actor_id', '=', b.actorId).execute()
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(200)

    await block(b, a)
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(403)
    await db.updateTable('blocks').set({deleted_at: new Date()})
      .where('blocker_actor_id', '=', b.actorId).where('blocked_actor_id', '=', a.actorId).execute()
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(200)

    await db.updateTable('e2ee_envelopes').set({expires_at: new Date(Date.now() - 1000)})
      .where('envelope_id', '=', envelopeId).execute()
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(403)
    // Expiry cuts the sender too, not only the recipient.
    expect((await authed(a, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(403)

    const deletedBlob = await upload(a, 'blob.bin', 'application/octet-stream', BLOB)
    const deletedEnvelope = randomUUID()
    expect((await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('to-delete'), attachmentIds: [deletedBlob], clientEnvelopeId: deletedEnvelope})).statusCode).toBe(201)
    expect((await authed(b, 'GET', `/v1/attachments/${deletedBlob}/content`)).statusCode).toBe(200)
    const deletion = await authed(a, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'delete', ciphertext: fixtureCiphertext('delete'), targetEnvelopeId: deletedEnvelope,
    })
    expect(deletion.statusCode, deletion.body).toBe(201)
    expect((await authed(b, 'GET', `/v1/attachments/${deletedBlob}/content`)).statusCode).toBe(403)
    expect((await authed(a, 'GET', `/v1/attachments/${deletedBlob}/content`)).statusCode).toBe(403)

    // A delayed text-only retry of a deleted id must not recreate it.
    const textId = randomUUID()
    const textPayload = {ciphertext: fixtureCiphertext('deleted-text'), clientEnvelopeId: textId}
    expect((await sendEnvelope(a, conversationId, textPayload)).statusCode).toBe(201)
    expect((await authed(a, 'POST', `/v1/conversations/${conversationId}/e2ee/envelopes`, {
      senderDeviceId: 'device-1', contentType: 'delete', ciphertext: fixtureCiphertext('delete-text'), targetEnvelopeId: textId,
    })).statusCode).toBe(201)
    expect((await sendEnvelope(a, conversationId, textPayload)).statusCode).toBe(409)
    expect(await db.selectFrom('e2ee_envelopes').select('envelope_id').where('envelope_id', '=', textId).executeTakeFirst()).toBeUndefined()
  })

  it('keeps an encrypted blob downloadable after the chat is switched to standard', async () => {
    const [a, b] = [await user('csa'), await user('csb')]
    const conversationId = await e2eeConversation(a, b)
    const blobId = await upload(a, 'blob.bin', 'application/octet-stream', BLOB)
    const sent = await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('media-before-switch'), attachmentIds: [blobId]})
    expect(sent.statusCode, sent.body).toBe(201)
    expect((await authed(b, 'GET', `/v1/attachments/${blobId}/content`)).statusCode).toBe(200)

    const disable = await authed(a, 'POST', `/v1/conversations/${conversationId}/e2ee/disable`, {})
    expect(disable.statusCode, disable.body).toBe(200)
    expect(disable.json().data).toEqual({conversationId, encryption: 'plaintext', changed: true})

    // History is not revoked by the mode: the recipient still downloads
    // the exact ciphertext blob, the envelope is still listed, new
    // envelopes are refused and standard chat works.
    const download = await authed(b, 'GET', `/v1/attachments/${blobId}/content`)
    expect(download.statusCode).toBe(200)
    expect(download.rawPayload).toEqual(BLOB)
    const envelopes = await authed(b, 'GET', `/v1/conversations/${conversationId}/e2ee/envelopes`)
    expect(envelopes.json().data.items.map((item: any) => item.ciphertext)).toEqual([fixtureCiphertext('media-before-switch')])
    expect((await sendEnvelope(a, conversationId, {ciphertext: fixtureCiphertext('too-late')})).statusCode).toBe(403)
    expect((await authed(b, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'standard again'})).statusCode).toBe(201)
  })
})
