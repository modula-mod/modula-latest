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

// Articles A-S4 (migration 198): server-side article view counts.
// A read of GET /v1/posts/:postId/article records one deduped view per
// viewer per UTC day (signed-in by actor, anonymous by hashed
// ip + user-agent), the author's own views are never recorded, and the
// total is exposed only to the author as PostArticleDto.viewCount.
describeIfDb('Articles A-S4 article view counts', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-post-article-views-'))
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

  const anonFrom = (ip: string, userAgent: string, url: string) =>
    app.inject({method: 'GET', url, remoteAddress: ip, headers: {'user-agent': userAgent}})

  async function createArticle(author: User, payload: Record<string, unknown> = {}): Promise<string> {
    const post = await authed(author, 'POST', '/v1/posts', {
      text: '',
      feed: 'forYou',
      idempotencyKey: `article-views-${suffix}-${randomUUID()}`,
      article: {
        title: 'Counted Reads',
        body: [
          {type: 'heading', level: 1, spans: [{text: 'Counted'}]},
          {type: 'paragraph', spans: [{text: 'A body worth reading.'}]},
        ],
      },
      ...payload,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  async function authorViewCount(author: User, postId: string): Promise<number> {
    const read = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(read.statusCode, read.body).toBe(200)
    return read.json().data.viewCount as number
  }

  async function recordedRows(postId: string) {
    return db.selectFrom('greenfield_article_views').selectAll().where('post_id', '=', postId).execute()
  }

  it('applies migration 198 and creates greenfield_article_views', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('198')
    const table = await db.selectFrom('greenfield_article_views').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(table.count)).toBeGreaterThanOrEqual(0)
  })

  it('counts signed-in reads once per reader per day and shows the total only to the author', async () => {
    const author = await createVerifiedUser(`views-author-${suffix}`, 'Views Author')
    const reader = await createVerifiedUser(`views-reader-${suffix}`, 'Views Reader')
    const otherReader = await createVerifiedUser(`views-reader2-${suffix}`, 'Views Reader Two')
    const postId = await createArticle(author)

    // The author's own reads never count — not even the first one.
    expect(await authorViewCount(author, postId)).toBe(0)
    expect(await authorViewCount(author, postId)).toBe(0)

    // A non-author read succeeds but never carries the count.
    const firstRead = await authed(reader, 'GET', `/v1/posts/${postId}/article`)
    expect(firstRead.statusCode, firstRead.body).toBe(200)
    expect(firstRead.json().data).not.toHaveProperty('viewCount')
    expect(await authorViewCount(author, postId)).toBe(1)

    // Re-opening the same article on the same day dedups to one view.
    const reopen = await authed(reader, 'GET', `/v1/posts/${postId}/article`)
    expect(reopen.statusCode, reopen.body).toBe(200)
    expect(await authorViewCount(author, postId)).toBe(1)

    // A second distinct reader adds exactly one more.
    const secondRead = await authed(otherReader, 'GET', `/v1/posts/${postId}/article`)
    expect(secondRead.statusCode, secondRead.body).toBe(200)
    expect(secondRead.json().data).not.toHaveProperty('viewCount')
    expect(await authorViewCount(author, postId)).toBe(2)

    // Storage shape: one dedup row per reader, keyed by actor, and no
    // row for the author.
    const rows = await recordedRows(postId)
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.viewer_key).sort()).toEqual([`actor:${otherReader.actorId}`, `actor:${reader.actorId}`].sort())
  })

  it('counts anonymous public reads, deduped by hashed ip + user-agent, without storing the raw ip', async () => {
    const author = await createVerifiedUser(`views-anon-author-${suffix}`, 'Anon Views Author')
    const postId = await createArticle(author)

    const first = await anonFrom('203.0.113.10', 'ReaderApp/1.0', `/v1/posts/${postId}/article`)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data).not.toHaveProperty('viewCount')
    expect(await authorViewCount(author, postId)).toBe(1)

    // Same ip + user-agent re-opening dedups within the day.
    const reopen = await anonFrom('203.0.113.10', 'ReaderApp/1.0', `/v1/posts/${postId}/article`)
    expect(reopen.statusCode, reopen.body).toBe(200)
    expect(await authorViewCount(author, postId)).toBe(1)

    // A different user-agent from the same ip is a different best
    // available identity, and a different ip counts too.
    const otherAgent = await anonFrom('203.0.113.10', 'OtherApp/2.0', `/v1/posts/${postId}/article`)
    expect(otherAgent.statusCode, otherAgent.body).toBe(200)
    const otherIp = await anonFrom('198.51.100.7', 'ReaderApp/1.0', `/v1/posts/${postId}/article`)
    expect(otherIp.statusCode, otherIp.body).toBe(200)
    expect(await authorViewCount(author, postId)).toBe(3)

    // Only hashes are stored: every anonymous key is `anon:<sha256>`
    // and none contains the raw ip or user-agent.
    const rows = await recordedRows(postId)
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.viewer_key).toMatch(/^anon:[0-9a-f]{64}$/)
      expect(row.viewer_key).not.toContain('203.0.113.10')
      expect(row.viewer_key).not.toContain('ReaderApp')
    }
  })

  it('records nothing for reads that are not authorised or not articles', async () => {
    const author = await createVerifiedUser(`views-guard-author-${suffix}`, 'Guard Author')
    const stranger = await createVerifiedUser(`views-guard-stranger-${suffix}`, 'Guard Stranger')

    // A private article 404s for everyone but the author (the read
    // policy's answer), and a refused read records no view.
    const privateId = await createArticle(author, {audience: 'private'})
    const refused = await authed(stranger, 'GET', `/v1/posts/${privateId}/article`)
    expect(refused.statusCode).toBe(404)
    const refusedAnon = await anonFrom('203.0.113.99', 'ReaderApp/1.0', `/v1/posts/${privateId}/article`)
    expect(refusedAnon.statusCode).toBe(404)
    expect(await recordedRows(privateId)).toHaveLength(0)
    expect(await authorViewCount(author, privateId)).toBe(0)

    // A plain post has no article: the read 404s and records nothing.
    const plain = await authed(author, 'POST', '/v1/posts', {
      text: 'just a post',
      feed: 'forYou',
      idempotencyKey: `article-views-plain-${suffix}-${randomUUID()}`,
    })
    expect(plain.statusCode, plain.body).toBe(201)
    const plainId = plain.json().data.id as string
    const notArticle = await authed(stranger, 'GET', `/v1/posts/${plainId}/article`)
    expect(notArticle.statusCode).toBe(404)
    expect(await recordedRows(plainId)).toHaveLength(0)
  })
})
