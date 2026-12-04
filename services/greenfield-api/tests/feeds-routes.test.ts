import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {AttachmentService} from '../src/domains/attachments/service.js'
import {PostWriteService} from '../src/domains/posts/writes.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Feeds Phase 1 PR 3: the /v1/feeds routes (My Feeds, items, pin/unpin,
// like), the /v1/feed/home aliases, and the 124 feed_likes migration.
// Service-level resolution, pin order and blocks/mutes are covered by
// feeds-service.test.ts; this file covers the HTTP surface.
describeIfDb('Feeds Phase 1 routes', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let attachments: AttachmentService
  let postWrites: PostWriteService
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-feeds-routes-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4048'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4048'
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
    attachments = new AttachmentService(db, config)
    postWrites = new PostWriteService(db, config)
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

  const anon = (method: string, url: string) => app.inject({method: method as never, url})

  async function createPost(user: User, text: string, feedMode: 'following' | 'forYou' | 'modules'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: feedMode,
      idempotencyKey: `feeds-routes-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  /** A real ready video post, via the attachment service (POST-04 pattern). */
  async function createVideoPost(user: User, text: string): Promise<string> {
    const video = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
    const upload = await attachments.createUpload(user.accountId, {filename: 'reel.mp4', mimeType: 'video/mp4', size: video.length})
    await attachments.upload(user.accountId, upload.uploadId, video)
    const post = await postWrites.create(user.actorId, {
      text,
      audience: 'public',
      content: [{type: 'video', attachmentId: upload.attachmentId}],
    })
    expect(post.content?.[0]?.attachment.status).toBe('ready')
    return post.id
  }

  /** Collect every item id from a cursor-paged items endpoint. */
  async function collectItemIds(user: User | null, url: string, limit: number): Promise<string[]> {
    const seen: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 30; pageNo += 1) {
      const query = `limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const res = user ? await authed(user, 'GET', `${url}?${query}`) : await anon('GET', `${url}?${query}`)
      expect(res.statusCode, res.body).toBe(200)
      const data = res.json().data
      for (const item of data.items) {
        const id = (item.payload?.id ?? item.id) as string
        if (!seen.includes(id)) seen.push(id)
      }
      if (!data.hasMore) break
      expect(data.nextCursor).not.toBeNull()
      cursor = data.nextCursor
    }
    return seen
  }

  it('applies migration 124 (tip 137) and creates greenfield_feed_likes', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('137')

    const table = await db.selectFrom('greenfield_feed_likes').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(table.count)).toBeGreaterThanOrEqual(0)
  })

  it('GET /v1/feeds lists the six built-ins unpinned for anonymous callers', async () => {
    const res = await anon('GET', '/v1/feeds')
    expect(res.statusCode).toBe(200)
    const feeds = res.json().data
    expect(feeds.map((feed: {id: string}) => feed.id)).toEqual(['discover', 'following', 'for-you', 'video', 'modules', 'week-summary'])
    for (const feed of feeds) {
      expect(feed).toMatchObject({
        author: 'Modula',
        likeCount: 0,
        liked: false,
        installCount: null,
        pinned: false,
        installed: true,
      })
      expect(typeof feed.title).toBe('string')
      expect(typeof feed.description).toBe('string')
      expect(['curated', 'following', 'algorithmic', 'video', 'topic']).toContain(feed.kind)
    }
  })

  it('GET /v1/feeds orders pinned feeds first in pin order', async () => {
    const user = await createVerifiedUser(`frpa${suffix}`.slice(0, 20), 'Feeds Routes Pins User')
    const pinVideo = await authed(user, 'POST', '/v1/feeds/video/pin', {})
    expect(pinVideo.statusCode, pinVideo.body).toBe(200)
    expect(pinVideo.json().data).toMatchObject({feedId: 'video', position: 0, installed: true})
    const pinForYou = await authed(user, 'POST', '/v1/feeds/for-you/pin', {})
    expect(pinForYou.statusCode, pinForYou.body).toBe(200)
    expect(pinForYou.json().data).toMatchObject({feedId: 'for-you', position: 1})
    const res = await authed(user, 'GET', '/v1/feeds')
    expect(res.statusCode).toBe(200)
    const feeds = res.json().data
    expect(feeds.map((feed: {id: string}) => feed.id)).toEqual(['video', 'for-you', 'discover', 'following', 'modules', 'week-summary'])
    expect(feeds.map((feed: {pinned: boolean}) => feed.pinned)).toEqual([true, true, false, false, false, false])
    // Anonymous callers still see the canonical order, nothing pinned.
    const anonRes = await anon('GET', '/v1/feeds')
    expect(anonRes.json().data.map((feed: {id: string}) => feed.id)).toEqual(['discover', 'following', 'for-you', 'video', 'modules', 'week-summary'])
  })

  it('pin/unpin round-trips over HTTP; unknown feeds 404; anon gets 401', async () => {
    const user = await createVerifiedUser(`frpu${suffix}`.slice(0, 20), 'Feeds Routes Pin User')
    const pinned = await authed(user, 'POST', '/v1/feeds/discover/pin', {})
    expect(pinned.statusCode, pinned.body).toBe(200)
    expect(pinned.json().data).toMatchObject({feedId: 'discover', moduleId: null})
    // Re-pin is idempotent — the original position is kept.
    const repinned = await authed(user, 'POST', '/v1/feeds/discover/pin', {})
    expect(repinned.statusCode).toBe(200)
    expect(repinned.json().data.position).toBe(pinned.json().data.position)
    const unpinned = await authed(user, 'DELETE', '/v1/feeds/discover/pin')
    expect(unpinned.statusCode, unpinned.body).toBe(200)
    expect(unpinned.json().data).toEqual({feedId: 'discover', unpinned: true})
    const unpinnedAgain = await authed(user, 'DELETE', '/v1/feeds/discover/pin')
    expect(unpinnedAgain.json().data).toEqual({feedId: 'discover', unpinned: false})
    const unknownPin = await authed(user, 'POST', '/v1/feeds/popular-with-friends/pin', {})
    expect(unknownPin.statusCode).toBe(404)
    expect(unknownPin.json().error.code).toBe('NOT_FOUND')
    const unknownUnpin = await authed(user, 'DELETE', '/v1/feeds/no-such-feed/pin')
    expect(unknownUnpin.statusCode).toBe(404)
    const anonPin = await anon('POST', '/v1/feeds/discover/pin')
    expect(anonPin.statusCode).toBe(401)
    expect(anonPin.json().error.code).toBe('UNAUTHENTICATED')
  })

  it('like/unlike round-trips with counts; unknown feeds 404; anon gets 401', async () => {
    const alpha = await createVerifiedUser(`frla${suffix}`.slice(0, 20), 'Feeds Routes Like Alpha')
    const beta = await createVerifiedUser(`frlb${suffix}`.slice(0, 20), 'Feeds Routes Like Beta')
    const liked = await authed(alpha, 'POST', '/v1/feeds/for-you/like', {})
    expect(liked.statusCode, liked.body).toBe(200)
    expect(liked.json().data).toEqual({feedId: 'for-you', liked: true, likeCount: 1})
    const likedAgain = await authed(alpha, 'POST', '/v1/feeds/for-you/like', {})
    expect(likedAgain.json().data).toEqual({feedId: 'for-you', liked: true, likeCount: 1})
    const betaLiked = await authed(beta, 'POST', '/v1/feeds/for-you/like', {})
    expect(betaLiked.json().data).toEqual({feedId: 'for-you', liked: true, likeCount: 2})
    const alphaFeeds = await authed(alpha, 'GET', '/v1/feeds')
    const forYouAlpha = alphaFeeds.json().data.find((feed: {id: string}) => feed.id === 'for-you')
    expect(forYouAlpha).toMatchObject({likeCount: 2, liked: true})
    const betaFeeds = await authed(beta, 'GET', '/v1/feeds')
    const forYouBeta = betaFeeds.json().data.find((feed: {id: string}) => feed.id === 'for-you')
    expect(forYouBeta).toMatchObject({likeCount: 2, liked: true})
    const unliked = await authed(alpha, 'DELETE', '/v1/feeds/for-you/like')
    expect(unliked.statusCode, unliked.body).toBe(200)
    expect(unliked.json().data).toEqual({feedId: 'for-you', liked: false, likeCount: 1})
    const unlikedAgain = await authed(alpha, 'DELETE', '/v1/feeds/for-you/like')
    expect(unlikedAgain.json().data).toEqual({feedId: 'for-you', liked: false, likeCount: 1})
    const betaUnliked = await authed(beta, 'DELETE', '/v1/feeds/for-you/like')
    expect(betaUnliked.json().data).toEqual({feedId: 'for-you', liked: false, likeCount: 0})
    const unknownLike = await authed(alpha, 'POST', '/v1/feeds/no-such-feed/like', {})
    expect(unknownLike.statusCode).toBe(404)
    expect(unknownLike.json().error.code).toBe('NOT_FOUND')
    const anonLike = await anon('POST', '/v1/feeds/for-you/like')
    expect(anonLike.statusCode).toBe(401)
    expect(anonLike.json().error.code).toBe('UNAUTHENTICATED')
  })

  it('GET /v1/feeds/:feedId/items pages following with cursor round-trip', async () => {
    const alpha = await createVerifiedUser(`frfa${suffix}`.slice(0, 20), 'Feeds Routes Following Alpha')
    const beta = await createVerifiedUser(`frfb${suffix}`.slice(0, 20), 'Feeds Routes Following Beta')
    const first = await createPost(alpha, `Feeds routes following first ${suffix}`, 'following')
    const second = await createPost(alpha, `Feeds routes following second ${suffix}`, 'following')
    const third = await createPost(alpha, `Feeds routes following third ${suffix}`, 'following')
    const follow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    const firstPage = await authed(beta, 'GET', '/v1/feeds/following/items?limit=2')
    expect(firstPage.statusCode, firstPage.body).toBe(200)
    expect(firstPage.json().data).toMatchObject({feedId: 'following', ranking: 'chrono', hasMore: true})
    expect(firstPage.json().data.nextCursor).not.toBeNull()
    const seen = await collectItemIds(beta, '/v1/feeds/following/items', 1)
    expect([first, second, third].every(id => seen.includes(id))).toBe(true)
    expect(new Set(seen).size).toBe(seen.length)
    // Newest first: the third post leads.
    expect(seen[0]).toBe(third)
    // Signed-out following is empty (home-feed convention).
    const signedOut = await anon('GET', '/v1/feeds/following/items?limit=50')
    expect(signedOut.statusCode).toBe(200)
    expect(signedOut.json().data.items).toEqual([])
  })

  it('GET /v1/feeds/:feedId/items pages for-you and modules with cursor round-trip', async () => {
    const alpha = await createVerifiedUser(`frma${suffix}`.slice(0, 20), 'Feeds Routes Modes Alpha')
    const beta = await createVerifiedUser(`frmb${suffix}`.slice(0, 20), 'Feeds Routes Modes Beta')
    const forYouA = await createPost(alpha, `Feeds routes for-you A ${suffix}`, 'forYou')
    const forYouB = await createPost(alpha, `Feeds routes for-you B ${suffix}`, 'forYou')
    const modulesA = await createPost(alpha, `Feeds routes modules A ${suffix}`, 'modules')
    const modulesB = await createPost(alpha, `Feeds routes modules B ${suffix}`, 'modules')
    // One like each (+2 ranking-v1 score) separates these posts from the
    // zero-engagement following-feed posts that share the for-you candidate
    // set. Ranked cursors are v2 frozen-reference cursors now, so a page
    // boundary between two posts created milliseconds apart can no longer
    // skip (or duplicate) a post; the gap here is belt-and-braces.
    for (const postId of [forYouA, forYouB]) {
      const liked = await authed(beta, 'POST', `/v1/posts/${postId}/like`)
      expect(liked.statusCode).toBe(200)
    }
    const forYouSeen = await collectItemIds(beta, '/v1/feeds/for-you/items', 2)
    expect([forYouA, forYouB].every(id => forYouSeen.includes(id))).toBe(true)
    // The for-you nextCursor is a v2 frozen-reference cursor.
    const firstPage = await authed(beta, 'GET', '/v1/feeds/for-you/items?limit=1')
    expect(firstPage.statusCode).toBe(200)
    expect(firstPage.json().data.nextCursor).not.toBeNull()
    const v2 = JSON.parse(Buffer.from(firstPage.json().data.nextCursor as string, 'base64url').toString('utf8')) as {v?: number; ref?: string; score?: number}
    expect(v2.v).toBe(2)
    expect(typeof v2.ref).toBe('string')
    expect(typeof v2.score).toBe('number')
    const modulesSeen = await collectItemIds(beta, '/v1/feeds/modules/items', 1)
    expect([modulesA, modulesB].every(id => modulesSeen.includes(id))).toBe(true)
    // For-you and modules are publicly readable: anonymous callers see them too.
    const anonForYou = await anon('GET', '/v1/feeds/for-you/items?limit=50')
    expect(anonForYou.statusCode).toBe(200)
    expect(anonForYou.json().data.items.map((item: {id: string}) => item.id)).toContain(forYouA)
    const anonModules = await anon('GET', '/v1/feeds/modules/items?limit=50')
    expect(anonModules.json().data.items.map((item: {id: string}) => item.id)).toContain(modulesA)
    // Ranked for-you items carry their ranking-v1 score.
    const ranked = anonForYou.json().data.items.find((item: {id: string}) => item.id === forYouA)
    expect(ranked).toMatchObject({kind: 'post'})
    expect(typeof ranked.rankScore).toBe('number')
  })

  it('GET /v1/feeds/:feedId/items pages video and discover', async () => {
    const alpha = await createVerifiedUser(`frva${suffix}`.slice(0, 20), 'Feeds Routes Video Alpha')
    const beta = await createVerifiedUser(`frvb${suffix}`.slice(0, 20), 'Feeds Routes Video Beta')
    const first = await createVideoPost(alpha, `Feeds routes video first ${suffix}`)
    const second = await createVideoPost(alpha, `Feeds routes video second ${suffix}`)
    const videoSeen = await collectItemIds(beta, '/v1/feeds/video/items', 1)
    expect([first, second].every(id => videoSeen.includes(id))).toBe(true)
    const topicId = `feeds-routes-topic-${suffix}`
    const now = new Date()
    await db.insertInto('trending_topics').values({
      id: topicId, label: `Feeds Routes Topic ${suffix}`, post_count: 999999,
      created_at: now, updated_at: now, deleted_at: null,
    }).execute()
    const discoverSeen = await collectItemIds(beta, '/v1/feeds/discover/items', 2)
    expect(discoverSeen).toContain(topicId)
  })

  it('GET /v1/feeds/:feedId/items enforces blocks at the route', async () => {
    const alpha = await createVerifiedUser(`frba${suffix}`.slice(0, 20), 'Feeds Routes Block Alpha')
    const beta = await createVerifiedUser(`frbb${suffix}`.slice(0, 20), 'Feeds Routes Block Beta')
    const postId = await createPost(alpha, `Feeds routes block post ${suffix}`, 'following')
    const follow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    const hasPost = async () => (await collectItemIds(beta, '/v1/feeds/following/items', 50)).includes(postId)
    expect(await hasPost()).toBe(true)
    const blocked = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/block`)
    expect(blocked.statusCode).toBe(200)
    expect(await hasPost()).toBe(false)
  })

  it('GET /v1/feeds/:feedId/items 404s unknown feeds and rejects bogus cursors', async () => {
    const user = await createVerifiedUser(`frua${suffix}`.slice(0, 20), 'Feeds Routes Unknown User')
    const unknown = await authed(user, 'GET', '/v1/feeds/no-such-feed/items')
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json().error.code).toBe('NOT_FOUND')
    const bogus = await authed(user, 'GET', '/v1/feeds/for-you/items?cursor=bogus')
    expect(bogus.statusCode).toBe(400)
    expect(bogus.json().error.code).toBe('VALIDATION_FAILED')
    const badLimit = await authed(user, 'GET', '/v1/feeds/for-you/items?limit=0')
    expect(badLimit.statusCode).toBe(400)
    expect(badLimit.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('GET /v1/feed/home modes return identical results to the feed items endpoints', async () => {
    const alpha = await createVerifiedUser(`frha${suffix}`.slice(0, 20), 'Feeds Routes Home Alpha')
    const beta = await createVerifiedUser(`frhb${suffix}`.slice(0, 20), 'Feeds Routes Home Beta')
    const followingPost = await createPost(alpha, `Feeds routes home following ${suffix}`, 'following')
    const forYouPost = await createPost(alpha, `Feeds routes home for-you ${suffix}`, 'forYou')
    const modulesPost = await createPost(alpha, `Feeds routes home modules ${suffix}`, 'modules')
    const follow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    const cases = [
      {mode: 'following', feedId: 'following', postId: followingPost},
      {mode: 'forYou', feedId: 'for-you', postId: forYouPost},
      {mode: 'modules', feedId: 'modules', postId: modulesPost},
    ] as const
    for (const {mode, feedId, postId} of cases) {
      const home = await authed(beta, 'GET', `/v1/feed/home?mode=${mode}&limit=50`)
      expect(home.statusCode, home.body).toBe(200)
      const homeIds = home.json().data.items.map((item: {id: string}) => item.id)
      expect(homeIds).toContain(postId)
      const viaFeed = await authed(beta, 'GET', `/v1/feeds/${feedId}/items?limit=50`)
      expect(viaFeed.statusCode, viaFeed.body).toBe(200)
      const feedIds = viaFeed.json().data.items.map((item: {payload?: {id?: string}; id: string}) => item.payload?.id ?? item.id)
      expect(feedIds).toContain(postId)
      // Same post set in both shapes (the alias resolves to the same feed).
      expect([...homeIds].sort()).toEqual([...feedIds].sort())
      // The home shape is unchanged: plain post DTOs plus rankingVersion.
      expect(typeof home.json().data.rankingVersion).toBe('string')
      expect(home.json().data.items[0]).not.toHaveProperty('payload')
    }
    // /v1/feed/home?mode=forYou mints the same v2 frozen-reference cursor.
    const homeFirst = await authed(beta, 'GET', '/v1/feed/home?mode=forYou&limit=1')
    expect(homeFirst.statusCode).toBe(200)
    expect(homeFirst.json().data.nextCursor).not.toBeNull()
    const homeV2 = JSON.parse(Buffer.from(homeFirst.json().data.nextCursor as string, 'base64url').toString('utf8')) as {v?: number; ref?: string}
    expect(homeV2.v).toBe(2)
    expect(typeof homeV2.ref).toBe('string')
  })
})
