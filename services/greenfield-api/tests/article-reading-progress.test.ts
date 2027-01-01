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

// Articles A-S5 (migration 203): per-reader reading progress + author
// stats. This reverses the finds 425/426 decision not to record reading
// progress, on Andrei's explicit instruction of 2026-12-25. Covered:
// upsert semantics (furthest only moves forward, seconds accumulate),
// own-only writes/reads, post.read policy on progress writes, the
// finished threshold (>= 95% or final block), aggregate correctness,
// author-only stats, and no per-reader leak in any stats response.
describeIfDb('Articles A-S5 reading progress + author stats', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-article-reading-progress-'))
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

  // Four blocks, so the final block index is 3.
  const articleBody = () => ({
    title: 'Progress Post',
    body: [
      {type: 'heading', level: 1, spans: [{text: 'Start'}]},
      {type: 'paragraph', spans: [{text: 'First.'}]},
      {type: 'paragraph', spans: [{text: 'Second.'}]},
      {type: 'paragraph', spans: [{text: 'Last.'}]},
    ],
  })

  async function createArticle(user: User, audience?: string, blocks = 4): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text: '',
      feed: 'forYou',
      idempotencyKey: `s5-article-${suffix}-${randomUUID()}`,
      ...(audience ? {audience} : {}),
      article: {...articleBody(), body: articleBody().body.slice(0, blocks)},
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  const report = (user: User, postId: string, payload: Record<string, unknown>) =>
    authed(user, 'PUT', `/v1/posts/${postId}/reading-progress`, payload)

  it('applies migration 203 and creates greenfield_article_reading_progress', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('224')
    const table = await db.selectFrom('greenfield_article_reading_progress').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(table.count)).toBeGreaterThanOrEqual(0)
  })

  it('records progress with upsert semantics: furthest only moves forward, seconds accumulate', async () => {
    const author = await createVerifiedUser(`s5-upsert-author-${suffix}`, 'Upsert Author')
    const reader = await createVerifiedUser(`s5-upsert-reader-${suffix}`, 'Upsert Reader')
    const postId = await createArticle(author)

    const first = await report(reader, postId, {progress: 0.4, furthestBlockIndex: 1, readingTimeDeltaSeconds: 30})
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data).toMatchObject({
      postId, progress: 0.4, furthestBlockIndex: 1, blockCount: 4,
      finished: false, finishedAt: null, readingSeconds: 30,
    })

    // A stale report from another device must not rewind progress.
    const stale = await report(reader, postId, {progress: 0.1, furthestBlockIndex: 0, readingTimeDeltaSeconds: 10})
    expect(stale.statusCode, stale.body).toBe(200)
    expect(stale.json().data).toMatchObject({progress: 0.4, furthestBlockIndex: 1, readingSeconds: 40})

    const forward = await report(reader, postId, {progress: 0.6, furthestBlockIndex: 2, readingTimeDeltaSeconds: 20})
    expect(forward.json().data).toMatchObject({progress: 0.6, furthestBlockIndex: 2, readingSeconds: 60})

    // One row per (reader, article), however many reports.
    const rows = await db.selectFrom('greenfield_article_reading_progress')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('reader_actor_id', '=', reader.actorId).where('post_id', '=', postId)
      .executeTakeFirstOrThrow()
    expect(Number(rows.count)).toBe(1)

    // The reader reads their own progress back (resume).
    const own = await authed(reader, 'GET', `/v1/posts/${postId}/reading-progress`)
    expect(own.statusCode, own.body).toBe(200)
    expect(own.json().data).toMatchObject({progress: 0.6, readingSeconds: 60})
  })

  it('does not infer a final block report when the reader only sent a fraction', async () => {
    const author = await createVerifiedUser(`s5-short-author-${suffix}`, 'Short Author')
    const reader = await createVerifiedUser(`s5-short-reader-${suffix}`, 'Short Reader')
    const id = await createArticle(author, undefined, 1)
    expect((await report(reader, id, {progress: 0.01})).json().data.finished).toBe(false)
    expect((await report(reader, id, {progress: 0.01, furthestBlockIndex: 0})).json().data.finished).toBe(true)
  })

  it('marks a read finished at 95% progress, and by reaching the final block', async () => {
    const author = await createVerifiedUser(`s5-finish-author-${suffix}`, 'Finish Author')
    const byFraction = await createVerifiedUser(`s5-finish-frac-${suffix}`, 'Finish Fraction')
    const byBlock = await createVerifiedUser(`s5-finish-block-${suffix}`, 'Finish Block')
    const halfway = await createVerifiedUser(`s5-finish-half-${suffix}`, 'Finish Half')
    const postId = await createArticle(author)

    const frac = await report(byFraction, postId, {progress: 0.95, furthestBlockIndex: 2})
    expect(frac.json().data.finished).toBe(true)
    expect(frac.json().data.finishedAt).not.toBeNull()

    const block = await report(byBlock, postId, {progress: 0.5, furthestBlockIndex: 3})
    expect(block.json().data.finished).toBe(true)

    const half = await report(halfway, postId, {progress: 0.5, furthestBlockIndex: 1})
    expect(half.json().data.finished).toBe(false)
    expect(half.json().data.finishedAt).toBeNull()

    // finished_at is the FIRST finish: a later report keeps it.
    const again = await report(byFraction, postId, {progress: 0.97, furthestBlockIndex: 3})
    expect(again.json().data.finished).toBe(true)
    expect(again.json().data.finishedAt).toBe(frac.json().data.finishedAt)
  })

  it('keeps progress own-only: no reader can read or overwrite another reader\'s row', async () => {
    const author = await createVerifiedUser(`s5-own-author-${suffix}`, 'Own Author')
    const readerA = await createVerifiedUser(`s5-own-a-${suffix}`, 'Own A')
    const readerB = await createVerifiedUser(`s5-own-b-${suffix}`, 'Own B')
    const postId = await createArticle(author)

    await report(readerA, postId, {progress: 0.8, furthestBlockIndex: 2, readingTimeDeltaSeconds: 45})

    // B has no progress of their own: the read-back is a plain 404, and
    // nothing in it carries A's numbers.
    const bRead = await authed(readerB, 'GET', `/v1/posts/${postId}/reading-progress`)
    expect(bRead.statusCode).toBe(404)
    // A server timestamp such as 02:10:20.869Z contains "0.8". Check the
    // complete error envelope so no progress data can ride along with it.
    const response = bRead.json()
    expect(response).toStrictEqual({
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'No reading progress recorded for this article',
        requestId: expect.any(String),
        retryable: false,
      },
      meta: {requestId: response.error.requestId, serverTime: expect.any(String)},
    })

    // B's own write creates B's row only; A's row is untouched.
    await report(readerB, postId, {progress: 0.2, furthestBlockIndex: 0, readingTimeDeltaSeconds: 5})
    const aRead = await authed(readerA, 'GET', `/v1/posts/${postId}/reading-progress`)
    expect(aRead.json().data).toMatchObject({progress: 0.8, readingSeconds: 45})
    const bOwn = await authed(readerB, 'GET', `/v1/posts/${postId}/reading-progress`)
    expect(bOwn.json().data).toMatchObject({progress: 0.2, readingSeconds: 5})
  })

  it('respects the post.read policy and requires a signed-in reader', async () => {
    const author = await createVerifiedUser(`s5-policy-author-${suffix}`, 'Policy Author')
    const stranger = await createVerifiedUser(`s5-policy-stranger-${suffix}`, 'Policy Stranger')
    const privatePostId = await createArticle(author, 'private')

    // A private article is invisible to the stranger, so their progress
    // write answers the same NOT_FOUND as the article itself.
    const write = await report(stranger, privatePostId, {progress: 0.5, furthestBlockIndex: 1})
    expect(write.statusCode).toBe(404)
    const rows = await db.selectFrom('greenfield_article_reading_progress')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('post_id', '=', privatePostId).executeTakeFirstOrThrow()
    expect(Number(rows.count)).toBe(0)

    // The author can still record their own progress on it.
    const ownWrite = await report(author, privatePostId, {progress: 0.5, furthestBlockIndex: 1})
    expect(ownWrite.statusCode, ownWrite.body).toBe(200)

    // Anonymous progress does not exist: writes and reads need a session.
    const publicPostId = await createArticle(author)
    const anonWrite = await anon('PUT', `/v1/posts/${publicPostId}/reading-progress`, {progress: 0.5})
    expect(anonWrite.statusCode).toBe(401)
    const anonRead = await anon('GET', `/v1/posts/${publicPostId}/reading-progress`)
    expect(anonRead.statusCode).toBe(401)
    const anonStats = await anon('GET', `/v1/posts/${publicPostId}/reading-stats`)
    expect(anonStats.statusCode).toBe(401)
  })

  it('validates the payload and refuses progress on non-article posts', async () => {
    const author = await createVerifiedUser(`s5-valid-author-${suffix}`, 'Valid Author')
    const reader = await createVerifiedUser(`s5-valid-reader-${suffix}`, 'Valid Reader')
    const postId = await createArticle(author)

    const tooFar = await report(reader, postId, {progress: 1.5})
    expect(tooFar.statusCode).toBe(400)
    const tooLong = await report(reader, postId, {progress: 0.5, readingTimeDeltaSeconds: 3601})
    expect(tooLong.statusCode).toBe(400)
    const badBlock = await report(reader, postId, {progress: 0.5, furthestBlockIndex: -1})
    expect(badBlock.statusCode).toBe(400)

    const plain = await authed(author, 'POST', '/v1/posts', {
      text: 'a plain post', feed: 'forYou', idempotencyKey: `s5-plain-${suffix}-${randomUUID()}`,
    })
    expect(plain.statusCode, plain.body).toBe(201)
    const onPlain = await report(reader, plain.json().data.id, {progress: 0.5})
    expect(onPlain.statusCode).toBe(404)
  })

  it('gives the author correct aggregates only, and nobody else the stats', async () => {
    const author = await createVerifiedUser(`s5-stats-author-${suffix}`, 'Stats Author')
    const readerA = await createVerifiedUser(`s5-stats-a-${suffix}`, 'Stats A')
    const readerB = await createVerifiedUser(`s5-stats-b-${suffix}`, 'Stats B')
    const postId = await createArticle(author)

    await report(readerA, postId, {progress: 1, furthestBlockIndex: 3, readingTimeDeltaSeconds: 120})
    await report(readerB, postId, {progress: 0.5, furthestBlockIndex: 1, readingTimeDeltaSeconds: 60})
    // The author's own read must not pollute their stats.
    await report(author, postId, {progress: 1, furthestBlockIndex: 3, readingTimeDeltaSeconds: 999})

    const stats = await authed(author, 'GET', `/v1/posts/${postId}/reading-stats`)
    expect(stats.statusCode, stats.body).toBe(200)
    const data = stats.json().data
    expect(data.postId).toBe(postId)
    expect(data.uniqueReaders).toBe(2)
    expect(data.readsFinished).toBe(1)
    expect(data.finishRate).toBeCloseTo(0.5)
    expect(data.averageFurthestProgress).toBeCloseTo(0.75)
    expect(data.averageReadingSeconds).toBeCloseTo(90)
    expect(data.totalReadingSeconds).toBe(180)
    expect(data.progressTrackingSince).not.toBeNull()

    // Aggregates only: no reader identity appears anywhere in the body.
    expect(stats.body).not.toContain(readerA.actorId)
    expect(stats.body).not.toContain(readerB.actorId)
    expect(stats.body).not.toContain(readerA.accountId)
    expect(stats.body).not.toContain('readerActorId')

    // A non-author gets the same NOT_FOUND as a missing article.
    const asReader = await authed(readerA, 'GET', `/v1/posts/${postId}/reading-stats`)
    expect(asReader.statusCode).toBe(404)
    const missing = await authed(author, 'GET', `/v1/posts/${randomUUID()}/reading-stats`)
    expect(missing.statusCode).toBe(404)
  })

  it('aggregates across all of the author\'s articles at /v1/me/article-reading-stats', async () => {
    const author = await createVerifiedUser(`s5-agg-author-${suffix}`, 'Agg Author')
    const readerA = await createVerifiedUser(`s5-agg-a-${suffix}`, 'Agg A')
    const readerB = await createVerifiedUser(`s5-agg-b-${suffix}`, 'Agg B')
    const first = await createArticle(author)
    const second = await createArticle(author)

    await report(readerA, first, {progress: 1, furthestBlockIndex: 3, readingTimeDeltaSeconds: 100})
    await report(readerA, second, {progress: 0.25, furthestBlockIndex: 0, readingTimeDeltaSeconds: 40})
    await report(readerB, second, {progress: 1, furthestBlockIndex: 3, readingTimeDeltaSeconds: 200})

    const all = await authed(author, 'GET', '/v1/me/article-reading-stats')
    expect(all.statusCode, all.body).toBe(200)
    const data = all.json().data
    expect(data.articles).toHaveLength(2)
    const byPost = new Map(data.articles.map((row: {postId: string}) => [row.postId, row]))
    expect(byPost.get(first)).toMatchObject({uniqueReaders: 1, readsFinished: 1, totalReadingSeconds: 100})
    expect(byPost.get(second)).toMatchObject({uniqueReaders: 2, readsFinished: 1, totalReadingSeconds: 240})
    // Totals count DISTINCT readers across articles: A read both, B one.
    expect(data.totals.uniqueReaders).toBe(2)
    expect(data.totals.readsFinished).toBe(2)
    expect(data.totals.totalReadingSeconds).toBe(340)
    expect(data.totals.finishRate).toBe(1)
    await report(readerA, second, {progress: 1})
    const after = await authed(author, 'GET', '/v1/me/article-reading-stats')
    expect(after.json().data.totals).toMatchObject({uniqueReaders: 2, readsFinished: 3, finishRate: 1})
    expect(all.body).not.toContain(readerA.actorId)
    expect(all.body).not.toContain(readerB.actorId)
  })
})
