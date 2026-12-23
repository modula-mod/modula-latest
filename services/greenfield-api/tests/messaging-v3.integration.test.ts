import {createHash} from 'node:crypto'
import net from 'node:net'
import type {AddressInfo} from 'node:net'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Minimal ISO-BMFF header with an M4A brand: enough for the attachment
// signature check, not a playable file.
const M4A = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypM4A ', 'latin1'), Buffer.from([0, 0, 0, 0]),
  Buffer.from('M4A isom', 'latin1'), Buffer.alloc(64, 1),
])

describeIfDb('Messaging v3: groups, mentions, voice notes, privacy, receipts, search, presence, realtime', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let counter = 0

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4032'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4032'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    delete process.env.MODULA_MESSAGING_MEDIA_ENABLED
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-messaging-v3-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
    runSuffix = Date.now().toString(36).slice(-6)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('requires authentication on every v3 route', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/v1/messaging/capabilities'], ['GET', '/v1/messaging/privacy'], ['PATCH', '/v1/messaging/privacy'],
      ['POST', '/v1/groups'], ['GET', '/v1/groups/g1'], ['PATCH', '/v1/groups/g1'], ['POST', '/v1/groups/g1/members'],
      ['DELETE', '/v1/groups/g1/members/a1'], ['POST', '/v1/groups/g1/members/a1/role'], ['POST', '/v1/groups/g1/leave'],
      ['GET', '/v1/conversations/c1/messages/m1/reactions'], ['GET', '/v1/conversations/c1/messages/m1/receipts'],
      ['GET', '/v1/messages/search?q=hello'], ['POST', '/v1/presence/heartbeat'], ['GET', '/v1/presence?actorIds=a1'],
    ]
    for (const [method, url] of routes) {
      const res = await app.inject({method: method as any, url, payload: method === 'GET' || method === 'DELETE' ? undefined : {}})
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }
  })

  it('declares capabilities with photo and video off by default', async () => {
    const u = await user('cap')
    const caps = (await authed(u.accessToken, 'GET', '/v1/messaging/capabilities')).json().data
    expect(caps).toMatchObject({version: 3, groups: true, voiceNotes: true, photoVideo: false, historySearch: true, presence: true})
    expect(caps.realtime.socketPath).toBe('/v1/messaging/socket')
  })

  it('rejects unauthenticated socket upgrades before the handshake and delivers member events', async () => {
    const [a, b, outsider] = [await user('wsa'), await user('wsb'), await user('wsc')]
    await follow(b, a)
    const convo = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})).json().data.conversation
    await app.listen({host: '127.0.0.1', port: 0})
    const {port} = app.server.address() as AddressInfo
    const upgrade = (token?: string) => new Promise<number>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write([
        'GET /v1/messaging/socket HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Connection: Upgrade', 'Upgrade: websocket',
        'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', ...(token ? [`Authorization: Bearer ${token}`] : []), '', '',
      ].join('\r\n')))
      let data = ''
      socket.on('data', chunk => {
        data += chunk.toString('latin1')
        const match = /^HTTP\/1\.1 (\d{3})/.exec(data)
        if (match) { socket.destroy(); resolve(Number(match[1])) }
      })
      socket.on('error', reject)
      socket.on('close', () => reject(new Error(`closed without status: ${JSON.stringify(data)}`)))
    })
    expect(await upgrade()).toBe(401)
    expect(await upgrade('not-a-real-token')).toBe(401)
    expect(await upgrade(b.accessToken)).toBe(101)

    const open = async (token: string) => {
      const events: any[] = []
      const ws = await (app as any).injectWS('/v1/messaging/socket', {headers: {authorization: `Bearer ${token}`}}, {
        onInit: (socket: any) => socket.on('message', (data: Buffer) => events.push(JSON.parse(data.toString()))),
      })
      return {ws, events}
    }
    const bSock = await open(b.accessToken)
    const outsiderSock = await open(outsider.accessToken)
    await waitFor(() => bSock.events.some(e => e.type === 'hello'))
    const sent = await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {text: 'realtime hello'})
    expect(sent.statusCode).toBe(201)
    await waitFor(() => bSock.events.some(e => e.type === 'message.created'))
    const created = bSock.events.find(e => e.type === 'message.created')
    expect(created).toMatchObject({conversationId: convo.id, messageId: sent.json().data.message.id, senderId: a.actorId})
    expect(created.body).toBeUndefined()
    await sleep(50)
    expect(outsiderSock.events.some(e => e.type === 'message.created')).toBe(false)
    bSock.ws.send(JSON.stringify({type: 'typing', conversationId: 'not-mine'}))
    await waitFor(() => bSock.events.some(e => e.type === 'error' && e.reason === 'not-found'))
    bSock.ws.terminate()
    outsiderSock.ws.terminate()
  })

  it('creates groups with invites, enforces roles and membership, and respects blocks', async () => {
    const [owner, friend, stranger, outsider, blocker] = [await user('gown'), await user('gfri'), await user('gstr'), await user('gout'), await user('gblk')]
    await follow(friend, owner)
    await block(blocker, owner)
    expect((await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Nope', handles: [blocker.handle]})).statusCode).toBe(403)
    expect((await authed(owner.accessToken, 'POST', '/v1/groups', {title: '', handles: [friend.handle]})).statusCode).toBe(400)

    const createdRes = await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Weekend', handles: [friend.handle, stranger.handle]})
    expect(createdRes.statusCode, createdRes.body).toBe(201)
    const group = createdRes.json().data.conversation
    expect(group).toMatchObject({kind: 'group', group: {title: 'Weekend', memberCount: 2, myRole: 'owner'}})

    expect((await authed(outsider.accessToken, 'GET', `/v1/groups/${group.id}`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'GET', `/v1/conversations/${group.id}/messages`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: 'hi'})).statusCode).toBe(404)

    const strangerRequests = (await authed(stranger.accessToken, 'GET', '/v1/message-requests')).json().data.items
    expect(strangerRequests.find((r: any) => r.id === group.id)).toMatchObject({kind: 'group', group: {title: 'Weekend'}})
    expect(strangerRequests.find((r: any) => r.id === group.id).sender.handle).toBe(owner.handle)
    expect((await authed(stranger.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: 'early'})).statusCode).toBe(403)
    expect((await authed(stranger.accessToken, 'POST', `/v1/message-requests/${group.id}/accept`, {})).statusCode).toBe(200)

    const friendInbox = (await authed(friend.accessToken, 'GET', '/v1/conversations')).json().data.items
    expect(friendInbox.find((c: any) => c.id === group.id)).toMatchObject({kind: 'group', group: {memberCount: 3, myRole: 'member'}})

    expect((await authed(friend.accessToken, 'PATCH', `/v1/groups/${group.id}`, {title: 'Mine'})).statusCode).toBe(403)
    expect((await authed(friend.accessToken, 'POST', `/v1/groups/${group.id}/members`, {handles: [outsider.handle]})).statusCode).toBe(403)
    expect((await authed(owner.accessToken, 'POST', `/v1/groups/${group.id}/members/${friend.actorId}/role`, {role: 'admin'})).statusCode).toBe(200)
    const renamed = await authed(friend.accessToken, 'PATCH', `/v1/groups/${group.id}`, {title: 'Weekend trip', description: 'Saturday'})
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().data.group).toMatchObject({title: 'Weekend trip', description: 'Saturday', myRole: 'admin'})
    expect((await authed(friend.accessToken, 'POST', `/v1/groups/${group.id}/members`, {handles: [blocker.handle]})).statusCode).toBe(200)
    expect((await authed(friend.accessToken, 'DELETE', `/v1/groups/${group.id}/members/${owner.actorId}`)).statusCode).toBe(403)

    // Mentions resolve to active members only and are returned on the message.
    const mention = await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: `hey @${stranger.handle} and @${outsider.handle}`})
    expect(mention.statusCode, mention.body).toBe(201)
    expect(mention.json().data.message.mentions).toEqual([{actorId: stranger.actorId, handle: stranger.handle}])

    // Blocks inside a group: the blocked pair never sees each other's messages.
    await authed(stranger.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: 'from stranger'})
    await block(friend, stranger)
    const friendView = (await authed(friend.accessToken, 'GET', `/v1/conversations/${group.id}/messages`)).json().data.items.map((m: any) => m.body)
    expect(friendView).toContain(`hey @${stranger.handle} and @${outsider.handle}`)
    expect(friendView).not.toContain('from stranger')
    const strangerSearch = (await authed(friend.accessToken, 'GET', `/v1/messages/search?q=${encodeURIComponent('from stranger')}`)).json().data.items
    expect(strangerSearch).toEqual([])

    // Removal and leaving.
    expect((await authed(friend.accessToken, 'DELETE', `/v1/groups/${group.id}/members/${stranger.actorId}`)).statusCode).toBe(200)
    expect((await authed(stranger.accessToken, 'GET', `/v1/conversations/${group.id}/messages`)).statusCode).toBe(404)
    expect((await authed(owner.accessToken, 'POST', `/v1/groups/${group.id}/leave`, {})).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'GET', `/v1/groups/${group.id}`)).statusCode).toBe(404)
    expect((await authed(friend.accessToken, 'GET', `/v1/groups/${group.id}`)).json().data.group.myRole).toBe('owner')
  })

  // 2026-12-17 group-creation failure: Discover suggested people groups
  // could not resolve (account-less / non-active / deleted-actor /
  // mixed-case stored handles), and bulk resolution 404ed unnamed on the
  // first bad handle. Handle names below are deliberately neutral so the
  // no-reason-leakage assertions test the server's wording, not the names.
  it('suggests only reachable people and names every unavailable group handle once', async () => {
    const [owner, good, outsider, blocker] = [await user('gdown'), await user('gdgood'), await user('gdout'), await user('gdblk')]
    const accountLess = await seedProfile(`gdone${runSuffix}`, {accountStatus: null})
    const nonActive = await seedProfile(`gdtwo${runSuffix}`, {accountStatus: 'suspended'})
    const deletedActor = await seedProfile(`gdthree${runSuffix}`, {actorDeleted: true})
    const mixed = await seedProfile(`GdMixed${runSuffix}`, {})
    const mixedCanonical = mixed.handle.toLowerCase()

    // Suggested people satisfy the same eligibility as group resolution.
    const discover = await authed(owner.accessToken, 'GET', '/v1/discover')
    expect(discover.statusCode, discover.body).toBe(200)
    const suggested = discover.json().data.suggestedProfiles.map((profile: any) => profile.handle)
    expect(suggested).toContain(good.handle)
    expect(suggested).toContain(mixed.handle)
    expect(suggested).not.toContain(accountLess.handle)
    expect(suggested).not.toContain(nonActive.handle)
    expect(suggested).not.toContain(deletedActor.handle)

    // Two unavailable picks (one submitted twice, one as @UPPERCASE) plus a
    // good one: one failure naming both unavailable handles exactly once,
    // with no reason, and nothing created.
    const refused = await authed(owner.accessToken, 'POST', '/v1/groups', {
      title: 'Refused group',
      handles: [good.handle, accountLess.handle, `@${nonActive.handle.toUpperCase()}`, accountLess.handle],
    })
    expect(refused.statusCode, refused.body).toBe(404)
    expect(refused.json().error.code).toBe('NOT_FOUND')
    expect(refused.json().error.details).toEqual({unavailableHandles: [accountLess.handle, nonActive.handle]})
    expect(refused.json().error.message).toBe(`These accounts are unavailable: @${accountLess.handle}, @${nonActive.handle}`)
    expect(refused.body).not.toMatch(/suspend|deleted|block|inactive|not found|does not exist|no account/i)
    expect(await db.selectFrom('greenfield_conversations').select('conversation_id')
      .where('created_by_actor_id', '=', owner.actorId).where('kind', '=', 'group').execute()).toEqual([])

    // A handle that does not exist at all is indistinguishable from the rest.
    const missing = `gdfour${runSuffix}`
    const refusedMissing = await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Refused again', handles: [missing, deletedActor.handle]})
    expect(refusedMissing.statusCode).toBe(404)
    expect(refusedMissing.json().error.message).toBe(`These accounts are unavailable: @${missing}, @${deletedActor.handle}`)
    expect(refusedMissing.json().error.details).toEqual({unavailableHandles: [missing, deletedActor.handle]})

    // Single-handle resolution stays generic and unnamed.
    const dm = await authed(owner.accessToken, 'POST', '/v1/conversations', {handle: accountLess.handle})
    expect(dm.statusCode).toBe(404)
    expect(dm.json().error).toMatchObject({code: 'NOT_FOUND', message: 'Recipient not found'})
    expect(dm.json().error.details).toBeUndefined()

    // Blocks are never named or leaked by the unavailable list: a blocked
    // account resolves, then the invite gate refuses generically.
    await block(blocker, owner)
    const blockedGroup = await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Blocked group', handles: [good.handle, blocker.handle]})
    expect(blockedGroup.statusCode).toBe(403)
    expect(blockedGroup.body).not.toContain(blocker.handle)

    // The good group still works, and a stored mixed-case handle resolves
    // from its canonical form.
    const created = await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Reachable', handles: [good.handle, `@${mixedCanonical}`]})
    expect(created.statusCode, created.body).toBe(201)
    const group = created.json().data.conversation
    const memberIds = (await authed(owner.accessToken, 'GET', `/v1/groups/${group.id}`)).json().data.group.members.map((m: any) => m.participant.id)
    expect(memberIds).toContain(good.actorId)
    expect(memberIds).toContain(mixed.actorId)

    // Adding members behaves the same: all unavailable named once, the
    // good pick in the same request is not added, then a clean add works.
    const refusedAdd = await authed(owner.accessToken, 'POST', `/v1/groups/${group.id}/members`, {
      handles: [outsider.handle, deletedActor.handle, accountLess.handle],
    })
    expect(refusedAdd.statusCode, refusedAdd.body).toBe(404)
    expect(refusedAdd.json().error.details).toEqual({unavailableHandles: [deletedActor.handle, accountLess.handle]})
    expect(refusedAdd.body).not.toMatch(/suspend|deleted|block|inactive|not found|does not exist|no account/i)
    const afterRefusal = (await authed(owner.accessToken, 'GET', `/v1/groups/${group.id}`)).json().data.group.members.map((m: any) => m.participant.id)
    expect(afterRefusal).not.toContain(outsider.actorId)
    const added = await authed(owner.accessToken, 'POST', `/v1/groups/${group.id}/members`, {handles: [outsider.handle]})
    expect(added.statusCode, added.body).toBe(200)
    expect(added.json().data.added).toEqual([outsider.actorId])
  })

  it('lists who reacted and seen-by with reciprocal read-receipt privacy', async () => {
    const [owner, b, c, outsider] = [await user('rown'), await user('rb'), await user('rc'), await user('rout')]
    await follow(b, owner)
    await follow(c, owner)
    const group = (await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Reacts', handles: [b.handle, c.handle]})).json().data.conversation
    const msg = (await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: 'react to me'})).json().data.message
    await authed(b.accessToken, 'PUT', `/v1/conversations/${group.id}/messages/${msg.id}/reactions`, {emoji: '👍'})
    await authed(c.accessToken, 'PUT', `/v1/conversations/${group.id}/messages/${msg.id}/reactions`, {emoji: '👍'})
    const details = (await authed(owner.accessToken, 'GET', `/v1/conversations/${group.id}/messages/${msg.id}/reactions`)).json().data.reactions
    expect(details).toHaveLength(1)
    expect(details[0].count).toBe(2)
    expect(details[0].actors.map((p: any) => p.handle).sort()).toEqual([b.handle, c.handle].sort())
    expect((await authed(outsider.accessToken, 'GET', `/v1/conversations/${group.id}/messages/${msg.id}/reactions`)).statusCode).toBe(404)

    expect((await authed(b.accessToken, 'GET', `/v1/conversations/${group.id}/messages/${msg.id}/receipts`)).statusCode).toBe(403)
    await authed(b.accessToken, 'POST', `/v1/conversations/${group.id}/read`, {})
    let receipts = (await authed(owner.accessToken, 'GET', `/v1/conversations/${group.id}/messages/${msg.id}/receipts`)).json().data
    expect(receipts.readBy.map((r: any) => r.participant.handle)).toEqual([b.handle])
    expect(receipts.notYet.map((p: any) => p.handle)).toEqual([c.handle])

    // c turns receipts off: c is no longer listed and `read` can never show.
    expect((await authed(c.accessToken, 'PATCH', '/v1/messaging/privacy', {readReceipts: false})).statusCode).toBe(200)
    await authed(c.accessToken, 'POST', `/v1/conversations/${group.id}/read`, {})
    receipts = (await authed(owner.accessToken, 'GET', `/v1/conversations/${group.id}/messages/${msg.id}/receipts`)).json().data
    expect(receipts.readBy.map((r: any) => r.participant.handle)).toEqual([b.handle])
    expect(receipts.hiddenCount).toBe(1)
    const ownerThread = (await authed(owner.accessToken, 'GET', `/v1/conversations/${group.id}/messages`)).json().data.items
    expect(ownerThread.find((m: any) => m.id === msg.id).delivery).toBe('sent')

    // Reciprocal: c sees no receipts either.
    const cMsg = (await authed(c.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: 'c says'})).json().data.message
    await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/read`, {})
    const cReceipts = (await authed(c.accessToken, 'GET', `/v1/conversations/${group.id}/messages/${cMsg.id}/receipts`)).json().data
    expect(cReceipts).toMatchObject({readBy: [], receiptsDisabled: true})
    expect((await authed(c.accessToken, 'PATCH', '/v1/messaging/privacy', {bogus: true})).statusCode).toBe(400)
    expect((await authed(c.accessToken, 'PATCH', '/v1/messaging/privacy', {readReceipts: true, version: 999})).statusCode).toBe(409)
  })

  it('stops publishing typing when typing indicators are off', async () => {
    const [a, b] = [await user('ta'), await user('tb')]
    await follow(b, a)
    const convo = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})).json().data.conversation
    await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/typing`, {})
    expect((await authed(b.accessToken, 'GET', `/v1/conversations/${convo.id}/typing`)).json().data.typing).toHaveLength(1)
    await authed(a.accessToken, 'PATCH', '/v1/messaging/privacy', {typingIndicators: false})
    expect((await authed(b.accessToken, 'GET', `/v1/conversations/${convo.id}/typing`)).json().data.typing).toHaveLength(0)
    const typed = await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/typing`, {})
    expect(typed.json().data.published).toBe(false)
    expect((await authed(b.accessToken, 'GET', `/v1/conversations/${convo.id}/typing`)).json().data.typing).toHaveLength(0)
  })

  it('searches the full history of the viewer\'s own conversations only', async () => {
    const [a, b, c] = [await user('sa'), await user('sb'), await user('sc')]
    await follow(b, a)
    await follow(c, b)
    const ab = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})).json().data.conversation
    const bc = (await authed(b.accessToken, 'POST', '/v1/conversations', {handle: c.handle})).json().data.conversation
    const token = `zebra${runSuffix}`
    for (let i = 0; i < 3; i++) await authed(a.accessToken, 'POST', `/v1/conversations/${ab.id}/messages`, {text: `${token} number ${i}`})
    await authed(b.accessToken, 'POST', `/v1/conversations/${bc.id}/messages`, {text: `${token} secret for c`})
    const gone = (await authed(a.accessToken, 'POST', `/v1/conversations/${ab.id}/messages`, {text: `${token} unsent`})).json().data.message
    await authed(a.accessToken, 'DELETE', `/v1/conversations/${ab.id}/messages/${gone.id}`)

    const page1 = (await authed(a.accessToken, 'GET', `/v1/messages/search?q=${token}&limit=2`)).json().data
    expect(page1.items).toHaveLength(2)
    expect(page1.hasMore).toBe(true)
    const page2 = (await authed(a.accessToken, 'GET', `/v1/messages/search?q=${token}&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`)).json().data
    const all = [...page1.items, ...page2.items]
    expect(all).toHaveLength(3)
    expect(all.every((hit: any) => hit.conversationId === ab.id && hit.isOwn)).toBe(true)
    expect(all.some((hit: any) => hit.snippet.includes('unsent'))).toBe(false)
    const bHits = (await authed(b.accessToken, 'GET', `/v1/messages/search?q=${token}&conversationId=${bc.id}`)).json().data.items
    expect(bHits.map((h: any) => h.snippet)).toEqual([`${token} secret for c`])
    expect((await authed(a.accessToken, 'GET', `/v1/messages/search?q=${token}&conversationId=${bc.id}`)).statusCode).toBe(404)
    expect((await authed(a.accessToken, 'GET', '/v1/messages/search?q=z')).statusCode).toBe(400)
    // LIKE wildcards are literal.
    expect((await authed(a.accessToken, 'GET', '/v1/messages/search?q=%25%25')).json().data.items).toEqual([])
  })

  it('never returns encrypted conversations from search, even with a plaintext row present (find 181a)', async () => {
    const [a, b, c] = [await user('e181a'), await user('e181b'), await user('e181c')]
    await follow(b, a)
    await follow(c, a)
    const token = `quokka${runSuffix}`
    // A direct chat and a group that each gain a plaintext row first, then
    // become encrypted — the pre-encryption / mixed-mode rows the native
    // thread guard hides and search used to surface as snippets.
    const direct = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})).json().data.conversation
    await authed(a.accessToken, 'POST', `/v1/conversations/${direct.id}/messages`, {text: `${token} before encryption`})
    const group = (await authed(a.accessToken, 'POST', '/v1/groups', {title: 'Sealed', handles: [b.handle, c.handle]})).json().data.conversation
    await authed(a.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: `${token} group before encryption`})
    // Sanity: while plaintext, both rows really are searchable, so the
    // empty results below are the encryption predicate, not a bad setup.
    expect((await authed(a.accessToken, 'GET', `/v1/messages/search?q=${token}`)).json().data.items).toHaveLength(2)
    await db.updateTable('greenfield_conversations').set({encryption: 'e2ee'})
      .where('conversation_id', 'in', [direct.id, group.id]).execute()
    // Plaintext search is unchanged: a third, still-plaintext chat with
    // the same token keeps matching, globally and scoped.
    const plain = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: c.handle})).json().data.conversation
    await authed(a.accessToken, 'POST', `/v1/conversations/${plain.id}/messages`, {text: `${token} still plaintext`})

    const global = (await authed(a.accessToken, 'GET', `/v1/messages/search?q=${token}`)).json().data
    expect(global.items.map((h: any) => h.conversationId)).toEqual([plain.id])
    expect(global.items[0].snippet).toBe(`${token} still plaintext`)
    expect(JSON.stringify(global)).not.toContain('before encryption')
    // Scoped to an encrypted chat the viewer belongs to: an empty page,
    // not an error and not the hidden words — for every member.
    for (const [who, id] of [[a, direct.id], [b, direct.id], [a, group.id], [c, group.id]] as const) {
      const res = await authed(who.accessToken, 'GET', `/v1/messages/search?q=${token}&conversationId=${id}`)
      expect(res.statusCode).toBe(200)
      expect(res.json().data).toMatchObject({items: [], hasMore: false, nextCursor: null})
    }
    const scopedPlain = (await authed(a.accessToken, 'GET', `/v1/messages/search?q=${token}&conversationId=${plain.id}`)).json().data.items
    expect(scopedPlain.map((h: any) => h.snippet)).toEqual([`${token} still plaintext`])
  })

  it('answers presence only for contacts and honours nobody both ways', async () => {
    const [a, b, stranger] = [await user('pa'), await user('pb'), await user('pc')]
    await follow(b, a)
    await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})
    expect((await authed(b.accessToken, 'POST', '/v1/presence/heartbeat', {})).statusCode).toBe(200)
    await authed(stranger.accessToken, 'POST', '/v1/presence/heartbeat', {})
    let items = (await authed(a.accessToken, 'GET', `/v1/presence?actorIds=${b.actorId},${stranger.actorId}`)).json().data.items
    expect(items.find((p: any) => p.actorId === b.actorId)).toMatchObject({status: 'online'})
    expect(items.find((p: any) => p.actorId === stranger.actorId)).toEqual({actorId: stranger.actorId, status: 'hidden', lastActiveAt: null})
    await authed(b.accessToken, 'PATCH', '/v1/messaging/privacy', {presenceVisibility: 'nobody'})
    items = (await authed(a.accessToken, 'GET', `/v1/presence?actorIds=${b.actorId}`)).json().data.items
    expect(items[0].status).toBe('hidden')
    await authed(a.accessToken, 'POST', '/v1/presence/heartbeat', {})
    items = (await authed(b.accessToken, 'GET', `/v1/presence?actorIds=${a.actorId}`)).json().data.items
    expect(items[0].status).toBe('hidden')
    expect((await authed(a.accessToken, 'GET', '/v1/presence')).statusCode).toBe(400)
  })

  it('sends voice notes through the attachment pipeline with member-only playback', async () => {
    const [a, b, outsider] = [await user('va'), await user('vb'), await user('vc')]
    await follow(b, a)
    const convo = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})).json().data.conversation
    const attachmentId = await uploadAudio(a.accessToken)
    const otherAttachment = await uploadAudio(outsider.accessToken)

    expect((await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {kind: 'voice', attachments: [{attachmentId}]})).statusCode).toBe(400)
    expect((await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {kind: 'voice', attachments: [{attachmentId: otherAttachment, durationMs: 900}]})).statusCode).toBe(404)
    expect((await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {kind: 'media', attachments: [{attachmentId}]})).statusCode).toBe(403)

    const sent = await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {kind: 'voice', attachments: [{attachmentId, durationMs: 4200, waveform: [0.1, 0.5, 0.9]}]})
    expect(sent.statusCode, sent.body).toBe(201)
    const message = sent.json().data.message
    expect(message).toMatchObject({kind: 'voice', body: ''})
    expect(message.attachments[0]).toMatchObject({id: attachmentId, kind: 'audio', mimeType: 'audio/mp4', durationMs: 4200, waveform: [0.1, 0.5, 0.9]})
    expect((await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {kind: 'voice', attachments: [{attachmentId, durationMs: 10}]})).statusCode).toBe(409)

    const thread = (await authed(b.accessToken, 'GET', `/v1/conversations/${convo.id}/messages`)).json().data.items
    expect(thread.at(-1)).toMatchObject({kind: 'voice', attachments: [{id: attachmentId}]})
    const inbox = (await authed(b.accessToken, 'GET', '/v1/conversations')).json().data.items
    expect(inbox.find((c: any) => c.id === convo.id).lastMessage.kind).toBe('voice')
    expect((await authed(b.accessToken, 'GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(200)
    expect((await authed(outsider.accessToken, 'GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: `/v1/attachments/${attachmentId}/content`})).statusCode).toBe(403)

    await authed(a.accessToken, 'DELETE', `/v1/conversations/${convo.id}/messages/${message.id}`)
    expect((await authed(b.accessToken, 'GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(403)
  })

  it('makes sends idempotent with clientMessageId', async () => {
    const [a, b] = [await user('ia'), await user('ib')]
    await follow(b, a)
    const convo = (await authed(a.accessToken, 'POST', '/v1/conversations', {handle: b.handle})).json().data.conversation
    const payload = {text: 'only once', clientMessageId: `notif-${runSuffix}-1`}
    const results = await Promise.all([1, 2, 3].map(() => authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, payload)))
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 200, 201])
    expect(new Set(results.map(r => r.json().data.message.id)).size).toBe(1)
    const rows = await db.selectFrom('greenfield_conversation_messages').select('message_id').where('conversation_id', '=', convo.id).execute()
    expect(rows).toHaveLength(1)
    expect((await authed(a.accessToken, 'POST', `/v1/conversations/${convo.id}/messages`, {text: 'x', clientMessageId: 'bad id!'})).statusCode).toBe(400)
  })

  it('applies notification preview preferences, mutes, mentions and blocks to pushes', async () => {
    const [owner, full, hidden, muted] = [await user('nown'), await user('nful'), await user('nhid'), await user('nmut')]
    for (const member of [full, hidden, muted]) {
      await follow(member, owner)
      await registerDevice(member)
    }
    await authed(hidden.accessToken, 'PATCH', '/v1/messaging/privacy', {notificationPreview: 'none'})
    const group = (await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Pushes', handles: [full.handle, hidden.handle, muted.handle]})).json().data.conversation
    await authed(muted.accessToken, 'POST', `/v1/conversations/${group.id}/mute`, {muted: true})
    await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: 'secret plans'})
    await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: `@${muted.handle} you too`})
    const deliveries = await db.selectFrom('push_deliveries').select(['recipient_actor_id', 'title', 'body', 'data'])
      .where('thread_id', '=', `messages:${group.id}`).orderBy('created_at').execute()
    const forFull = deliveries.filter(d => d.recipient_actor_id === full.actorId)
    expect(forFull[0]).toMatchObject({title: 'Pushes'})
    expect(forFull[0]!.body).toContain('secret plans')
    const forHidden = deliveries.filter(d => d.recipient_actor_id === hidden.actorId)
    expect(forHidden.every(d => d.title === 'Modula' && !d.body.includes('secret'))).toBe(true)
    const forMuted = deliveries.filter(d => d.recipient_actor_id === muted.actorId)
    expect(forMuted).toHaveLength(1)
    expect(forMuted[0]!.data).toMatchObject({type: 'mention', conversationId: group.id})
  })

  it('never pushes a raw sticker token, and preview preferences still win', async () => {
    const [owner, full, nameOnly, hidden] = [await user('sown'), await user('sful'), await user('snam'), await user('shid')]
    for (const member of [full, nameOnly, hidden]) {
      await follow(member, owner)
      await registerDevice(member)
    }
    await authed(nameOnly.accessToken, 'PATCH', '/v1/messaging/privacy', {notificationPreview: 'name_only'})
    await authed(hidden.accessToken, 'PATCH', '/v1/messaging/privacy', {notificationPreview: 'none'})
    const group = (await authed(owner.accessToken, 'POST', '/v1/groups', {title: 'Stickers', handles: [full.handle, nameOnly.handle, hidden.handle]})).json().data.conversation

    const tokenOnly = (await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: '{{sticker:sprout:01_04_builder}}'})).json().data.message
    const withText = (await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: 'look  at this {{sticker:anim:wave}} please'})).json().data.message
    const unknown = (await authed(owner.accessToken, 'POST', `/v1/conversations/${group.id}/messages`, {text: '{{sticker:unknown:thing}}'})).json().data.message
    // Display copy only: the stored body keeps the token the clients render.
    expect(tokenOnly.body).toBe('{{sticker:sprout:01_04_builder}}')

    const deliveries = await db.selectFrom('push_deliveries').select(['recipient_actor_id', 'title', 'body', 'data'])
      .where('thread_id', '=', `messages:${group.id}`).execute()
    const pushFor = (actorId: string, messageId: string) =>
      deliveries.find(d => d.recipient_actor_id === actorId && (d.data as any)?.messageId === messageId)

    // Full preview: a plain word, never the token or its braces.
    expect(pushFor(full.actorId, tokenOnly.id)).toMatchObject({title: 'Stickers', body: `${owner.handle}: Sticker`})
    expect(pushFor(full.actorId, withText.id)?.body).toBe(`${owner.handle}: look at this Sticker please`)
    // A kind no client renders is the sender's own typed text, left alone.
    expect(pushFor(full.actorId, unknown.id)?.body).toBe(`${owner.handle}: {{sticker:unknown:thing}}`)

    // name_only and none are unchanged: no message content at all.
    for (const message of [tokenOnly, withText, unknown]) {
      expect(pushFor(nameOnly.actorId, message.id)).toMatchObject({title: 'Stickers', body: `New message from ${owner.handle}`})
      expect(pushFor(hidden.actorId, message.id)).toMatchObject({title: 'Modula', body: 'New message'})
    }
  })

  // ---- helpers ---------------------------------------------------------

  async function user(prefix: string) {
    counter += 1
    const handle = `${prefix}${runSuffix}${counter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const accountId = register.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken}
  }

  /** A profile seeded straight into the database, in a state registration never produces. */
  async function seedProfile(handle: string, options: {accountStatus?: string | null; actorDeleted?: boolean}) {
    const now = new Date()
    const key = handle.toLowerCase()
    const actorId = `seeded-actor-${key}`
    const accountId = options.accountStatus === null ? null : `seeded-account-${key}`
    if (accountId) {
      await db.insertInto('greenfield_accounts').values({
        account_id: accountId, primary_handle: key, status: options.accountStatus ?? 'active', created_at: now, updated_at: now,
      } as any).execute()
    }
    await db.insertInto('actors').values({
      id: actorId, account_id: accountId, kind: 'person', created_at: now, updated_at: now,
      deleted_at: options.actorDeleted ? now : null, version: 1,
    }).execute()
    await db.insertInto('profiles').values({
      id: `seeded-profile-${key}`, actor_id: actorId, handle, display_name: handle,
      kind: 'person', bio: '', avatar_url: null, cover_url: null, cover_colour: null, pronouns: null,
      location_label: null, location_visibility: null, website_label: null, website_url: null, website_domain: null,
      website_visibility: null, focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '',
      focus_status_updated_at: now, visibility: 'public', module_count: 0, featured_module_ids: [], identity_claims: [],
      joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    return {actorId, handle}
  }

  async function follow(follower: {actorId: string}, followed: {actorId: string}) {
    const now = new Date()
    await db.insertInto('follows').values({id: `f-${follower.actorId}-${followed.actorId}`, follower_actor_id: follower.actorId, followed_actor_id: followed.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
  }

  async function block(blocker: {actorId: string}, blocked: {actorId: string}) {
    const now = new Date()
    await db.insertInto('blocks').values({id: `b-${blocker.actorId}-${blocked.actorId}`, blocker_actor_id: blocker.actorId, blocked_actor_id: blocked.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
  }

  async function registerDevice(member: {accountId: string; actorId: string}) {
    const now = new Date()
    await db.insertInto('push_device_tokens').values({
      id: `dev-${member.actorId}`, account_id: member.accountId, actor_id: member.actorId, token: createHash('sha256').update(member.actorId).digest('hex'),
      platform: 'ios', environment: 'development', bundle_id: 'digital.modula.app.native', app_version: null, device_name: null, locale: null, timezone: null,
      created_at: now, updated_at: now, last_seen_at: now, disabled_at: null, disabled_reason: null,
    } as any).execute()
  }

  async function uploadAudio(accessToken: string): Promise<string> {
    const created = await authed(accessToken, 'POST', '/v1/attachments/uploads', {filename: 'voice.m4a', mimeType: 'audio/mp4', size: M4A.length})
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({
      method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${accessToken}`, 'content-type': 'application/octet-stream'}, payload: M4A,
    })
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    return session.attachmentId
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }
})

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await sleep(10)
  }
}
