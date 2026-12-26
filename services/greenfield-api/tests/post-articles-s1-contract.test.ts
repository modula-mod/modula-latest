import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {publishDueScheduledPosts} from '../../greenfield-worker/src/scheduled-posts/publish.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Articles A-S1 (contract completion, migration 196):
//   * subtitle is a real field of the article contract (create, read,
//     summary, patch set/clear, 280-character cap);
//   * server post drafts carry full article payloads and kind 'long',
//     round-trip losslessly, and publish into real article/long posts
//     through the existing draft -> publish path;
//   * scheduled posts carry the same payloads, and a scheduled article
//     publishes as a real article post when the worker fires it.
describeIfDb('Articles A-S1 contract completion', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  )

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-articles-s1-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4053'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4053'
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

  type User = {accountId: string; actorId: string; accessToken: string}

  async function createVerifiedUser(handle: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'},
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
    const accountId = me.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })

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

  const articlePayload = (overrides: Record<string, unknown> = {}) => ({
    title: 'The Scheduled Read',
    subtitle: 'A short promise of what follows',
    body: [
      {type: 'heading', level: 1, spans: [{text: 'The Big Idea'}]},
      {type: 'paragraph', spans: [{text: 'Hello '}, {text: 'world', bold: true}]},
      {type: 'list', ordered: true, items: [[{text: 'First'}], [{text: 'Second'}]]},
      {type: 'quote', spans: [{text: 'Quoted.'}]},
    ],
    ...overrides,
  })

  const future = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()

  it('applies migration 196 (schema tip 198 with A-S2 and A-S4 stacked)', async () => {
    const version = await db.selectFrom('schema_metadata').select('value')
      .where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('198')
  })

  it('carries the subtitle through create, the full read, the summary and a patch', async () => {
    const author = await createVerifiedUser(`s1-sub-${suffix}`)
    const headerId = await uploadReadyImage(author)
    const created = await authed(author, 'POST', '/v1/posts', {
      text: '', feed: 'forYou', idempotencyKey: `s1-sub-${suffix}-${randomUUID()}`,
      article: articlePayload({headerImageAttachmentId: headerId}),
    })
    expect(created.statusCode, created.body).toBe(201)
    const postId = created.json().data.id as string
    expect(created.json().data.kind).toBe('article')
    expect(created.json().data.article.subtitle).toBe('A short promise of what follows')

    const full = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(full.statusCode, full.body).toBe(200)
    expect(full.json().data.subtitle).toBe('A short promise of what follows')
    expect(full.json().data.title).toBe('The Scheduled Read')

    const patched = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {
      expectedVersion: 1, subtitle: 'A different promise',
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.subtitle).toBe('A different promise')

    const cleared = await authed(author, 'PATCH', `/v1/posts/${postId}/article`, {
      expectedVersion: 2, subtitle: null,
    })
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().data.subtitle).toBeUndefined()
    const summary = await authed(author, 'GET', `/v1/posts/${postId}`)
    expect(summary.json().data.article.subtitle).toBeUndefined()
  })

  it('rejects a subtitle over 280 characters on create and on patch', async () => {
    const author = await createVerifiedUser(`s1-subcap-${suffix}`)
    const tooLong = 's'.repeat(281)
    const created = await authed(author, 'POST', '/v1/posts', {
      text: '', feed: 'forYou', idempotencyKey: `s1-subcap-${suffix}-${randomUUID()}`,
      article: articlePayload({subtitle: tooLong}),
    })
    expect(created.statusCode, created.body).toBe(400)
    const ok = await authed(author, 'POST', '/v1/posts', {
      text: '', feed: 'forYou', idempotencyKey: `s1-subok-${suffix}-${randomUUID()}`,
      article: articlePayload({subtitle: 's'.repeat(280)}),
    })
    expect(ok.statusCode, ok.body).toBe(201)
    const patched = await authed(author, 'PATCH', `/v1/posts/${ok.json().data.id}/article`, {
      expectedVersion: 1, subtitle: tooLong,
    })
    expect(patched.statusCode, patched.body).toBe(400)
  })

  it('round-trips an article draft losslessly and publishes it as a real article post', async () => {
    const author = await createVerifiedUser(`s1-draft-${suffix}`)
    const headerId = await uploadReadyImage(author)
    const article = articlePayload({headerImageAttachmentId: headerId})
    const created = await authed(author, 'POST', '/v1/me/drafts', {
      text: '', feed: 'forYou', audience: 'public', article,
      idempotencyKey: `s1-draft-${suffix}`,
    })
    expect(created.statusCode, created.body).toBe(201)
    const draft = created.json().data.draft
    expect(draft.kind).toBe('article')
    expect(draft.text).toBe('')
    expect(draft.article).toEqual(article)

    const fetched = await authed(author, 'GET', `/v1/me/drafts/${draft.id}`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.draft.article).toEqual(article)
    expect(fetched.json().data.draft.kind).toBe('article')

    const published = await authed(author, 'POST', `/v1/me/drafts/${draft.id}/publish`, {expectedVersion: 1})
    expect(published.statusCode, published.body).toBe(201)
    const postId = published.json().data.postId as string
    const post = await authed(author, 'GET', `/v1/posts/${postId}`)
    expect(post.json().data.kind).toBe('article')
    expect(post.json().data.article.title).toBe('The Scheduled Read')
    expect(post.json().data.article.subtitle).toBe('A short promise of what follows')
    const full = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(full.statusCode, full.body).toBe(200)
    expect(full.json().data.title).toBe(article.title)
    expect(full.json().data.subtitle).toBe(article.subtitle)
    expect(full.json().data.body).toEqual(article.body)
    expect(full.json().data.headerImageUrl).toContain(`/v1/attachments/${headerId}/content`)
  })

  it('replays an article draft create idempotently and refuses a changed payload', async () => {
    const author = await createVerifiedUser(`s1-didem-${suffix}`)
    const article = articlePayload()
    const first = await authed(author, 'POST', '/v1/me/drafts', {
      text: '', article, idempotencyKey: `s1-didem-${suffix}`,
    })
    expect(first.statusCode, first.body).toBe(201)
    const replay = await authed(author, 'POST', '/v1/me/drafts', {
      text: '', article, idempotencyKey: `s1-didem-${suffix}`,
    })
    expect(replay.statusCode, replay.body).toBe(200)
    expect(replay.json().data.draft.id).toBe(first.json().data.draft.id)
    const changed = await authed(author, 'POST', '/v1/me/drafts', {
      text: '', article: articlePayload({subtitle: 'Changed'}), idempotencyKey: `s1-didem-${suffix}`,
    })
    expect(changed.statusCode, changed.body).toBe(409)
  })

  it('publishes a long draft as a long post and keeps the ordinary caps', async () => {
    const author = await createVerifiedUser(`s1-long-${suffix}`)
    const text = 'l'.repeat(6000)
    const created = await authed(author, 'POST', '/v1/me/drafts', {text, kind: 'long'})
    expect(created.statusCode, created.body).toBe(201)
    const draft = created.json().data.draft
    expect(draft.kind).toBe('long')
    const published = await authed(author, 'POST', `/v1/me/drafts/${draft.id}/publish`, {expectedVersion: 1})
    expect(published.statusCode, published.body).toBe(201)
    const post = await authed(author, 'GET', `/v1/posts/${published.json().data.postId}`)
    expect(post.json().data.kind).toBe('long')
    expect(post.json().data.text).toBe(text)

    const tooLongDraft = await authed(author, 'POST', '/v1/me/drafts', {text: 'l'.repeat(10001), kind: 'long'})
    expect(tooLongDraft.statusCode, tooLongDraft.body).toBe(400)
    const tooLongText = await authed(author, 'POST', '/v1/me/drafts', {text: 'l'.repeat(5001)})
    expect(tooLongText.statusCode, tooLongText.body).toBe(400)
  })

  it('refuses the long-form payload combinations a direct post refuses', async () => {
    const author = await createVerifiedUser(`s1-combos-${suffix}`)
    const withText = await authed(author, 'POST', '/v1/me/drafts', {text: 'Words', article: articlePayload()})
    expect(withText.statusCode, withText.body).toBe(400)
    const image = await uploadReadyImage(author)
    const withContent = await authed(author, 'POST', '/v1/me/drafts', {
      text: '', article: articlePayload(), content: [{type: 'image', attachmentId: image}],
    })
    expect(withContent.statusCode, withContent.body).toBe(400)
    const withLong = await authed(author, 'POST', '/v1/me/drafts', {
      text: '', kind: 'long', article: articlePayload(),
    })
    expect(withLong.statusCode, withLong.body).toBe(400)
    const withAtproto = await authed(author, 'POST', '/v1/me/drafts', {
      text: '', article: articlePayload(), publishToAtproto: true,
    })
    expect(withAtproto.statusCode, withAtproto.body).toBe(400)
    // An image owned by someone else can never enter an article draft.
    const other = await createVerifiedUser(`s1-combos-other-${suffix}`)
    const foreign = await authed(other, 'POST', '/v1/me/drafts', {
      text: '', article: articlePayload({headerImageAttachmentId: image}),
    })
    expect(foreign.statusCode, foreign.body).toBe(403)
  })

  it('converts a draft between article and text through the kind/article pair', async () => {
    const author = await createVerifiedUser(`s1-convert-${suffix}`)
    const created = await authed(author, 'POST', '/v1/me/drafts', {text: '', article: articlePayload()})
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draft.id as string
    const toText = await authed(author, 'PATCH', `/v1/me/drafts/${draftId}`, {
      expectedVersion: 1, article: null, text: 'Just words now',
    })
    expect(toText.statusCode, toText.body).toBe(200)
    expect(toText.json().data.draft.kind).toBe('text')
    expect(toText.json().data.draft.article).toBeUndefined()
    expect(toText.json().data.draft.text).toBe('Just words now')
    const toArticle = await authed(author, 'PATCH', `/v1/me/drafts/${draftId}`, {
      expectedVersion: 2, text: '', article: articlePayload({title: 'Back Again'}),
    })
    expect(toArticle.statusCode, toArticle.body).toBe(200)
    expect(toArticle.json().data.draft.kind).toBe('article')
    expect(toArticle.json().data.draft.article.title).toBe('Back Again')
  })

  it('publishes a scheduled article as a real article post when it fires', async () => {
    const author = await createVerifiedUser(`s1-sched-${suffix}`)
    const headerId = await uploadReadyImage(author)
    const article = articlePayload({headerImageAttachmentId: headerId})
    const created = await authed(author, 'POST', '/v1/me/scheduled-posts', {
      text: '', article, publishAt: future(10),
    })
    expect(created.statusCode, created.body).toBe(201)
    const scheduled = created.json().data.scheduledPost
    expect(scheduled.kind).toBe('article')
    expect(scheduled.text).toBe('')
    expect(scheduled.article).toEqual(article)

    await db.updateTable('greenfield_scheduled_posts')
      .set({publish_at: new Date(Date.now() - 1000)})
      .where('scheduled_post_id', '=', scheduled.id).execute()
    const result = await publishDueScheduledPosts(db as any, {onlyId: scheduled.id})
    expect(result.published).toBe(1)
    const row = await db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', scheduled.id).executeTakeFirstOrThrow()
    expect(row.state).toBe('sent')
    const postId = row.published_post_id as string
    const post = await authed(author, 'GET', `/v1/posts/${postId}`)
    expect(post.json().data.kind).toBe('article')
    expect(post.json().data.article.subtitle).toBe('A short promise of what follows')
    const full = await authed(author, 'GET', `/v1/posts/${postId}/article`)
    expect(full.statusCode, full.body).toBe(200)
    expect(full.json().data.title).toBe(article.title)
    expect(full.json().data.subtitle).toBe(article.subtitle)
    expect(full.json().data.body).toEqual(article.body)
    // The header image was bound by the publish, like a direct article.
    const attachment = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', headerId).executeTakeFirstOrThrow()
    expect(attachment.attached_at).not.toBeNull()
  })

  it('publishes a scheduled long post as a long post when it fires', async () => {
    const author = await createVerifiedUser(`s1-schedlong-${suffix}`)
    const text = 's'.repeat(6000)
    const created = await authed(author, 'POST', '/v1/me/scheduled-posts', {
      text, kind: 'long', publishAt: future(10),
    })
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json().data.scheduledPost.kind).toBe('long')
    const id = created.json().data.scheduledPost.id as string
    await db.updateTable('greenfield_scheduled_posts')
      .set({publish_at: new Date(Date.now() - 1000)})
      .where('scheduled_post_id', '=', id).execute()
    await publishDueScheduledPosts(db as any, {onlyId: id})
    const row = await db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()
    expect(row.state).toBe('sent')
    const post = await authed(author, 'GET', `/v1/posts/${row.published_post_id}`)
    expect(post.json().data.kind).toBe('long')
    expect(post.json().data.text).toBe(text)
  })

  it('fails a scheduled article whose image vanished instead of publishing it broken', async () => {
    const author = await createVerifiedUser(`s1-scheddead-${suffix}`)
    const headerId = await uploadReadyImage(author)
    const created = await authed(author, 'POST', '/v1/me/scheduled-posts', {
      text: '', article: articlePayload({headerImageAttachmentId: headerId}), publishAt: future(10),
    })
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().data.scheduledPost.id as string
    await db.updateTable('attachments').set({status: 'failed'} as any)
      .where('attachment_id', '=', headerId).execute()
    await db.updateTable('greenfield_scheduled_posts')
      .set({publish_at: new Date(Date.now() - 1000)})
      .where('scheduled_post_id', '=', id).execute()
    await publishDueScheduledPosts(db as any, {onlyId: id})
    const row = await db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()
    expect(row.state).toBe('failed')
    expect(row.failure_reason).toBe('attachment-unavailable')
    expect(row.published_post_id).toBeNull()
  })

  it('refuses scheduled long-form combinations and updates a scheduled article', async () => {
    const author = await createVerifiedUser(`s1-schedval-${suffix}`)
    const withText = await authed(author, 'POST', '/v1/me/scheduled-posts', {
      text: 'Words', article: articlePayload(), publishAt: future(10),
    })
    expect(withText.statusCode, withText.body).toBe(400)
    const tooLong = await authed(author, 'POST', '/v1/me/scheduled-posts', {
      text: 's'.repeat(10001), kind: 'long', publishAt: future(10),
    })
    expect(tooLong.statusCode, tooLong.body).toBe(400)

    const created = await authed(author, 'POST', '/v1/me/scheduled-posts', {
      text: '', article: articlePayload(), publishAt: future(10),
    })
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().data.scheduledPost.id as string
    const updated = await authed(author, 'PATCH', `/v1/me/scheduled-posts/${id}`, {
      expectedVersion: 1, article: articlePayload({subtitle: 'Edited before it fires'}),
    })
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.scheduledPost.article.subtitle).toBe('Edited before it fires')
    expect(updated.json().data.scheduledPost.kind).toBe('article')
  })
})
