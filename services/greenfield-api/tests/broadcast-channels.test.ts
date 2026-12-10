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

// Broadcast channels P4 (migration 143): IG Broadcast Channels model —
// one-to-many creator channel. The owner posts announcements (text /
// photo / video / voice-note messages, plus polls); followers react and
// vote but cannot reply (there is no reply endpoint by design). Channel
// polls reuse the P6 post-poll machinery (2-4 options, 25 chars,
// 5 minutes to 7 days, one vote per actor).
describeIfDb('Broadcast channels P4', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-broadcast-channels-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4051'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4051'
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

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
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

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })

  const anon = (method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, ...(payload === undefined ? {} : {payload})})

  async function createChannel(user: User, body: Record<string, unknown> = {}) {
    return authed(user, 'POST', '/v1/channels', {title: 'Announcements', ...body})
  }

  async function makeChannel(user: User, body: Record<string, unknown> = {}): Promise<string> {
    const created = await createChannel(user, body)
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id as string
  }

  async function postMessage(user: User, channelId: string, body: Record<string, unknown>) {
    return authed(user, 'POST', `/v1/channels/${channelId}/messages`, body)
  }

  async function makeMessage(user: User, channelId: string, body: Record<string, unknown> = {kind: 'text', text: 'Hello channel'}): Promise<string> {
    const created = await postMessage(user, channelId, body)
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id as string
  }

  const closesIn = (ms: number) => new Date(Date.now() + ms).toISOString()
  const pollBody = (overrides: Record<string, unknown> = {}) => ({
    options: ['Red', 'Blue'],
    closesAt: closesIn(60 * 60 * 1000),
    ...overrides,
  })

  async function createPoll(user: User, channelId: string, messageId: string, body: Record<string, unknown> = {}) {
    return authed(user, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll`, pollBody(body))
  }

  it('applies migration 143 (tip 160) and creates the broadcast-channel tables', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('177')
    for (const table of [
      'greenfield_broadcast_channels',
      'greenfield_broadcast_channel_follows',
      'greenfield_broadcast_channel_messages',
      'greenfield_broadcast_channel_message_reactions',
      'greenfield_broadcast_channel_polls',
      'greenfield_broadcast_channel_poll_options',
      'greenfield_broadcast_channel_poll_votes',
    ]) {
      const count = await db.selectFrom(table as never).select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
      expect(Number(count.count)).toBeGreaterThanOrEqual(0)
    }
  })

  it('creates a channel and returns the owner view', async () => {
    const owner = await createVerifiedUser(`chan-owner-${suffix}`, 'Channel Owner')
    const created = await createChannel(owner, {title: '  Studio news  ', description: 'What we ship'})
    expect(created.statusCode, created.body).toBe(201)
    const channel = created.json().data
    expect(channel.title).toBe('Studio news')
    expect(channel.description).toBe('What we ship')
    expect(channel.icon).toBeNull()
    expect(channel.ownerActorId).toBe(owner.actorId)
    expect(channel.ownerHandle).toBe(owner.handle)
    expect(channel.followerCount).toBe(0)
    expect(channel.messageCount).toBe(0)
    expect(channel.followed).toBe(false)
    expect(channel.owned).toBe(true)
    expect(channel.version).toBe(1)
  })

  it('rejects invalid channel shapes', async () => {
    const owner = await createVerifiedUser(`chan-invalid-${suffix}`, 'Channel Invalid')
    const cases: Array<[string, Record<string, unknown>]> = [
      ['missing title', {title: ''}],
      ['title too long', {title: 'T'.repeat(81)}],
      ['description too long', {description: 'D'.repeat(281)}],
      ['icon too long', {icon: 'I'.repeat(201)}],
    ]
    for (const [name, body] of cases) {
      const response = await createChannel(owner, body)
      expect(response.statusCode, `${name}: ${response.body}`).toBe(400)
    }
  })

  it('reads a channel anonymously and 404s for a missing one', async () => {
    const owner = await createVerifiedUser(`chan-read-${suffix}`, 'Channel Read')
    const channelId = await makeChannel(owner)
    const fetched = await anon('GET', `/v1/channels/${channelId}`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.followed).toBe(false)
    expect(fetched.json().data.owned).toBe(false)
    const missing = await anon('GET', `/v1/channels/${randomUUID()}`)
    expect(missing.statusCode).toBe(404)
    const anonCreate = await anon('POST', '/v1/channels', {title: 'Nope'})
    expect(anonCreate.statusCode).toBe(401)
  })

  it('updates and deletes only by the owner with the expected version', async () => {
    const owner = await createVerifiedUser(`chan-edit-${suffix}`, 'Channel Edit')
    const other = await createVerifiedUser(`chan-edit-other-${suffix}`, 'Channel Edit Other')
    const channelId = await makeChannel(owner)
    const foreign = await authed(other, 'PATCH', `/v1/channels/${channelId}`, {title: 'Hijack', expectedVersion: 1})
    expect(foreign.statusCode).toBe(403)
    const wrongVersion = await authed(owner, 'PATCH', `/v1/channels/${channelId}`, {title: 'New title', expectedVersion: 99})
    expect(wrongVersion.statusCode).toBe(409)
    const updated = await authed(owner, 'PATCH', `/v1/channels/${channelId}`, {title: 'New title', expectedVersion: 1})
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.title).toBe('New title')
    expect(updated.json().data.version).toBe(2)
    const foreignDelete = await authed(other, 'DELETE', `/v1/channels/${channelId}`)
    expect(foreignDelete.statusCode).toBe(403)
    const deleted = await authed(owner, 'DELETE', `/v1/channels/${channelId}`)
    expect(deleted.statusCode, deleted.body).toBe(200)
    expect(deleted.json().data.deleted).toBe(true)
    const gone = await anon('GET', `/v1/channels/${channelId}`)
    expect(gone.statusCode).toBe(404)
  })

  it('follows and unfollows, moving the follower count', async () => {
    const owner = await createVerifiedUser(`chan-follow-owner-${suffix}`, 'Channel Follow Owner')
    const follower = await createVerifiedUser(`chan-follower-${suffix}`, 'Channel Follower')
    const channelId = await makeChannel(owner)
    const ownFollow = await authed(owner, 'POST', `/v1/channels/${channelId}/follow`)
    expect(ownFollow.statusCode).toBe(400)
    const followed = await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)
    expect(followed.statusCode, followed.body).toBe(200)
    expect(followed.json().data).toMatchObject({channelId, followed: true, followerCount: 1})
    // Following again is idempotent.
    const again = await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)
    expect(again.statusCode).toBe(200)
    expect(again.json().data.followerCount).toBe(1)
    const detail = await authed(follower, 'GET', `/v1/channels/${channelId}`)
    expect(detail.json().data.followed).toBe(true)
    expect(detail.json().data.followerCount).toBe(1)
    const unfollowed = await authed(follower, 'DELETE', `/v1/channels/${channelId}/follow`)
    expect(unfollowed.statusCode).toBe(200)
    expect(unfollowed.json().data).toMatchObject({channelId, followed: false, followerCount: 0})
    // Unfollowing again is idempotent.
    const unfollowAgain = await authed(follower, 'DELETE', `/v1/channels/${channelId}/follow`)
    expect(unfollowAgain.statusCode).toBe(200)
    expect(unfollowAgain.json().data.followerCount).toBe(0)
  })

  it('lists channels by filter and flags followed', async () => {
    const owner = await createVerifiedUser(`chan-list-owner-${suffix}`, 'Channel List Owner')
    const follower = await createVerifiedUser(`chan-list-follower-${suffix}`, 'Channel List Follower')
    const stranger = await createVerifiedUser(`chan-list-stranger-${suffix}`, 'Channel List Stranger')
    const ownedId = await makeChannel(owner, {title: 'Owned channel'})
    const otherId = await makeChannel(stranger, {title: 'Other channel'})
    expect((await authed(follower, 'POST', `/v1/channels/${ownedId}/follow`)).statusCode).toBe(200)
    const followed = await authed(follower, 'GET', '/v1/channels?filter=followed')
    expect(followed.statusCode).toBe(200)
    expect(followed.json().data.items.map((item: {id: string}) => item.id)).toEqual([ownedId])
    const owned = await authed(owner, 'GET', '/v1/channels?filter=owned')
    expect(owned.json().data.items.map((item: {id: string}) => item.id)).toEqual([ownedId])
    const all = await anon('GET', '/v1/channels?filter=all')
    expect(all.statusCode).toBe(200)
    const allIds = all.json().data.items.map((item: {id: string}) => item.id) as string[]
    expect(allIds).toContain(ownedId)
    expect(allIds).toContain(otherId)
    const anonFollowed = await anon('GET', '/v1/channels?filter=followed')
    expect(anonFollowed.json().data.items).toEqual([])
  })

  it('posts text and media messages only as the owner', async () => {
    const owner = await createVerifiedUser(`chan-msg-owner-${suffix}`, 'Channel Message Owner')
    const follower = await createVerifiedUser(`chan-msg-follower-${suffix}`, 'Channel Message Follower')
    const channelId = await makeChannel(owner)
    expect((await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    const foreign = await postMessage(follower, channelId, {kind: 'text', text: 'Followers cannot post'})
    expect(foreign.statusCode).toBe(403)
    const anonPost = await anon('POST', `/v1/channels/${channelId}/messages`, {kind: 'text', text: 'Nope'})
    expect(anonPost.statusCode).toBe(401)
    const text = await postMessage(owner, channelId, {kind: 'text', text: '  First announcement  '})
    expect(text.statusCode, text.body).toBe(201)
    expect(text.json().data).toMatchObject({channelId, kind: 'text', text: 'First announcement', media: null})
    expect(text.json().data.poll).toBeNull()
    const photo = await postMessage(owner, channelId, {
      kind: 'photo',
      text: 'Studio shot',
      media: {kind: 'photo', url: 'https://cdn.modula.digital/studio.jpg', mimeType: 'image/jpeg'},
    })
    expect(photo.statusCode, photo.body).toBe(201)
    expect(photo.json().data).toMatchObject({
      kind: 'photo',
      text: 'Studio shot',
      media: {kind: 'photo', url: 'https://cdn.modula.digital/studio.jpg', mimeType: 'image/jpeg', durationSeconds: null},
    })
    const voice = await postMessage(owner, channelId, {
      kind: 'voice',
      media: {kind: 'voice', url: 'https://cdn.modula.digital/note.m4a', mimeType: 'audio/mp4', durationSeconds: 42},
    })
    expect(voice.statusCode, voice.body).toBe(201)
    expect(voice.json().data.media.durationSeconds).toBe(42)
    const detail = await anon('GET', `/v1/channels/${channelId}`)
    expect(detail.json().data.messageCount).toBe(3)
  })

  it('rejects invalid message shapes', async () => {
    const owner = await createVerifiedUser(`chan-msg-invalid-${suffix}`, 'Channel Message Invalid')
    const channelId = await makeChannel(owner)
    const cases: Array<[string, Record<string, unknown>]> = [
      ['text without text', {kind: 'text'}],
      ['text too long', {kind: 'text', text: 'T'.repeat(5001)}],
      ['text with media', {kind: 'text', text: 'Hi', media: {kind: 'photo', url: 'https://cdn.modula.digital/x.jpg'}}],
      ['photo without media', {kind: 'photo', text: 'No media'}],
      ['media kind mismatch', {kind: 'photo', media: {kind: 'video', url: 'https://cdn.modula.digital/x.mp4', mimeType: 'video/mp4'}}],
      ['http media url', {kind: 'photo', media: {kind: 'photo', url: 'http://cdn.modula.digital/x.jpg', mimeType: 'image/jpeg'}}],
      ['bad mime prefix', {kind: 'photo', media: {kind: 'photo', url: 'https://cdn.modula.digital/x.jpg', mimeType: 'video/mp4'}}],
      ['voice without duration', {kind: 'voice', media: {kind: 'voice', url: 'https://cdn.modula.digital/n.m4a', mimeType: 'audio/mp4'}}],
      ['photo with duration', {kind: 'photo', media: {kind: 'photo', url: 'https://cdn.modula.digital/x.jpg', mimeType: 'image/jpeg', durationSeconds: 5}}],
      ['unknown kind', {kind: 'audio', text: 'Hi'}],
    ]
    for (const [name, body] of cases) {
      const response = await postMessage(owner, channelId, body)
      expect(response.statusCode, `${name}: ${response.body}`).toBe(400)
    }
    const detail = await anon('GET', `/v1/channels/${channelId}`)
    expect(detail.json().data.messageCount).toBe(0)
  })

  it('lists messages newest-first with cursor pagination', async () => {
    const owner = await createVerifiedUser(`chan-page-owner-${suffix}`, 'Channel Page Owner')
    const channelId = await makeChannel(owner)
    const ids: string[] = []
    for (const text of ['First', 'Second', 'Third']) {
      ids.push(await makeMessage(owner, channelId, {kind: 'text', text}))
    }
    const page1 = await anon('GET', `/v1/channels/${channelId}/messages?limit=2`)
    expect(page1.statusCode).toBe(200)
    expect(page1.json().data.items.map((item: {text: string}) => item.text)).toEqual(['Third', 'Second'])
    expect(page1.json().data.hasMore).toBe(true)
    expect(page1.json().data.nextCursor).toBeTruthy()
    const page2 = await anon('GET', `/v1/channels/${channelId}/messages?limit=2&cursor=${page1.json().data.nextCursor}`)
    expect(page2.json().data.items.map((item: {text: string}) => item.text)).toEqual(['First'])
    expect(page2.json().data.hasMore).toBe(false)
    expect(page2.json().data.nextCursor).toBeNull()
  })

  it('deletes a message only as the owner and hides it from the list', async () => {
    const owner = await createVerifiedUser(`chan-del-owner-${suffix}`, 'Channel Delete Owner')
    const follower = await createVerifiedUser(`chan-del-follower-${suffix}`, 'Channel Delete Follower')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    const foreign = await authed(follower, 'DELETE', `/v1/channels/${channelId}/messages/${messageId}`)
    expect(foreign.statusCode).toBe(403)
    const deleted = await authed(owner, 'DELETE', `/v1/channels/${channelId}/messages/${messageId}`)
    expect(deleted.statusCode, deleted.body).toBe(200)
    expect(deleted.json().data.deleted).toBe(true)
    const listed = await anon('GET', `/v1/channels/${channelId}/messages`)
    expect(listed.json().data.items).toEqual([])
  })

  it('lets followers react, toggle, and change their reaction — non-followers cannot', async () => {
    const owner = await createVerifiedUser(`chan-react-owner-${suffix}`, 'Channel React Owner')
    const follower = await createVerifiedUser(`chan-react-follower-${suffix}`, 'Channel React Follower')
    const stranger = await createVerifiedUser(`chan-react-stranger-${suffix}`, 'Channel React Stranger')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    expect((await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    const strangerReact = await authed(stranger, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: 'love'})
    expect(strangerReact.statusCode).toBe(403)
    const badType = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: 'hug'})
    expect(badType.statusCode).toBe(400)
    const reacted = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: 'love'})
    expect(reacted.statusCode, reacted.body).toBe(200)
    expect(reacted.json().data.reactions).toMatchObject({total: 1, viewerReaction: 'love', byType: {love: 1}})
    // Same type again toggles the reaction off.
    const toggled = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: 'love'})
    expect(toggled.json().data.reactions).toMatchObject({total: 0, viewerReaction: null, byType: {}})
    // A different type replaces it.
    const changed = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: 'fire'})
    expect(changed.json().data.reactions).toMatchObject({total: 1, viewerReaction: 'fire', byType: {fire: 1}})
    // Explicit removal with null.
    const removed = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: null})
    expect(removed.json().data.reactions.total).toBe(0)
    const summary = await anon('GET', `/v1/channels/${channelId}/messages/${messageId}/reactions`)
    expect(summary.statusCode).toBe(200)
    expect(summary.json().data.total).toBe(0)
  })

  it('creates a channel poll reusing the P6 X model and hides results before voting', async () => {
    const owner = await createVerifiedUser(`chan-poll-owner-${suffix}`, 'Channel Poll Owner')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId, {kind: 'text', text: 'Which colour wins?'})
    const created = await createPoll(owner, channelId, messageId, {question: 'Pick one'})
    expect(created.statusCode, created.body).toBe(201)
    const poll = created.json().data
    expect(poll.messageId).toBe(messageId)
    expect(poll.channelId).toBe(channelId)
    expect(poll.creatorActorId).toBe(owner.actorId)
    expect(poll.question).toBe('Pick one')
    expect(poll.options.map((option: {text: string}) => option.text)).toEqual(['Red', 'Blue'])
    expect(poll.status).toBe('open')
    expect(poll.closed).toBe(false)
    expect(poll.allowVoteChanges).toBe(true)
    expect(poll.resultsVisibility).toBe('afterVote')
    expect(poll.viewerOptionId).toBeNull()
    expect(poll.options[0].voteCount).toBeNull()
    expect(poll.totalVotes).toBeNull()
    // The message now reports kind poll.
    const listed = await anon('GET', `/v1/channels/${channelId}/messages`)
    expect(listed.json().data.items[0].kind).toBe('poll')
    expect(listed.json().data.items[0].poll.id).toBe(poll.id)
  })

  it('rejects invalid channel poll shapes and a second poll on the same message', async () => {
    const owner = await createVerifiedUser(`chan-poll-invalid-${suffix}`, 'Channel Poll Invalid')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    const cases: Array<[string, Record<string, unknown>]> = [
      ['one option', {options: ['Only']}],
      ['five options', {options: ['A', 'B', 'C', 'D', 'E']}],
      ['option too long', {options: ['A'.repeat(26), 'B']}],
      ['duplicate options', {options: ['Same', 'same']}],
      ['closes too soon', {closesAt: closesIn(60 * 1000)}],
      ['closes too late', {closesAt: closesIn(8 * 24 * 60 * 60 * 1000)}],
      ['question too long', {question: 'Q'.repeat(201)}],
    ]
    for (const [name, overrides] of cases) {
      const response = await createPoll(owner, channelId, messageId, overrides)
      expect(response.statusCode, `${name}: ${response.body}`).toBe(400)
    }
    expect((await createPoll(owner, channelId, messageId)).statusCode).toBe(201)
    const second = await createPoll(owner, channelId, messageId)
    expect(second.statusCode).toBe(409)
    const other = await createVerifiedUser(`chan-poll-other-${suffix}`, 'Channel Poll Other')
    const foreign = await createPoll(other, channelId, messageId)
    expect(foreign.statusCode).toBe(403)
  })

  it('counts channel poll votes, moves a changed vote, and gates voting to followers', async () => {
    const owner = await createVerifiedUser(`chan-vote-owner-${suffix}`, 'Channel Vote Owner')
    const voter = await createVerifiedUser(`chan-voter-${suffix}`, 'Channel Voter')
    const stranger = await createVerifiedUser(`chan-vote-stranger-${suffix}`, 'Channel Vote Stranger')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    const created = await createPoll(owner, channelId, messageId)
    expect(created.statusCode).toBe(201)
    const [red, blue] = created.json().data.options as Array<{id: string}>
    expect((await authed(voter, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    const strangerVote = await authed(stranger, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: red!.id})
    expect(strangerVote.statusCode).toBe(403)
    const badVote = await authed(voter, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: randomUUID()})
    expect(badVote.statusCode).toBe(400)
    const voted = await authed(voter, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: red!.id})
    expect(voted.statusCode, voted.body).toBe(200)
    expect(voted.json().data.viewerOptionId).toBe(red!.id)
    expect(voted.json().data.options[0].voteCount).toBe(1)
    expect(voted.json().data.options[1].voteCount).toBe(0)
    expect(voted.json().data.totalVotes).toBe(1)
    const changed = await authed(voter, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: blue!.id})
    expect(changed.statusCode).toBe(200)
    expect(changed.json().data.viewerOptionId).toBe(blue!.id)
    expect(changed.json().data.options[0].voteCount).toBe(0)
    expect(changed.json().data.options[1].voteCount).toBe(1)
  })

  it('refuses channel poll vote changes when allowVoteChanges is false', async () => {
    const owner = await createVerifiedUser(`chan-fixed-owner-${suffix}`, 'Channel Fixed Owner')
    const voter = await createVerifiedUser(`chan-fixed-voter-${suffix}`, 'Channel Fixed Voter')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    const created = await createPoll(owner, channelId, messageId, {allowVoteChanges: false})
    expect(created.statusCode).toBe(201)
    const [first, second] = created.json().data.options as Array<{id: string}>
    expect((await authed(voter, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    expect((await authed(voter, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: first!.id})).statusCode).toBe(200)
    const changed = await authed(voter, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: second!.id})
    expect(changed.statusCode).toBe(409)
  })

  it('closes a channel poll on schedule and reveals afterClose results', async () => {
    const owner = await createVerifiedUser(`chan-close-owner-${suffix}`, 'Channel Close Owner')
    const voter = await createVerifiedUser(`chan-close-voter-${suffix}`, 'Channel Close Voter')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    const created = await createPoll(owner, channelId, messageId, {resultsVisibility: 'afterClose'})
    expect(created.statusCode).toBe(201)
    const poll = created.json().data
    expect(poll.options[0].voteCount).toBeNull()
    await db.updateTable('greenfield_broadcast_channel_polls').set({closes_at: new Date(Date.now() - 1000)}).where('poll_id', '=', poll.id).execute()
    expect((await authed(voter, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    const fetched = await authed(voter, 'GET', `/v1/channels/${channelId}/messages/${messageId}/poll`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.closed).toBe(true)
    expect(fetched.json().data.totalVotes).toBe(0)
    const voted = await authed(voter, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: poll.options[0].id})
    expect(voted.statusCode).toBe(409)
  })

  it('cancels a channel poll only by the owner with the expected version', async () => {
    const owner = await createVerifiedUser(`chan-cancel-owner-${suffix}`, 'Channel Cancel Owner')
    const other = await createVerifiedUser(`chan-cancel-other-${suffix}`, 'Channel Cancel Other')
    const voter = await createVerifiedUser(`chan-cancel-voter-${suffix}`, 'Channel Cancel Voter')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    const created = await createPoll(owner, channelId, messageId)
    expect(created.statusCode).toBe(201)
    const poll = created.json().data
    const wrongVersion = await authed(owner, 'PATCH', `/v1/channels/${channelId}/messages/${messageId}/poll`, {status: 'cancelled', expectedVersion: 99})
    expect(wrongVersion.statusCode).toBe(409)
    const foreign = await authed(other, 'PATCH', `/v1/channels/${channelId}/messages/${messageId}/poll`, {status: 'cancelled', expectedVersion: 1})
    expect(foreign.statusCode).toBe(403)
    const cancelled = await authed(owner, 'PATCH', `/v1/channels/${channelId}/messages/${messageId}/poll`, {status: 'cancelled', expectedVersion: 1})
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect(cancelled.json().data.status).toBe('cancelled')
    expect(cancelled.json().data.closed).toBe(true)
    expect(cancelled.json().data.version).toBe(2)
    expect((await authed(voter, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    const voted = await authed(voter, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: poll.options[0].id})
    expect(voted.statusCode).toBe(409)
  })

  it('has no reply route: followers cannot reply to a channel message', async () => {
    const owner = await createVerifiedUser(`chan-noreply-owner-${suffix}`, 'Channel No Reply Owner')
    const follower = await createVerifiedUser(`chan-noreply-follower-${suffix}`, 'Channel No Reply Follower')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    expect((await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    const reply = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/replies`, {text: 'Can I reply?'})
    expect(reply.statusCode).toBe(404)
    const comments = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/comments`, {text: 'Or comment?'})
    expect(comments.statusCode).toBe(404)
  })
})
