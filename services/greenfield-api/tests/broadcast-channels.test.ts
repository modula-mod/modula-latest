import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {createDb as createWorkerDb} from '../../greenfield-worker/src/database.js'
import {handleChannelMessageCreated, handleChannelPollCreated} from '../../greenfield-worker/src/notifications/channel.js'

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
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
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

  const authed = (user: User, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`, ...headers},
      ...(payload === undefined ? {} : {payload}),
    })

  const acting = (actorId: string) => ({'x-acting-actor': actorId})

  async function createPageIdentity(user: User, handle: string) {
    const identity = await authed(user, 'POST', '/v1/me/identities', {kind: 'organisation', handle, displayName: `Identity ${handle}`})
    expect(identity.statusCode, identity.body).toBe(201)
    const org = identity.json().data as {actorId: string; handle: string}
    const page = await authed(user, 'POST', `/v1/me/identities/${org.actorId}/page`, {category: 'company'})
    expect(page.statusCode, page.body).toBe(201)
    return org
  }

  async function grantPageRole(owner: User, pageActorId: string, person: User, role: 'admin' | 'editor') {
    // Admin grants need a strong recent authentication (company-pages).
    await db.updateTable('greenfield_sessions')
      .set({authentication_strength: 'strong' as never, recent_authentication_at: new Date()})
      .where('account_id', '=', owner.accountId).execute()
    const granted = await authed(owner, 'POST', `/v1/pages/${pageActorId}/roles`, {personHandle: person.handle, role})
    expect(granted.statusCode, granted.body).toBe(201)
  }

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

  it('applies migration 143 (tip 192) and creates the broadcast-channel tables', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('199')
    for (const table of [
      'greenfield_broadcast_channels',
      'greenfield_broadcast_channel_follows',
      'greenfield_broadcast_channel_messages',
      'greenfield_broadcast_channel_message_reactions',
      'greenfield_broadcast_channel_message_views',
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

  // Announcement views (migration 192): the story-views dedupe — one
  // count per authenticated viewer, repeats idempotent, anonymous reads
  // record nothing, and the count is visible only to the owner.
  it('counts announcement views once per viewer and shows the count only to the owner', async () => {
    const owner = await createVerifiedUser(`chan-view-owner-${suffix}`, 'Channel View Owner')
    const follower = await createVerifiedUser(`chan-view-follower-${suffix}`, 'Channel View Follower')
    const otherViewer = await createVerifiedUser(`chan-view-other-${suffix}`, 'Channel View Other')
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    expect((await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)

    // Anonymous views are not recorded: the endpoint requires a session.
    const anonView = await anon('POST', `/v1/channels/${channelId}/messages/${messageId}/view`)
    expect(anonView.statusCode).toBe(401)

    // First view counts; the recording follower does not see the count.
    const first = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/view`)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data).toMatchObject({channelId, messageId, viewed: true, counted: true, viewCount: null})

    // A repeat view by the same viewer does not double-count.
    const repeat = await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${messageId}/view`)
    expect(repeat.statusCode, repeat.body).toBe(200)
    expect(repeat.json().data.counted).toBe(false)

    // A different viewer accumulates (viewing does not require following).
    const second = await authed(otherViewer, 'POST', `/v1/channels/${channelId}/messages/${messageId}/view`)
    expect(second.statusCode, second.body).toBe(200)
    expect(second.json().data.counted).toBe(true)

    // The owner sees the accumulated count in the message payload...
    const ownerList = await authed(owner, 'GET', `/v1/channels/${channelId}/messages`)
    expect(ownerList.json().data.items[0].viewCount).toBe(2)
    // ...followers and anonymous readers do not.
    const followerList = await authed(follower, 'GET', `/v1/channels/${channelId}/messages`)
    expect(followerList.json().data.items[0].viewCount).toBeNull()
    const anonList = await anon('GET', `/v1/channels/${channelId}/messages`)
    expect(anonList.json().data.items[0].viewCount).toBeNull()

    // The owner recording a view of their own announcement counts too
    // and sees the updated count in the response.
    const ownView = await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${messageId}/view`)
    expect(ownView.statusCode, ownView.body).toBe(200)
    expect(ownView.json().data).toMatchObject({counted: true, viewCount: 3})
  })

  it('refuses views for missing, foreign-channel and deleted messages', async () => {
    const owner = await createVerifiedUser(`chan-view404-owner-${suffix}`, 'Channel View 404 Owner')
    const viewer = await createVerifiedUser(`chan-view404-viewer-${suffix}`, 'Channel View 404 Viewer')
    const channelId = await makeChannel(owner)
    const otherChannelId = await makeChannel(owner, {title: 'Other channel'})
    const messageId = await makeMessage(owner, channelId)

    const missingChannel = await authed(viewer, 'POST', `/v1/channels/${randomUUID()}/messages/${messageId}/view`)
    expect(missingChannel.statusCode).toBe(404)
    const missingMessage = await authed(viewer, 'POST', `/v1/channels/${channelId}/messages/${randomUUID()}/view`)
    expect(missingMessage.statusCode).toBe(404)
    // The message exists, but not in this channel.
    const foreign = await authed(viewer, 'POST', `/v1/channels/${otherChannelId}/messages/${messageId}/view`)
    expect(foreign.statusCode).toBe(404)

    expect((await authed(owner, 'DELETE', `/v1/channels/${channelId}/messages/${messageId}`)).statusCode).toBe(200)
    const deleted = await authed(viewer, 'POST', `/v1/channels/${channelId}/messages/${messageId}/view`)
    expect(deleted.statusCode).toBe(404)
    const rows = await db.selectFrom('greenfield_broadcast_channel_message_views').selectAll().where('message_id', '=', messageId).execute()
    expect(rows).toHaveLength(0)
  })

  it('refuses to record a view under a non-primary acting identity', async () => {
    const owner = await createVerifiedUser(`chan-viewact-owner-${suffix}`, 'Channel View Acting Owner')
    const org = await createPageIdentity(owner, `chan-viewact-page-${suffix}`)
    const channelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId)
    const refused = await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${messageId}/view`, undefined, acting(org.actorId))
    expect(refused.statusCode).toBe(403)
    expect(refused.json().error.code).toBe('FORBIDDEN')
    const rows = await db.selectFrom('greenfield_broadcast_channel_message_views').selectAll().where('message_id', '=', messageId).execute()
    expect(rows).toHaveLength(0)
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
  // Acting identity (no migration): 143 keys owner/author/creator on
  // actors(id) and a page is a real actor, so X-Acting-Actor works over
  // the shipped tables. Content = owner/Admin/Editor, channel
  // management = owner/Admin, channel delete = owning account only,
  // engagement = primary only and refused, never silently primary.
  it('acting as an owned page: channel, message and poll carry the page actor and handle', async () => {
    const owner = await createVerifiedUser(`chan-act-owner-${suffix}`, 'Acting Channel Owner')
    const org = await createPageIdentity(owner, `chan-act-page-${suffix}`)

    const created = await authed(owner, 'POST', '/v1/channels', {title: 'Page news'}, acting(org.actorId))
    expect(created.statusCode, created.body).toBe(201)
    const channel = created.json().data
    expect(channel.ownerActorId).toBe(org.actorId)
    expect(channel.ownerHandle).toBe(`chan-act-page-${suffix}`)
    expect(channel.owned).toBe(true)
    const row = await db.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', channel.id).executeTakeFirstOrThrow()
    expect(row.owner_actor_id).toBe(org.actorId)
    expect(row.owner_account_id).toBe(owner.accountId)

    // Reads describe the acting identity; without the header the same
    // account sees its primary view, exactly as before.
    const ownedAsPage = await authed(owner, 'GET', '/v1/channels?filter=owned', undefined, acting(org.actorId))
    expect(ownedAsPage.json().data.items.map((c: any) => c.id)).toContain(channel.id)
    const ownedAsPrimary = await authed(owner, 'GET', '/v1/channels?filter=owned')
    expect(ownedAsPrimary.json().data.items.map((c: any) => c.id)).not.toContain(channel.id)
    expect((await authed(owner, 'GET', `/v1/channels/${channel.id}`)).json().data.owned).toBe(false)
    expect((await authed(owner, 'GET', `/v1/channels/${channel.id}`, undefined, acting(org.actorId))).json().data.owned).toBe(true)

    // A body field can never reattribute the write.
    const message = await authed(owner, 'POST', `/v1/channels/${channel.id}/messages`, {kind: 'text', text: 'From the page', authorActorId: owner.actorId}, acting(org.actorId))
    expect(message.statusCode, message.body).toBe(201)
    expect(message.json().data.authorActorId).toBe(org.actorId)
    const poll = await authed(owner, 'POST', `/v1/channels/${channel.id}/messages/${message.json().data.id}/poll`, pollBody(), acting(org.actorId))
    expect(poll.statusCode, poll.body).toBe(201)
    expect(poll.json().data.creatorActorId).toBe(org.actorId)

    // The primary alone still cannot post to the page channel.
    const asPrimary = await authed(owner, 'POST', `/v1/channels/${channel.id}/messages`, {kind: 'text', text: 'Nope'})
    expect(asPrimary.statusCode).toBe(403)

    // The owning account can delete its page channel acting as the page.
    const deleted = await authed(owner, 'DELETE', `/v1/channels/${channel.id}`, undefined, acting(org.actorId))
    expect(deleted.statusCode, deleted.body).toBe(200)
  })

  it('page roles: Editor writes content only, Admin manages, neither deletes or owns the channel', async () => {
    const owner = await createVerifiedUser(`chan-role-owner-${suffix}`, 'Role Channel Owner')
    const admin = await createVerifiedUser(`chan-role-admin-${suffix}`, 'Role Channel Admin')
    const editor = await createVerifiedUser(`chan-role-editor-${suffix}`, 'Role Channel Editor')
    const org = await createPageIdentity(owner, `chan-role-page-${suffix}`)
    await grantPageRole(owner, org.actorId, admin, 'admin')
    await grantPageRole(owner, org.actorId, editor, 'editor')

    // Editor cannot create the asset; Admin can, and the channel still
    // belongs to the page owner account, not the Admin who created it.
    expect((await authed(editor, 'POST', '/v1/channels', {title: 'Editor channel'}, acting(org.actorId))).statusCode).toBe(403)
    const created = await authed(admin, 'POST', '/v1/channels', {title: 'Admin made'}, acting(org.actorId))
    expect(created.statusCode, created.body).toBe(201)
    const channel = created.json().data
    expect(channel.ownerActorId).toBe(org.actorId)
    const row = await db.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', channel.id).executeTakeFirstOrThrow()
    expect(row.owner_account_id).toBe(owner.accountId)
    expect(row.owner_account_id).not.toBe(admin.accountId)

    // Metadata is the manager line: Editor refused, Admin allowed.
    expect((await authed(editor, 'PATCH', `/v1/channels/${channel.id}`, {title: 'Hijack', expectedVersion: 1}, acting(org.actorId))).statusCode).toBe(403)
    const renamed = await authed(admin, 'PATCH', `/v1/channels/${channel.id}`, {title: 'Admin renamed', expectedVersion: 1}, acting(org.actorId))
    expect(renamed.statusCode, renamed.body).toBe(200)
    expect(renamed.json().data.title).toBe('Admin renamed')

    // Content is any live role: the Editor posts, polls, cancels and
    // deletes as the page, and the audit keeps the caller traceable.
    const message = await authed(editor, 'POST', `/v1/channels/${channel.id}/messages`, {kind: 'text', text: 'Editor announcement'}, acting(org.actorId))
    expect(message.statusCode, message.body).toBe(201)
    expect(message.json().data.authorActorId).toBe(org.actorId)
    const audit = await db.selectFrom('audit_events').selectAll()
      .where('event_type', '=', 'channel.message-created').where('resource_id', '=', message.json().data.id).executeTakeFirstOrThrow()
    expect(audit.actor_id).toBe(org.actorId)
    expect(audit.account_id).toBe(editor.accountId)
    const poll = await authed(editor, 'POST', `/v1/channels/${channel.id}/messages/${message.json().data.id}/poll`, pollBody(), acting(org.actorId))
    expect(poll.statusCode, poll.body).toBe(201)
    expect(poll.json().data.creatorActorId).toBe(org.actorId)
    const cancelled = await authed(editor, 'PATCH', `/v1/channels/${channel.id}/messages/${message.json().data.id}/poll`, {status: 'cancelled', expectedVersion: 1}, acting(org.actorId))
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    const spare = await authed(editor, 'POST', `/v1/channels/${channel.id}/messages`, {kind: 'text', text: 'Spare'}, acting(org.actorId))
    expect(spare.statusCode).toBe(201)
    expect((await authed(editor, 'DELETE', `/v1/channels/${channel.id}/messages/${spare.json().data.id}`, undefined, acting(org.actorId))).statusCode).toBe(200)

    // Neither role deletes the channel itself; it is still there after.
    expect((await authed(editor, 'DELETE', `/v1/channels/${channel.id}`, undefined, acting(org.actorId))).statusCode).toBe(403)
    expect((await authed(admin, 'DELETE', `/v1/channels/${channel.id}`, undefined, acting(org.actorId))).statusCode).toBe(403)
    expect((await authed(owner, 'GET', `/v1/channels/${channel.id}`)).statusCode).toBe(200)

    // Revocation fails closed on the very next content write and read.
    const revoked = await authed(owner, 'DELETE', `/v1/pages/${org.actorId}/roles/${editor.actorId}`)
    expect(revoked.statusCode, revoked.body).toBeLessThan(300)
    expect((await authed(editor, 'POST', `/v1/channels/${channel.id}/messages`, {kind: 'text', text: 'Stale'}, acting(org.actorId))).statusCode).toBe(403)
    expect((await authed(editor, 'GET', '/v1/channels?filter=owned', undefined, acting(org.actorId))).statusCode).toBe(403)
  })

  it('acting fails closed for strangers and anonymous, and engagement is refused not misattributed', async () => {
    const owner = await createVerifiedUser(`chan-fc-owner-${suffix}`, 'Fail Closed Owner')
    const stranger = await createVerifiedUser(`chan-fc-stranger-${suffix}`, 'Fail Closed Stranger')
    const org = await createPageIdentity(owner, `chan-fc-page-${suffix}`)
    const created = await authed(owner, 'POST', '/v1/channels', {title: 'Closed lines'}, acting(org.actorId))
    expect(created.statusCode, created.body).toBe(201)
    const channelId = created.json().data.id as string
    const message = await authed(owner, 'POST', `/v1/channels/${channelId}/messages`, {kind: 'text', text: 'Question'}, acting(org.actorId))
    const messageId = message.json().data.id as string
    const poll = await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll`, pollBody(), acting(org.actorId))
    expect(poll.statusCode, poll.body).toBe(201)

    // A stranger naming the page gets nothing: create, post, owned read.
    expect((await authed(stranger, 'POST', '/v1/channels', {title: 'No'}, acting(org.actorId))).statusCode).toBe(403)
    expect((await authed(stranger, 'POST', `/v1/channels/${channelId}/messages`, {kind: 'text', text: 'No'}, acting(org.actorId))).statusCode).toBe(403)
    expect((await authed(stranger, 'GET', '/v1/channels?filter=owned', undefined, acting(org.actorId))).statusCode).toBe(403)
    // Acting as another person, and acting with no session at all.
    expect((await authed(stranger, 'POST', '/v1/channels', {title: 'No'}, acting(owner.actorId))).statusCode).toBe(403)
    const anonymous = await app.inject({method: 'GET', url: '/v1/channels?filter=owned', headers: acting(org.actorId)})
    expect(anonymous.statusCode).toBe(401)
    // Public reads without a header are unchanged.
    expect((await anon('GET', `/v1/channels/${channelId}`)).statusCode).toBe(200)

    // Engagement with a non-primary header is a 403 with no row written
    // as anyone — not a silent primary follow/reaction/vote.
    const follow = await authed(owner, 'POST', `/v1/channels/${channelId}/follow`, undefined, acting(org.actorId))
    expect(follow.statusCode).toBe(403)
    expect(follow.json().error.code).toBe('FORBIDDEN')
    expect((await authed(stranger, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    expect((await authed(stranger, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: 'like'}, acting(org.actorId))).statusCode).toBe(403)
    expect((await authed(stranger, 'POST', `/v1/channels/${channelId}/messages/${messageId}/poll/vote`, {optionId: poll.json().data.options[0].id}, acting(org.actorId))).statusCode).toBe(403)
    expect(await db.selectFrom('greenfield_broadcast_channel_message_reactions').selectAll().where('message_id', '=', messageId).execute()).toHaveLength(0)
    expect(await db.selectFrom('greenfield_broadcast_channel_poll_votes').selectAll().where('poll_id', '=', poll.json().data.id).execute()).toHaveLength(0)
    const follows = await db.selectFrom('greenfield_broadcast_channel_follows').selectAll().where('channel_id', '=', channelId).execute()
    expect(follows.map(f => f.actor_id)).toEqual([stranger.actorId])

    // The header naming your own primary is the primary, and works.
    expect((await authed(stranger, 'POST', `/v1/channels/${channelId}/messages/${messageId}/react`, {type: 'like'}, acting(stranger.actorId))).statusCode).toBe(200)
  })
  // -- Notification preferences + fan-out (migration 193, S3) -------------

  const getPreference = (user: User, channelId: string) =>
    authed(user, 'GET', `/v1/channels/${channelId}/notification-preference`)
  const putPreference = (user: User, channelId: string, body: Record<string, unknown>) =>
    authed(user, 'PUT', `/v1/channels/${channelId}/notification-preference`, body)

  async function followWithPreference(follower: User, channelId: string, body: Record<string, unknown>) {
    const followed = await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)
    expect(followed.statusCode, followed.body).toBe(200)
    if (Object.keys(body).length > 0) {
      const set = await putPreference(follower, channelId, body)
      expect(set.statusCode, set.body).toBe(200)
    }
  }

  // The fan-out lives in the worker (outbox -> background job -> handler);
  // run the handler directly against the same test database, the shape
  // the outbox drain would build from the published event.
  async function runChannelFanOut(handler: 'message' | 'poll', channelId: string, messageId: string, pollId?: string) {
    const workerDb = createWorkerDb(databaseUrl!)
    try {
      const payload = {
        channelId, messageId, ...(pollId ? {pollId} : {}), kind: 'text',
        outboxId: randomUUID(), aggregateType: 'broadcastChannelMessage', aggregateId: messageId,
      }
      return handler === 'message'
        ? await handleChannelMessageCreated(workerDb, payload)
        : await handleChannelPollCreated(workerDb, payload)
    } finally {
      await workerDb.destroy()
    }
  }

  async function channelNotifications(recipientActorId: string, messageId: string) {
    return db.selectFrom('notifications').selectAll()
      .where('recipient_actor_id', '=', recipientActorId)
      .where('resource_type', '=', 'broadcast-channel-message')
      .where('resource_id', '=', messageId)
      .where('deleted_at', 'is', null).execute()
  }

  it('round-trips the per-follower notification preference and rides on the channel DTO', async () => {
    const owner = await createVerifiedUser(`chan-pref-owner-${suffix}`, 'Pref Owner')
    const follower = await createVerifiedUser(`chan-pref-fan-${suffix}`, 'Pref Fan')
    const channelId = await makeChannel(owner)
    const followed = await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)
    expect(followed.statusCode, followed.body).toBe(200)
    // Default preference: every announcement, not muted.
    expect(followed.json().data.notificationPreference).toEqual({channelId, level: 'all', muted: false})
    const initial = await getPreference(follower, channelId)
    expect(initial.statusCode, initial.body).toBe(200)
    expect(initial.json().data).toEqual({channelId, level: 'all', muted: false})

    const setLevel = await putPreference(follower, channelId, {level: 'highlights'})
    expect(setLevel.statusCode, setLevel.body).toBe(200)
    expect(setLevel.json().data).toEqual({channelId, level: 'highlights', muted: false})
    // Partial update: muting keeps the chosen level.
    const setMuted = await putPreference(follower, channelId, {muted: true})
    expect(setMuted.json().data).toEqual({channelId, level: 'highlights', muted: true})
    const after = await getPreference(follower, channelId)
    expect(after.json().data).toEqual({channelId, level: 'highlights', muted: true})

    // The channel DTO carries the viewer's preference for followers…
    const dto = await authed(follower, 'GET', `/v1/channels/${channelId}`)
    expect(dto.json().data.notificationPreference).toEqual({channelId, level: 'highlights', muted: true})
    // …and null for the owner and anonymous viewers.
    const ownerDto = await authed(owner, 'GET', `/v1/channels/${channelId}`)
    expect(ownerDto.json().data.notificationPreference).toBeNull()
    const anonDto = await anon('GET', `/v1/channels/${channelId}`)
    expect(anonDto.json().data.notificationPreference).toBeNull()

    const invalid = await putPreference(follower, channelId, {level: 'loud'})
    expect(invalid.statusCode, invalid.body).toBe(400)
  })

  it('refuses notification preferences to non-followers', async () => {
    const owner = await createVerifiedUser(`chan-pref2-owner-${suffix}`, 'Pref2 Owner')
    const stranger = await createVerifiedUser(`chan-pref2-stranger-${suffix}`, 'Pref2 Stranger')
    const channelId = await makeChannel(owner)
    expect((await getPreference(stranger, channelId)).statusCode).toBe(403)
    expect((await putPreference(stranger, channelId, {level: 'none'})).statusCode).toBe(403)
    // The owner cannot follow their own channel, so they hold no preference either.
    expect((await getPreference(owner, channelId)).statusCode).toBe(403)
    expect((await putPreference(owner, channelId, {muted: true})).statusCode).toBe(403)
    // Unfollowing removes the preference with the follows row.
    const follower = await createVerifiedUser(`chan-pref2-fan-${suffix}`, 'Pref2 Fan')
    await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)
    expect((await getPreference(follower, channelId)).statusCode).toBe(200)
    await authed(follower, 'DELETE', `/v1/channels/${channelId}/follow`)
    expect((await getPreference(follower, channelId)).statusCode).toBe(403)
  })

  it('fans a text announcement out to level=all followers only, once', async () => {
    const owner = await createVerifiedUser(`chan-fan-owner-${suffix}`, 'Fan Owner')
    const all = await createVerifiedUser(`chan-fan-all-${suffix}`, 'Fan All')
    const highlights = await createVerifiedUser(`chan-fan-hl-${suffix}`, 'Fan Highlights')
    const none = await createVerifiedUser(`chan-fan-none-${suffix}`, 'Fan None')
    const muted = await createVerifiedUser(`chan-fan-muted-${suffix}`, 'Fan Muted')
    const blocked = await createVerifiedUser(`chan-fan-blocked-${suffix}`, 'Fan Blocked')
    const channelId = await makeChannel(owner)
    await followWithPreference(all, channelId, {})
    await followWithPreference(highlights, channelId, {level: 'highlights'})
    await followWithPreference(none, channelId, {level: 'none'})
    await followWithPreference(muted, channelId, {muted: true})
    await followWithPreference(blocked, channelId, {})
    // A follower who blocked the owner sits inside the channels
    // visibility exclusion set and must not be notified.
    await db.insertInto('blocks').values({
      id: randomUUID(), blocker_actor_id: blocked.actorId, blocked_actor_id: owner.actorId,
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    }).execute()

    const messageId = await makeMessage(owner, channelId, {kind: 'text', text: 'Plain text announcement'})
    const result = await runChannelFanOut('message', channelId, messageId)
    expect(result.notified).toBe(1)
    const allRows = await channelNotifications(all.actorId, messageId)
    expect(allRows).toHaveLength(1)
    expect(allRows[0]).toMatchObject({
      type: 'channel', category: 'social', actor_id: owner.actorId,
      deep_link: `modula://channels/${channelId}`,
    })
    for (const user of [highlights, none, muted, blocked, owner]) {
      expect(await channelNotifications(user.actorId, messageId)).toHaveLength(0)
    }
    // At-least-once retry converges on the dedupe key: still one row,
    // and the owner is never self-notified.
    const retry = await runChannelFanOut('message', channelId, messageId)
    expect(retry.notified).toBe(0)
    expect(await channelNotifications(all.actorId, messageId)).toHaveLength(1)
  })

  it('fans media and poll announcements out to highlights followers too', async () => {
    const owner = await createVerifiedUser(`chan-fan2-owner-${suffix}`, 'Fan2 Owner')
    const all = await createVerifiedUser(`chan-fan2-all-${suffix}`, 'Fan2 All')
    const highlights = await createVerifiedUser(`chan-fan2-hl-${suffix}`, 'Fan2 Highlights')
    const channelId = await makeChannel(owner)
    await followWithPreference(all, channelId, {})
    await followWithPreference(highlights, channelId, {level: 'highlights'})

    // Media announcement: highlights qualifies.
    const photoId = await makeMessage(owner, channelId, {
      kind: 'photo',
      media: {kind: 'photo', url: 'https://cdn.modula.digital/fanout.jpg', mimeType: 'image/jpeg'},
    })
    await runChannelFanOut('message', channelId, photoId)
    expect(await channelNotifications(highlights.actorId, photoId)).toHaveLength(1)
    expect(await channelNotifications(all.actorId, photoId)).toHaveLength(1)

    // Poll announcement: the message lands as plain text first…
    const pollMessageId = await makeMessage(owner, channelId, {kind: 'text', text: 'Vote now'})
    await runChannelFanOut('message', channelId, pollMessageId)
    expect(await channelNotifications(highlights.actorId, pollMessageId)).toHaveLength(0)
    expect(await channelNotifications(all.actorId, pollMessageId)).toHaveLength(1)
    // …and attaching the poll notifies highlights followers, without a
    // second row for the level=all follower (shared dedupe key).
    const poll = await createPoll(owner, channelId, pollMessageId)
    expect(poll.statusCode, poll.body).toBe(201)
    await runChannelFanOut('poll', channelId, pollMessageId, poll.json().data.id)
    expect(await channelNotifications(highlights.actorId, pollMessageId)).toHaveLength(1)
    expect(await channelNotifications(all.actorId, pollMessageId)).toHaveLength(1)
  })

  it('pins one announcement per channel: owner-only, pinned first, pinning replaces (migration 191)', async () => {
    const owner = await createVerifiedUser(`chan-pin-owner-${suffix}`, 'Pin Owner')
    const follower = await createVerifiedUser(`chan-pin-fan-${suffix}`, 'Pin Fan')
    const stranger = await createVerifiedUser(`chan-pin-stranger-${suffix}`, 'Pin Stranger')
    const channelId = await makeChannel(owner)
    const first = await makeMessage(owner, channelId, {kind: 'text', text: 'First announcement'})
    const second = await makeMessage(owner, channelId, {kind: 'text', text: 'Second announcement'})
    const third = await makeMessage(owner, channelId, {kind: 'text', text: 'Third announcement'})

    // Fresh messages are unpinned, listed newest-first.
    const initial = await anon('GET', `/v1/channels/${channelId}/messages`)
    expect(initial.statusCode, initial.body).toBe(200)
    expect(initial.json().data.items.map((m: any) => m.id)).toEqual([third, second, first])
    expect(initial.json().data.items.every((m: any) => m.pinnedAt === null)).toBe(true)

    // Followers and strangers cannot pin or unpin: an owner manage action.
    expect((await authed(follower, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    expect((await authed(follower, 'POST', `/v1/channels/${channelId}/messages/${first}/pin`)).statusCode).toBe(403)
    expect((await authed(stranger, 'POST', `/v1/channels/${channelId}/messages/${first}/pin`)).statusCode).toBe(403)
    expect((await authed(follower, 'DELETE', `/v1/channels/${channelId}/messages/${first}/pin`)).statusCode).toBe(403)

    // The owner pins the oldest announcement; it now leads the list.
    const pinned = await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${first}/pin`)
    expect(pinned.statusCode, pinned.body).toBe(200)
    expect(pinned.json().data.id).toBe(first)
    expect(typeof pinned.json().data.pinnedAt).toBe('string')
    const afterPin = await anon('GET', `/v1/channels/${channelId}/messages`)
    expect(afterPin.json().data.items.map((m: any) => m.id)).toEqual([first, third, second])

    // Pinning a second announcement replaces the first pin (single-pin).
    const repinned = await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${second}/pin`)
    expect(repinned.statusCode, repinned.body).toBe(200)
    const afterRepin = await anon('GET', `/v1/channels/${channelId}/messages`)
    const items = afterRepin.json().data.items
    expect(items.map((m: any) => m.id)).toEqual([second, third, first])
    expect(items.filter((m: any) => m.pinnedAt !== null).map((m: any) => m.id)).toEqual([second])

    // Paging across the pin boundary: page 1 is the pin plus the newest,
    // page 2 continues newest-first with no repeats.
    const page1 = await anon('GET', `/v1/channels/${channelId}/messages?limit=2`)
    expect(page1.json().data.items.map((m: any) => m.id)).toEqual([second, third])
    expect(page1.json().data.hasMore).toBe(true)
    const page2 = await anon('GET', `/v1/channels/${channelId}/messages?limit=2&cursor=${page1.json().data.nextCursor}`)
    expect(page2.json().data.items.map((m: any) => m.id)).toEqual([first])
    expect(page2.json().data.hasMore).toBe(false)

    // Unpinning restores plain newest-first order; unpin is idempotent.
    const unpinned = await authed(owner, 'DELETE', `/v1/channels/${channelId}/messages/${second}/pin`)
    expect(unpinned.statusCode, unpinned.body).toBe(200)
    expect(unpinned.json().data.pinnedAt).toBeNull()
    expect((await authed(owner, 'DELETE', `/v1/channels/${channelId}/messages/${second}/pin`)).statusCode).toBe(200)
    const afterUnpin = await anon('GET', `/v1/channels/${channelId}/messages`)
    expect(afterUnpin.json().data.items.map((m: any) => m.id)).toEqual([third, second, first])
  })

  it('refuses to pin a deleted or other-channel announcement (migration 191)', async () => {
    const owner = await createVerifiedUser(`chan-pin2-owner-${suffix}`, 'Pin Two Owner')
    const channelId = await makeChannel(owner)
    const otherChannelId = await makeChannel(owner)
    const messageId = await makeMessage(owner, channelId, {kind: 'text', text: 'Pin me not'})
    const otherMessageId = await makeMessage(owner, otherChannelId, {kind: 'text', text: 'Other channel'})

    // A message id under the wrong channel is a 404, not a cross-channel pin.
    expect((await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${otherMessageId}/pin`)).statusCode).toBe(404)

    // A deleted announcement cannot be pinned; deleting a pinned
    // announcement clears the pin so a new one can be pinned after it.
    const pinned = await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${messageId}/pin`)
    expect(pinned.statusCode, pinned.body).toBe(200)
    expect((await authed(owner, 'DELETE', `/v1/channels/${channelId}/messages/${messageId}`)).statusCode).toBe(200)
    expect((await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${messageId}/pin`)).statusCode).toBe(404)
    const replacement = await makeMessage(owner, channelId, {kind: 'text', text: 'Replacement'})
    expect((await authed(owner, 'POST', `/v1/channels/${channelId}/messages/${replacement}/pin`)).statusCode).toBe(200)
  })
})
