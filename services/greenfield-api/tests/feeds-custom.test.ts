import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {AttachmentService} from '../src/domains/attachments/service.js'
import {PostWriteService} from '../src/domains/posts/writes.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Feeds P3 (custom feeds, migration 136): the /v1/feeds create/update/
// delete/follow/detail routes, custom-feed item resolution (profiles,
// following, hashtags, topics, keywords; chrono + ranking-v1), pins,
// likes and follows on custom feeds.
describeIfDb('Feeds P3 custom feeds', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let attachments: AttachmentService
  let postWrites: PostWriteService
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-feeds-custom-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4049'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4049'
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

  async function createPost(user: User, text: string, feedMode: 'following' | 'forYou' | 'modules' = 'forYou'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: feedMode,
      idempotencyKey: `feeds-custom-${suffix}-${randomUUID()}`,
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

  async function createFeed(user: User, body: unknown): Promise<{status: number; data: any; json: any; raw: string}> {
    const res = await authed(user, 'POST', '/v1/feeds', body)
    return {status: res.statusCode, data: res.json().data, json: res.json(), raw: res.body}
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

  it('applies migration 136 and creates the custom-feed tables', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    // The shared primary database tip is 160 on this branch (141 plus the 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 157, 158, 159 and 160 migrations); this pins the tip, not 136 itself.
    expect(version.value).toBe('187')
    for (const table of ['greenfield_custom_feeds', 'greenfield_custom_feed_follows']) {
      const count = await db.selectFrom(table as never).select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
      expect(Number(count.count)).toBeGreaterThanOrEqual(0)
    }
  })

  it('POST /v1/feeds creates a hashtag feed with a normalized definition', async () => {
    const alpha = await createVerifiedUser(`cf-alpha-${suffix}`, 'Custom Alpha')
    const created = await createFeed(alpha, {
      title: '  Photo feed  ',
      description: 'All the photos',
      definition: {rules: [{type: 'hashtags', tags: ['#Photo', 'photo', 'TRAVEL']}], ranking: 'chrono'},
    })
    expect(created.status, created.raw).toBe(201)
    expect(created.data).toMatchObject({
      title: 'Photo feed',
      description: 'All the photos',
      kind: 'topic',
      ranking: 'chrono',
      ownerAccountId: alpha.accountId,
      ownerHandle: `@cf-alpha-${suffix}`,
      likeCount: 0,
      liked: false,
      followerCount: 0,
      followed: false,
      pinned: false,
      installed: true,
    })
    expect(created.data.definition).toEqual({rules: [{type: 'hashtags', tags: ['photo', 'travel']}], ranking: 'chrono'})
    expect(typeof created.data.id).toBe('string')
    expect(typeof created.data.createdAt).toBe('string')
  })

  it('POST /v1/feeds rejects invalid definitions', async () => {
    const alpha = await createVerifiedUser(`cf-valid-${suffix}`, 'Custom Valid')
    const bad: Array<[string, unknown]> = [
      ['empty rules', {title: 'x', definition: {rules: []}}],
      ['ranking-v2', {title: 'x', definition: {rules: [{type: 'following'}], ranking: 'ranking-v2'}}],
      ['unknown top-level field', {title: 'x', definition: {rules: [{type: 'following'}]}, owner: 'nobody'}],
      ['unknown rule type', {title: 'x', definition: {rules: [{type: 'nope'}]}}],
      ['missing title', {definition: {rules: [{type: 'following'}]}}],
      ['empty title', {title: '   ', definition: {rules: [{type: 'following'}]}}],
      ['bad tag', {title: 'x', definition: {rules: [{type: 'hashtags', tags: ['foo bar']}]}}],
      ['empty keyword', {title: 'x', definition: {rules: [{type: 'keywords', terms: ['  ']}]}}],
      ['languages filter', {title: 'x', definition: {rules: [{type: 'following'}], filters: {languages: ['en']}}}],
      ['unknown filter', {title: 'x', definition: {rules: [{type: 'following'}], filters: {surprise: true}}}],
    ]
    for (const [name, body] of bad) {
      const res = await createFeed(alpha, body)
      expect(res.status, `${name}: ${res.raw}`).toBe(400)
      expect(res.json.error.code).toBe('VALIDATION_FAILED')
    }
    const anonRes = await anon('POST', '/v1/feeds')
    expect([400, 401]).toContain(anonRes.statusCode)
  })

  it('GET /v1/feeds/:feedId is the public shared-link target', async () => {
    const alpha = await createVerifiedUser(`cf-detail-${suffix}`, 'Custom Detail')
    const created = await createFeed(alpha, {
      title: 'Detail feed',
      definition: {rules: [{type: 'keywords', terms: ['modula']}]},
    })
    expect(created.status).toBe(201)
    const anonRes = await anon('GET', `/v1/feeds/${created.data.id}`)
    expect(anonRes.statusCode).toBe(200)
    expect(anonRes.json().data).toMatchObject({id: created.data.id, title: 'Detail feed', followed: false})
    const missing = await anon('GET', '/v1/feeds/does-not-exist')
    expect(missing.statusCode).toBe(404)
    const builtIn = await anon('GET', '/v1/feeds/for-you')
    expect(builtIn.statusCode).toBe(200)
    expect(builtIn.json().data.id).toBe('for-you')
  })
  it('hashtag items match #tag exactly, case-insensitively, and skip longer tags', async () => {
    const alpha = await createVerifiedUser(`cf-tag-a-${suffix}`, 'Tag Alpha')
    const beta = await createVerifiedUser(`cf-tag-b-${suffix}`, 'Tag Beta')
    const tag = `photo${suffix}`
    const match = await createPost(alpha, `Sunset #${tag} over the sea`)
    const upper = await createPost(beta, `Another #${tag.toUpperCase()} shot`)
    const longer = await createPost(alpha, `Not this #${tag}graphy one`)
    const plain = await createPost(beta, 'No hashtag here at all')
    const feed = await createFeed(alpha, {
      title: 'Photos',
      definition: {rules: [{type: 'hashtags', tags: [tag]}]},
    })
    expect(feed.status).toBe(201)
    const ids = await collectItemIds(alpha, `/v1/feeds/${feed.data.id}/items`, 50)
    expect(ids).toContain(match)
    expect(ids).toContain(upper)
    expect(ids).not.toContain(longer)
    expect(ids).not.toContain(plain)
  })

  it('topics match #topic posts and keywords match substrings', async () => {
    const alpha = await createVerifiedUser(`cf-topic-${suffix}`, 'Topic Alpha')
    const beta = await createVerifiedUser(`cf-topic-b-${suffix}`, 'Topic Beta')
    const topic = `sailing${suffix}`
    const topicPost = await createPost(alpha, `Out #${topic} today`)
    const keywordPost = await createPost(beta, `Modula is a modular platform`)
    const other = await createPost(beta, 'Nothing relevant here')
    const topicFeed = await createFeed(alpha, {
      title: 'Topics',
      definition: {rules: [{type: 'topics', topics: [topic]}]},
    })
    expect((await collectItemIds(alpha, `/v1/feeds/${topicFeed.data.id}/items`, 50))).toEqual([topicPost])
    const keywordFeed = await createFeed(alpha, {
      title: 'Keywords',
      definition: {rules: [{type: 'keywords', terms: ['MODULA']}]},
    })
    const keywordIds = await collectItemIds(alpha, `/v1/feeds/${keywordFeed.data.id}/items`, 50)
    expect(keywordIds).toContain(keywordPost)
    expect(keywordIds).not.toContain(topicPost)
    expect(keywordIds).not.toContain(other)
  })

  it('profiles items carry only that author; following items are viewer-scoped', async () => {
    const alpha = await createVerifiedUser(`cf-prof-a-${suffix}`, 'Prof Alpha')
    const beta = await createVerifiedUser(`cf-prof-b-${suffix}`, 'Prof Beta')
    const gamma = await createVerifiedUser(`cf-prof-c-${suffix}`, 'Prof Gamma')
    const alphaPost = await createPost(alpha, `Alpha post ${suffix}`)
    const betaPost = await createPost(beta, `Beta post ${suffix}`)
    const profilesFeed = await createFeed(alpha, {
      title: 'Alpha only',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.actorId]}]},
    })
    const profileIds = await collectItemIds(alpha, `/v1/feeds/${profilesFeed.data.id}/items`, 50)
    expect(profileIds).toContain(alphaPost)
    expect(profileIds).not.toContain(betaPost)
    const followingFeed = await createFeed(alpha, {
      title: 'Following',
      definition: {rules: [{type: 'following'}]},
    })
    // Before beta follows anyone, the following feed is empty for beta.
    expect(await collectItemIds(beta, `/v1/feeds/${followingFeed.data.id}/items`, 50)).toEqual([])
    const follow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    const followedIds = await collectItemIds(beta, `/v1/feeds/${followingFeed.data.id}/items`, 50)
    expect(followedIds).toContain(alphaPost)
    expect(followedIds).not.toContain(betaPost)
    // Anonymous viewers see nothing from a following-only feed.
    expect(await collectItemIds(null, `/v1/feeds/${followingFeed.data.id}/items`, 50)).toEqual([])
    void gamma
  })

  it('profiles rules stored with PROFILE ids heal at resolution (legacy client form)', async () => {
    const alpha = await createVerifiedUser(`cf-heal-a-${suffix}`, 'Heal Alpha')
    const beta = await createVerifiedUser(`cf-heal-b-${suffix}`, 'Heal Beta')
    const alphaPost = await createPost(alpha, `Heal alpha post ${suffix}`)
    const betaPost = await createPost(beta, `Heal beta post ${suffix}`)
    // Clients built before the profile DTO carried actorId stored the
    // PROFILE id (profile-<accountId>) in profiles rules -- the only id
    // the profile payload exposed. Resolution translates ids through the
    // profiles table, so the stored feed resolves its author with no
    // data migration, and the stored definition is served unchanged.
    const legacyFeed = await createFeed(alpha, {
      title: 'Legacy profile ids',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.profileId]}]},
    })
    expect(legacyFeed.status, legacyFeed.raw).toBe(201)
    expect(legacyFeed.data.definition.rules[0].actorIds).toEqual([alpha.profileId])
    const legacyIds = await collectItemIds(alpha, `/v1/feeds/${legacyFeed.data.id}/items`, 50)
    expect(legacyIds).toContain(alphaPost)
    expect(legacyIds).not.toContain(betaPost)
    // The ranked branch resolves through the same listCustomFeed path.
    const legacyRanked = await createFeed(alpha, {
      title: 'Legacy profile ids ranked',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.profileId]}], ranking: 'ranking-v1'},
    })
    expect(legacyRanked.status, legacyRanked.raw).toBe(201)
    const rankedIds = await collectItemIds(alpha, `/v1/feeds/${legacyRanked.data.id}/items`, 50)
    expect(rankedIds).toContain(alphaPost)
    expect(rankedIds).not.toContain(betaPost)
  })

  it('profiles rules may mix profile ids and actor ids', async () => {
    const alpha = await createVerifiedUser(`cf-mix-a-${suffix}`, 'Mix Alpha')
    const beta = await createVerifiedUser(`cf-mix-b-${suffix}`, 'Mix Beta')
    const gamma = await createVerifiedUser(`cf-mix-c-${suffix}`, 'Mix Gamma')
    const alphaPost = await createPost(alpha, `Mix alpha post ${suffix}`)
    const betaPost = await createPost(beta, `Mix beta post ${suffix}`)
    const gammaPost = await createPost(gamma, `Mix gamma post ${suffix}`)
    const mixedFeed = await createFeed(alpha, {
      title: 'Mixed ids',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.profileId, beta.actorId]}]},
    })
    expect(mixedFeed.status, mixedFeed.raw).toBe(201)
    const mixedIds = await collectItemIds(alpha, `/v1/feeds/${mixedFeed.data.id}/items`, 50)
    expect(mixedIds).toContain(alphaPost)
    expect(mixedIds).toContain(betaPost)
    expect(mixedIds).not.toContain(gammaPost)
  })

  it('profile DTO carries actorId alongside the profile id', async () => {
    const alpha = await createVerifiedUser(`cf-dto-${suffix}`, 'Dto Alpha')
    const res = await anon('GET', `/v1/profiles/${alpha.handle}`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data.id).toBe(alpha.profileId)
    expect(res.json().data.actorId).toBe(alpha.actorId)
  })

  it('ranking-v1 scores items, chrono does not, and chrono pages without duplicates', async () => {
    const alpha = await createVerifiedUser(`cf-rank-${suffix}`, 'Rank Alpha')
    const beta = await createVerifiedUser(`cf-rank-b-${suffix}`, 'Rank Beta')
    const liked = await createPost(alpha, `Liked post ${suffix}`)
    const plain = await createPost(alpha, `Plain post ${suffix}`)
    const like = await authed(beta, 'POST', `/v1/posts/${liked}/like`)
    expect(like.statusCode).toBe(200)
    const rankedFeed = await createFeed(alpha, {
      title: 'Ranked',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.actorId]}], ranking: 'ranking-v1'},
    })
    const ranked = await authed(alpha, 'GET', `/v1/feeds/${rankedFeed.data.id}/items?limit=50`)
    expect(ranked.statusCode).toBe(200)
    expect(ranked.json().data.ranking).toBe('ranking-v1')
    const rankedItems = ranked.json().data.items
    expect(rankedItems.map((item: any) => item.id)).toEqual([liked, plain])
    for (const item of rankedItems) expect(typeof item.rankScore).toBe('number')
    const chronoFeed = await createFeed(alpha, {
      title: 'Chrono',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.actorId]}]},
    })
    const chrono = await authed(alpha, 'GET', `/v1/feeds/${chronoFeed.data.id}/items?limit=50`)
    expect(chrono.statusCode).toBe(200)
    expect(chrono.json().data.ranking).toBe('chrono')
    for (const item of chrono.json().data.items) expect(item.rankScore).toBeNull()
    const paged = await collectItemIds(alpha, `/v1/feeds/${chronoFeed.data.id}/items`, 1)
    expect(paged.sort()).toEqual([liked, plain].sort())
  })

  it('filters apply: mediaOnly keeps video posts, minLikeCount keeps liked posts', async () => {
    const alpha = await createVerifiedUser(`cf-filt-${suffix}`, 'Filt Alpha')
    const beta = await createVerifiedUser(`cf-filt-b-${suffix}`, 'Filt Beta')
    const textPost = await createPost(alpha, `Text post ${suffix}`)
    const videoPost = await createVideoPost(alpha, `Video post ${suffix}`)
    const likedPost = await createPost(alpha, `Liked post ${suffix}`)
    const like = await authed(beta, 'POST', `/v1/posts/${likedPost}/like`)
    expect(like.statusCode).toBe(200)
    const mediaFeed = await createFeed(alpha, {
      title: 'Media only',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.actorId]}], filters: {mediaOnly: true}},
    })
    const mediaIds = await collectItemIds(alpha, `/v1/feeds/${mediaFeed.data.id}/items`, 50)
    expect(mediaIds).toEqual([videoPost])
    const likedFeed = await createFeed(alpha, {
      title: 'Liked only',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.actorId]}], filters: {minLikeCount: 1}},
    })
    const likedIds = await collectItemIds(alpha, `/v1/feeds/${likedFeed.data.id}/items`, 50)
    expect(likedIds).toEqual([likedPost])
    expect(likedIds).not.toContain(textPost)
  })

  it('blocked authors are excluded from custom feed items', async () => {
    const alpha = await createVerifiedUser(`cf-block-a-${suffix}`, 'Block Alpha')
    const beta = await createVerifiedUser(`cf-block-b-${suffix}`, 'Block Beta')
    const gamma = await createVerifiedUser(`cf-block-c-${suffix}`, 'Block Gamma')
    const tag = `blocked${suffix}`
    const gammaPost = await createPost(gamma, `Gamma #${tag} post`)
    const alphaPost = await createPost(alpha, `Alpha #${tag} post`)
    const feed = await createFeed(alpha, {
      title: 'Tag feed',
      definition: {rules: [{type: 'hashtags', tags: [tag]}]},
    })
    const blocked = await authed(beta, 'POST', `/v1/profiles/${gamma.profileId}/block`)
    expect(blocked.statusCode).toBe(200)
    const betaIds = await collectItemIds(beta, `/v1/feeds/${feed.data.id}/items`, 50)
    expect(betaIds).toContain(alphaPost)
    expect(betaIds).not.toContain(gammaPost)
    const alphaIds = await collectItemIds(alpha, `/v1/feeds/${feed.data.id}/items`, 50)
    expect(alphaIds).toContain(gammaPost)
  })

  it('a custom feed can be pinned and appears first in My Feeds', async () => {
    const alpha = await createVerifiedUser(`cf-pin-${suffix}`, 'Pin Alpha')
    const feed = await createFeed(alpha, {
      title: 'Pinned feed',
      definition: {rules: [{type: 'following'}]},
    })
    expect(feed.status).toBe(201)
    const pin = await authed(alpha, 'POST', `/v1/feeds/${feed.data.id}/pin`)
    expect(pin.statusCode).toBe(200)
    expect(pin.json().data.feedId).toBe(feed.data.id)
    const list = await authed(alpha, 'GET', '/v1/feeds')
    expect(list.statusCode).toBe(200)
    const ids = list.json().data.map((row: any) => row.id)
    expect(ids[0]).toBe(feed.data.id)
    const row = list.json().data.find((item: any) => item.id === feed.data.id)
    expect(row).toMatchObject({pinned: true, author: `@cf-pin-${suffix}`, followerCount: 0, followed: false})
    const unpin = await authed(alpha, 'DELETE', `/v1/feeds/${feed.data.id}/pin`)
    expect(unpin.statusCode).toBe(200)
    expect(unpin.json().data.unpinned).toBe(true)
  })

  it('another user can follow a custom feed from its shared link, then unfollow', async () => {
    const alpha = await createVerifiedUser(`cf-fol-a-${suffix}`, 'Fol Alpha')
    const beta = await createVerifiedUser(`cf-fol-b-${suffix}`, 'Fol Beta')
    const feed = await createFeed(alpha, {
      title: 'Shared feed',
      definition: {rules: [{type: 'following'}]},
    })
    expect(feed.status).toBe(201)
    // Beta opens the shared link (the feed id) and follows.
    const detail = await authed(beta, 'GET', `/v1/feeds/${feed.data.id}`)
    expect(detail.statusCode).toBe(200)
    expect(detail.json().data.followed).toBe(false)
    const follow = await authed(beta, 'POST', `/v1/feeds/${feed.data.id}/follow`)
    expect(follow.statusCode).toBe(200)
    expect(follow.json().data).toMatchObject({feedId: feed.data.id, followed: true, followerCount: 1})
    const again = await authed(beta, 'POST', `/v1/feeds/${feed.data.id}/follow`)
    expect(again.statusCode).toBe(200)
    expect(again.json().data.followerCount).toBe(1)
    const list = await authed(beta, 'GET', '/v1/feeds')
    const row = list.json().data.find((item: any) => item.id === feed.data.id)
    expect(row).toMatchObject({followed: true, followerCount: 1})
    const unfollow = await authed(beta, 'DELETE', `/v1/feeds/${feed.data.id}/follow`)
    expect(unfollow.statusCode).toBe(200)
    expect(unfollow.json().data).toMatchObject({followed: false, followerCount: 0})
    const listAfter = await authed(beta, 'GET', '/v1/feeds')
    expect(listAfter.json().data.some((item: any) => item.id === feed.data.id)).toBe(false)
    const followBuiltIn = await authed(beta, 'POST', '/v1/feeds/for-you/follow')
    expect(followBuiltIn.statusCode).toBe(400)
    const followMissing = await authed(beta, 'POST', '/v1/feeds/no-such-feed/follow')
    expect(followMissing.statusCode).toBe(404)
  })

  it('a custom feed can be liked and unliked', async () => {
    const alpha = await createVerifiedUser(`cf-like-${suffix}`, 'Like Alpha')
    const beta = await createVerifiedUser(`cf-like-b-${suffix}`, 'Like Beta')
    const feed = await createFeed(alpha, {
      title: 'Likeable feed',
      definition: {rules: [{type: 'following'}]},
    })
    const like = await authed(beta, 'POST', `/v1/feeds/${feed.data.id}/like`)
    expect(like.statusCode).toBe(200)
    expect(like.json().data).toMatchObject({feedId: feed.data.id, liked: true, likeCount: 1})
    const unlike = await authed(beta, 'DELETE', `/v1/feeds/${feed.data.id}/like`)
    expect(unlike.statusCode).toBe(200)
    expect(unlike.json().data).toMatchObject({liked: false, likeCount: 0})
  })

  it('only the owner can update or delete a custom feed', async () => {
    const alpha = await createVerifiedUser(`cf-own-a-${suffix}`, 'Own Alpha')
    const beta = await createVerifiedUser(`cf-own-b-${suffix}`, 'Own Beta')
    const tag = `owned${suffix}`
    const tagged = await createPost(alpha, `Tagged #${tag}`)
    const feed = await createFeed(alpha, {
      title: 'Owned feed',
      definition: {rules: [{type: 'hashtags', tags: [tag]}]},
    })
    expect(feed.status).toBe(201)
    const forbidden = await authed(beta, 'PATCH', `/v1/feeds/${feed.data.id}`, {title: 'Hijacked'})
    expect(forbidden.statusCode).toBe(403)
    const forbiddenDelete = await authed(beta, 'DELETE', `/v1/feeds/${feed.data.id}`)
    expect(forbiddenDelete.statusCode).toBe(403)
    const patchBuiltIn = await authed(alpha, 'PATCH', '/v1/feeds/for-you', {title: 'Nope'})
    expect(patchBuiltIn.statusCode).toBe(400)
    const emptyPatch = await authed(alpha, 'PATCH', `/v1/feeds/${feed.data.id}`, {})
    expect(emptyPatch.statusCode).toBe(400)
    const newTag = `renamed${suffix}`
    const updated = await authed(alpha, 'PATCH', `/v1/feeds/${feed.data.id}`, {
      title: 'Renamed feed',
      definition: {rules: [{type: 'hashtags', tags: [newTag]}]},
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().data).toMatchObject({title: 'Renamed feed'})
    expect(updated.json().data.definition).toEqual({rules: [{type: 'hashtags', tags: [newTag]}], ranking: 'chrono'})
    // The old tag no longer matches; the renamed feed is empty for now.
    expect(await collectItemIds(alpha, `/v1/feeds/${feed.data.id}/items`, 50)).toEqual([])
    const missingPatch = await authed(alpha, 'PATCH', '/v1/feeds/no-such-feed', {title: 'x'})
    expect(missingPatch.statusCode).toBe(404)
    void tagged
  })

  it('deleting a custom feed removes it everywhere, including follows and pins', async () => {
    const alpha = await createVerifiedUser(`cf-del-a-${suffix}`, 'Del Alpha')
    const beta = await createVerifiedUser(`cf-del-b-${suffix}`, 'Del Beta')
    const feed = await createFeed(alpha, {
      title: 'Doomed feed',
      definition: {rules: [{type: 'following'}]},
    })
    expect(feed.status).toBe(201)
    const follow = await authed(beta, 'POST', `/v1/feeds/${feed.data.id}/follow`)
    expect(follow.statusCode).toBe(200)
    const pin = await authed(alpha, 'POST', `/v1/feeds/${feed.data.id}/pin`)
    expect(pin.statusCode).toBe(200)
    const deleted = await authed(alpha, 'DELETE', `/v1/feeds/${feed.data.id}`)
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().data).toMatchObject({feedId: feed.data.id, deleted: true})
    expect((await anon('GET', `/v1/feeds/${feed.data.id}`)).statusCode).toBe(404)
    expect((await anon('GET', `/v1/feeds/${feed.data.id}/items`)).statusCode).toBe(404)
    const betaList = await authed(beta, 'GET', '/v1/feeds')
    expect(betaList.json().data.some((item: any) => item.id === feed.data.id)).toBe(false)
    const alphaList = await authed(alpha, 'GET', '/v1/feeds')
    expect(alphaList.json().data.some((item: any) => item.id === feed.data.id)).toBe(false)
    const deleteBuiltIn = await authed(alpha, 'DELETE', '/v1/feeds/for-you')
    expect(deleteBuiltIn.statusCode).toBe(400)
  })

  it('enforces the per-account custom feed cap', async () => {
    const alpha = await createVerifiedUser(`cf-cap-${suffix}`, 'Cap Alpha')
    for (let n = 0; n < 20; n += 1) {
      const created = await createFeed(alpha, {
        title: `Feed ${n}`,
        definition: {rules: [{type: 'following'}]},
      })
      expect(created.status, created.raw).toBe(201)
    }
    const over = await createFeed(alpha, {
      title: 'Feed 20',
      definition: {rules: [{type: 'following'}]},
    })
    expect(over.status).toBe(400)
    expect(over.json.error.code).toBe('VALIDATION_FAILED')
  })

  it('an exclusive feed removes its profile members from the owner Home only (find 89)', async () => {
    const owner = await createVerifiedUser(`cf-exc-o-${suffix}`, 'Exclusive Owner')
    const member = await createVerifiedUser(`cf-exc-m-${suffix}`, 'Exclusive Member')
    const other = await createVerifiedUser(`cf-exc-x-${suffix}`, 'Exclusive Other')
    expect((await authed(owner, 'POST', `/v1/profiles/${member.profileId}/follow`)).statusCode).toBe(200)
    expect((await authed(owner, 'POST', `/v1/profiles/${other.profileId}/follow`)).statusCode).toBe(200)
    expect((await authed(other, 'POST', `/v1/profiles/${member.profileId}/follow`)).statusCode).toBe(200)
    const memberPost = await createPost(member, `Exclusive member post ${suffix}`)
    const otherPost = await createPost(other, `Exclusive other post ${suffix}`)
    const ownPost = await createPost(owner, `Exclusive owner post ${suffix}`)
    const memberModules = await createPost(member, `Exclusive member modules ${suffix}`, 'modules')
    // The member is named by PROFILE id (the legacy client form) and the
    // owner lists themselves too: the member must still be removed, the
    // owner must never be removed from their own Home.
    const feed = await createFeed(owner, {
      title: 'Creators only',
      definition: {rules: [{type: 'profiles', actorIds: [member.profileId, owner.actorId]}], exclusive: true},
    })
    expect(feed.status, feed.raw).toBe(201)
    expect(feed.data.definition.exclusive).toBe(true)
    // The feed itself still carries the member.
    expect(await collectItemIds(owner, `/v1/feeds/${feed.data.id}/items`, 50)).toContain(memberPost)
    // Built-in Home feeds: member gone, everyone else untouched.
    const following = await collectItemIds(owner, '/v1/feeds/following/items', 50)
    expect(following).not.toContain(memberPost)
    expect(following).toContain(otherPost)
    const forYou = await collectItemIds(owner, '/v1/feeds/for-you/items', 50)
    expect(forYou).not.toContain(memberPost)
    expect(forYou).toContain(otherPost)
    expect(forYou).toContain(ownPost)
    // The Home alias honours it too.
    const home = await authed(owner, 'GET', '/v1/feed/home?mode=following&limit=50')
    expect(home.statusCode, home.body).toBe(200)
    const homeIds = home.json().data.items.map((item: any) => item.id)
    expect(homeIds).not.toContain(memberPost)
    expect(homeIds).toContain(otherPost)
    // Announcements are never hidden this way.
    expect(await collectItemIds(owner, '/v1/feeds/modules/items', 50)).toContain(memberModules)
    // Following someone else's exclusive feed changes nothing for the follower.
    expect((await authed(other, 'POST', `/v1/feeds/${feed.data.id}/follow`)).statusCode).toBe(200)
    expect(await collectItemIds(other, '/v1/feeds/following/items', 50)).toContain(memberPost)
    // The flag is owner-only; the shared rules stay visible.
    const ownerDetail = await authed(owner, 'GET', `/v1/feeds/${feed.data.id}`)
    expect(ownerDetail.json().data.definition.exclusive).toBe(true)
    const otherDetail = await authed(other, 'GET', `/v1/feeds/${feed.data.id}`)
    expect(otherDetail.json().data.definition.exclusive).toBeUndefined()
    expect(otherDetail.json().data.definition.rules).toEqual(feed.data.definition.rules)
    const anonDetail = await anon('GET', `/v1/feeds/${feed.data.id}`)
    expect(anonDetail.json().data.definition.exclusive).toBeUndefined()
    // Turning it off stores no flag and the member returns to Home.
    const off = await authed(owner, 'PATCH', `/v1/feeds/${feed.data.id}`, {
      definition: {rules: [{type: 'profiles', actorIds: [member.profileId, owner.actorId]}], exclusive: false},
    })
    expect(off.statusCode, off.body).toBe(200)
    expect(off.json().data.definition.exclusive).toBeUndefined()
    expect(await collectItemIds(owner, '/v1/feeds/following/items', 50)).toContain(memberPost)
  })

  it('exclusive requires profile members, a boolean and a bounded member list (find 89)', async () => {
    const alpha = await createVerifiedUser(`cf-exc-v-${suffix}`, 'Exclusive Validation')
    const noMembers = await createFeed(alpha, {
      title: 'No members',
      definition: {rules: [{type: 'hashtags', tags: [`exc${suffix}`]}], exclusive: true},
    })
    expect(noMembers.status).toBe(400)
    expect(noMembers.json.error.code).toBe('VALIDATION_FAILED')
    const notBoolean = await createFeed(alpha, {
      title: 'Not boolean',
      definition: {rules: [{type: 'profiles', actorIds: [alpha.actorId]}], exclusive: 'yes'},
    })
    expect(notBoolean.status).toBe(400)
    const rules = Array.from({length: 6}, (_, rule) => ({
      type: 'profiles',
      actorIds: Array.from({length: 100}, (_, n) => `actor-${rule}-${n}-${suffix}`),
    }))
    const tooMany = await createFeed(alpha, {title: 'Too many', definition: {rules, exclusive: true}})
    expect(tooMany.status).toBe(400)
    // The same large list without exclusive stays a plain custom feed.
    const plain = await createFeed(alpha, {title: 'Plain large', definition: {rules}})
    expect(plain.status, plain.raw).toBe(201)
  })
})
