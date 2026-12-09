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

// P10 hashtag timelines + discovery polish (FEATURES.md §12, migration 142):
// hashtag timelines (chrono + ranking-v1), hashtag follows, the Explore
// grid with "Your Algorithm" topic controls, curated topic feeds
// (STEM + Local) and the algorithm topic-controls endpoints.
describeIfDb('Discovery P10', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let attachments: AttachmentService
  let postWrites: PostWriteService
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-discovery-p10-'))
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

  const anon = (method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, ...(payload === undefined ? {} : {payload})})

  async function createPost(user: User, text: string, feedMode: 'following' | 'forYou' | 'modules' = 'forYou'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: feedMode,
      idempotencyKey: `discovery-p10-${suffix}-${randomUUID()}`,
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

  async function setLocation(user: User, label: string, visibility: 'public' | 'followers' | 'private' = 'public'): Promise<void> {
    await db
      .updateTable('profiles')
      .set({location_label: label, location_visibility: visibility})
      .where('actor_id', '=', user.actorId)
      .execute()
  }

  /** Collect every item id from a cursor-paged endpoint (FeedPage or Explore shape). */
  async function collectIds(user: User | null, url: string, limit: number): Promise<string[]> {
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

  it('applies migration 142 and seeds the STEM + Local topic feeds', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('174')
    for (const table of ['greenfield_topic_feeds', 'greenfield_hashtag_follows', 'greenfield_algorithm_topic_controls']) {
      const count = await db.selectFrom(table as never).select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
      expect(Number(count.count)).toBeGreaterThanOrEqual(0)
    }
    const topics = await anon('GET', '/v1/topics')
    expect(topics.statusCode).toBe(200)
    const items = topics.json().data.items as Array<{slug: string; kind: string; tags: string[]; requiresLocation: boolean}>
    expect(items.map(item => item.slug)).toEqual(['stem', 'local'])
    const stem = items.find(item => item.slug === 'stem')!
    expect(stem.kind).toBe('hashtag')
    expect(stem.tags).toContain('science')
    expect(stem.requiresLocation).toBe(false)
    const local = items.find(item => item.slug === 'local')!
    expect(local.kind).toBe('local')
    expect(local.requiresLocation).toBe(true)
  })

  it('hashtag timeline matches #tag exactly, case-insensitively, and pages', async () => {
    const alpha = await createVerifiedUser(`p10-tag-a-${suffix}`, 'Tag Alpha')
    const beta = await createVerifiedUser(`p10-tag-b-${suffix}`, 'Tag Beta')
    const tag = `photo${suffix}`
    const match = await createPost(alpha, `Sunset #${tag} over the sea`)
    const upper = await createPost(beta, `Another #${tag.toUpperCase()} shot`)
    const longer = await createPost(alpha, `Not this #${tag}graphy one`)
    const plain = await createPost(beta, 'No hashtag here at all')
    const res = await anon('GET', `/v1/hashtags/${tag}?limit=1`)
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.hashtag).toMatchObject({tag, followed: false, followerCount: 0})
    expect(data.hashtag.postCount).toBe(2)
    expect(data.ranking).toBe('chrono')
    const ids = await collectIds(null, `/v1/hashtags/${tag}`, 1)
    expect(ids).toEqual([upper, match])
    expect(ids).not.toContain(longer)
    expect(ids).not.toContain(plain)
    // A # prefix in the path and mixed case resolve to the same timeline.
    const prefixed = await anon('GET', `/v1/hashtags/%23${tag.toUpperCase()}`)
    expect(prefixed.statusCode).toBe(200)
    expect(prefixed.json().data.hashtag.tag).toBe(tag)
  })

  it('hashtag timeline ranking-v1 orders by engagement, and invalid tags fail', async () => {
    const alpha = await createVerifiedUser(`p10-rank-a-${suffix}`, 'Rank Alpha')
    const beta = await createVerifiedUser(`p10-rank-b-${suffix}`, 'Rank Beta')
    const tag = `rank${suffix}`
    const older = await createPost(alpha, `First #${tag} post`)
    const newer = await createPost(beta, `Second #${tag} post`)
    const liked = await authed(alpha, 'PUT', `/v1/posts/${older}/reaction`, {type: 'like'})
    expect(liked.statusCode, liked.body).toBe(200)
    const chrono = await anon('GET', `/v1/hashtags/${tag}?limit=10`)
    expect(chrono.json().data.items.map((item: any) => item.id)).toEqual([newer, older])
    const ranked = await anon('GET', `/v1/hashtags/${tag}?limit=10&ranking=ranking-v1`)
    expect(ranked.statusCode).toBe(200)
    expect(ranked.json().data.ranking).toBe('ranking-v1')
    expect(ranked.json().data.items.map((item: any) => item.id)).toEqual([older, newer])
    const badRanking = await anon('GET', `/v1/hashtags/${tag}?ranking=nope`)
    expect(badRanking.statusCode).toBe(400)
    expect(badRanking.json().error.code).toBe('VALIDATION_FAILED')
    const badTag = await anon('GET', '/v1/hashtags/foo%20bar')
    expect(badTag.statusCode).toBe(400)
    const unknown = await anon('GET', `/v1/hashtags/neverused${suffix}`)
    expect(unknown.statusCode).toBe(200)
    expect(unknown.json().data.hashtag.postCount).toBe(0)
    expect(unknown.json().data.items).toEqual([])
  })

  it('hashtag follows round-trip and list followed hashtags', async () => {
    const alpha = await createVerifiedUser(`p10-fol-a-${suffix}`, 'Follow Alpha')
    const tag = `follow${suffix}`
    await createPost(alpha, `Post #${tag}`)
    const anonFollow = await anon('POST', `/v1/hashtags/${tag}/follow`)
    expect([400, 401]).toContain(anonFollow.statusCode)
    const followed = await authed(alpha, 'POST', `/v1/hashtags/${tag}/follow`)
    expect(followed.statusCode, followed.body).toBe(200)
    expect(followed.json().data).toMatchObject({tag, followed: true, followerCount: 1})
    const timeline = await authed(alpha, 'GET', `/v1/hashtags/${tag}`)
    expect(timeline.json().data.hashtag).toMatchObject({followed: true, followerCount: 1})
    const list = await authed(alpha, 'GET', '/v1/hashtags/following')
    expect(list.statusCode).toBe(200)
    expect(list.json().data.items.map((item: any) => item.tag)).toContain(tag)
    const unfollowed = await authed(alpha, 'DELETE', `/v1/hashtags/${tag}/follow`)
    expect(unfollowed.json().data).toMatchObject({tag, followed: false, followerCount: 0})
    const listAfter = await authed(alpha, 'GET', '/v1/hashtags/following')
    expect(listAfter.json().data.items.map((item: any) => item.tag)).not.toContain(tag)
  })

  it('Explore grid shows media posts only, pages, and honours topic controls', async () => {
    const alpha = await createVerifiedUser(`p10-exp-a-${suffix}`, 'Explore Alpha')
    const beta = await createVerifiedUser(`p10-exp-b-${suffix}`, 'Explore Beta')
    const boostTag = `boost${suffix}`
    const muteTag = `mute${suffix}`
    const boosted = await createVideoPost(alpha, `Boosted clip #${boostTag}`)
    const plain = await createVideoPost(beta, 'Plain clip, no tags')
    const mutedPost = await createVideoPost(beta, `Muted clip #${muteTag}`)
    await createPost(alpha, 'Text only, never a grid cell')
    // Without controls: newest first (plain and muted are newer than boosted).
    const baseline = await anon('GET', '/v1/discover/explore?limit=10')
    expect(baseline.statusCode, baseline.body).toBe(200)
    expect(baseline.json().data.ranking).toBe('explore-v1')
    const baselineIds = baseline.json().data.items.map((item: any) => item.id)
    expect(baselineIds).toContain(boosted)
    expect(baselineIds).toContain(plain)
    expect(baselineIds).toContain(mutedPost)
    expect(baselineIds.indexOf(plain)).toBeLessThan(baselineIds.indexOf(boosted))
    for (const item of baseline.json().data.items) {
      expect(item.kind).toBe('post')
      expect(item.media).not.toBeNull()
      expect(item.post.id).toBe(item.id)
    }
    // 'more' on the boost tag lifts the older boosted clip above the newer plain one.
    const setMore = await authed(alpha, 'PUT', `/v1/me/algorithm/topics/${boostTag}`, {preference: 'more'})
    expect(setMore.statusCode, setMore.body).toBe(200)
    expect(setMore.json().data).toMatchObject({tag: boostTag, preference: 'more'})
    const boostedFirst = await authed(alpha, 'GET', '/v1/discover/explore?limit=10')
    const boostedIds = boostedFirst.json().data.items.map((item: any) => item.id)
    expect(boostedIds.indexOf(boosted)).toBeLessThan(boostedIds.indexOf(plain))
    // 'muted' removes the muted clip from the grid entirely.
    const setMuted = await authed(alpha, 'PUT', `/v1/me/algorithm/topics/${muteTag}`, {preference: 'muted'})
    expect(setMuted.statusCode).toBe(200)
    const mutedOut = await authed(alpha, 'GET', '/v1/discover/explore?limit=10')
    expect(mutedOut.json().data.items.map((item: any) => item.id)).not.toContain(mutedPost)
    // Pagination still collects every (unmuted) media post exactly once.
    const paged = await collectIds(alpha, '/v1/discover/explore', 1)
    expect(paged).toContain(boosted)
    expect(paged).toContain(plain)
    expect(paged).not.toContain(mutedPost)
    expect(new Set(paged).size).toBe(paged.length)
  })

  it('algorithm topic controls validate, list and delete', async () => {
    const alpha = await createVerifiedUser(`p10-alg-a-${suffix}`, 'Algorithm Alpha')
    const bad = await authed(alpha, 'PUT', '/v1/me/algorithm/topics/science', {preference: 'all'})
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('VALIDATION_FAILED')
    const anonList = await anon('GET', '/v1/me/algorithm/topics')
    expect([400, 401]).toContain(anonList.statusCode)
    const setScience = await authed(alpha, 'PUT', '/v1/me/algorithm/topics/%23Science', {preference: 'less'})
    expect(setScience.statusCode, setScience.body).toBe(200)
    const setCooking = await authed(alpha, 'PUT', '/v1/me/algorithm/topics/cooking', {preference: 'more'})
    expect(setCooking.statusCode, setCooking.body).toBe(200)
    const list = await authed(alpha, 'GET', '/v1/me/algorithm/topics')
    expect(list.statusCode).toBe(200)
    const byTag = new Map(list.json().data.items.map((item: any) => [item.tag, item.preference]))
    // Tags normalize: '#Science' stores as 'science'.
    expect(byTag.get('science')).toBe('less')
    expect(byTag.get('cooking')).toBe('more')
    const removed = await authed(alpha, 'DELETE', '/v1/me/algorithm/topics/cooking')
    expect(removed.json().data).toMatchObject({tag: 'cooking', removed: true})
    const removedAgain = await authed(alpha, 'DELETE', '/v1/me/algorithm/topics/cooking')
    expect(removedAgain.json().data).toMatchObject({tag: 'cooking', removed: false})
    const after = await authed(alpha, 'GET', '/v1/me/algorithm/topics')
    expect(after.json().data.items.map((item: any) => item.tag)).not.toContain('cooking')
  })

  it('STEM topic feed serves hashtag items; Local serves same-location authors only', async () => {
    const alpha = await createVerifiedUser(`p10-top-a-${suffix}`, 'Topic Alpha')
    const beta = await createVerifiedUser(`p10-top-b-${suffix}`, 'Topic Beta')
    const gamma = await createVerifiedUser(`p10-top-c-${suffix}`, 'Topic Gamma')
    const city = `Kings Lynn ${suffix}`
    await setLocation(alpha, city)
    await setLocation(beta, city)
    await setLocation(gamma, 'Elsewhere')
    const science = await createPost(alpha, 'Why the sky is blue #science')
    const other = await createPost(beta, 'Just a walk, no science here')
    const stemIds = await collectIds(null, '/v1/topics/stem/items', 10)
    expect(stemIds).toContain(science)
    expect(stemIds).not.toContain(other)
    const stemDetail = await anon('GET', '/v1/topics/stem')
    expect(stemDetail.statusCode).toBe(200)
    expect(stemDetail.json().data).toMatchObject({slug: 'stem', kind: 'hashtag'})
    const unknown = await anon('GET', '/v1/topics/nope')
    expect(unknown.statusCode).toBe(404)
    // Local: alpha and beta share the city; gamma does not. Alpha's own
    // posts appear in their own Local feed.
    const localAlpha = await createPost(alpha, 'Market day in town')
    const localBeta = await createPost(beta, 'Coffee by the quay')
    const localGamma = await createPost(gamma, 'Far away post')
    const localIds = await collectIds(alpha, '/v1/topics/local/items', 10)
    expect(localIds).toContain(localAlpha)
    expect(localIds).toContain(localBeta)
    expect(localIds).not.toContain(localGamma)
    // Signed out, or a viewer with no location, gets an empty Local page.
    const anonLocal = await anon('GET', '/v1/topics/local/items')
    expect(anonLocal.statusCode).toBe(200)
    expect(anonLocal.json().data.items).toEqual([])
    expect(anonLocal.json().data.unavailableReason).toBe('no-location')
    const delta = await createVerifiedUser(`p10-top-d-${suffix}`, 'Topic Delta')
    const deltaLocal = await authed(delta, 'GET', '/v1/topics/local/items')
    expect(deltaLocal.json().data.items).toEqual([])
    expect(deltaLocal.json().data.unavailableReason).toBe('no-location')
    // A followers-visibility location never places posts in Local.
    await setLocation(gamma, city, 'followers')
    const gammaLocal = await createPost(gamma, 'Same city, hidden location')
    const localAfter = await collectIds(alpha, '/v1/topics/local/items', 10)
    expect(localAfter).not.toContain(gammaLocal)
  })

  it('hashtag timeline hides blocked authors, like the home feed', async () => {
    const alpha = await createVerifiedUser(`p10-blk-a-${suffix}`, 'Block Alpha')
    const beta = await createVerifiedUser(`p10-blk-b-${suffix}`, 'Block Beta')
    const tag = `block${suffix}`
    const visible = await createPost(alpha, `Mine #${tag}`)
    const hidden = await createPost(beta, `Theirs #${tag}`)
    const blocked = await authed(alpha, 'POST', `/v1/profiles/${beta.profileId}/block`)
    expect(blocked.statusCode, blocked.body).toBe(200)
    const ids = await collectIds(alpha, `/v1/hashtags/${tag}`, 10)
    expect(ids).toEqual([visible])
    expect(ids).not.toContain(hidden)
    // The count is global (it does not leak who is blocked); the items are filtered.
    const timeline = await authed(alpha, 'GET', `/v1/hashtags/${tag}`)
    expect(timeline.json().data.hashtag.postCount).toBe(2)
  })

  it('related tags surface co-occurring hashtags', async () => {
    const alpha = await createVerifiedUser(`p10-rel-a-${suffix}`, 'Related Alpha')
    const tag = `main${suffix}`
    const co = `co${suffix}`
    await createPost(alpha, `#${tag} and #${co} together`)
    await createPost(alpha, `#${tag} with #${co} again`)
    await createPost(alpha, `#${tag} alone`)
    const res = await anon('GET', `/v1/hashtags/${tag}`)
    expect(res.statusCode).toBe(200)
    const related = res.json().data.hashtag.relatedTags as Array<{tag: string; uses: number}>
    expect(related.find(item => item.tag === co)).toMatchObject({tag: co, uses: 2})
    expect(related.find(item => item.tag === tag)).toBeUndefined()
  })
})
