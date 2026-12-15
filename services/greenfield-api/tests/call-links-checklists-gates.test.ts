// Review 6342946587: checklist writes use the normal send gates, group
// blocked-sender hiding covers GET/realtime, call-link expiry is use-based
// and the room cap respects the configured group cap.
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {ChecklistsService} from '../src/domains/messaging/checklists.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
type U = {accountId: string; actorId: string; handle: string; email: string; accessToken: string}

describeIf('checklist send gates and call-link use/cap (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = Date.now().toString(36).slice(-6)
  const password = 'secure-pass-word-1'
  let a: U, b: U, c: U, d: U, e: U

  async function user(name: string): Promise<U> {
    const handle = `g${name}${suffix}`.slice(0, 20)
    const email = `${handle}@example.com`
    const reg = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: name, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(reg.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: reg.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, email, accessToken}
  }
  const authed = (u: U, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${u.accessToken}`, ...headers}, ...(payload === undefined ? {} : {payload})})
  async function conversation(kind: string, members: U[]): Promise<string> {
    const id = randomUUID()
    await sql`INSERT INTO greenfield_conversations (conversation_id, kind, title, created_by_actor_id)
      VALUES (${id}, ${kind}, ${kind === 'group' ? 'G' : null}, ${members[0]!.actorId})`.execute(db)
    for (const m of members) await sql`INSERT INTO greenfield_conversation_members (conversation_id, actor_id, state)
      VALUES (${id}, ${m.actorId}, 'active')`.execute(db)
    return id
  }
  const block = (x: U, y: U) => sql`INSERT INTO blocks (id, blocker_actor_id, blocked_actor_id)
    VALUES (${randomUUID()}, ${x.actorId}, ${y.actorId})`.execute(db)
  const create = (u: U, id: string) => authed(u, 'POST', `/v1/conversations/${id}/checklists`, {title: 'T', items: ['one']})

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4049'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4049'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_CALLS_ENABLED = 'true'
    process.env.MODULA_CALLS_TURN_URLS = 'turn:turn.example.test:3478?transport=udp'
    process.env.MODULA_CALLS_TURN_SECRET = 'test-turn-secret-at-least-32-chars-long'
    process.env.MODULA_CALLS_TICKET_PEPPER = 'test-ticket-pepper-at-least-32-chars'
    process.env.MODULA_CALLS_GROUP_MAX_PARTICIPANTS = '3'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app; db = created.db
    await app.ready()
    a = await user('a'); b = await user('b'); c = await user('c'); d = await user('d'); e = await user('e')
  }, 120_000)
  afterAll(async () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('MODULA_CALLS_')) delete process.env[k]
    await app?.close(); await db?.destroy()
  })

  it('direct and In-Mail blocks, Newsroom and external sidecar refuse checklist writes', async () => {
    const direct = await conversation('direct', [a, b])
    const made = await create(a, direct)
    expect(made.statusCode).toBe(201)
    const list = made.json().data
    await block(a, b)
    expect((await create(b, direct)).statusCode).toBe(403)
    expect((await authed(b, 'POST', `/v1/conversations/${direct}/messages/${list.messageId}/checklist/items/${list.items[0].id}/replies`, {body: 'hi'})).statusCode).toBe(403)

    const inmail = await conversation('inmail', [c, d])
    await block(c, d)
    expect((await create(d, inmail)).statusCode).toBe(403)

    const news = await conversation('inmail', [a, c])
    const edition = randomUUID()
    await sql`INSERT INTO greenfield_newsroom_editions (edition_id, kind, status, author_account_id, headline, subject, blocks, audience)
      VALUES (${edition}, 'announcement', 'sent', ${c.accountId}, 'H', 'S', '[]'::jsonb, 'everyone')`.execute(db)
    await sql`INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id, inmail_conversation_id, status)
      VALUES (${edition}, ${a.accountId}, ${news}, 'sent')`.execute(db)
    const refused = await create(a, news)
    expect(refused.statusCode).toBe(403)
    expect(refused.body).toContain('Newsroom')

    const external = await conversation('inmail', [a])
    const identity = randomUUID()
    await sql`INSERT INTO greenfield_mail_identities (mail_identity_id, account_id, local_part, domain, address, state)
      VALUES (${identity}, ${a.accountId}, ${'g' + suffix}, 'modula.digital', ${'g' + suffix + '@modula.digital'}, 'active')`.execute(db)
    const messageId = randomUUID()
    await sql`INSERT INTO greenfield_conversation_messages (message_id, conversation_id, sender_actor_id, sender_mail_address, body)
      VALUES (${messageId}, ${external}, NULL, 'outside@example.com', 'hello')`.execute(db)
    await sql`INSERT INTO greenfield_mail_messages (message_id, mail_identity_id, direction, from_address)
      VALUES (${messageId}, ${identity}, 'inbound', 'outside@example.com')`.execute(db)
    const ext = await create(a, external)
    expect(ext.statusCode).toBe(403)
    expect(ext.body).toContain('external email')
    const {rows} = await sql<any>`SELECT count(*)::int AS n FROM greenfield_conversation_messages
      WHERE conversation_id = ${external} AND message_kind = 'checklist'`.execute(db)
    expect(rows[0].n).toBe(0)
  })

  it('group blocked-sender checklist is hidden from GET and realtime', async () => {
    const group = await conversation('group', [a, b, c])
    const made = await create(b, group) // group sending itself stays allowed
    expect(made.statusCode).toBe(201)
    const id = made.json().data.messageId
    expect((await authed(a, 'GET', `/v1/conversations/${group}/messages/${id}/checklist`)).statusCode).toBe(404)
    expect((await authed(c, 'GET', `/v1/conversations/${group}/messages/${id}/checklist`)).statusCode).toBe(200)
    const recipients = await new ChecklistsService(db).realtimeRecipients(group, c.actorId, id)
    expect(recipients).not.toContain(a.actorId)
    expect(recipients).toContain(c.actorId)
  })

  it('room cap follows configured group cap (3) and call start touches last_used_at', async () => {
    const link = await authed(a, 'POST', '/v1/calls/links', {name: 'Room', approvalRequired: false})
    expect(link.statusCode).toBe(201)
    const {token, conversationId, id} = link.json().data
    expect((await authed(c, 'POST', '/v1/calls/links/join', {token})).statusCode).toBe(200)
    expect((await authed(d, 'POST', '/v1/calls/links/join', {token})).statusCode).toBe(200)
    expect((await authed(e, 'POST', '/v1/calls/links/join', {token})).statusCode).toBe(409)
    await sql`UPDATE greenfield_call_links SET last_used_at = NOW() - INTERVAL '89 days' WHERE link_id = ${id}`.execute(db)
    const started = await authed(a, 'POST', `/v1/conversations/${conversationId}/calls`, {mediaKind: 'audio'},
      {'idempotency-key': `gates-${suffix}-call-start-1`})
    expect(started.statusCode).toBe(201)
    const {rows} = await sql<any>`SELECT last_used_at FROM greenfield_call_links WHERE link_id = ${id}`.execute(db)
    expect(new Date(rows[0].last_used_at).getTime()).toBeGreaterThan(Date.now() - 60_000)
  })
})
