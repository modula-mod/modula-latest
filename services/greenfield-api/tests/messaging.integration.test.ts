import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Messaging: conversations, requests and In-Mail', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4031'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4031'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-messaging-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
    runSuffix = Date.now().toString(36)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  let pool: Record<string, Awaited<ReturnType<typeof createVerifiedUser>>> | null = null
  async function users() {
    if (!pool) {
      pool = {
        alpha: await createVerifiedUser(`msga${runSuffix}`.slice(0, 20), 'Messaging Alpha'),
        beta: await createVerifiedUser(`msgb${runSuffix}`.slice(0, 20), 'Messaging Beta'),
        gamma: await createVerifiedUser(`msgc${runSuffix}`.slice(0, 20), 'Messaging Gamma'),
      }
    }
    return pool
  }

  it('requires authentication on every messaging route', async () => {
    for (const url of ['/v1/conversations', '/v1/conversations/unread', '/v1/message-requests', '/v1/in-mail']) {
      const res = await app.inject({method: 'GET', url})
      expect(res.statusCode).toBe(401)
    }
  })

  it('returns empty lists for a new account', async () => {
    const solo = (await users()).gamma
    const conversations = await authed(solo.accessToken, 'GET', '/v1/conversations?limit=30')
    expect(conversations.statusCode).toBe(200)
    expect(conversations.json().data).toEqual({items: [], nextCursor: null, hasMore: false})
    const requests = await authed(solo.accessToken, 'GET', '/v1/message-requests')
    expect(requests.json().data).toEqual({items: []})
    const inMail = await authed(solo.accessToken, 'GET', '/v1/in-mail?limit=30')
    expect(inMail.json().data.items).toEqual([])
    const unread = await authed(solo.accessToken, 'GET', '/v1/conversations/unread')
    expect(unread.json().data).toEqual({unreadCount: 0, markedUnreadCount: 0})
  })

  it('runs a request -> accept -> chat -> read flow', async () => {
    const {alpha, beta, gamma: outsider} = await users()

    const started = await authed(alpha.accessToken, 'POST', '/v1/conversations', {handle: beta.handle, text: 'Hi Beta!'})
    expect(started.statusCode).toBe(201)
    const conversationId = started.json().data.conversation.id
    expect(started.json().data.conversation.participants[0].handle).toBe(beta.handle)
    // C17: the sender is told this is a pending request, not yet a chat.
    expect(started.json().data.conversation.requestState).toBe('pending')

    expect((await authed(beta.accessToken, 'GET', '/v1/conversations')).json().data.items).toEqual([])
    const requests = (await authed(beta.accessToken, 'GET', '/v1/message-requests')).json().data.items
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({id: conversationId, conversationId, preview: 'Hi Beta!'})
    expect(requests[0].sender.handle).toBe(alpha.handle)

    expect((await authed(beta.accessToken, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'nope'})).statusCode).toBe(403)
    expect((await authed(outsider.accessToken, 'GET', `/v1/conversations/${conversationId}/messages`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'POST', `/v1/message-requests/${conversationId}/accept`, {})).statusCode).toBe(404)

    const accepted = await authed(beta.accessToken, 'POST', `/v1/message-requests/${conversationId}/accept`, {})
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json().data.conversation.id).toBe(conversationId)
    expect(accepted.json().data.conversation.requestState).toBe('active')

    const inbox = (await authed(beta.accessToken, 'GET', '/v1/conversations')).json().data
    expect(inbox.items).toHaveLength(1)
    expect(inbox.items[0]).toMatchObject({id: conversationId, kind: 'direct', requestState: 'active', unreadCount: 1})
    expect(inbox.items[0].lastMessage.body).toBe('Hi Beta!')
    expect((await authed(beta.accessToken, 'GET', '/v1/conversations/unread')).json().data.unreadCount).toBe(1)

    const reply = await authed(beta.accessToken, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'Hey Alpha'})
    expect(reply.statusCode).toBe(201)
    expect(reply.json().data.message).toMatchObject({body: 'Hey Alpha', isOwn: true, conversationId})

    expect((await authed(alpha.accessToken, 'POST', `/v1/conversations/${conversationId}/messages`, {text: '   '})).statusCode).toBe(400)
    expect((await authed(alpha.accessToken, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'x'.repeat(5001)})).statusCode).toBe(400)

    const thread = (await authed(alpha.accessToken, 'GET', `/v1/conversations/${conversationId}/messages?limit=40`)).json().data
    expect(thread.items.map((m: any) => m.body)).toEqual(['Hi Beta!', 'Hey Alpha'])
    expect(thread.items[0].isOwn).toBe(true)
    expect(thread.items[1].isOwn).toBe(false)

    const page1 = (await authed(alpha.accessToken, 'GET', `/v1/conversations/${conversationId}/messages?limit=1`)).json().data
    expect(page1.items.map((m: any) => m.body)).toEqual(['Hey Alpha'])
    expect(page1.hasMore).toBe(true)
    const page2 = (await authed(alpha.accessToken, 'GET', `/v1/conversations/${conversationId}/messages?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`)).json().data
    expect(page2.items.map((m: any) => m.body)).toEqual(['Hi Beta!'])

    expect((await authed(alpha.accessToken, 'POST', `/v1/conversations/${conversationId}/read`, {})).statusCode).toBe(200)
    const alphaInbox = (await authed(alpha.accessToken, 'GET', '/v1/conversations')).json().data
    expect(alphaInbox.items[0].unreadCount).toBe(0)

    const again = await authed(alpha.accessToken, 'POST', '/v1/conversations', {handle: `@${beta.handle}`})
    expect(again.statusCode).toBe(200)
    expect(again.json().data.created).toBe(false)
    expect(again.json().data.conversation.id).toBe(conversationId)
  })

  it('creates one direct conversation and one initial message under concurrent retries', async () => {
    const suffix = `${runSuffix}${Math.random().toString(36).slice(2, 7)}`
    const sender = await createVerifiedUser(`racea${suffix}`.slice(0, 20), 'Race Sender')
    const recipient = await createVerifiedUser(`raceb${suffix}`.slice(0, 20), 'Race Recipient')

    const responses = await Promise.all(
      Array.from({length: 12}, () => authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle, text: 'Initial message'})),
    )
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 201])
    expect(responses.filter(response => response.json().data.created)).toHaveLength(1)
    const ids = new Set(responses.map(response => response.json().data.conversation.id))
    expect(ids.size).toBe(1)
    const [conversationId] = ids

    const conversations = await db
      .selectFrom('greenfield_conversations')
      .select('conversation_id')
      .where('direct_key', '=', [sender.actorId, recipient.actorId].sort().join(':'))
      .execute()
    expect(conversations).toEqual([{conversation_id: conversationId}])
    expect(await db.selectFrom('greenfield_conversation_members').selectAll().where('conversation_id', '=', conversationId).execute()).toHaveLength(2)
    expect(await db.selectFrom('greenfield_conversation_messages').selectAll().where('conversation_id', '=', conversationId).execute()).toHaveLength(1)

    const retryWithText = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle, text: 'Initial message'})
    expect(retryWithText.statusCode).toBe(200)
    expect(retryWithText.json().data).toMatchObject({created: false, conversation: {id: conversationId}})
    expect(await db.selectFrom('greenfield_conversation_messages').selectAll().where('conversation_id', '=', conversationId).execute()).toHaveLength(1)
  })

  it('rejects blocked, inactive and malformed conversation targets without trusting client identity fields', async () => {
    const {alpha: sender, gamma: recipient} = await users()
    const suffix = `${runSuffix}${Math.random().toString(36).slice(2, 7)}`
    const now = new Date()
    await db.insertInto('blocks').values({
      id: `block-${suffix}`,
      blocker_actor_id: recipient.actorId,
      blocked_actor_id: sender.actorId,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      version: 1,
    }).execute()

    const blocked = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle})
    expect(blocked.statusCode).toBe(403)
    expect(blocked.json().error.code).toBe('FORBIDDEN')

    await db.updateTable('blocks').set({deleted_at: new Date(), updated_at: new Date()}).where('id', '=', `block-${suffix}`).execute()
    await db.updateTable('greenfield_accounts').set({status: 'suspended', updated_at: new Date()}).where('account_id', '=', recipient.accountId).execute()
    const inactive = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle})
    const unknown = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: `missing${suffix}`.slice(0, 20)})
    const forged = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle, actorId: recipient.actorId})
    await db.updateTable('greenfield_accounts').set({status: 'active', updated_at: new Date()}).where('account_id', '=', recipient.accountId).execute()

    expect(inactive.statusCode).toBe(404)
    expect(inactive.json().error).toMatchObject({code: 'NOT_FOUND', message: 'Recipient not found'})
    expect(unknown.json().error).toMatchObject({code: 'NOT_FOUND', message: 'Recipient not found'})
    expect(forged.statusCode).toBe(400)
    expect(forged.json().error).toMatchObject({code: 'VALIDATION_FAILED', message: 'Invalid conversation request'})
  })

  it('reacts, replies, edits, unsends, types, mutes and archives (v2)', async () => {
    const {alpha, beta, gamma: outsider} = await users()
    const conversationId = (await authed(alpha.accessToken, 'POST', '/v1/conversations', {handle: beta.handle})).json().data.conversation.id
    const first = (await authed(alpha.accessToken, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'v2 parent'})).json().data.message

    const reply = await authed(beta.accessToken, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'v2 child', replyToMessageId: first.id})
    expect(reply.statusCode).toBe(201)
    expect(reply.json().data.message.replyTo).toMatchObject({id: first.id, body: 'v2 parent', deleted: false})
    expect((await authed(beta.accessToken, 'POST', `/v1/conversations/${conversationId}/messages`, {text: 'x', replyToMessageId: 'missing'})).statusCode).toBe(400)

    const base = `/v1/conversations/${conversationId}/messages/${first.id}`
    const reacted = await authed(beta.accessToken, 'PUT', `${base}/reactions`, {emoji: '❤️'})
    expect(reacted.statusCode).toBe(200)
    expect(reacted.json().data.reactions).toEqual([{emoji: '❤️', count: 1, mine: true}])
    await authed(beta.accessToken, 'PUT', `${base}/reactions`, {emoji: '❤️'})
    const seen = (await authed(alpha.accessToken, 'GET', `/v1/conversations/${conversationId}/messages`)).json().data.items
    expect(seen.find((m: any) => m.id === first.id).reactions).toEqual([{emoji: '❤️', count: 1, mine: false}])
    expect((await authed(outsider.accessToken, 'PUT', `${base}/reactions`, {emoji: '👍'})).statusCode).toBe(404)
    const removed = await authed(beta.accessToken, 'DELETE', `${base}/reactions?emoji=${encodeURIComponent('❤️')}`)
    expect(removed.json().data.reactions).toEqual([])

    expect((await authed(beta.accessToken, 'PATCH', base, {text: 'hijack'})).statusCode).toBe(403)
    const edited = await authed(alpha.accessToken, 'PATCH', base, {text: 'v2 parent (edited)'})
    expect(edited.statusCode).toBe(200)
    expect(edited.json().data.message.body).toBe('v2 parent (edited)')
    expect(edited.json().data.message.editedAt).toBeTruthy()

    expect((await authed(beta.accessToken, 'DELETE', base)).statusCode).toBe(403)
    expect((await authed(alpha.accessToken, 'DELETE', base)).statusCode).toBe(200)
    const after = (await authed(beta.accessToken, 'GET', `/v1/conversations/${conversationId}/messages`)).json().data.items
    const gone = after.find((m: any) => m.id === first.id)
    expect(gone).toMatchObject({body: '', deleted: true})
    expect(after.find((m: any) => m.body === 'v2 child').replyTo).toMatchObject({deleted: true, body: ''})
    expect((await authed(alpha.accessToken, 'PATCH', base, {text: 'back'})).statusCode).toBe(404)

    expect((await authed(alpha.accessToken, 'POST', `/v1/conversations/${conversationId}/typing`, {})).statusCode).toBe(200)
    const typing = (await authed(beta.accessToken, 'GET', `/v1/conversations/${conversationId}/typing`)).json().data.typing
    expect(typing.map((p: any) => p.handle)).toEqual([alpha.handle])
    expect((await authed(alpha.accessToken, 'GET', `/v1/conversations/${conversationId}/typing`)).json().data.typing).toEqual([])

    const muted = await authed(beta.accessToken, 'POST', `/v1/conversations/${conversationId}/mute`, {muted: true})
    expect(muted.json().data.muted).toBe(true)
    const archived = await authed(beta.accessToken, 'POST', `/v1/conversations/${conversationId}/archive`, {archived: true})
    expect(archived.json().data.archived).toBe(true)
    const active = (await authed(beta.accessToken, 'GET', '/v1/conversations')).json().data.items
    expect(active.find((c: any) => c.id === conversationId)).toBeUndefined()
    const archivedList = (await authed(beta.accessToken, 'GET', '/v1/conversations?archived=true')).json().data.items
    expect(archivedList.find((c: any) => c.id === conversationId)).toMatchObject({muted: true, archived: true})
    await authed(beta.accessToken, 'POST', `/v1/conversations/${conversationId}/archive`, {archived: false})
    expect((await authed(beta.accessToken, 'GET', '/v1/conversations')).json().data.items.find((c: any) => c.id === conversationId)).toBeTruthy()
  })

  it('declines requests and hides them', async () => {
    const {gamma: alpha, beta} = await users()
    const started = await authed(alpha.accessToken, 'POST', '/v1/conversations', {handle: beta.handle, text: 'Hello'})
    const id = started.json().data.conversation.id
    expect((await authed(beta.accessToken, 'POST', `/v1/message-requests/${id}/decline`, {})).statusCode).toBe(200)
    expect((await authed(beta.accessToken, 'GET', '/v1/message-requests')).json().data.items).toEqual([])
    // C17: the viewer's own already-answered request is a 409; only a
    // stranger or former member still gets a 404.
    expect((await authed(beta.accessToken, 'POST', `/v1/message-requests/${id}/accept`, {})).statusCode).toBe(409)
    expect((await authed(alpha.accessToken, 'POST', '/v1/conversations', {handle: alpha.handle})).statusCode).toBe(400)
    expect((await authed(alpha.accessToken, 'POST', '/v1/conversations', {handle: 'no-such-handle-xyz'})).statusCode).toBe(404)
  })

  it('reports requestState on start and list: pending stranger, active follower, active group (C17)', async () => {
    const suffix = `${runSuffix}${Math.random().toString(36).slice(2, 7)}`
    const sender = await createVerifiedUser(`rsena${suffix}`.slice(0, 20), 'State Sender')
    const stranger = await createVerifiedUser(`rsenb${suffix}`.slice(0, 20), 'State Stranger')
    const friend = await createVerifiedUser(`rsenc${suffix}`.slice(0, 20), 'State Friend')
    const now = new Date()
    // The friend follows the sender, so their side starts active.
    await db.insertInto('follows').values({id: `f-${suffix}`, follower_actor_id: friend.actorId, followed_actor_id: sender.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()

    const pending = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: stranger.handle, text: 'Hello stranger'})
    expect(pending.statusCode).toBe(201)
    expect(pending.json().data.conversation).toMatchObject({kind: 'direct', requestState: 'pending'})
    const pendingId = pending.json().data.conversation.id

    const open = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: friend.handle, text: 'Hello friend'})
    expect(open.statusCode).toBe(201)
    expect(open.json().data.conversation).toMatchObject({kind: 'direct', requestState: 'active'})

    // A group reflects only the viewer: the stranger invitee is still
    // pending, the creator's group is active.
    const group = await authed(sender.accessToken, 'POST', '/v1/groups', {title: 'State group', handles: [stranger.handle]})
    expect(group.statusCode, group.body).toBe(201)
    expect(group.json().data.conversation).toMatchObject({kind: 'group', requestState: 'active'})

    const list = (await authed(sender.accessToken, 'GET', '/v1/conversations?limit=30')).json().data.items
    expect(list.find((c: any) => c.id === pendingId).requestState).toBe('pending')
    expect(list.find((c: any) => c.id === open.json().data.conversation.id).requestState).toBe('active')
    expect(list.find((c: any) => c.id === group.json().data.conversation.id).requestState).toBe('active')

    // A stranger to the conversation still gets a 404, never a 409.
    expect((await authed(friend.accessToken, 'POST', `/v1/message-requests/${pendingId}/accept`, {})).statusCode).toBe(404)

    const accepted = await authed(stranger.accessToken, 'POST', `/v1/message-requests/${pendingId}/accept`, {})
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json().data.conversation.requestState).toBe('active')
    const after = (await authed(sender.accessToken, 'GET', '/v1/conversations?limit=30')).json().data.items
    expect(after.find((c: any) => c.id === pendingId).requestState).toBe('active')

    // Already answered: neither answer can be replayed or flipped.
    for (const action of ['accept', 'decline']) {
      const again = await authed(stranger.accessToken, 'POST', `/v1/message-requests/${pendingId}/${action}`, {})
      expect(again.statusCode).toBe(409)
      expect(again.json().error.code).toBe('CONFLICT')
    }
    const member = await db.selectFrom('greenfield_conversation_members').select('state')
      .where('conversation_id', '=', pendingId).where('actor_id', '=', stranger.actorId).executeTakeFirstOrThrow()
    expect(member.state).toBe('active')
  })

  it('a declined request still reads pending to the sender, and a block does not change the field (C17)', async () => {
    const suffix = `${runSuffix}${Math.random().toString(36).slice(2, 7)}`
    const sender = await createVerifiedUser(`rdeca${suffix}`.slice(0, 20), 'Decline Sender')
    const recipient = await createVerifiedUser(`rdecb${suffix}`.slice(0, 20), 'Decline Recipient')

    const started = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle, text: 'Please? '})
    expect(started.statusCode).toBe(201)
    const id = started.json().data.conversation.id
    expect(started.json().data.conversation.requestState).toBe('pending')

    expect((await authed(recipient.accessToken, 'POST', `/v1/message-requests/${id}/decline`, {})).statusCode).toBe(200)

    // The sender sees exactly what they saw before the decline: pending
    // in the list, and pending again when re-opening the conversation.
    const list = (await authed(sender.accessToken, 'GET', '/v1/conversations?limit=30')).json().data.items
    expect(list.find((c: any) => c.id === id)).toMatchObject({kind: 'direct', requestState: 'pending'})
    const reopened = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle})
    expect(reopened.statusCode).toBe(200)
    expect(reopened.json().data).toMatchObject({created: false, conversation: {id, requestState: 'pending'}})

    // The recipient cannot flip their own answer afterwards.
    for (const action of ['accept', 'decline']) {
      const again = await authed(recipient.accessToken, 'POST', `/v1/message-requests/${id}/${action}`, {})
      expect(again.statusCode).toBe(409)
      expect(again.json().error.code).toBe('CONFLICT')
    }

    // Blocks are never consulted for requestState, so blocking the
    // sender after declining leaves the field saying pending.
    const now = new Date()
    await db.insertInto('blocks').values({
      id: `block-${suffix}`, blocker_actor_id: recipient.actorId, blocked_actor_id: sender.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    const blockedList = (await authed(sender.accessToken, 'GET', '/v1/conversations?limit=30')).json().data.items
    expect(blockedList.find((c: any) => c.id === id)).toMatchObject({kind: 'direct', requestState: 'pending'})
  })

  it('concurrent accept and decline answer a request exactly once (C17)', async () => {
    const suffix = `${runSuffix}${Math.random().toString(36).slice(2, 7)}`
    const sender = await createVerifiedUser(`rraca${suffix}`.slice(0, 20), 'Race State Sender')
    // Several independent requests, each raced once: the old
    // check-then-unconditional-update shape let both answers succeed
    // whenever both reads landed before either write.
    for (let round = 0; round < 4; round += 1) {
      const recipient = await createVerifiedUser(`rrac${round}${suffix}`.slice(0, 20), `Race Recipient ${round}`)
      const started = await authed(sender.accessToken, 'POST', '/v1/conversations', {handle: recipient.handle, text: `Round ${round}`})
      expect(started.statusCode).toBe(201)
      const id = started.json().data.conversation.id

      const [accept, decline] = await Promise.all([
        authed(recipient.accessToken, 'POST', `/v1/message-requests/${id}/accept`, {}),
        authed(recipient.accessToken, 'POST', `/v1/message-requests/${id}/decline`, {}),
      ])
      expect([accept.statusCode, decline.statusCode].sort()).toEqual([200, 409])
      const loser = accept.statusCode === 409 ? accept : decline
      expect(loser.json().error.code).toBe('CONFLICT')

      // The stored state is the winner's, and the sender reads active
      // only when the accept won — a winning decline still reads pending.
      const member = await db.selectFrom('greenfield_conversation_members').select('state')
        .where('conversation_id', '=', id).where('actor_id', '=', recipient.actorId).executeTakeFirstOrThrow()
      expect(member.state).toBe(accept.statusCode === 200 ? 'active' : 'declined')
      const list = (await authed(sender.accessToken, 'GET', '/v1/conversations?limit=30')).json().data.items
      expect(list.find((c: any) => c.id === id).requestState).toBe(member.state === 'active' ? 'active' : 'pending')
    }
  })

  it('sends, lists, reads and replies to In-Mail', async () => {
    const {alpha, beta, gamma: outsider} = await users()
    expect((await authed(alpha.accessToken, 'POST', '/v1/in-mail', {to: beta.handle, subject: '', body: 'x'})).statusCode).toBe(400)
    const sent = await authed(alpha.accessToken, 'POST', '/v1/in-mail', {to: beta.handle, subject: 'Partnership idea', body: 'Shall we collaborate?'})
    expect(sent.statusCode).toBe(201)
    const thread = sent.json().data.thread
    expect(thread).toMatchObject({subject: 'Partnership idea', unread: false})

    const inbox = (await authed(beta.accessToken, 'GET', '/v1/in-mail?limit=30')).json().data
    expect(inbox.items).toHaveLength(1)
    expect(inbox.items[0]).toMatchObject({id: thread.id, subject: 'Partnership idea', unread: true, preview: 'Shall we collaborate?'})
    expect(inbox.items[0].participants[0].handle).toBe(alpha.handle)

    expect((await authed(outsider.accessToken, 'GET', `/v1/in-mail/${thread.id}`)).statusCode).toBe(404)
    const detail = (await authed(beta.accessToken, 'GET', `/v1/in-mail/${thread.id}`)).json().data
    expect(detail.thread.id).toBe(thread.id)
    expect(detail.messages).toHaveLength(1)
    expect(detail.messages[0]).toMatchObject({body: 'Shall we collaborate?', subject: 'Partnership idea', isOwn: false})
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail')).json().data.items[0].unread).toBe(false)

    const reply = await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/replies`, {body: 'Yes, let us.'})
    expect(reply.statusCode).toBe(201)
    expect(reply.json().data.message).toMatchObject({body: 'Yes, let us.', subject: 'Re: Partnership idea', isOwn: true})
    expect((await authed(alpha.accessToken, 'GET', '/v1/in-mail')).json().data.items[0].unread).toBe(true)
    const chats = (await authed(alpha.accessToken, 'GET', '/v1/conversations')).json().data.items
    expect(chats.every((c: any) => c.id !== thread.id)).toBe(true)
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    // Registration is auth-rate-limited per address; this suite now
    // creates more accounts than one window allows (same clear other
    // suites do in their user helper).
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const verified = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken},
    })
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({
      method: 'GET',
      url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`},
    })
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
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
