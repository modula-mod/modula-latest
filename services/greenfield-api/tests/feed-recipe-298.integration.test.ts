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

// Find 298: inspectable Feed Recipes over the real custom-feed store and
// resolver. Samples must be posts the feed itself returns this viewer,
// each with the exact stored rules that admit it.
describeIfDb('Find 298 feed recipe', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-feed-recipe-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4061'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4061'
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
    const created = await createServer(loadConfig())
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
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    expect((await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})).statusCode).toBe(200)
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

  async function createPost(user: User, text: string, audience = 'public', feed = 'forYou'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text, audience, feed, idempotencyKey: `feed-recipe-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  /** Every item id from a cursor-paged feed-items endpoint, as this viewer. */
  async function collectItemIds(user: User, url: string): Promise<string[]> {
    const seen: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 30; pageNo += 1) {
      const query = `limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const res = await authed(user, 'GET', `${url}?${query}`)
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

  async function createFeed(user: User, body: unknown): Promise<any> {
    const res = await authed(user, 'POST', '/v1/feeds', body)
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data
  }

  it('explains a custom recipe and why each sample qualifies, with tag boundaries honoured', async () => {
    const owner = await createVerifiedUser(`fr-owner-${suffix}`, 'Recipe Owner')
    const author = await createVerifiedUser(`fr-author-${suffix}`, 'Recipe Author')
    const tag = `photo${suffix}`
    const matching = await createPost(author, `A walk #${tag} and a quiet harbour`)
    const longerTag = await createPost(author, `Not this one #${tag}graphy`)
    const keywordOnly = await createPost(owner, `The HARBOUR at dawn ${suffix}`)
    const privatePost = await createPost(author, `Hidden #${tag} harbour`, 'followers')
    const feed = await createFeed(owner, {
      title: 'Harbour photos',
      definition: {
        rules: [{type: 'hashtags', tags: [tag]}, {type: 'keywords', terms: ['harbour']}],
        ranking: 'chrono',
        filters: {maxAgeHours: 720},
      },
    })

    const res = await app.inject({method: 'GET', url: `/v1/feeds/${feed.id}/recipe?samples=10`})
    expect(res.statusCode, res.body).toBe(200)
    const recipe = res.json().data
    expect(recipe).toMatchObject({
      feedId: feed.id,
      title: 'Harbour photos',
      feedKind: 'custom',
      owner: {accountId: owner.accountId, handle: `@fr-owner-${suffix}`},
      combination: 'any-rule',
      sources: null,
      ranking: {mode: 'chrono'},
      chronologicalFollowing: {feedId: 'following', available: true},
    })
    expect(typeof recipe.lastChangedAt).toBe('string')
    expect(recipe.filters).toMatchObject({excludeBlockedMuted: true, maxAgeHours: 720})
    expect(recipe.alwaysExcluded).toContain('non-public-posts')
    expect(recipe.rules).toHaveLength(2)
    expect(recipe.rules[0].description).toContain(`#${tag}`)
    expect(recipe.unavailable.map((entry: any) => entry.feature)).toEqual(
      ['remoteGenerators', 'definitionVersionHistory', 'perRuleQuotas'],
    )

    const byId = new Map(recipe.samples.map((sample: any) => [sample.post.id, sample]))
    expect(byId.has(longerTag)).toBe(false)
    expect(byId.has(privatePost)).toBe(false)
    expect(byId.get(matching).matchedRules).toEqual([
      {ruleIndex: 0, type: 'hashtags', matched: [tag]},
      {ruleIndex: 1, type: 'keywords', matched: ['harbour']},
    ])
    expect(byId.get(keywordOnly).matchedRules).toEqual([
      {ruleIndex: 1, type: 'keywords', matched: ['harbour']},
    ])
    // Every sample is admitted by at least one named rule.
    for (const sample of recipe.samples) expect(sample.matchedRules.length).toBeGreaterThan(0)
  })

  it('profiles healing and following stay viewer-scoped in samples', async () => {
    const owner = await createVerifiedUser(`fr-scope-o-${suffix}`, 'Scope Owner')
    const author = await createVerifiedUser(`fr-scope-a-${suffix}`, 'Scope Author')
    const viewer = await createVerifiedUser(`fr-scope-v-${suffix}`, 'Scope Viewer')
    const post = await createPost(author, `Scoped post ${suffix}`)
    // Legacy PROFILE id in the profiles rule, plus a following rule.
    const feed = await createFeed(owner, {
      title: 'Scoped',
      definition: {rules: [{type: 'profiles', actorIds: [author.profileId]}, {type: 'following'}]},
    })

    const anon = (await app.inject({method: 'GET', url: `/v1/feeds/${feed.id}/recipe`})).json().data
    const anonSample = anon.samples.find((sample: any) => sample.post.id === post)
    expect(anonSample.matchedRules).toEqual([{ruleIndex: 0, type: 'profiles', matched: [author.actorId]}])

    expect((await authed(viewer, 'POST', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)
    const seen = (await authed(viewer, 'GET', `/v1/feeds/${feed.id}/recipe`)).json().data
    const sample = seen.samples.find((entry: any) => entry.post.id === post)
    expect(sample.matchedRules).toEqual([
      {ruleIndex: 0, type: 'profiles', matched: [author.actorId]},
      {ruleIndex: 1, type: 'following', matched: []},
    ])
  })

  it('built-ins state their sources honestly; bad input and unknown feeds fail plainly', async () => {
    const following = await app.inject({method: 'GET', url: '/v1/feeds/following/recipe'})
    expect(following.statusCode, following.body).toBe(200)
    expect(following.json().data).toMatchObject({
      feedKind: 'builtIn',
      owner: null,
      lastChangedAt: null,
      combination: 'built-in-sources',
      rules: [],
      samples: [],
      ranking: {mode: 'chrono'},
    })
    expect(following.json().data.sources).toEqual([{type: 'posts', authors: 'following'}])
    expect(following.json().data.unavailable.map((entry: any) => entry.feature)).toContain('sampleExplanations')

    expect((await app.inject({method: 'GET', url: '/v1/feeds/nope-nope/recipe'})).statusCode).toBe(404)
    const bad = await app.inject({method: 'GET', url: '/v1/feeds/following/recipe?samples=99'})
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('VALIDATION_FAILED')
    const none = await app.inject({method: 'GET', url: '/v1/feeds/following/recipe?samples=0'})
    expect(none.statusCode).toBe(200)
  })

  it('every built-in recipe matches its resolver, not its manifest summary', async () => {
    const get = async (id: string) => {
      const res = await app.inject({method: 'GET', url: `/v1/feeds/${id}/recipe`})
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data
    }

    const discover = await get('discover')
    expect(discover.sources).toBeNull()
    expect(discover.filters).toBeNull()
    expect(discover.ranking.mode).toBe('fixed-sections')
    expect(discover.ranking.description).toContain('positional')
    expect(discover.alwaysExcluded).toEqual(['ordinary-post-items'])
    expect(discover.sections.map((section: any) => section.kind)).toEqual(
      ['live', 'trending-topic', 'featured-module', 'suggested-profile', 'media', 'reel'],
    )
    expect(discover.sections[1].ordering).toContain('score')
    expect(discover.sections[2].ordering).toContain('sort_order')
    expect(discover.sections[4].exclusions).toContain('test-account-authors')
    expect(discover.description).toContain('no ordinary post items')
    // No whole-recipe claim anywhere.
    expect(JSON.stringify(discover.unavailable)).not.toContain('whole recipe')

    const week = await get('week-summary')
    expect(week.filters).toEqual({excludeBlockedMuted: false, maxAgeHours: 168})
    expect(week.alwaysExcluded).not.toContain('blocked-or-muted-authors')
    expect(week.description).toContain('viewer is ignored')
    expect(week.sections).toBeNull()

    const following = await get('following')
    expect(following.alwaysExcluded).toEqual([
      'non-public-posts', 'deleted-posts', 'blocked-or-muted-authors',
      'exclusive-feed-profile-members', 'posts-hidden-by-active-quiet-words',
    ])
    expect(following.description).toContain('Empty when signed out')

    const forYou = await get('for-you')
    expect(forYou.alwaysExcluded).toEqual([
      'non-public-posts', 'deleted-posts', 'posts-outside-forYou-and-following-feed-tags',
      'blocked-or-muted-authors', 'exclusive-feed-profile-members', 'posts-hidden-by-active-quiet-words',
    ])
    expect(forYou.ranking.mode).toBe('ranking-v1')
    // The old false claim must never return: the viewer removes more
    // than blocked or muted authors here.
    expect(forYou.description).not.toContain('only removes')

    const modules = await get('modules')
    expect(modules.alwaysExcluded).toEqual([
      'non-public-posts', 'deleted-posts', 'posts-without-the-modules-feed-tag',
      'blocked-or-muted-authors', 'posts-hidden-by-active-quiet-words',
    ])

    const video = await get('video')
    expect(video.alwaysExcluded).toEqual([
      'non-public-posts',
      'deleted-posts',
      'posts-without-a-ready-video-attachment',
      'test-account-authors',
      'active-trial-reels-of-authors-the-viewer-follows',
      'blocked-or-muted-authors',
    ])

    // Scope, stated exactly: exclusive removal is following/for-you
    // only, active Quiet words add modules, and video, Discover and
    // Week Summary resolve with neither filter, so neither is claimed
    // anywhere in their recipes.
    for (const recipe of [following, forYou]) {
      expect(recipe.description).toContain(
        'Profile members of exclusive custom feeds owned by the signed-in account are also removed, never the viewer themself.',
      )
    }
    for (const recipe of [following, forYou, modules]) {
      expect(recipe.description).toContain(
        'Active Quiet words for the viewing identity hide matching posts, including a match in quoted text, except posts by the viewer themself; a rule may also spare followed authors.',
      )
    }
    expect(modules.description).not.toContain('exclusive')
    for (const recipe of [video, discover, week]) {
      expect(JSON.stringify(recipe).toLowerCase()).not.toContain('quiet')
      expect(JSON.stringify(recipe).toLowerCase()).not.toContain('exclusive')
    }
  })

  it('excludeAuthors excludes by actor id and by legacy profile id; mutes hold in samples', async () => {
    const owner = await createVerifiedUser(`fr-excl-o-${suffix}`, 'Exclude Owner')
    const author = await createVerifiedUser(`fr-excl-a-${suffix}`, 'Exclude Author')
    const other = await createVerifiedUser(`fr-excl-b-${suffix}`, 'Exclude Other')
    const viewer = await createVerifiedUser(`fr-excl-v-${suffix}`, 'Exclude Viewer')
    const term = `excl${suffix}`
    const excludedPost = await createPost(author, `Hidden by filter ${term}`)
    const keptPost = await createPost(other, `Kept ${term}`)
    const ids = (recipe: any) => recipe.samples.map((sample: any) => sample.post.id)

    // The validated contract: actor ids. Before the fix applyPostFilters
    // compared only the DTO profile id, so this sample contradicted the
    // displayed filter.
    const byActor = await createFeed(owner, {
      title: 'Exclude by actor',
      definition: {rules: [{type: 'keywords', terms: [term]}], filters: {excludeAuthors: [author.actorId]}},
    })
    const actorRecipe = (await app.inject({method: 'GET', url: `/v1/feeds/${byActor.id}/recipe?samples=10`})).json().data
    expect(actorRecipe.filters.excludeAuthors).toEqual([author.actorId])
    expect(ids(actorRecipe)).toContain(keptPost)
    expect(ids(actorRecipe)).not.toContain(excludedPost)

    // A stored legacy profile-id entry keeps excluding, as it did before.
    const byProfile = await createFeed(owner, {
      title: 'Exclude by profile',
      definition: {rules: [{type: 'keywords', terms: [term]}], filters: {excludeAuthors: [author.profileId]}},
    })
    const profileRecipe = (await app.inject({method: 'GET', url: `/v1/feeds/${byProfile.id}/recipe?samples=10`})).json().data
    expect(ids(profileRecipe)).toContain(keptPost)
    expect(ids(profileRecipe)).not.toContain(excludedPost)

    // Blocked/muted: samples are the resolver's own, so a muted author
    // disappears for that viewer and only that viewer.
    const open = await createFeed(owner, {
      title: 'Open',
      definition: {rules: [{type: 'keywords', terms: [term]}]},
    })
    expect((await authed(viewer, 'POST', `/v1/profiles/${author.profileId}/mute`)).statusCode).toBe(200)
    const mutedRecipe = (await authed(viewer, 'GET', `/v1/feeds/${open.id}/recipe?samples=10`)).json().data
    expect(ids(mutedRecipe)).toContain(keptPost)
    expect(ids(mutedRecipe)).not.toContain(excludedPost)
    const anonRecipe = (await app.inject({method: 'GET', url: `/v1/feeds/${open.id}/recipe?samples=10`})).json().data
    expect(ids(anonRecipe)).toContain(excludedPost)
  })

  it('recipe truth holds against an exclusive member and active Quiet words, feed by feed', async () => {
    const viewer = await createVerifiedUser(`fr-truth-v-${suffix}`, 'Truth Viewer')
    const member = await createVerifiedUser(`fr-truth-m-${suffix}`, 'Truth Member')
    const author = await createVerifiedUser(`fr-truth-a-${suffix}`, 'Truth Author')
    const stranger = await createVerifiedUser(`fr-truth-s-${suffix}`, 'Truth Stranger')
    expect((await authed(viewer, 'POST', `/v1/profiles/${member.profileId}/follow`)).statusCode).toBe(200)
    expect((await authed(viewer, 'POST', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)

    const term = `quiet${suffix}`
    const sparedTerm = `spared${suffix}`
    const memberPost = await createPost(member, `Member post ${suffix}`)
    const memberModules = await createPost(member, `Member announcement ${suffix}`, 'public', 'modules')
    const quietAuthorPost = await createPost(author, `Author ${term} post`)
    const quietModules = await createPost(author, `Announcement ${term} post`, 'public', 'modules')
    const quietStrangerPost = await createPost(stranger, `Stranger ${term} post`)
    const ownQuietPost = await createPost(viewer, `Own ${term} post`)
    const sparedFollowedPost = await createPost(author, `Followed ${sparedTerm} post`)
    const sparedStrangerPost = await createPost(stranger, `Stranger ${sparedTerm} post`)

    // The viewer lists themself too: exclusive removal must never remove
    // the viewer, and the Quiet exception must keep their own post.
    const creators = await createFeed(viewer, {
      title: 'Creators only',
      definition: {rules: [{type: 'profiles', actorIds: [member.actorId, viewer.actorId]}], exclusive: true},
    })
    const custom = await createFeed(viewer, {
      title: 'Combined truth',
      definition: {rules: [{type: 'keywords', terms: [term, sparedTerm]}]},
    })
    expect((await authed(viewer, 'POST', '/v1/me/quiet-words', {term})).statusCode).toBe(201)
    expect((await authed(viewer, 'POST', '/v1/me/quiet-words', {term: sparedTerm, excludeFollowed: true})).statusCode).toBe(201)

    // The resolvers first, so the recipe text below is pinned against
    // behaviour this viewer actually gets, not against itself.
    const followingIds = await collectItemIds(viewer, '/v1/feeds/following/items')
    expect(followingIds).not.toContain(memberPost)
    expect(followingIds).not.toContain(quietAuthorPost)
    expect(followingIds).toContain(sparedFollowedPost)

    const forYouIds = await collectItemIds(viewer, '/v1/feeds/for-you/items')
    expect(forYouIds).not.toContain(memberPost)
    expect(forYouIds).not.toContain(quietAuthorPost)
    expect(forYouIds).not.toContain(quietStrangerPost)
    expect(forYouIds).not.toContain(sparedStrangerPost)
    expect(forYouIds).toContain(ownQuietPost)
    expect(forYouIds).toContain(sparedFollowedPost)

    // Announcements are never removed by an exclusive feed, but an
    // active Quiet word still hides a matching one.
    const modulesIds = await collectItemIds(viewer, '/v1/feeds/modules/items')
    expect(modulesIds).toContain(memberModules)
    expect(modulesIds).not.toContain(quietModules)

    // The custom feed itself is unchanged by its flag, and its recipe
    // neither claims the Home removal nor exposes the flag.
    expect(await collectItemIds(viewer, `/v1/feeds/${creators.id}/items`)).toContain(memberPost)
    const creatorsRecipe = (await authed(viewer, 'GET', `/v1/feeds/${creators.id}/recipe?samples=10`)).json().data
    expect(creatorsRecipe.samples.map((sample: any) => sample.post.id)).toContain(memberPost)
    expect(JSON.stringify(creatorsRecipe).toLowerCase()).not.toContain('exclusive')

    const customRecipe = (await authed(viewer, 'GET', `/v1/feeds/${custom.id}/recipe?samples=10`)).json().data
    const customSampleIds = customRecipe.samples.map((sample: any) => sample.post.id)
    expect(customSampleIds).not.toContain(quietAuthorPost)
    expect(customSampleIds).not.toContain(quietStrangerPost)
    expect(customSampleIds).not.toContain(sparedStrangerPost)
    expect(customSampleIds).toContain(ownQuietPost)
    expect(customSampleIds).toContain(sparedFollowedPost)
    expect(customRecipe.alwaysExcluded).toEqual([
      'non-public-posts', 'deleted-posts', 'posts-outside-forYou-and-following-feed-tags',
      'module-announcement-posts', 'blocked-or-muted-authors', 'posts-hidden-by-active-quiet-words',
    ])
    expect(customRecipe.description).toContain(
      'Active Quiet words for the viewing identity hide matching posts, including a match in quoted text, except posts by the viewer themself; a rule may also spare followed authors.',
    )
    expect(customRecipe.description).not.toContain('exclusive')
  })
})
