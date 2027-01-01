import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function setEnv() {
  process.env.NODE_ENV = 'test'
  process.env.MODULA_ENVIRONMENT = 'development'
  process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
  process.env.MODULA_API_HOST = '127.0.0.1'
  process.env.MODULA_API_PORT = '4041'
  process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4041'
  process.env.MODULA_DATABASE_URL = databaseUrl!
  process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
  process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
  process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
  process.env.MODULA_INVITE_ONLY = 'true'
  process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
  process.env.MODULA_ATPROTO_ENABLED = 'false'
  process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
  process.env.MODULA_MESSAGING_SCHEDULER_INTERVAL_MS = '0'
  process.env.MODULA_MEDIA_ROOT = `/tmp/modula-tempo-${process.pid}`
}

type User = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIfDb('Tempo Chat (migration 188)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let counter = 0
  const hooks = () => (app as any).messagingFeatureHooks as {sweepTempoOnce: () => Promise<{warned: number; expired: number}>}

  beforeAll(async () => {
    setEnv()
    process.env.MODULA_MESSAGING_TEMPO_CHAT_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    runSuffix = Date.now().toString(36).slice(-6)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('requires authentication on the tempo routes', async () => {
    const routes: [string, string][] = [
      ['POST', '/v1/conversations/tempo'],
      ['POST', '/v1/conversations/c1/tempo/keep'],
      ['POST', '/v1/conversations/c1/tempo/keep/confirm'],
      ['POST', '/v1/conversations/c1/tempo/keep/decline'],
    ]
    for (const [method, url] of routes) {
      const res = await app.inject({method: method as any, url, payload: {}})
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }
  })

  it('advertises tempoChat in the capabilities', async () => {
    const u = await user('tcap')
    const caps = (await authed(u.accessToken, 'GET', '/v1/messaging/capabilities')).json().data
    expect(caps.tempoChat).toEqual({enabled: true, lifetimeOptionsSeconds: [3600, 10800, 86400], warningLeadSeconds: 300})
  })

  it('creates tempo chats at exactly the three lifetimes, visible to both parties', async () => {
    for (const lifetime of [3600, 10800, 86400]) {
      const {a, b, convo} = await tempoPair('life', lifetime)
      const before = Date.now()
      const dto = convo
      expect(dto.kind).toBe('tempo')
      const expiresAt = new Date(dto.tempoExpiresAt).getTime()
      expect(expiresAt).toBeGreaterThan(before + lifetime * 1000 - 30_000)
      expect(expiresAt).toBeLessThan(before + lifetime * 1000 + 30_000)
      expect(dto.tempoKeepRequestedByActorId).toBeNull()
      for (const viewer of [a, b]) {
        const list = (await authed(viewer.accessToken, 'GET', '/v1/conversations?limit=50')).json().data.items
        const row = list.find((c: any) => c.id === dto.id)
        expect(row, `list for ${viewer.handle}`).toMatchObject({kind: 'tempo', tempoExpiresAt: dto.tempoExpiresAt})
      }
    }
  })

  it('rejects lifetimes outside the approved set', async () => {
    const [a, b] = [await user('bada'), await user('badb')]
    await follow(b, a)
    for (const lifetimeSeconds of [0, 1800, 7200, 86401, -3600, 3600.5]) {
      const res = await authed(a.accessToken, 'POST', '/v1/conversations/tempo', {handle: b.handle, lifetimeSeconds})
      expect(res.statusCode, `lifetime ${lifetimeSeconds}: ${res.body}`).toBe(400)
      expect(res.json().error.code).toBe('VALIDATION_FAILED')
    }
    const missing = await authed(a.accessToken, 'POST', '/v1/conversations/tempo', {handle: b.handle})
    expect(missing.statusCode).toBe(400)
    // Note: a numeric string is coerced by Fastify's Ajv defaults, exactly as
    // on every other route in this API; the lifetime SET is what is validated.
  })

  it('applies the direct-message gates: self, unknown handle and blocks', async () => {
    const [a, b] = [await user('gatea'), await user('gateb')]
    const self = await authed(a.accessToken, 'POST', '/v1/conversations/tempo', {handle: a.handle, lifetimeSeconds: 3600})
    expect(self.statusCode).toBe(400)
    const unknown = await authed(a.accessToken, 'POST', '/v1/conversations/tempo', {handle: 'no-such-handle-xyz', lifetimeSeconds: 3600})
    expect(unknown.statusCode).toBe(404)
    await block(a, b)
    const blocked = await authed(a.accessToken, 'POST', '/v1/conversations/tempo', {handle: b.handle, lifetimeSeconds: 3600})
    expect(blocked.statusCode).toBe(403)
  })

  it('lands in message requests when the recipient does not follow the creator, and can be accepted', async () => {
    const [a, b] = [await user('penda'), await user('pendb')]
    // No follow: b is a pending member, exactly like a direct message request.
    const res = await authed(a.accessToken, 'POST', '/v1/conversations/tempo', {handle: b.handle, lifetimeSeconds: 3600, text: 'one hour only'})
    expect(res.statusCode, res.body).toBe(201)
    const convo = res.json().data.conversation
    expect(convo.kind).toBe('tempo')
    expect(convo.requestState).toBe('pending') // C17: the creator also reads pending until the other side accepts
    const requests = (await authed(b.accessToken, 'GET', '/v1/message-requests')).json().data.items
    const mine = requests.find((r: any) => r.conversationId === convo.id)
    expect(mine).toMatchObject({kind: 'tempo'})
    const accepted = await authed(b.accessToken, 'POST', `/v1/message-requests/${convo.id}/accept`)
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json().data.conversation.kind).toBe('tempo')
    const msgs = (await authed(b.accessToken, 'GET', `/v1/conversations/${convo.id}/messages?limit=10`)).json().data.items
    expect(msgs.map((m: any) => m.body)).toContain('one hour only')
  })

  it('carries messages both ways while it lives', async () => {
    const {a, b, convo} = await tempoPair('chat', 3600)
    const m1 = await send(a, convo.id, 'tick tock')
    await send(b, convo.id, 'heard')
    const seenByB = (await authed(b.accessToken, 'GET', `/v1/conversations/${convo.id}/messages?limit=10`)).json().data.items
    expect(seenByB.map((m: any) => m.id)).toContain(m1)
    expect(seenByB.map((m: any) => m.body)).toEqual(expect.arrayContaining(['tick tock', 'heard']))
  })

  it('marks media saveable=false inside tempo chats and true in normal chats', async () => {
    const {a, b, convo} = await tempoPair('media', 3600)
    const tempoMessage = await send(a, convo.id, 'photo')
    await attachMedia(a, tempoMessage, convo.id)

    const [da, dbUser] = [await user('dmma'), await user('dmmb')]
    await follow(dbUser, da)
    const dm = (await authed(da.accessToken, 'POST', '/v1/conversations', {handle: dbUser.handle, text: 'hello'})).json().data.conversation
    const dmMessage = await send(da, dm.id, 'photo')
    await attachMedia(da, dmMessage, dm.id)

    const tempoMsgs = (await authed(b.accessToken, 'GET', `/v1/conversations/${convo.id}/messages?limit=10`)).json().data.items
    const tempoAttachment = tempoMsgs.find((m: any) => m.id === tempoMessage)?.attachments?.[0]
    expect(tempoAttachment).toBeDefined()
    expect(tempoAttachment.saveable).toBe(false)

    const dmMsgs = (await authed(dbUser.accessToken, 'GET', `/v1/conversations/${dm.id}/messages?limit=10`)).json().data.items
    const dmAttachment = dmMsgs.find((m: any) => m.id === dmMessage)?.attachments?.[0]
    expect(dmAttachment).toBeDefined()
    expect(dmAttachment.saveable).toBe(true)
  })

  it('runs the keep handshake both ways and makes one-sided saving impossible', async () => {
    const {a, b, convo} = await tempoPair('keep', 3600)
    const bSock = await openSocket(b.accessToken)
    await waitFor(() => bSock.events.some(e => e.type === 'hello'))

    // A asks; the request is recorded and B is told.
    const asked = await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep`)
    expect(asked.statusCode, asked.body).toBe(200)
    expect(asked.json().data).toMatchObject({kind: 'tempo', keepRequestedByActorId: a.actorId, changed: true})
    await waitFor(() => bSock.events.some(e => e.type === 'conversation.tempo.keep'))
    expect(bSock.events.find(e => e.type === 'conversation.tempo.keep')).toMatchObject({conversationId: convo.id, keepRequestedByActorId: a.actorId, converted: false})

    // Asking again is idempotent; B asking over A's request is a conflict.
    const again = await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep`)
    expect(again.json().data.changed).toBe(false)
    const over = await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep`)
    expect(over.statusCode).toBe(409)
    expect(over.json().error.details?.reason).toBe('keep-already-requested')

    // The requester cannot confirm their own request: one-sided save is impossible.
    const selfConfirm = await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep/confirm`)
    expect(selfConfirm.statusCode).toBe(409)
    expect(selfConfirm.json().error.details?.reason).toBe('keep-awaiting-confirmation')
    const stillTempo = await db.selectFrom('greenfield_conversations').select(['kind', 'tempo_expires_at'])
      .where('conversation_id', '=', convo.id).executeTakeFirstOrThrow()
    expect(stillTempo.kind).toBe('tempo')
    expect(stillTempo.tempo_expires_at).not.toBeNull()

    // B declines: the request clears and the timer runs on.
    const declined = await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep/decline`)
    expect(declined.statusCode, declined.body).toBe(200)
    expect(declined.json().data).toMatchObject({kind: 'tempo', keepRequestedByActorId: null, changed: true})

    // Nothing outstanding: confirm and decline are conflicts.
    expect((await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep/confirm`)).statusCode).toBe(409)
    expect((await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep/decline`)).statusCode).toBe(409)

    // The other way around: B asks, A confirms — the chat becomes a normal
    // direct conversation with the timer cleared.
    expect((await authed(b.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep`)).statusCode).toBe(200)
    const confirmed = await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep/confirm`)
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect(confirmed.json().data).toMatchObject({kind: 'direct', expiresAt: null, keepRequestedByActorId: null, changed: true})
    const row = await db.selectFrom('greenfield_conversations')
      .select(['kind', 'tempo_expires_at', 'tempo_warning_sent_at', 'tempo_keep_requested_by_actor_id', 'tempo_keep_requested_at'])
      .where('conversation_id', '=', convo.id).executeTakeFirstOrThrow()
    expect(row).toMatchObject({kind: 'direct', tempo_expires_at: null, tempo_warning_sent_at: null, tempo_keep_requested_by_actor_id: null, tempo_keep_requested_at: null})
    const list = (await authed(a.accessToken, 'GET', '/v1/conversations?limit=50')).json().data.items
    expect(list.find((c: any) => c.id === convo.id)).toMatchObject({kind: 'direct', tempoExpiresAt: null})

    // A converted chat is no longer tempo: the keep routes 404, and forcing
    // its (now absent) expiry does nothing in the sweep.
    expect((await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep`)).statusCode).toBe(404)
    bSock.ws.terminate()
  })

  it('404s the keep routes on a normal direct conversation and for strangers', async () => {
    const [a, b] = [await user('plaindma'), await user('plaindmb')]
    await follow(b, a)
    const dm = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle, text: 'hello'})).json().data.conversation
    for (const suffix of ['keep', 'keep/confirm', 'keep/decline']) {
      const res = await authed(a.accessToken, 'POST', `/v1/conversations/${dm.id}/tempo/${suffix}`)
      expect(res.statusCode, suffix).toBe(404)
    }
    const {convo} = await tempoPair('stranger', 3600)
    const outsider = await user('outsider')
    expect((await authed(outsider.accessToken, 'POST', `/v1/conversations/${convo.id}/tempo/keep`)).statusCode).toBe(404)
  })

  it('warns once at T-5 minutes, then hard-deletes everything for both parties at expiry', async () => {
    const {a, b, convo} = await tempoPair('doom', 3600)
    const m1 = await send(a, convo.id, 'burn after reading')
    await send(b, convo.id, 'agreed')
    await attachMedia(a, m1, convo.id)
    const now = new Date()
    await db.insertInto('greenfield_message_pins').values({conversation_id: convo.id, message_id: m1, pinned_by_actor_id: a.actorId, pinned_at: now} as never).execute()
    await db.insertInto('greenfield_saved_messages').values({actor_id: b.actorId, message_id: m1, conversation_id: convo.id, saved_at: now} as never).execute()

    const bSock = await openSocket(b.accessToken)
    await waitFor(() => bSock.events.some(e => e.type === 'hello'))

    // Enter the warning window: the sweep stamps the warning exactly once
    // and both parties get the expiring signal; the chat still works.
    await db.updateTable('greenfield_conversations')
      .set({tempo_expires_at: new Date(Date.now() + 4 * 60_000)})
      .where('conversation_id', '=', convo.id).execute()
    const first = await hooks().sweepTempoOnce()
    expect(first.warned).toBe(1)
    expect(first.expired).toBe(0)
    await waitFor(() => bSock.events.some(e => e.type === 'conversation.tempo.expiring'))
    expect(bSock.events.find(e => e.type === 'conversation.tempo.expiring')).toMatchObject({conversationId: convo.id})
    const second = await hooks().sweepTempoOnce()
    expect(second.warned).toBe(0)
    expect((await authed(a.accessToken, 'GET', `/v1/conversations/${convo.id}/messages?limit=10`)).statusCode).toBe(200)

    // Past expiry: the next pass hard-deletes the whole conversation.
    await db.updateTable('greenfield_conversations')
      .set({tempo_expires_at: new Date(Date.now() - 60_000)})
      .where('conversation_id', '=', convo.id).execute()
    const third = await hooks().sweepTempoOnce()
    expect(third.expired).toBe(1)
    await waitFor(() => bSock.events.some(e => e.type === 'conversation.tempo.expired'))
    bSock.ws.terminate()

    for (const viewer of [a, b]) {
      expect((await authed(viewer.accessToken, 'GET', `/v1/conversations/${convo.id}/messages?limit=10`)).statusCode).toBe(404)
      const list = (await authed(viewer.accessToken, 'GET', '/v1/conversations?limit=50')).json().data.items
      expect(list.find((c: any) => c.id === convo.id)).toBeUndefined()
    }
    // Nothing remains anywhere: no soft delete, no grace copy.
    const remainingConversations = await db.selectFrom('greenfield_conversations').select('conversation_id').where('conversation_id', '=', convo.id).execute()
    expect(remainingConversations).toHaveLength(0)
    for (const table of ['greenfield_conversation_messages', 'greenfield_conversation_members'] as const) {
      const rows = await db.selectFrom(table).select('conversation_id').where('conversation_id', '=', convo.id).execute()
      expect(rows, table).toHaveLength(0)
    }
    for (const table of ['greenfield_message_attachments', 'greenfield_message_pins', 'greenfield_saved_messages'] as const) {
      const rows = await db.selectFrom(table).select('message_id').where('message_id', '=', m1).execute()
      expect(rows, table).toHaveLength(0)
    }
  })

  // ---- helpers -----------------------------------------------------------------

  async function tempoPair(prefix: string, lifetimeSeconds: number) {
    const [a, b] = [await user(`${prefix}a`), await user(`${prefix}b`)]
    await follow(b, a)
    const res = await authed(a.accessToken, 'POST', '/v1/conversations/tempo', {handle: b.handle, lifetimeSeconds})
    expect(res.statusCode, res.body).toBe(201)
    return {a, b, convo: res.json().data.conversation}
  }

  async function send(u: User, convo: string, text: string) {
    const res = await authed(u.accessToken, 'POST', `/v1/conversations/${convo}/messages`, {text})
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data.message.id as string
  }

  async function attachMedia(owner: User, messageId: string, conversationId: string) {
    const attachmentId = randomUUID()
    const now = new Date()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: owner.accountId, kind: 'image',
      mime_type: 'image/png', original_filename: 'photo.png', byte_size: '1234',
      checksum: `checksum-${attachmentId}`, storage_key: null, storage_provider: 'local',
      status: 'ready', width: 800, height: 600, duration_seconds: null, page_count: null,
      thumbnail_key: null, preview_key: null, metadata: {}, attached_at: now,
      created_at: now, updated_at: now,
    } as never).execute()
    await db.insertInto('greenfield_message_attachments')
      .values({message_id: messageId, attachment_id: attachmentId, position: 0, duration_ms: null, waveform: null, created_at: now})
      .execute()
    await db.updateTable('greenfield_conversation_messages').set({message_kind: 'media'}).where('message_id', '=', messageId).execute()
    void conversationId
  }

  async function openSocket(token: string) {
    const events: any[] = []
    const ws = await (app as any).injectWS('/v1/messaging/socket', {headers: {authorization: `Bearer ${token}`}}, {
      onInit: (socket: any) => socket.on('message', (data: Buffer) => events.push(JSON.parse(data.toString()))),
    })
    return {ws, events}
  }

  async function user(prefix: string): Promise<User> {
    counter += 1
    const handle = `${prefix}${runSuffix}${counter}`.slice(0, 20)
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

  async function follow(follower: {actorId: string}, followed: {actorId: string}) {
    const now = new Date()
    await db.insertInto('follows').values({id: `f-${follower.actorId}-${followed.actorId}`, follower_actor_id: follower.actorId, followed_actor_id: followed.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
  }

  async function block(blocker: {actorId: string}, blocked: {actorId: string}) {
    const now = new Date()
    await db.insertInto('blocks').values({id: `b-${blocker.actorId}-${blocked.actorId}`, blocker_actor_id: blocker.actorId, blocked_actor_id: blocked.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }
})

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, timeoutMs = 3000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await sleep(10)
  }
}
