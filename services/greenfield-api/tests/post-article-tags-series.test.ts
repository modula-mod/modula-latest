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

// Articles A-S2 (migration 197): author-supplied article tags as a real
// field (create + PATCH, article DTO + feed/profile summary, by-tag
// listing) and author series — explicitly ordered collections of the
// author's own articles, with per-viewer audience filtering on every
// series read and in the article payload's prev/next navigation.
describeIfDb('Articles A-S2 tags and series', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-article-tags-series-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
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

  const anon = (method: string, url: string) => app.inject({method: method as never, url})

  const articleBody = (overrides: Record<string, unknown> = {}) => ({
    title: 'Tagged Piece',
    body: [{type: 'paragraph', spans: [{text: 'A short article body with a few words in it.'}]}],
    ...overrides,
  })

  async function createArticle(user: User, overrides: Record<string, unknown> = {}): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text: '',
      feed: 'forYou',
      idempotencyKey: `tags-series-${suffix}-${randomUUID()}`,
      ...overrides,
      article: articleBody((overrides.article as Record<string, unknown>) ?? {}),
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  async function createSeries(user: User, payload: Record<string, unknown> = {}): Promise<Record<string, any>> {
    const res = await authed(user, 'POST', '/v1/article-series', {title: 'My Series', ...payload})
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data
  }

  it('applies migration 197 and creates the tag and series tables', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('197')
    for (const table of ['greenfield_post_article_tags', 'greenfield_article_series', 'greenfield_article_series_items'] as const) {
      const row = await db.selectFrom(table).select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
      expect(Number(row.count)).toBeGreaterThanOrEqual(0)
    }
  })

  it('stores normalised tags on create and returns them in the article DTO and the summary', async () => {
    const author = await createVerifiedUser(`tag-create-${suffix}`, 'Tag Create')
    const tagA = `photo-${suffix}`
    const tagB = `travel-${suffix}`
    const postId = await createArticle(author, {article: {tags: [`#${tagA.toUpperCase()}`, tagB, tagA]}})
    const fetched = await authed(author, 'GET', `/v1/posts/${postId}`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.article.tags).toEqual([tagA, tagB].sort())
    const article = await anon('GET', `/v1/posts/${postId}/article`)
    expect(article.statusCode, article.body).toBe(200)
    expect(article.json().data.tags).toEqual([tagA, tagB].sort())
    const profile = await anon('GET', `/v1/profiles/${author.handle}/posts?limit=50`)
    const listed = profile.json().data.items.find((entry: {id: string}) => entry.id === postId)
    expect(listed.article.tags).toEqual([tagA, tagB].sort())
  })

  it('creates an article with no tags as an empty tag list, not a missing field', async () => {
    const author = await createVerifiedUser(`tag-none-${suffix}`, 'Tag None')
    const postId = await createArticle(author)
    const article = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(article.json().data.tags).toEqual([])
    const fetched = await authed(author, 'GET', `/v1/posts/${postId}`)
    expect(fetched.json().data.article.tags).toEqual([])
  })

  it('rejects invalid tag payloads on create', async () => {
    const author = await createVerifiedUser(`tag-bad-${suffix}`, 'Tag Bad')
    const tooMany = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({tags: Array.from({length: 11}, (_, i) => `tag${i}`)}),
      feed: 'forYou', idempotencyKey: `tag-many-${suffix}-${randomUUID()}`,
    })
    expect(tooMany.statusCode, tooMany.body).toBe(400)
    const badChars = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({tags: ['not a tag!']}),
      feed: 'forYou', idempotencyKey: `tag-chars-${suffix}-${randomUUID()}`,
    })
    expect(badChars.statusCode, badChars.body).toBe(400)
    const notArray = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({tags: 'solo'}),
      feed: 'forYou', idempotencyKey: `tag-solo-${suffix}-${randomUUID()}`,
    })
    expect(notArray.statusCode, notArray.body).toBe(400)
  })

  it('replaces tags on PATCH article, clears them with an empty array, and leaves them when omitted', async () => {
    const author = await createVerifiedUser(`tag-edit-${suffix}`, 'Tag Edit')
    const first = `first-${suffix}`
    const second = `second-${suffix}`
    const postId = await createArticle(author, {article: {tags: [first]}})
    const replaced = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, tags: [second]})
    expect(replaced.statusCode, replaced.body).toBe(200)
    expect(replaced.json().data.tags).toEqual([second])
    const untouched = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 2, title: 'Retitled'})
    expect(untouched.statusCode, untouched.body).toBe(200)
    expect(untouched.json().data.tags).toEqual([second])
    const cleared = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 3, tags: []})
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().data.tags).toEqual([])
  })

  it('lists public articles by tag and never lists non-public ones', async () => {
    const author = await createVerifiedUser(`tag-list-${suffix}`, 'Tag List')
    const tag = `browse-${suffix}`
    const publicId = await createArticle(author, {article: {title: 'Public One', tags: [tag]}})
    await createArticle(author, {audience: 'private', article: {title: 'Private One', tags: [tag]}})
    await createArticle(author, {audience: 'followers', article: {title: 'Followers One', tags: [tag]}})
    await createArticle(author, {article: {title: 'Other Tag', tags: [`other-${suffix}`]}})

    for (const res of [await anon('GET', `/v1/articles?tag=${tag}`), await authed(author, 'GET', `/v1/articles?tag=${tag}`)]) {
      expect(res.statusCode, res.body).toBe(200)
      const items = res.json().data.items as Array<{id: string}>
      expect(items.map(item => item.id)).toEqual([publicId])
    }
    // The tag parameter itself is normalised like a stored tag.
    const upper = await anon('GET', `/v1/articles?tag=%23${tag.toUpperCase()}`)
    expect(upper.statusCode, upper.body).toBe(200)
    expect((upper.json().data.items as Array<{id: string}>).map(item => item.id)).toEqual([publicId])
    const missing = await anon('GET', '/v1/articles')
    expect(missing.statusCode, missing.body).toBe(400)
    const unknown = await anon('GET', `/v1/articles?tag=never-used-${suffix}`)
    expect(unknown.statusCode).toBe(200)
    expect(unknown.json().data.items).toEqual([])
  })

  it('creates, edits and deletes a series with author-only mutation and version checks', async () => {
    const author = await createVerifiedUser(`series-crud-${suffix}`, 'Series Crud')
    const other = await createVerifiedUser(`series-other-${suffix}`, 'Series Other')
    const series = await createSeries(author, {title: 'Deep Dives', description: 'Long reads'})
    expect(series.title).toBe('Deep Dives')
    expect(series.description).toBe('Long reads')
    expect(series.articleCount).toBe(0)
    expect(series.version).toBe(1)
    expect(series.authorActorId).toBe(author.actorId)

    const forbidden = await authed(other, 'PATCH', `/v1/article-series/${series.id}`, {expectedVersion: 1, title: 'Hijacked'})
    expect(forbidden.statusCode, forbidden.body).toBe(403)
    const stale = await authed(author, 'PATCH', `/v1/article-series/${series.id}`, {expectedVersion: 99, title: 'Nope'})
    expect(stale.statusCode, stale.body).toBe(409)
    const empty = await authed(author, 'PATCH', `/v1/article-series/${series.id}`, {expectedVersion: 1})
    expect(empty.statusCode, empty.body).toBe(400)
    const updated = await authed(author, 'PATCH', `/v1/article-series/${series.id}`, {expectedVersion: 1, title: 'Deeper Dives', description: null})
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.title).toBe('Deeper Dives')
    expect(updated.json().data.description).toBeUndefined()
    expect(updated.json().data.version).toBe(2)

    const forbiddenDelete = await authed(other, 'DELETE', `/v1/article-series/${series.id}`)
    expect(forbiddenDelete.statusCode, forbiddenDelete.body).toBe(403)
    const deleted = await authed(author, 'DELETE', `/v1/article-series/${series.id}`)
    expect(deleted.statusCode, deleted.body).toBe(200)
    const gone = await anon('GET', `/v1/article-series/${series.id}`)
    expect(gone.statusCode, gone.body).toBe(404)
    const unknown = await anon('GET', `/v1/article-series/${randomUUID()}`)
    expect(unknown.statusCode).toBe(404)
  })

  it('rejects invalid series creates', async () => {
    const author = await createVerifiedUser(`series-bad-${suffix}`, 'Series Bad')
    const noTitle = await authed(author, 'POST', '/v1/article-series', {title: '  '})
    expect(noTitle.statusCode, noTitle.body).toBe(400)
    const longTitle = await authed(author, 'POST', '/v1/article-series', {title: 'A'.repeat(201)})
    expect(longTitle.statusCode, longTitle.body).toBe(400)
    const longDescription = await authed(author, 'POST', '/v1/article-series', {title: 'Fine', description: 'x'.repeat(2001)})
    expect(longDescription.statusCode, longDescription.body).toBe(400)
    const unauthenticated = await anon('POST', '/v1/article-series')
    expect(unauthenticated.statusCode).toBe(401)
  })

  it('sets, reorders and removes series items in the author order', async () => {
    const author = await createVerifiedUser(`series-items-${suffix}`, 'Series Items')
    const a = await createArticle(author, {article: {title: 'Part One'}})
    const b = await createArticle(author, {article: {title: 'Part Two'}})
    const c = await createArticle(author, {article: {title: 'Part Three'}})
    const series = await createSeries(author, {title: 'Trilogy'})

    const set = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [a, b, c]})
    expect(set.statusCode, set.body).toBe(200)
    const items = set.json().data.items as Array<{position: number; post: {id: string}}>
    expect(items.map(item => [item.position, item.post.id])).toEqual([[0, a], [1, b], [2, c]])
    expect(set.json().data.articleCount).toBe(3)

    const reordered = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [c, a]})
    expect(reordered.statusCode, reordered.body).toBe(200)
    const after = reordered.json().data.items as Array<{position: number; post: {id: string}}>
    expect(after.map(item => [item.position, item.post.id])).toEqual([[0, c], [1, a]])

    const read = await anon('GET', `/v1/article-series/${series.id}`)
    expect(read.statusCode, read.body).toBe(200)
    expect((read.json().data.items as Array<{post: {id: string}}>).map(item => item.post.id)).toEqual([c, a])
  })

  it('refuses series items that are not the author own articles', async () => {
    const author = await createVerifiedUser(`series-own-${suffix}`, 'Series Own')
    const other = await createVerifiedUser(`series-own-oth-${suffix}`, 'Series Own Other')
    const mine = await createArticle(author)
    const theirs = await createArticle(other)
    const plain = await authed(author, 'POST', '/v1/posts', {
      text: 'just a post', feed: 'forYou', idempotencyKey: `series-plain-${suffix}-${randomUUID()}`,
    })
    expect(plain.statusCode, plain.body).toBe(201)
    const series = await createSeries(author)

    const foreign = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [theirs]})
    expect(foreign.statusCode, foreign.body).toBe(403)
    const notArticle = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [plain.json().data.id]})
    expect(notArticle.statusCode, notArticle.body).toBe(400)
    const missing = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [randomUUID()]})
    expect(missing.statusCode, missing.body).toBe(404)
    const duplicate = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [mine, mine]})
    expect(duplicate.statusCode, duplicate.body).toBe(400)
    const notMine = await authed(other, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [theirs]})
    expect(notMine.statusCode, notMine.body).toBe(403)
  })

  it('surfaces series membership, position and prev/next in the article payload', async () => {
    const author = await createVerifiedUser(`series-nav-${suffix}`, 'Series Nav')
    const a = await createArticle(author, {article: {title: 'Nav One'}})
    const b = await createArticle(author, {article: {title: 'Nav Two'}})
    const c = await createArticle(author, {article: {title: 'Nav Three'}})
    const series = await createSeries(author, {title: 'Journey'})
    const set = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [a, b, c]})
    expect(set.statusCode, set.body).toBe(200)

    const middle = await anon('GET', `/v1/posts/${b}/article`)
    expect(middle.statusCode, middle.body).toBe(200)
    expect(middle.json().data.series).toEqual([
      {seriesId: series.id, title: 'Journey', position: 1, previousPostId: a, nextPostId: c},
    ])
    const first = await anon('GET', `/v1/posts/${a}/article`)
    expect(first.json().data.series[0]).toMatchObject({position: 0, previousPostId: null, nextPostId: b})
    const last = await anon('GET', `/v1/posts/${c}/article`)
    expect(last.json().data.series[0]).toMatchObject({position: 2, previousPostId: b, nextPostId: null})

    // The summary carries membership + position, without navigation.
    const summary = await anon('GET', `/v1/posts/${b}`)
    expect(summary.json().data.article.series).toEqual([{seriesId: series.id, title: 'Journey', position: 1}])
  })

  it('never leaks non-public articles through a series read or through article navigation', async () => {
    const author = await createVerifiedUser(`series-leak-${suffix}`, 'Series Leak')
    const stranger = await createVerifiedUser(`series-leak-oth-${suffix}`, 'Series Leak Other')
    const pub = await createArticle(author, {article: {title: 'Open Chapter'}})
    const priv = await createArticle(author, {audience: 'private', article: {title: 'Secret Chapter'}})
    const foll = await createArticle(author, {audience: 'followers', article: {title: 'Followers Chapter'}})
    const pub2 = await createArticle(author, {article: {title: 'Open Finale'}})
    const series = await createSeries(author, {title: 'Mixed Audiences'})
    const set = await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [pub, priv, foll, pub2]})
    expect(set.statusCode, set.body).toBe(200)
    expect(set.json().data.articleCount).toBe(4)

    for (const res of [await anon('GET', `/v1/article-series/${series.id}`), await authed(stranger, 'GET', `/v1/article-series/${series.id}`)]) {
      expect(res.statusCode, res.body).toBe(200)
      const data = res.json().data
      expect(data.articleCount).toBe(2)
      expect((data.items as Array<{post: {id: string}}>).map(item => item.post.id)).toEqual([pub, pub2])
      expect(res.body).not.toContain('Secret Chapter')
      expect(res.body).not.toContain('Followers Chapter')
      expect(res.body).not.toContain(priv)
      expect(res.body).not.toContain(foll)
    }

    // Navigation from a public article skips the unreadable middle
    // items entirely: prev/next point at the nearest readable article.
    const first = await anon('GET', `/v1/posts/${pub}/article`)
    expect(first.json().data.series[0]).toMatchObject({position: 0, previousPostId: null, nextPostId: pub2})
    const last = await anon('GET', `/v1/posts/${pub2}/article`)
    expect(last.json().data.series[0]).toMatchObject({position: 3, previousPostId: pub, nextPostId: null})

    // The author still sees the whole series, in order.
    const own = await authed(author, 'GET', `/v1/article-series/${series.id}`)
    expect((own.json().data.items as Array<{post: {id: string}}>).map(item => item.post.id)).toEqual([pub, priv, foll, pub2])
    const ownNav = await authed(author, 'GET', `/v1/posts/${pub}/article`)
    expect(ownNav.json().data.series[0]).toMatchObject({nextPostId: priv})
  })

  it('lists an author series on the profile with viewer-visible counts', async () => {
    const author = await createVerifiedUser(`series-prof-${suffix}`, 'Series Profile')
    const pub = await createArticle(author, {article: {title: 'Profile Public'}})
    const priv = await createArticle(author, {audience: 'private', article: {title: 'Profile Private'}})
    const series = await createSeries(author, {title: 'Profile Series'})
    await authed(author, 'PUT', `/v1/article-series/${series.id}/items`, {postIds: [pub, priv]})

    const anonList = await anon('GET', `/v1/profiles/${author.handle}/article-series`)
    expect(anonList.statusCode, anonList.body).toBe(200)
    const anonItems = anonList.json().data.items as Array<{id: string; articleCount: number}>
    expect(anonItems).toHaveLength(1)
    expect(anonItems[0]).toMatchObject({id: series.id, articleCount: 1})
    const ownList = await authed(author, 'GET', `/v1/profiles/${author.handle}/article-series`)
    expect((ownList.json().data.items as Array<{articleCount: number}>)[0]!.articleCount).toBe(2)
    const missing = await anon('GET', `/v1/profiles/no-such-${suffix}/article-series`)
    expect(missing.statusCode).toBe(404)
  })
})
