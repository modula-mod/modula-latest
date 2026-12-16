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

  async function createPost(user: User, text: string, audience = 'public'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text, audience, feed: 'forYou', idempotencyKey: `feed-recipe-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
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
    expect(following.alwaysExcluded).toEqual(['non-public-posts', 'deleted-posts', 'blocked-or-muted-authors'])
    expect(following.description).toContain('Empty when signed out')

    const forYou = await get('for-you')
    expect(forYou.alwaysExcluded).toEqual(
      ['non-public-posts', 'deleted-posts', 'posts-outside-forYou-and-following-feed-tags', 'blocked-or-muted-authors'],
    )
    expect(forYou.ranking.mode).toBe('ranking-v1')

    const modules = await get('modules')
    expect(modules.alwaysExcluded).toEqual(
      ['non-public-posts', 'deleted-posts', 'posts-without-the-modules-feed-tag', 'blocked-or-muted-authors'],
    )

    const video = await get('video')
    expect(video.alwaysExcluded).toEqual([
      'non-public-posts',
      'deleted-posts',
      'posts-without-a-ready-video-attachment',
      'test-account-authors',
      'active-trial-reels-of-authors-the-viewer-follows',
      'blocked-or-muted-authors',
    ])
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
})
