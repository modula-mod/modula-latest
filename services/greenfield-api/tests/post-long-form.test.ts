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

// Posts P12 (long-form posts / Articles, migration 156): the 10,000-char
// 'long' post type and the full article type (title, header image,
// headings, formatting, inline media) with server rendering. The
// /v1/posts/:postId/article read/update routes, feed + profile
// inclusion, and the per-kind text caps.
describeIfDb('Posts P12 long-form posts', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  )

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-post-long-form-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4050'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4050'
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

  async function createPost(user: User, payload: Record<string, unknown>): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      feed: 'forYou',
      idempotencyKey: `post-long-form-${suffix}-${randomUUID()}`,
      ...payload,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  async function uploadReadyImage(user: User): Promise<string> {
    const created = await app.inject({
      method: 'POST', url: '/v1/attachments/uploads',
      headers: {authorization: `Bearer ${user.accessToken}`},
      payload: {filename: 'cover.png', mimeType: 'image/png', size: png.length},
    })
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({
      method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${user.accessToken}`, 'content-type': 'application/octet-stream'},
      payload: png,
    })
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    expect(uploaded.json().data.attachment).toMatchObject({id: session.attachmentId, status: 'ready', kind: 'image'})
    return session.attachmentId as string
  }

  // A minimal valid mp4 header (ftyp box only): passes the attachment
  // signature check and becomes a ready video attachment; the metadata
  // probe is best-effort and does not fail the upload.
  const mp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')

  async function uploadReadyVideo(user: User): Promise<string> {
    const created = await app.inject({
      method: 'POST', url: '/v1/attachments/uploads',
      headers: {authorization: `Bearer ${user.accessToken}`},
      payload: {filename: 'clip.mp4', mimeType: 'video/mp4', size: mp4.length},
    })
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({
      method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${user.accessToken}`, 'content-type': 'application/octet-stream'},
      payload: mp4,
    })
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    expect(uploaded.json().data.attachment).toMatchObject({id: session.attachmentId, status: 'ready', kind: 'video'})
    return session.attachmentId as string
  }

  const articleBody = (overrides: Record<string, unknown> = {}) => ({
    title: 'The Long Read',
    body: [
      {type: 'heading', level: 1, spans: [{text: 'The Big Idea'}]},
      {type: 'paragraph', spans: [{text: 'Hello '}, {text: 'world', bold: true}, {text: ' — see '}, {text: 'the docs', link: 'https://modula.digital'}]},
      {type: 'list', ordered: false, items: [[{text: 'One'}], [{text: 'Two', italic: true}]]},
      {type: 'divider'},
      {type: 'quote', spans: [{text: 'Quoted.'}]},
      {type: 'code', language: 'ts', text: 'const x = 1 < 2'},
      {type: 'image', url: 'https://example.com/cover.png', altText: 'Cover', caption: 'The cover image'},
    ],
    ...overrides,
  })

  it('applies migration 156 (tip 198) and creates greenfield_post_articles', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('210')
    const table = await db.selectFrom('greenfield_post_articles').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(table.count)).toBeGreaterThanOrEqual(0)
  })

  it('creates a long post at 10,000 characters and flags kind long', async () => {
    const author = await createVerifiedUser(`long-author-${suffix}`, 'Long Author')
    const text = 'x'.repeat(10000)
    const post = await authed(author, 'POST', '/v1/posts', {
      text, kind: 'long', feed: 'forYou', idempotencyKey: `long-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    const data = post.json().data
    expect(data.kind).toBe('long')
    expect(data.text).toBe(text)
    const fetched = await authed(author, 'GET', `/v1/posts/${data.id}`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.kind).toBe('long')
  })

  it('rejects a long post at 10,001 characters and a text post at 5,001', async () => {
    const author = await createVerifiedUser(`long-limit-${suffix}`, 'Long Limit')
    const tooLong = await authed(author, 'POST', '/v1/posts', {
      text: 'x'.repeat(10001), kind: 'long', feed: 'forYou', idempotencyKey: `long-too-${suffix}-${randomUUID()}`,
    })
    expect(tooLong.statusCode, tooLong.body).toBe(400)
    const tooLongText = await authed(author, 'POST', '/v1/posts', {
      text: 'x'.repeat(5001), feed: 'forYou', idempotencyKey: `text-too-${suffix}-${randomUUID()}`,
    })
    expect(tooLongText.statusCode, tooLongText.body).toBe(400)
    const badKind = await authed(author, 'POST', '/v1/posts', {
      text: 'hi', kind: 'article', feed: 'forYou', idempotencyKey: `kind-bad-${suffix}-${randomUUID()}`,
    })
    expect(badKind.statusCode, badKind.body).toBe(400)
  })

  it('rejects AT Protocol publishing for long-form posts', async () => {
    const author = await createVerifiedUser(`long-atproto-${suffix}`, 'Long Atproto')
    const longPost = await authed(author, 'POST', '/v1/posts', {
      text: 'long', kind: 'long', publishToAtproto: true, feed: 'forYou',
      idempotencyKey: `long-ap-${suffix}-${randomUUID()}`,
    })
    expect(longPost.statusCode, longPost.body).toBe(400)
    const article = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody(), publishToAtproto: true, feed: 'forYou',
      idempotencyKey: `art-ap-${suffix}-${randomUUID()}`,
    })
    expect(article.statusCode, article.body).toBe(400)
  })

  it('creates an article with a header image and renders it server-side', async () => {
    const author = await createVerifiedUser(`art-author-${suffix}`, 'Article Author')
    const headerId = await uploadReadyImage(author)
    const postId = await createPost(author, {text: '', article: articleBody({headerImageAttachmentId: headerId})})
    const fetched = await authed(author, 'GET', `/v1/posts/${postId}`)
    expect(fetched.statusCode).toBe(200)
    const post = fetched.json().data
    expect(post.kind).toBe('article')
    expect(post.article).toMatchObject({title: 'The Long Read', readingTimeMinutes: 1})
    expect(post.article.headerImageUrl).toContain(`/v1/attachments/${headerId}/content`)
    expect(post.article.excerpt).toContain('The Big Idea')
    expect(post.text).toBe(post.article.excerpt)
    expect(post.article.wordCount).toBeGreaterThan(10)

    const article = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(article.statusCode, article.body).toBe(200)
    const data = article.json().data
    expect(data.postId).toBe(postId)
    expect(data.title).toBe('The Long Read')
    expect(data.version).toBe(1)
    expect(data.body).toHaveLength(7)
    expect(data.renderedHtml).toContain('<h2>The Big Idea</h2>')
    expect(data.renderedHtml).toContain('<p>Hello <strong>world</strong>')
    expect(data.renderedHtml).toContain('<a href="https://modula.digital" rel="nofollow noopener" target="_blank">the docs</a>')
    expect(data.renderedHtml).toContain('<pre><code class="language-ts">const x = 1 &lt; 2</code></pre>')
    expect(data.renderedHtml).toContain('<img src="https://example.com/cover.png" alt="Cover">')
    expect(data.renderedHtml).not.toContain('<h1>')
  })

  it('reads a public article anonymously and 404s for a non-article post', async () => {
    const author = await createVerifiedUser(`art-public-${suffix}`, 'Article Public')
    const articleId = await createPost(author, {text: '', article: articleBody({title: 'Public Article'})})
    const anonRead = await anon('GET', `/v1/posts/${articleId}/article`)
    expect(anonRead.statusCode, anonRead.body).toBe(200)
    expect(anonRead.json().data.title).toBe('Public Article')
    const plainId = await createPost(author, {text: 'Just a post'})
    const missing = await anon('GET', `/v1/posts/${plainId}/article`)
    expect(missing.statusCode, missing.body).toBe(404)
    const unknown = await anon('GET', `/v1/posts/${randomUUID()}/article`)
    expect(unknown.statusCode, unknown.body).toBe(404)
  })

  it('shows an article in the for-you feed and on the author profile with its summary', async () => {
    const author = await createVerifiedUser(`art-feed-${suffix}`, 'Article Feed')
    const articleId = await createPost(author, {text: '', article: articleBody({title: 'Feed Article'})})
    const feed = await anon('GET', '/v1/feeds/for-you/items?limit=50')
    expect(feed.statusCode, feed.body).toBe(200)
    const item = feed.json().data.items.find((entry: {id: string}) => entry.id === articleId)
    expect(item).toBeDefined()
    const payload = item.payload ?? item
    expect(payload.kind).toBe('article')
    expect(payload.article.title).toBe('Feed Article')
    const profile = await anon('GET', `/v1/profiles/${author.handle}/posts?limit=50`)
    expect(profile.statusCode, profile.body).toBe(200)
    const listed = profile.json().data.items.find((entry: {id: string}) => entry.id === articleId)
    expect(listed).toBeDefined()
    expect(listed.kind).toBe('article')
    expect(listed.article.title).toBe('Feed Article')
  })

  it('rejects article creates that mix post text, post media, or kind long', async () => {
    const author = await createVerifiedUser(`art-mix-${suffix}`, 'Article Mix')
    const withText = await authed(author, 'POST', '/v1/posts', {
      text: 'not empty', article: articleBody(), feed: 'forYou', idempotencyKey: `mix-text-${suffix}-${randomUUID()}`,
    })
    expect(withText.statusCode, withText.body).toBe(400)
    const withMedia = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody(), media: [{kind: 'image', base64: png.toString('base64')}], feed: 'forYou',
      idempotencyKey: `mix-media-${suffix}-${randomUUID()}`,
    })
    expect(withMedia.statusCode, withMedia.body).toBe(400)
    const withKind = await authed(author, 'POST', '/v1/posts', {
      text: '', kind: 'long', article: articleBody(), feed: 'forYou', idempotencyKey: `mix-kind-${suffix}-${randomUUID()}`,
    })
    expect(withKind.statusCode, withKind.body).toBe(400)
  })

  it('rejects invalid article shapes through the API', async () => {
    const author = await createVerifiedUser(`art-invalid-${suffix}`, 'Article Invalid')
    const cases: Array<[string, Record<string, unknown>]> = [
      ['empty title', {title: '  ', body: articleBody().body}],
      ['title too long', {title: 'A'.repeat(201), body: articleBody().body}],
      ['empty body', {title: 'T', body: []}],
      ['bad heading level', {title: 'T', body: [{type: 'heading', level: 4, spans: [{text: 'x'}]}]}],
      ['javascript link', {title: 'T', body: [{type: 'paragraph', spans: [{text: 'x', link: 'javascript:alert(1)'}]}]}],
      ['unknown block', {title: 'T', body: [{type: 'video'}]}],
    ]
    for (const [name, article] of cases) {
      const res = await authed(author, 'POST', '/v1/posts', {
        text: '', article, feed: 'forYou', idempotencyKey: `invalid-${suffix}-${randomUUID()}`,
      })
      expect(res.statusCode, `${name}: ${res.body}`).toBe(400)
    }
  })

  it('rejects cross-account and already-attached article images', async () => {
    const author = await createVerifiedUser(`art-xacct-${suffix}`, 'Article Cross')
    const other = await createVerifiedUser(`art-other-${suffix}`, 'Article Other')
    const otherImage = await uploadReadyImage(other)
    const cross = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({headerImageAttachmentId: otherImage}), feed: 'forYou',
      idempotencyKey: `xacct-${suffix}-${randomUUID()}`,
    })
    expect(cross.statusCode, cross.body).toBe(403)

    const ownImage = await uploadReadyImage(author)
    const first = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({headerImageAttachmentId: ownImage}), feed: 'forYou',
      idempotencyKey: `reuse-first-${suffix}-${randomUUID()}`,
    })
    expect(first.statusCode, first.body).toBe(201)
    const second = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({title: 'Second', headerImageAttachmentId: ownImage}), feed: 'forYou',
      idempotencyKey: `reuse-second-${suffix}-${randomUUID()}`,
    })
    expect(second.statusCode, second.body).toBe(409)
  })

  it('lets the author edit an article and bumps both versions', async () => {
    const author = await createVerifiedUser(`art-edit-${suffix}`, 'Article Edit')
    const postId = await createPost(author, {text: '', article: articleBody({title: 'Before'})})
    const updated = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {
      expectedVersion: 1,
      title: 'After',
      body: [
        {type: 'paragraph', spans: [{text: 'A completely new body with enough words to read.'}]},
      ],
    })
    expect(updated.statusCode, updated.body).toBe(200)
    const data = updated.json().data
    expect(data.version).toBe(2)
    expect(data.title).toBe('After')
    expect(data.renderedHtml).toBe('<p>A completely new body with enough words to read.</p>')
    expect(data.excerpt).toBe('A completely new body with enough words to read.')
    const post = await authed(author, 'GET', `/v1/posts/${postId}`)
    expect(post.json().data.version).toBe(2)
    expect(post.json().data.text).toBe('A completely new body with enough words to read.')
  })

  it('rejects article edits with a stale version, from a non-author, or with nothing to update', async () => {
    const author = await createVerifiedUser(`art-editbad-${suffix}`, 'Article Edit Bad')
    const other = await createVerifiedUser(`art-editoth-${suffix}`, 'Article Edit Other')
    const postId = await createPost(author, {text: '', article: articleBody()})
    const stale = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 99, title: 'Nope'})
    expect(stale.statusCode, stale.body).toBe(409)
    const forbidden = await authed(other, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, title: 'Nope'})
    expect(forbidden.statusCode, forbidden.body).toBe(403)
    const empty = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1})
    expect(empty.statusCode, empty.body).toBe(400)
  })

  it('refuses the plain post edit endpoint for article posts but allows it for long posts', async () => {
    const author = await createVerifiedUser(`art-plain-${suffix}`, 'Article Plain')
    const articleId = await createPost(author, {text: '', article: articleBody()})
    const articleEdit = await authed(author, 'PATCH', `/v1/posts/${articleId}`, {expectedVersion: 1, text: 'new text'})
    expect(articleEdit.statusCode, articleEdit.body).toBe(400)
    const longId = await createPost(author, {text: 'short long post', kind: 'long'})
    const longEdit = await authed(author, 'PATCH', `/v1/posts/${longId}`, {expectedVersion: 1, text: 'y'.repeat(10000)})
    expect(longEdit.statusCode, longEdit.body).toBe(200)
    expect(longEdit.json().data.kind).toBe('long')
    const longTooLong = await authed(author, 'PATCH', `/v1/posts/${longId}`, {expectedVersion: 2, text: 'y'.repeat(10001)})
    expect(longTooLong.statusCode, longTooLong.body).toBe(400)
  })

  it('replays an idempotent article create instead of duplicating it', async () => {
    const author = await createVerifiedUser(`art-idem-${suffix}`, 'Article Idempotent')
    const key = `idem-${suffix}-${randomUUID()}`
    const first = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({title: 'Once'}), feed: 'forYou', idempotencyKey: key,
    })
    expect(first.statusCode, first.body).toBe(201)
    const second = await authed(author, 'POST', '/v1/posts', {
      text: '', article: articleBody({title: 'Once'}), feed: 'forYou', idempotencyKey: key,
    })
    expect(second.statusCode, second.body).toBe(201)
    expect(second.json().data.id).toBe(first.json().data.id)
  })

  it('counts reading time at 200 words per minute', async () => {
    const author = await createVerifiedUser(`art-read-${suffix}`, 'Article Read')
    const words = Array.from({length: 250}, (_, i) => `word${i}`).join(' ')
    const postId = await createPost(author, {
      text: '',
      article: {title: 'Long Read', body: [{type: 'paragraph', spans: [{text: words}]}]},
    })
    const article = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(article.statusCode, article.body).toBe(200)
    expect(article.json().data.wordCount).toBe(250)
    expect(article.json().data.readingTimeMinutes).toBe(2)
  })

  it('counts a 100,000-character article body as too long', async () => {
    const author = await createVerifiedUser(`art-huge-${suffix}`, 'Article Huge')
    const big = Array.from({length: 11}, () => ({type: 'paragraph', spans: [{text: 'x'.repeat(9999)}]}))
    const res = await authed(author, 'POST', '/v1/posts', {
      text: '', article: {title: 'Huge', body: big}, feed: 'forYou', idempotencyKey: `huge-${suffix}-${randomUUID()}`,
    })
    expect(res.statusCode, res.body).toBe(400)
  })

  it('find 226: maps attachment image URLs beside raw blocks, audience check first', async () => {
    const author = await createVerifiedUser(`art-img-${suffix}`, 'Article Images')
    const other = await createVerifiedUser(`art-img-oth-${suffix}`, 'Article Images Other')
    const headerId = await uploadReadyImage(author)
    const inBodyId = await uploadReadyImage(author)
    const postId = await createPost(author, {
      text: '',
      audience: 'private',
      article: {
        title: 'Pictures',
        headerImageAttachmentId: headerId,
        body: [
          {type: 'paragraph', spans: [{text: 'Before the picture.'}]},
          {type: 'image', attachmentId: inBodyId, altText: 'Uploaded', caption: 'Mine'},
          {type: 'image', url: 'https://example.com/external.png', altText: 'External'},
        ],
      },
    })

    // Non-viewers are refused before any URL exists in the response.
    for (const refused of [await authed(other, 'GET', `/v1/posts/${postId}/article`), await anon('GET', `/v1/posts/${postId}/article`)]) {
      expect(refused.statusCode, refused.body).toBe(404)
      expect(refused.body).not.toContain(inBodyId)
      expect(refused.body).not.toContain('imageUrls')
    }

    const article = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(article.statusCode, article.body).toBe(200)
    const data = article.json().data
    // Header and in-body attachments both resolve, keyed by attachmentId,
    // to exactly the URLs renderedHtml / headerImageUrl already carried.
    expect(Object.keys(data.imageUrls).sort()).toEqual([headerId, inBodyId].sort())
    expect(data.imageUrls[inBodyId]).toContain(`/v1/attachments/${inBodyId}/content`)
    expect(data.imageUrls[headerId]).toBe(data.headerImageUrl)
    expect(data.renderedHtml).toContain(data.imageUrls[inBodyId])
    // Blocks stay raw: attachment blocks gain no url (a patch round-trip
    // must not trip attachmentId XOR url), external blocks are untouched
    // and never enter the map.
    expect(data.body[1]).toEqual({type: 'image', attachmentId: inBodyId, altText: 'Uploaded', caption: 'Mine'})
    expect(data.body[2]).toEqual({type: 'image', url: 'https://example.com/external.png', altText: 'External'})

    // The raw blocks really do round-trip through a patch.
    const patched = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {
      expectedVersion: data.version,
      body: data.body,
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.imageUrls[inBodyId]).toBe(data.imageUrls[inBodyId])

    // No attachment images: the additive field is simply absent, so old
    // clients see the payload they always saw.
    const plainId = await createPost(author, {text: '', article: articleBody({title: 'No Uploads'})})
    const plain = await authed(author, 'GET', `/v1/posts/${plainId}/article`)
    expect(plain.statusCode, plain.body).toBe(200)
    expect(plain.json().data).not.toHaveProperty('imageUrls')
    expect(plain.json().data.body).toHaveLength(7)
  })

  it('A-S3: creates an article with video and link-embed blocks and round-trips them', async () => {
    const author = await createVerifiedUser(`art-s3-${suffix}`, 'Article S3')
    const videoId = await uploadReadyVideo(author)
    const postId = await createPost(author, {
      text: '',
      article: {
        title: 'With Video',
        body: [
          {type: 'paragraph', spans: [{text: 'Watch the clip below.'}]},
          {type: 'video', attachmentId: videoId, caption: 'The clip'},
          {type: 'video', url: 'https://example.com/external.mp4'},
          {
            type: 'linkEmbed',
            url: 'https://example.com/story',
            title: 'A Linked Story',
            description: 'Why it matters',
            imageUrl: 'https://example.com/story.png',
            siteName: 'Example News',
          },
        ],
      },
    })
    const article = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(article.statusCode, article.body).toBe(200)
    const data = article.json().data
    // Blocks stay raw and round-trip exactly as submitted.
    expect(data.body[1]).toEqual({type: 'video', attachmentId: videoId, caption: 'The clip'})
    expect(data.body[2]).toEqual({type: 'video', url: 'https://example.com/external.mp4'})
    expect(data.body[3]).toEqual({
      type: 'linkEmbed',
      url: 'https://example.com/story',
      title: 'A Linked Story',
      description: 'Why it matters',
      imageUrl: 'https://example.com/story.png',
      siteName: 'Example News',
    })
    // The attachment video resolves into videoUrls (never imageUrls),
    // to the same URL renderedHtml carries.
    expect(data).not.toHaveProperty('imageUrls')
    expect(Object.keys(data.videoUrls)).toEqual([videoId])
    expect(data.videoUrls[videoId]).toContain(`/v1/attachments/${videoId}/content`)
    expect(data.renderedHtml).toContain(`<video controls preload="metadata" src="${data.videoUrls[videoId]}"></video><figcaption>The clip</figcaption>`)
    expect(data.renderedHtml).toContain('<video controls preload="metadata" src="https://example.com/external.mp4"></video>')
    expect(data.renderedHtml).toContain('<figure class="link-embed"><a href="https://example.com/story" rel="nofollow noopener" target="_blank"><img src="https://example.com/story.png" alt=""><span class="link-embed-site">Example News</span><span class="link-embed-title">A Linked Story</span><span class="link-embed-description">Why it matters</span></a></figure>')
    // Embed title/description and the video caption are article text.
    expect(data.excerpt).toContain('A Linked Story')

    // The raw blocks really do round-trip through a patch (the bound
    // video attachment must not trip the already-attached guard).
    const patched = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {
      expectedVersion: data.version,
      body: data.body,
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.videoUrls[videoId]).toBe(data.videoUrls[videoId])
  })

  it('A-S3: enforces attachment kinds and ownership for video blocks', async () => {
    const author = await createVerifiedUser(`art-s3kind-${suffix}`, 'Article S3 Kind')
    const other = await createVerifiedUser(`art-s3oth-${suffix}`, 'Article S3 Other')
    const imageId = await uploadReadyImage(author)
    const videoId = await uploadReadyVideo(author)
    const otherVideoId = await uploadReadyVideo(other)
    const withBlock = (block: Record<string, unknown>) => ({
      text: '',
      article: {title: 'Kinds', body: [{type: 'paragraph', spans: [{text: 'Text.'}]}, block]},
      feed: 'forYou',
      idempotencyKey: `s3kind-${suffix}-${randomUUID()}`,
    })
    // Drafts and scheduled posts must check video ownership and media kind
    // before saving, just as direct publication does.
    for (const route of ['/v1/me/drafts', '/v1/me/scheduled-posts']) {
      const saveVideo = (attachmentId: string) => authed(author, 'POST', route, {
        text: '',
        article: withBlock({type: 'video', attachmentId}).article,
        ...(route.endsWith('scheduled-posts') ? {publishAt: new Date(Date.now() + 3600000).toISOString()} : {}),
      })
      const foreign = await saveVideo(otherVideoId)
      expect(foreign.statusCode, foreign.body).toBe(403)
      const wrongKind = await saveVideo(imageId)
      expect(wrongKind.statusCode, wrongKind.body).toBe(400)
      const accepted = await saveVideo(await uploadReadyVideo(author))
      expect(accepted.statusCode, accepted.body).toBe(201)
    }
    // A video block cannot bind an image attachment, and vice versa.
    const videoWithImage = await authed(author, 'POST', '/v1/posts', withBlock({type: 'video', attachmentId: imageId}))
    expect(videoWithImage.statusCode, videoWithImage.body).toBe(400)
    const imageWithVideo = await authed(author, 'POST', '/v1/posts', withBlock({type: 'image', attachmentId: videoId}))
    expect(imageWithVideo.statusCode, imageWithVideo.body).toBe(400)
    // Cross-account video binding is refused like cross-account images.
    const cross = await authed(author, 'POST', '/v1/posts', withBlock({type: 'video', attachmentId: otherVideoId}))
    expect(cross.statusCode, cross.body).toBe(403)
    // A bound video cannot be bound to a second article.
    const first = await authed(author, 'POST', '/v1/posts', withBlock({type: 'video', attachmentId: videoId}))
    expect(first.statusCode, first.body).toBe(201)
    const second = await authed(author, 'POST', '/v1/posts', withBlock({type: 'video', attachmentId: videoId}))
    expect(second.statusCode, second.body).toBe(409)
  })

  it('A-S3: rejects unsafe link-embed and video shapes through the API', async () => {
    const author = await createVerifiedUser(`art-s3bad-${suffix}`, 'Article S3 Bad')
    const cases: Array<[string, Record<string, unknown>]> = [
      ['javascript embed url', {type: 'linkEmbed', url: 'javascript:alert(1)', title: 'Card'}],
      ['embed without title', {type: 'linkEmbed', url: 'https://example.com/x'}],
      ['video with http url', {type: 'video', url: 'http://example.com/x.mp4'}],
      ['video with no source', {type: 'video'}],
    ]
    for (const [name, block] of cases) {
      const res = await authed(author, 'POST', '/v1/posts', {
        text: '',
        article: {title: 'Bad', body: [{type: 'paragraph', spans: [{text: 'Text.'}]}, block]},
        feed: 'forYou',
        idempotencyKey: `s3bad-${suffix}-${randomUUID()}`,
      })
      expect(res.statusCode, `${name}: ${res.body}`).toBe(400)
    }
  })
})
