import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import type {SocialPostDto} from '@modula/api-contracts'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  createDefaultModuleSectionVersions,
  manifestChecksum,
  validateGreenfieldModuleManifest,
  type FeedFilter,
  type GreenfieldModuleFeedContribution,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {FeedService} from '../src/domains/feeds/service.js'
import type {FeedPage} from '../src/domains/feeds/service.js'
import {decodeRankedCursor, encodeRankedCursor, rankingV1Score} from '../src/domains/posts/ranked-cursor.js'
import {AttachmentService} from '../src/domains/attachments/service.js'
import {PostWriteService} from '../src/domains/posts/writes.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Feeds Phase 1 PR 2: FeedService (design §2.1/§2.2), the 123 feed_pins
// migration, and the registration-path proof that a feed-bearing manifest
// stores contribution_type 'feed' (PR #273 review: without migration 123
// the 070 CHECK aborts the whole registration transaction).
describeIfDb('Feeds Phase 1 service', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let feed: FeedService
  let attachments: AttachmentService
  let postWrites: PostWriteService
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  // Test seam for the filter path: no phase-1 built-in sets mediaOnly (or
  // any other post filter), so resolveFeed cannot reach applyPostFilters
  // with those filters set. The private methods are exercised through this
  // typed cast with a phase-4-shaped definition instead.
  type FeedServiceTestInternals = {
    applyPostFilters(posts: SocialPostDto[], filters: FeedFilter, viewerActorId: string | null): SocialPostDto[]
    resolvePostFeed(
      definition: GreenfieldModuleFeedContribution,
      mode: 'following' | 'modules' | 'forYou',
      options: {viewerActorId: string | null; limit: number; cursor: string | null},
    ): Promise<FeedPage>
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-feeds-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4047'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4047'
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
    feed = new FeedService(db)
    attachments = new AttachmentService(db, config)
    postWrites = new PostWriteService(db, config)
    await app.ready()
    // Registry publication (migration 092+) requires the first-party
    // publisher and its namespace to be pre-authorized by registry policy.
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'test.modula')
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

  async function createPost(user: User, text: string, feedMode: 'following' | 'forYou' | 'modules'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: feedMode,
      idempotencyKey: `feeds-${suffix}-${randomUUID()}`,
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

  it('applies migration 124 (tip 137), keeps greenfield_feed_pins and admits feed contributions', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('137')

    const table = await db.selectFrom('greenfield_feed_pins').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(table.count)).toBeGreaterThanOrEqual(0)
    // PR 3 migration 124: the feed likes table exists alongside the pins table.
    const likes = await db.selectFrom('greenfield_feed_likes').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(likes.count)).toBeGreaterThanOrEqual(0)
    const check = await sql<{definition: string}>`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'greenfield_module_contributions_contribution_type_check'`.execute(db)
    expect(check.rows[0]?.definition).toContain("'feed'")
  })

  it('lists the five phase-1 built-ins plus week-summary and no popular-with-friends (D7)', () => {
    expect(feed.listBuiltInFeeds().map(definition => definition.feedId)).toEqual(['discover', 'following', 'for-you', 'video', 'modules', 'week-summary'])
    expect(feed.getFeedDefinition('popular-with-friends')).toBeNull()
    expect(feed.getFeedDefinition('for-you')?.ranking).toBe('ranking-v1')
    expect(feed.getFeedDefinition('video')?.sources).toEqual([{type: 'reels'}])
  })

  it('registers a feed-bearing manifest end to end and stores contribution_type feed', async () => {
    const moduleId = `test.modula.feeds-game-dev-${suffix}`
    const manifest = feedManifest(moduleId, '1.0.0')
    const validation = validateGreenfieldModuleManifest(manifest)
    expect(validation.issues).toEqual([])
    const releases = new GreenfieldModuleReleaseService(db)
    const imported = await releases.importPendingReview(manifest)
    expect(imported.releaseId).toBe(`module-release:${moduleId}:1.0.0`)
    const release = await db
      .selectFrom('greenfield_module_releases')
      .select(['release_id', 'release_state'])
      .where('release_id', '=', imported.releaseId)
      .executeTakeFirstOrThrow()
    expect(release.release_state).toBe('pendingReview')
    const contributions = await db
      .selectFrom('greenfield_module_contributions')
      .select(['contribution_id', 'contribution_type', 'contribution_key', 'manifest'])
      .where('release_id', '=', imported.releaseId)
      .execute()
    expect(contributions).toHaveLength(1)
    expect(contributions[0]?.contribution_type).toBe('feed')
    expect(contributions[0]?.contribution_key).toBe(`${moduleId}.feed.game-dev`)
    expect((contributions[0]?.manifest as {feedId?: string}).feedId).toBe('game-dev')
    // The release is stored: a second import of the same manifest conflicts.
    await expect(releases.importPendingReview(manifest)).rejects.toMatchObject({code: 'CONFLICT'})
  })

  it('resolves the following feed from followed authors, empty signed-out', async () => {
    const alpha = await createVerifiedUser(`fdsa${suffix}`.slice(0, 20), 'Feeds Following Alpha')
    const beta = await createVerifiedUser(`fdsb${suffix}`.slice(0, 20), 'Feeds Following Beta')
    const postId = await createPost(alpha, `Feeds following post ${suffix}`, 'following')
    const follow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    const page = await feed.resolveFeed('following', {viewerActorId: beta.actorId, limit: 50})
    expect(page.feedId).toBe('following')
    expect(page.ranking).toBe('chrono')
    expect(page.items.map(item => item.id)).toContain(postId)
    expect(page.items.find(item => item.id === postId)).toMatchObject({kind: 'post', rankScore: null})
    const signedOut = await feed.resolveFeed('following', {viewerActorId: null, limit: 50})
    expect(signedOut.items).toEqual([])
  })

  it('resolves for-you with ranking-v1 scores and cursor round-trip', async () => {
    const alpha = await createVerifiedUser(`fdfa${suffix}`.slice(0, 20), 'Feeds ForYou Alpha')
    const beta = await createVerifiedUser(`fdfb${suffix}`.slice(0, 20), 'Feeds ForYou Beta')
    const gamma = await createVerifiedUser(`fdfg${suffix}`.slice(0, 20), 'Feeds ForYou Gamma')
    const oldest = await createPost(alpha, `Feeds for-you oldest ${suffix}`, 'forYou')
    const middle = await createPost(alpha, `Feeds for-you middle ${suffix}`, 'forYou')
    const newest = await createPost(alpha, `Feeds for-you newest ${suffix}`, 'forYou')
    // Two likes lift the oldest post above the newer unliked ones: ranking-v1
    // is engagement + recency, and the age gap here is seconds.
    for (const liker of [beta, gamma]) {
      const liked = await authed(liker, 'POST', `/v1/posts/${oldest}/like`)
      expect(liked.statusCode).toBe(200)
    }
    const mine = new Set([oldest, middle, newest])
    const seen: string[] = []
    const order: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = await feed.resolveFeed('for-you', {viewerActorId: beta.actorId, limit: 2, cursor})
      expect(page.feedId).toBe('for-you')
      expect(page.ranking).toBe('ranking-v1')
      for (const item of page.items) {
        expect(item.kind).toBe('post')
        expect(item.rankScore).not.toBeNull()
        if (mine.has(item.id) && !seen.includes(item.id)) {
          seen.push(item.id)
          order.push(item.id)
        }
      }
      if (!page.hasMore) break
      expect(page.nextCursor).not.toBeNull()
      cursor = page.nextCursor
    }
    expect(seen.sort()).toEqual([...mine].sort())
    // Liked oldest first, then the newer posts in recency order.
    expect(order[0]).toBe(oldest)
    expect(order.slice(1)).toEqual([newest, middle])
  })

  it('resolves the modules feed from feed=modules posts', async () => {
    const alpha = await createVerifiedUser(`fdma${suffix}`.slice(0, 20), 'Feeds Modules Alpha')
    const beta = await createVerifiedUser(`fdmb${suffix}`.slice(0, 20), 'Feeds Modules Beta')
    const postId = await createPost(alpha, `Feeds modules post ${suffix}`, 'modules')
    const page = await feed.resolveFeed('modules', {viewerActorId: beta.actorId, limit: 50})
    expect(page.items.map(item => item.id)).toContain(postId)
    expect(page.items.find(item => item.id === postId)).toMatchObject({kind: 'post', rankScore: null})
  })

  it('mediaOnly drops text-only posts and keeps media and rich-attachment posts', () => {
    const internals = feed as unknown as FeedServiceTestInternals
    const dto = (id: string, extra: Record<string, unknown> = {}): SocialPostDto =>
      ({id, ...extra} as unknown as SocialPostDto)
    const textOnly = dto('text-only')
    const legacyImage = dto('legacy-image', {media: [{id: 'm1', kind: 'image'}]})
    const richVideo = dto('rich-video', {content: [{id: 'c1', type: 'video', order: 0}]})
    const emptyMedia = dto('empty-media', {media: [], content: []})
    const kept = internals.applyPostFilters(
      [textOnly, legacyImage, richVideo, emptyMedia],
      {excludeBlockedMuted: true, mediaOnly: true},
      null,
    )
    expect(kept.map(post => post.id)).toEqual(['legacy-image', 'rich-video'])
  })

  it('mediaOnly pages do not end early when text posts are filtered out (following)', async () => {
    const alpha = await createVerifiedUser(`fdmo${suffix}`.slice(0, 20), 'Feeds MediaOnly Alpha')
    const beta = await createVerifiedUser(`fdmc${suffix}`.slice(0, 20), 'Feeds MediaOnly Beta')
    const follow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    // Newest first in the feed: text, media, text, media, text. A mediaOnly
    // page of 1 must still report more media beyond the first media post.
    await createPost(alpha, `Feeds mediaOnly text oldest ${suffix}`, 'following')
    const mediaOld = await createVideoPost(alpha, `Feeds mediaOnly video oldest ${suffix}`)
    await createPost(alpha, `Feeds mediaOnly text middle ${suffix}`, 'following')
    const mediaNew = await createVideoPost(alpha, `Feeds mediaOnly video newest ${suffix}`)
    await createPost(alpha, `Feeds mediaOnly text newest ${suffix}`, 'following')
    const definition: GreenfieldModuleFeedContribution = {
      ...feed.getFeedDefinition('following')!,
      filters: {excludeBlockedMuted: true, mediaOnly: true},
    }
    const internals = feed as unknown as FeedServiceTestInternals
    const first = await internals.resolvePostFeed(definition, 'following', {viewerActorId: beta.actorId, limit: 1, cursor: null})
    expect(first.items.map(item => item.id)).toEqual([mediaNew])
    expect(first.hasMore).toBe(true)
    expect(first.nextCursor).not.toBeNull()
    const seen: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = await internals.resolvePostFeed(definition, 'following', {viewerActorId: beta.actorId, limit: 1, cursor})
      for (const item of page.items) {
        expect(item.kind).toBe('post')
        if (!seen.includes(item.id)) seen.push(item.id)
      }
      if (!page.hasMore) break
      expect(page.nextCursor).not.toBeNull()
      cursor = page.nextCursor
    }
    expect(seen.sort()).toEqual([mediaOld, mediaNew].sort())
  })

  it('mediaOnly pages do not end early when text posts are filtered out (for-you)', async () => {
    const alpha = await createVerifiedUser(`fdmf${suffix}`.slice(0, 20), 'Feeds MediaOnly ForYou Alpha')
    const beta = await createVerifiedUser(`fdmg${suffix}`.slice(0, 20), 'Feeds MediaOnly ForYou Beta')
    const gamma = await createVerifiedUser(`fdmh${suffix}`.slice(0, 20), 'Feeds MediaOnly ForYou Gamma')
    // Newest first in the feed: text, media, text, media, text, media,
    // text, media. Four media posts, so a limit-2 page still discriminates:
    // the old single-fetch page 1 sees only [text, media4, text] and ends.
    const textIds: string[] = []
    const mediaIds: string[] = []
    for (let n = 1; n <= 4; n += 1) {
      textIds.push(await createPost(alpha, `Feeds mediaOnly for-you text ${n} ${suffix}`, 'forYou'))
      mediaIds.push(await createVideoPost(alpha, `Feeds mediaOnly for-you video ${n} ${suffix}`))
    }
    // Likes lift the TEXT posts above the media posts in ranking-v1 order,
    // so the fetch window is full of filtered-out items — the truncation
    // scenario for a ranked feed. (Liking the media instead would rank
    // them on top and the old code would pass by luck.) The likes also put
    // the ranked cursor boundary far from the score-drift zone (PR #279
    // finding 1). The drift itself is a separate follow-up: a page can
    // re-serve its boundary row, so this walk dedupes and asserts a subset
    // — the for-you feed is global, so earlier runs' posts also rank here.
    for (const textId of textIds) {
      for (const liker of [beta, gamma]) {
        const liked = await authed(liker, 'POST', `/v1/posts/${textId}/like`)
        expect(liked.statusCode).toBe(200)
      }
    }
    const definition: GreenfieldModuleFeedContribution = {
      ...feed.getFeedDefinition('for-you')!,
      filters: {excludeBlockedMuted: true, mediaOnly: true},
    }
    const internals = feed as unknown as FeedServiceTestInternals
    const seen: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = await internals.resolvePostFeed(definition, 'forYou', {viewerActorId: beta.actorId, limit: 2, cursor})
      for (const item of page.items) {
        expect(item.kind).toBe('post')
        if (!seen.includes(item.id)) seen.push(item.id)
      }
      if (!page.hasMore) break
      expect(page.nextCursor).not.toBeNull()
      cursor = page.nextCursor
    }
    for (const mediaId of mediaIds) expect(seen).toContain(mediaId)
    for (const textId of textIds) expect(seen).not.toContain(textId)
  })

  it('enforces blocks and mutes in post feeds', async () => {
    const alpha = await createVerifiedUser(`fdba${suffix}`.slice(0, 20), 'Feeds Block Alpha')
    const beta = await createVerifiedUser(`fdbb${suffix}`.slice(0, 20), 'Feeds Block Beta')
    const postId = await createPost(alpha, `Feeds block post ${suffix}`, 'following')
    const follow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    const hasPost = async () => {
      const page = await feed.resolveFeed('following', {viewerActorId: beta.actorId, limit: 50})
      return page.items.some(item => item.id === postId)
    }
    expect(await hasPost()).toBe(true)
    const blocked = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/block`)
    expect(blocked.statusCode).toBe(200)
    expect(await hasPost()).toBe(false)
    const unblocked = await authed(beta, 'DELETE', `/v1/profiles/${alpha.profileId}/block`)
    expect(unblocked.statusCode).toBe(200)
    // Blocking removes the follow in both directions, so re-follow after unblocking.
    const refollow = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)
    expect(refollow.statusCode).toBe(200)
    expect(await hasPost()).toBe(true)
    const muted = await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/mute`)
    expect(muted.statusCode).toBe(200)
    expect(await hasPost()).toBe(false)
    const unmuted = await authed(beta, 'DELETE', `/v1/profiles/${alpha.profileId}/mute`)
    expect(unmuted.statusCode).toBe(200)
    expect(await hasPost()).toBe(true)
  })

  it('resolves the video feed from ready video posts with cursor paging', async () => {
    const alpha = await createVerifiedUser(`fdva${suffix}`.slice(0, 20), 'Feeds Video Alpha')
    const beta = await createVerifiedUser(`fdvb${suffix}`.slice(0, 20), 'Feeds Video Beta')
    const first = await createVideoPost(alpha, `Feeds video first ${suffix}`)
    const second = await createVideoPost(alpha, `Feeds video second ${suffix}`)
    const mine = new Set([first, second])
    const seen: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = await feed.resolveFeed('video', {viewerActorId: beta.actorId, limit: 1, cursor})
      expect(page.feedId).toBe('video')
      expect(page.ranking).toBe('chrono')
      for (const item of page.items) {
        expect(item.kind).toBe('reel')
        expect(item.rankScore).toBeNull()
        if (mine.has(item.id) && !seen.includes(item.id)) seen.push(item.id)
      }
      if (!page.hasMore) break
      expect(page.nextCursor).not.toBeNull()
      cursor = page.nextCursor
    }
    expect(seen.sort()).toEqual([...mine].sort())
  })

  it('resolves the discover feed with seeded sections and positional paging', async () => {
    const alpha = await createVerifiedUser(`fdda${suffix}`.slice(0, 20), 'Feeds Discover Alpha')
    const beta = await createVerifiedUser(`fddb${suffix}`.slice(0, 20), 'Feeds Discover Beta')
    const topicId = `feeds-topic-${suffix}`
    const now = new Date()
    await db.insertInto('trending_topics').values({
      id: topicId, label: `Feeds Test Topic ${suffix}`, post_count: 999999,
      created_at: now, updated_at: now, deleted_at: null,
    }).execute()
    const seen: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 30; pageNo += 1) {
      const page = await feed.resolveFeed('discover', {viewerActorId: beta.actorId, limit: 2, cursor})
      expect(page.feedId).toBe('discover')
      expect(page.ranking).toBe('chrono')
      for (const item of page.items) {
        if (item.kind === 'trending-topic' && item.id === topicId) {
          expect(item.payload).toMatchObject({label: `Feeds Test Topic ${suffix}`})
          if (!seen.includes(item.id)) seen.push(item.id)
        }
      }
      if (!page.hasMore) break
      expect(page.nextCursor).not.toBeNull()
      cursor = page.nextCursor
    }
    expect(seen).toEqual([topicId])
    await expect(
      feed.resolveFeed('discover', {viewerActorId: beta.actorId, limit: 2, cursor: 'not-a-discover-cursor!!'}),
    ).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    void alpha
  })

  it('pins built-ins in order, re-pin is idempotent, unpin removes', async () => {
    const user = await createVerifiedUser(`fdpa${suffix}`.slice(0, 20), 'Feeds Pins User')
    expect(await feed.listPins(user.accountId)).toEqual([])
    await feed.pinFeed(user.accountId, 'for-you')
    await feed.pinFeed(user.accountId, 'video')
    await feed.pinFeed(user.accountId, 'discover')
    expect((await feed.listPins(user.accountId)).map(pin => pin.feedId)).toEqual(['for-you', 'video', 'discover'])
    expect((await feed.listPins(user.accountId)).map(pin => pin.moduleId)).toEqual([null, null, null])
    const repinned = await feed.pinFeed(user.accountId, 'for-you')
    expect(repinned.position).toBe(0)
    expect((await feed.listPins(user.accountId)).map(pin => pin.feedId)).toEqual(['for-you', 'video', 'discover'])
    expect(await feed.unpinFeed(user.accountId, 'video')).toBe(true)
    expect(await feed.unpinFeed(user.accountId, 'video')).toBe(false)
    expect((await feed.listPins(user.accountId)).map(pin => pin.feedId)).toEqual(['for-you', 'discover'])
    await expect(feed.pinFeed(user.accountId, 'popular-with-friends')).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(feed.pinFeed(user.accountId, 'for-you', 'test.modula.fake')).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    // Uninstall removes pins for that module (design §2.3).
    await db.insertInto('greenfield_feed_pins').values({
      account_id: user.accountId, feed_id: 'game-dev', module_id: 'test.modula.fake', position: 99, pinned_at: new Date(),
    }).execute()
    expect(await feed.removePinsForModule(user.accountId, 'test.modula.fake')).toBe(1)
    expect((await feed.listPins(user.accountId)).map(pin => pin.feedId)).toEqual(['for-you', 'discover'])
    expect(await feed.removePinsForModule(user.accountId, 'modula')).toBe(0)
  })

  it('concurrent double-pin is a no-op: one row, same pin (ON CONFLICT)', async () => {
    const user = await createVerifiedUser(`fdpc${suffix}`.slice(0, 20), 'Feeds Concurrent Pin User')
    // Both calls race past the pre-check, so the second insert must hit the
    // ON CONFLICT path: without it the loser would 500 on the PK.
    const [first, second] = await Promise.all([
      feed.pinFeed(user.accountId, 'for-you'),
      feed.pinFeed(user.accountId, 'for-you'),
    ])
    expect(first).toEqual(second)
    expect(first.position).toBe(0)
    const pins = await feed.listPins(user.accountId)
    expect(pins).toHaveLength(1)
    expect(pins[0]).toEqual(first)
  })

  it('rejects an unknown feed and an invalid cursor', async () => {
    const user = await createVerifiedUser(`fdua${suffix}`.slice(0, 20), 'Feeds Unknown User')
    await expect(feed.resolveFeed('no-such-feed', {viewerActorId: user.actorId})).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(
      feed.resolveFeed('for-you', {viewerActorId: user.actorId, limit: 10, cursor: 'bogus'}),
    ).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  it('keeps for-you pagination stable across inserts and deletes (frozen ranked cursor)', async () => {
    const alpha = await createVerifiedUser(`fsta${suffix}`.slice(0, 20), 'Feeds Stable Alpha')
    const beta = await createVerifiedUser(`fstb${suffix}`.slice(0, 20), 'Feeds Stable Beta')
    // Six posts with well-separated ranking-v1 scores (like counts 60..10:
    // ~20 score units apart, while recency differs by seconds), so the
    // rank order is deterministic and no other test's posts interleave —
    // the highest-scoring foreign for-you post in this suite has 2 likes.
    const mine: string[] = []
    for (const likeCount of [60, 50, 40, 30, 20, 10]) {
      const id = await createPost(alpha, `Feeds stable ${likeCount} ${suffix}`, 'forYou')
      await db.updateTable('posts').set({like_count: likeCount}).where('id', '=', id).execute()
      mine.push(id)
    }
    const page1 = await feed.resolveFeed('for-you', {viewerActorId: beta.actorId, limit: 2})
    expect(page1.items.map(item => item.id)).toEqual([mine[0], mine[1]])
    expect(page1.hasMore).toBe(true)
    // The page-1 cursor is a v2 frozen-reference cursor carrying the
    // boundary post's score at the session's frozen instant.
    const decoded = decodeRankedCursor(page1.nextCursor)
    expect(decoded?.kind).toBe('ranked')
    if (decoded?.kind === 'ranked') {
      expect(decoded.score).toBe(page1.items[1]?.rankScore)
      expect(decoded.ref.getTime()).toBeLessThanOrEqual(Date.now())
    }
    // Between pages: a new post that would rank FIRST under live scoring,
    // and a soft-delete of a not-yet-seen post. Neither may disturb the
    // frozen session: the intruder stays out (it was not in the snapshot)
    // and the deleted post simply drops out — nothing else moves, repeats
    // or vanishes. (Under the old Date.now()/SQL now() cursor the boundary
    // post duplicated on every page turn, which the old `seen`-dedupe in
    // the for-you test above silently hid.)
    const intruder = await createPost(alpha, `Feeds stable intruder ${suffix}`, 'forYou')
    await db.updateTable('posts').set({like_count: 100}).where('id', '=', intruder).execute()
    await db.updateTable('posts').set({deleted_at: new Date()}).where('id', '=', mine[5]).execute()
    const seen: string[] = [mine[0]!, mine[1]!]
    let cursor: string | null = page1.nextCursor
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = await feed.resolveFeed('for-you', {viewerActorId: beta.actorId, limit: 2, cursor})
      for (const item of page.items) {
        expect(item.id).not.toBe(intruder)
        if (mine.includes(item.id)) seen.push(item.id)
      }
      if (!page.hasMore) break
      expect(page.nextCursor).not.toBeNull()
      cursor = page.nextCursor
    }
    expect(seen).toEqual([mine[0], mine[1], mine[2], mine[3], mine[4]])
  })

  it('pages for-you from a frozen-reference cursor and still accepts legacy cursors', async () => {
    const alpha = await createVerifiedUser(`fstf${suffix}`.slice(0, 20), 'Feeds Frozen Alpha')
    const beta = await createVerifiedUser(`fstg${suffix}`.slice(0, 20), 'Feeds Frozen Beta')
    const ids: string[] = []
    for (const likeCount of [30, 20, 10]) {
      const id = await createPost(alpha, `Feeds frozen ${likeCount} ${suffix}`, 'forYou')
      await db.updateTable('posts').set({like_count: likeCount}).where('id', '=', id).execute()
      ids.push(id)
    }
    // The boundary post's DTO, from a wide page (these three outrank every
    // other for-you post in the suite: 10 likes is already ~68 vs ~52).
    const probe = await feed.resolveFeed('for-you', {viewerActorId: beta.actorId, limit: 50})
    const first = probe.items.find(item => item.id === ids[0])
    expect(first).toBeDefined()
    const dto = first!.payload as SocialPostDto
    // Forge a v2 cursor for that boundary with a reference time 10 minutes
    // in the past: the SQL must score against the stored ref, not now().
    // (A cursor the old code could not even parse: it would throw.)
    const ref = new Date(Date.now() - 10 * 60_000)
    const forged = encodeRankedCursor({score: rankingV1Score(dto, ref), createdAt: first!.rankedAt, id: first!.id, ref})
    const fromForged: string[] = []
    let cursor: string | null = forged
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = await feed.resolveFeed('for-you', {viewerActorId: beta.actorId, limit: 1, cursor})
      for (const item of page.items) {
        if (ids.includes(item.id)) fromForged.push(item.id)
      }
      if (!page.hasMore) break
      expect(page.nextCursor).not.toBeNull()
      cursor = page.nextCursor
    }
    expect(fromForged).toEqual(ids.slice(1))
    // A legacy pipe cursor for the same boundary still pages (no throw,
    // remaining items returned). Its boundary post may reappear: a legacy
    // cursor carries no frozen ref, so its score is already stale by the
    // time SQL runs — the old format's known quirk, kept for compat only.
    const legacy = `${rankingV1Score(dto)}|${first!.rankedAt}|${first!.id}`
    const legacyPage = await feed.resolveFeed('for-you', {viewerActorId: beta.actorId, limit: 50, cursor: legacy})
    expect(legacyPage.items.map(item => item.id)).toContain(ids[1])
    expect(legacyPage.items.map(item => item.id)).toContain(ids[2])
  })
})

/** A Standard 2.1 manifest declaring one declarative topic feed (PR #273 shape). */
function feedManifest(moduleId: string, version: string): GreenfieldModuleManifest {
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name: moduleId.split('.').at(-1) ?? moduleId,
    description: `Fixture feed module ${moduleId}`,
    version,
    standardVersion: '2.1.0',
    sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
    publisher: {publisherId: 'modula', displayName: 'Modula', website: 'https://modula.digital'},
    source: {
      provider: 'github',
      repository: 'modula-mod/feeds-fixtures',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'dist/greenfield.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['feeds-fixture']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web'],
    },
    permissions: [],
    dependencies: [],
    contributions: {
      feeds: [
        {
          id: `${moduleId}.feed.game-dev`,
          title: 'Game Dev',
          feedId: 'game-dev',
          kind: 'topic',
          mode: 'declarative',
          sources: [{type: 'posts', topic: 'Game Dev'}],
          filters: {excludeBlockedMuted: true},
          ranking: 'chrono',
        },
      ],
    },
    dependencyGraph: {version: '2.0.0', requires: [], optional: [], recommended: [], conflicts: [], replaces: [], provides: []},
    capabilityDiscovery: {version: '2.0.0'},
    serviceRegistry: {version: '2.0.0', items: []},
    apiRegistry: {version: '2.0.0', items: []},
    hookRegistry: {version: '2.0.0', items: []},
    permissionModel: {version: '2.0.0', categories: {}},
    jobRegistry: {version: '2.0.0', items: []},
    storageModel: {version: '2.0.0', items: []},
    widgetRegistry: {version: '2.0.0', items: []},
    navigationRegistry: {version: '2.0.0', items: []},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
  } as GreenfieldModuleManifest
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}
