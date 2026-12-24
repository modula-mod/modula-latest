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

// Posts P13 (post scheduling, drafts, edit post — migration 149).
//
// Drafts already exist end to end (migration 087, /v1/me/drafts), so this
// suite does not re-prove them; it proves the two things P13 adds and the
// one thing it tightens:
//   * scheduled posts: create/list/get/update/cancel/send-now, validation
//     (lead window, pending cap, idempotency), and the worker job row the
//     API enqueues (the worker suite proves the publish itself);
//   * edit post: 1-hour window, 5-edit cap, edit history, Edited label;
//   * attachments reserved by a pending scheduled post cannot be published
//     directly (same rule as drafts).
describeIfDb('Posts P13 scheduling and edit', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-post-scheduling-p13-'))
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
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }

  async function createReadyImage(accessToken: string, filename: string): Promise<string> {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')
    const created = await authed(accessToken, 'POST', '/v1/attachments/uploads', {
      filename, mimeType: 'image/png', size: png.length,
    })
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${accessToken}`, 'content-type': 'application/octet-stream'}, payload: png})
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    return session.attachmentId
  }

  const future = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()

  async function schedule(user: User, overrides: Record<string, unknown> = {}) {
    return authed(user.accessToken, 'POST', '/v1/me/scheduled-posts', {
      text: 'Scheduled hello', publishAt: future(10), ...overrides,
    })
  }

  it('advertises the composer limits', async () => {
    const user = await createVerifiedUser(`p13-cap-${suffix}`)
    const res = await authed(user.accessToken, 'GET', '/v1/composer/capabilities')
    expect(res.statusCode).toBe(200)
    expect(res.json().data.scheduledPosts).toEqual({enabled: true, minLeadSeconds: 60, maxLeadDays: 30, maxPending: 50})
    expect(res.json().data.drafts).toEqual({enabled: true})
    expect(res.json().data.postEdits).toEqual({enabled: true, windowSeconds: 3600, maxEdits: 5})
  })

  it('schedules a post and enqueues the worker publish job', async () => {
    const user = await createVerifiedUser(`p13-sched-${suffix}`)
    const publishAt = future(10)
    const res = await schedule(user, {publishAt, text: 'To the future'})
    expect(res.statusCode, res.body).toBe(201)
    const scheduled = res.json().data.scheduledPost
    expect(scheduled.state).toBe('pending')
    expect(scheduled.publishAt).toBe(publishAt)
    expect(scheduled.publishedPostId).toBeNull()
    const job = await db.selectFrom('background_jobs').selectAll()
      .where('job_type', '=', 'scheduled-post.publish')
      .where('id', '=', (await db.selectFrom('greenfield_scheduled_posts').select('background_job_id')
        .where('scheduled_post_id', '=', scheduled.id).executeTakeFirstOrThrow()).background_job_id)
      .executeTakeFirst()
    expect(job).toBeDefined()
    expect(job?.status).toBe('QUEUED')
    expect(new Date(job!.available_at).toISOString()).toBe(publishAt)
    expect((job!.payload as {scheduledPostId: string}).scheduledPostId).toBe(scheduled.id)
  })

  it('rejects schedules outside the lead window and empty schedules', async () => {
    const user = await createVerifiedUser(`p13-window-${suffix}`)
    expect((await schedule(user, {publishAt: future(-5)})).statusCode).toBe(400)
    expect((await schedule(user, {publishAt: future(30 * 24 * 60 + 1)})).statusCode).toBe(400)
    expect((await schedule(user, {publishAt: 'not-a-date'})).statusCode).toBe(400)
    expect((await schedule(user, {text: '  '})).statusCode).toBe(400)
    expect((await schedule(user, {text: 'x'.repeat(5001)})).statusCode).toBe(400)
  })

  it('replays an idempotent schedule instead of duplicating it', async () => {
    const user = await createVerifiedUser(`p13-idem-${suffix}`)
    // One fixed publishAt for all three calls: the schedule() helper
    // generates a fresh timestamp per call, and publishAt is part of
    // the idempotency payload identity, so a replay must send the
    // same time or it correctly looks like a clash.
    const publishAt = future(10)
    const first = await schedule(user, {idempotencyKey: `p13-${suffix}`, text: 'Once only', publishAt})
    expect(first.statusCode).toBe(201)
    const second = await schedule(user, {idempotencyKey: `p13-${suffix}`, text: 'Once only', publishAt})
    expect(second.statusCode).toBe(200)
    expect(second.json().data.scheduledPost.id).toBe(first.json().data.scheduledPost.id)
    const clash = await schedule(user, {idempotencyKey: `p13-${suffix}`, text: 'Different text', publishAt})
    expect(clash.statusCode).toBe(409)
  })

  it('lists, reads, reschedules and cancels a scheduled post', async () => {
    const user = await createVerifiedUser(`p13-crud-${suffix}`)
    const created = await schedule(user, {text: 'Draft for later'})
    expect(created.statusCode).toBe(201)
    const id = created.json().data.scheduledPost.id as string
    const list = await authed(user.accessToken, 'GET', '/v1/me/scheduled-posts?state=pending')
    expect(list.statusCode).toBe(200)
    expect(list.json().data.items.map((item: {id: string}) => item.id)).toContain(id)
    const movedAt = future(60)
    const updated = await authed(user.accessToken, 'PATCH', `/v1/me/scheduled-posts/${id}`, {
      text: 'Rescheduled text', publishAt: movedAt, expectedVersion: 1,
    })
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.scheduledPost.text).toBe('Rescheduled text')
    expect(updated.json().data.scheduledPost.publishAt).toBe(movedAt)
    expect(updated.json().data.scheduledPost.version).toBe(2)
    const stale = await authed(user.accessToken, 'PATCH', `/v1/me/scheduled-posts/${id}`, {
      text: 'Stale write', expectedVersion: 1,
    })
    expect(stale.statusCode).toBe(409)
    const cancelled = await authed(user.accessToken, 'DELETE', `/v1/me/scheduled-posts/${id}?expectedVersion=2`)
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json().data.scheduledPost.state).toBe('cancelled')
    const afterCancel = await authed(user.accessToken, 'PATCH', `/v1/me/scheduled-posts/${id}`, {
      text: 'Too late', expectedVersion: 3,
    })
    expect(afterCancel.statusCode).toBe(409)
  })

  it('send-now moves the publish time and its job to due', async () => {
    const user = await createVerifiedUser(`p13-now-${suffix}`)
    const created = await schedule(user, {publishAt: future(120)})
    const id = created.json().data.scheduledPost.id as string
    const before = Date.now()
    const sent = await authed(user.accessToken, 'POST', `/v1/me/scheduled-posts/${id}/send-now`, {})
    expect(sent.statusCode, sent.body).toBe(200)
    expect(new Date(sent.json().data.scheduledPost.publishAt).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(new Date(sent.json().data.scheduledPost.publishAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    const jobId = (await db.selectFrom('greenfield_scheduled_posts').select('background_job_id')
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()).background_job_id
    const job = await db.selectFrom('background_jobs').select('available_at').where('id', '=', jobId).executeTakeFirstOrThrow()
    expect(new Date(job.available_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
  })

  it('keeps scheduled posts private to their owner', async () => {
    const owner = await createVerifiedUser(`p13-own-${suffix}`)
    const other = await createVerifiedUser(`p13-other-${suffix}`)
    const created = await schedule(owner)
    const id = created.json().data.scheduledPost.id as string
    expect((await authed(other.accessToken, 'GET', `/v1/me/scheduled-posts/${id}`)).statusCode).toBe(404)
    expect((await authed(other.accessToken, 'DELETE', `/v1/me/scheduled-posts/${id}?expectedVersion=1`)).statusCode).toBe(404)
    const list = await authed(other.accessToken, 'GET', '/v1/me/scheduled-posts')
    expect(list.json().data.items.map((item: {id: string}) => item.id)).not.toContain(id)
  })

  it('reserves scheduled attachments against direct posts and drafts', async () => {
    const user = await createVerifiedUser(`p13-media-${suffix}`)
    const attachmentId = await createReadyImage(user.accessToken, `p13-${suffix}.png`)
    const scheduled = await schedule(user, {
      text: 'With media', content: [{type: 'image', attachmentId}],
    })
    expect(scheduled.statusCode, scheduled.body).toBe(201)
    const direct = await authed(user.accessToken, 'POST', '/v1/posts', {
      text: 'Stealing the media', content: [{type: 'image', attachmentId}],
    })
    expect(direct.statusCode).toBe(409)
    const draft = await authed(user.accessToken, 'POST', '/v1/me/drafts', {
      text: 'Stealing the media', content: [{type: 'image', attachmentId}],
    })
    expect(draft.statusCode).toBe(409)
  })

  it('attachment delete: scheduled-post reservations conflict (409) in pending, cancelled and failed states; unreferenced delete cleanly', async () => {
    const user = await createVerifiedUser(`p13-attdel-${suffix}`)

    // Unreferenced attachment deletes cleanly.
    const freeId = await createReadyImage(user.accessToken, `free-${suffix}.png`)
    const freeDelete = await authed(user.accessToken, 'DELETE', `/v1/attachments/${freeId}`)
    expect(freeDelete.statusCode, freeDelete.body).toBe(200)
    expect(freeDelete.json().data.deleted).toBe(true)
    expect(await db.selectFrom('attachments').selectAll().where('attachment_id', '=', freeId).execute()).toHaveLength(0)

    // Pending scheduled post reservation -> 409 CONFLICT (regression: was 500 via FK violation).
    const pendingId = await createReadyImage(user.accessToken, `pendref-${suffix}.png`)
    const created = await schedule(user, {
      text: 'Holding media', content: [{type: 'image', attachmentId: pendingId}],
    })
    expect(created.statusCode, created.body).toBe(201)
    const scheduledId = created.json().data.scheduledPost.id as string
    const createdVersion = created.json().data.scheduledPost.version as number
    const pendingBlocked = await authed(user.accessToken, 'DELETE', `/v1/attachments/${pendingId}`)
    expect(pendingBlocked.statusCode, pendingBlocked.body).toBe(409)
    expect(pendingBlocked.json().error.code).toBe('CONFLICT')
    // The attachment row survives the blocked delete untouched.
    expect(await db.selectFrom('attachments').selectAll().where('attachment_id', '=', pendingId).execute()).toHaveLength(1)

    // Cancel flips only the state; the content rows remain, so the delete stays blocked.
    const cancelled = await authed(user.accessToken, 'DELETE', `/v1/me/scheduled-posts/${scheduledId}?expectedVersion=${createdVersion}`)
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect(cancelled.json().data.scheduledPost.state).toBe('cancelled')
    const cancelledBlocked = await authed(user.accessToken, 'DELETE', `/v1/attachments/${pendingId}`)
    expect(cancelledBlocked.statusCode, cancelledBlocked.body).toBe(409)
    expect(cancelledBlocked.json().error.code).toBe('CONFLICT')

    // A failed scheduled post keeps its content rows too -> still 409, never 500.
    const failedId = await createReadyImage(user.accessToken, `failref-${suffix}.png`)
    const failedCreated = await schedule(user, {
      text: 'Holding media too', content: [{type: 'image', attachmentId: failedId}],
    })
    expect(failedCreated.statusCode, failedCreated.body).toBe(201)
    const failedScheduledId = failedCreated.json().data.scheduledPost.id as string
    await db.updateTable('greenfield_scheduled_posts').set({state: 'failed'})
      .where('scheduled_post_id', '=', failedScheduledId).execute()
    const failedBlocked = await authed(user.accessToken, 'DELETE', `/v1/attachments/${failedId}`)
    expect(failedBlocked.statusCode, failedBlocked.body).toBe(409)
    expect(failedBlocked.json().error.code).toBe('CONFLICT')
    expect(await db.selectFrom('attachments').selectAll().where('attachment_id', '=', failedId).execute()).toHaveLength(1)
  })

  // Find 179: failed recovery. Retry only from failed, attachments
  // re-validated, a fresh due job, the pending cap, and cancel-failed.
  async function failRow(id: string, reason = 'attempts-exhausted', attempts = 5) {
    await db.updateTable('greenfield_scheduled_posts')
      .set({state: 'failed', failure_reason: reason, attempts})
      .where('scheduled_post_id', '=', id).execute()
  }
  const retryCall = (user: User, id: string, payload: Record<string, unknown>) =>
    authed(user.accessToken, 'POST', `/v1/me/scheduled-posts/${id}/retry`, payload)

  it('find 179: retry refuses every state but failed, and a stale version by its own code', async () => {
    const user = await createVerifiedUser(`p13-retrystates-${suffix}`)
    for (const state of ['pending', 'publishing', 'sent', 'cancelled'] as const) {
      const created = await schedule(user, {text: `State ${state}`})
      expect(created.statusCode, created.body).toBe(201)
      const id = created.json().data.scheduledPost.id as string
      await db.updateTable('greenfield_scheduled_posts').set({state})
        .where('scheduled_post_id', '=', id).execute()
      const res = await retryCall(user, id, {expectedVersion: 1})
      expect(res.statusCode, `${state}: ${res.body}`).toBe(409)
      expect(res.json().error.code).toBe('CONFLICT')
      expect(res.json().error.message).toMatch(/Only a failed/)
      const row = await db.selectFrom('greenfield_scheduled_posts').selectAll()
        .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()
      expect(row.state).toBe(state)
      expect(row.version).toBe(1)
    }
    const created = await schedule(user, {text: 'Stale retry'})
    const id = created.json().data.scheduledPost.id as string
    await failRow(id)
    const stale = await retryCall(user, id, {expectedVersion: 99})
    expect(stale.statusCode, stale.body).toBe(409)
    // The native client keeps only the code: this must not read as a dead
    // attachment or the pending cap.
    expect(stale.json().error.code).toBe('REVISION_CONFLICT')
    expect((await retryCall(user, id, {expectedVersion: 1, surprise: true})).statusCode).toBe(400)
    expect((await retryCall(user, id, {expectedVersion: 1, publishAt: future(-5)})).statusCode).toBe(400)
    expect((await retryCall(user, id, {expectedVersion: 1, publishAt: future(30 * 24 * 60 + 1)})).statusCode).toBe(400)
    const other = await createVerifiedUser(`p13-retryother-${suffix}`)
    expect((await retryCall(other, id, {expectedVersion: 1})).statusCode).toBe(404)
  })

  it('find 179: retry enqueues a fresh due job, resets the failure, and publishes exactly once', async () => {
    const user = await createVerifiedUser(`p13-retryok-${suffix}`)
    const created = await schedule(user, {text: 'Second chance'})
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().data.scheduledPost.id as string
    const oldJobId = (await db.selectFrom('greenfield_scheduled_posts').select('background_job_id')
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()).background_job_id
    // The old job is finished, as it is for a real failure: updating only
    // QUEUED rows would leave this retry to the safety-net pass.
    await db.updateTable('background_jobs').set({status: 'SUCCEEDED'}).where('id', '=', oldJobId).execute()
    await failRow(id)
    const before = Date.now()
    const res = await retryCall(user, id, {expectedVersion: 1})
    expect(res.statusCode, res.body).toBe(200)
    const retried = res.json().data.scheduledPost
    expect(retried.state).toBe('pending')
    expect(retried.failureReason).toBeNull()
    expect(retried.attempts).toBe(0)
    expect(retried.version).toBe(2)
    expect(new Date(retried.publishAt).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(new Date(retried.publishAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    const row = await db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()
    expect(row.background_job_id).not.toBe(oldJobId)
    const job = await db.selectFrom('background_jobs').selectAll()
      .where('id', '=', row.background_job_id).executeTakeFirstOrThrow()
    expect(job.job_type).toBe('scheduled-post.publish')
    expect(job.status).toBe('QUEUED')
    expect(new Date(job.available_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    expect((job.payload as {scheduledPostId: string}).scheduledPostId).toBe(id)
    const audit = await db.selectFrom('audit_events').selectAll()
      .where('event_type', '=', 'post-scheduled.retried').where('resource_id', '=', id).execute()
    expect(audit).toHaveLength(1)
    // The real worker pass, twice: one post, never two.
    await publishDueScheduledPosts(db as any, {onlyId: id})
    await publishDueScheduledPosts(db as any, {onlyId: id})
    const sent = await db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()
    expect(sent.state).toBe('sent')
    expect(sent.published_post_id).not.toBeNull()
    const posts = await db.selectFrom('posts').selectAll()
      .where('idempotency_key', '=', `scheduled-post:${id}`).execute()
    expect(posts).toHaveLength(1)
    expect(posts[0]!.text).toBe('Second chance')
  })

  it('find 179: retry to a chosen time moves the new job with it', async () => {
    const user = await createVerifiedUser(`p13-retryat-${suffix}`)
    const created = await schedule(user, {text: 'Tomorrow instead'})
    const id = created.json().data.scheduledPost.id as string
    await failRow(id, 'author-unavailable', 1)
    const publishAt = future(180)
    const res = await retryCall(user, id, {expectedVersion: 1, publishAt})
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data.scheduledPost.publishAt).toBe(publishAt)
    const jobId = (await db.selectFrom('greenfield_scheduled_posts').select('background_job_id')
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()).background_job_id
    const job = await db.selectFrom('background_jobs').selectAll()
      .where('id', '=', jobId).executeTakeFirstOrThrow()
    expect(new Date(job.available_at).toISOString()).toBe(publishAt)
    await publishDueScheduledPosts(db as any, {onlyId: id})
    expect((await db.selectFrom('greenfield_scheduled_posts').select('state')
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()).state).toBe('pending')
  })

  it('find 179: a dead attachment is refused by name, never re-queued to fail identically', async () => {
    const user = await createVerifiedUser(`p13-retrydead-${suffix}`)
    const attachmentId = await createReadyImage(user.accessToken, `dead-${suffix}.png`)
    const created = await schedule(user, {text: 'Broken media', content: [{type: 'image', attachmentId}]})
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().data.scheduledPost.id as string
    await failRow(id, 'attachment-unavailable', 1)
    await db.updateTable('attachments').set({status: 'failed'} as any)
      .where('attachment_id', '=', attachmentId).execute()
    const jobsBefore = await db.selectFrom('background_jobs').select('id')
      .where('job_type', '=', 'scheduled-post.publish').execute()
    const res = await retryCall(user, id, {expectedVersion: 1})
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json().error.code).toBe('CONFLICT')
    expect(res.json().error.message).toMatch(/attachment is not ready/)
    const row = await db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()
    expect(row.state).toBe('failed')
    expect(row.failure_reason).toBe('attachment-unavailable')
    expect(row.version).toBe(1)
    // The refused retry rolled back whole: content rows and job set intact.
    expect(await db.selectFrom('greenfield_scheduled_post_content').selectAll()
      .where('scheduled_post_id', '=', id).execute()).toHaveLength(1)
    expect(await db.selectFrom('background_jobs').select('id')
      .where('job_type', '=', 'scheduled-post.publish').execute()).toHaveLength(jobsBefore.length)
    // And the honest rescue still works: discard it.
    const discarded = await authed(user.accessToken, 'DELETE', `/v1/me/scheduled-posts/${id}?expectedVersion=1`)
    expect(discarded.statusCode, discarded.body).toBe(200)
    expect(discarded.json().data.scheduledPost.state).toBe('cancelled')
  })

  it('find 179: the pending cap holds on retry, and cancel still refuses publishing and sent', async () => {
    const user = await createVerifiedUser(`p13-retrycap-${suffix}`)
    const created = await schedule(user, {text: 'One too many'})
    const id = created.json().data.scheduledPost.id as string
    await failRow(id)
    const now = new Date()
    await db.insertInto('greenfield_scheduled_posts').values(
      Array.from({length: 50}, (_, n) => ({
        scheduled_post_id: randomUUID(), owner_actor_id: user.actorId, idempotency_key: null,
        text: `Pending ${n}`, feed: 'following' as const, audience: 'public' as const,
        reply_permission: 'everyone' as const, publish_to_atproto: false, state: 'pending' as const,
        publish_at: new Date(now.getTime() + 3_600_000), published_post_id: null, failure_reason: null,
        attempts: 0, background_job_id: null, created_at: now, updated_at: now, version: 1,
      })),
    ).execute()
    const res = await retryCall(user, id, {expectedVersion: 1})
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json().error.message).toMatch(/Too many scheduled posts/)
    expect((await db.selectFrom('greenfield_scheduled_posts').select('state')
      .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()).state).toBe('failed')
    for (const state of ['publishing', 'sent'] as const) {
      const rowId = randomUUID()
      await db.insertInto('greenfield_scheduled_posts').values({
        scheduled_post_id: rowId, owner_actor_id: user.actorId, idempotency_key: null,
        text: `Cancel ${state}`, feed: 'following', audience: 'public', reply_permission: 'everyone',
        publish_to_atproto: false, state, publish_at: now, published_post_id: null, failure_reason: null,
        attempts: 0, background_job_id: null, created_at: now, updated_at: now, version: 1,
      }).execute()
      expect((await authed(user.accessToken, 'DELETE',
        `/v1/me/scheduled-posts/${rowId}?expectedVersion=1`)).statusCode).toBe(409)
    }
  })

  it('edits a post within the window with history and an Edited label', async () => {
    const user = await createVerifiedUser(`p13-edit-${suffix}`)
    const created = await authed(user.accessToken, 'POST', '/v1/posts', {text: 'First version'})
    expect(created.statusCode, created.body).toBe(201)
    const post = created.json().data
    expect(post.edited).toBe(false)
    expect(post.editCount).toBe(0)
    const edited = await authed(user.accessToken, 'PATCH', `/v1/posts/${post.id}`, {
      text: 'Second version', expectedVersion: 1,
    })
    expect(edited.statusCode, edited.body).toBe(200)
    expect(edited.json().data.text).toBe('Second version')
    expect(edited.json().data.edited).toBe(true)
    expect(edited.json().data.editCount).toBe(1)
    expect(edited.json().data.editedAt).toBeTruthy()
    const history = await authed(user.accessToken, 'GET', `/v1/posts/${post.id}/edits`)
    expect(history.statusCode).toBe(200)
    expect(history.json().data.edits).toHaveLength(1)
    expect(history.json().data.edits[0]).toMatchObject({
      previousText: 'First version', newText: 'Second version', editNumber: 1,
    })
  })

  it('edits a long post up to the full 10,000-character cap and persists it', async () => {
    const user = await createVerifiedUser(`p13-long-edit-${suffix}`)
    const created = await authed(user.accessToken, 'POST', '/v1/posts', {
      text: 'Long draft', kind: 'long', feed: 'forYou', idempotencyKey: `long-edit-${suffix}-${randomUUID()}`,
    })
    expect(created.statusCode, created.body).toBe(201)
    const post = created.json().data
    expect(post.kind).toBe('long')
    const fullText = 'L'.repeat(10_000)
    const edited = await authed(user.accessToken, 'PATCH', `/v1/posts/${post.id}`, {
      text: fullText, expectedVersion: 1,
    })
    expect(edited.statusCode, edited.body).toBe(200)
    expect(edited.json().data.text).toBe(fullText)
    expect(edited.json().data.editCount).toBe(1)
    const fetched = await authed(user.accessToken, 'GET', `/v1/posts/${post.id}`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.text).toBe(fullText)
    const history = await authed(user.accessToken, 'GET', `/v1/posts/${post.id}/edits`)
    expect(history.statusCode).toBe(200)
    expect(history.json().data.edits).toHaveLength(1)
    expect(history.json().data.edits[0].newText).toBe(fullText)
    // One character past the advertised cap is an honest 4xx, never a 500.
    const tooLong = await authed(user.accessToken, 'PATCH', `/v1/posts/${post.id}`, {
      text: 'L'.repeat(10_001), expectedVersion: 2,
    })
    expect(tooLong.statusCode, tooLong.body).toBe(400)
  })

  it('allows 5 edits and refuses the 6th', async () => {
    const user = await createVerifiedUser(`p13-cap5-${suffix}`)
    const created = await authed(user.accessToken, 'POST', '/v1/posts', {text: 'v0'})
    const postId = created.json().data.id as string
    for (let n = 1; n <= 5; n += 1) {
      const res = await authed(user.accessToken, 'PATCH', `/v1/posts/${postId}`, {
        text: `v${n}`, expectedVersion: n,
      })
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json().data.editCount).toBe(n)
    }
    const sixth = await authed(user.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'v6', expectedVersion: 6,
    })
    expect(sixth.statusCode).toBe(409)
    const history = await authed(user.accessToken, 'GET', `/v1/posts/${postId}/edits`)
    expect(history.json().data.edits).toHaveLength(5)
  })

  it('refuses edits after the 1-hour window', async () => {
    const user = await createVerifiedUser(`p13-hour-${suffix}`)
    const created = await authed(user.accessToken, 'POST', '/v1/posts', {text: 'Too old to edit'})
    const postId = created.json().data.id as string
    await db.updateTable('posts').set({created_at: new Date(Date.now() - 61 * 60 * 1000)})
      .where('id', '=', postId).execute()
    const res = await authed(user.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'An hour too late', expectedVersion: 1,
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.message).toMatch(/1 hour/)
  })

  it('refuses edits by non-authors and with a stale version', async () => {
    const author = await createVerifiedUser(`p13-author-${suffix}`)
    const other = await createVerifiedUser(`p13-stranger-${suffix}`)
    const created = await authed(author.accessToken, 'POST', '/v1/posts', {text: 'Mine'})
    const postId = created.json().data.id as string
    const foreign = await authed(other.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'Not mine', expectedVersion: 1,
    })
    expect(foreign.statusCode).toBe(403)
    const stale = await authed(author.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'Stale', expectedVersion: 99,
    })
    expect(stale.statusCode).toBe(409)
    const history = await authed(other.accessToken, 'GET', `/v1/posts/${postId}/edits`)
    expect(history.statusCode).toBe(200)
    expect(history.json().data.edits).toHaveLength(0)
  })

  it('finds 105/288: word changes, editor role and the correction limits as enforced', async () => {
    const author = await createVerifiedUser(`p13-hist-${suffix}`)
    const reader = await createVerifiedUser(`p13-hist-r-${suffix}`)
    const created = await authed(author.accessToken, 'POST', '/v1/posts', {text: 'the quick brown fox'})
    expect(created.statusCode, created.body).toBe(201)
    const postId = created.json().data.id as string
    const edited = await authed(author.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'the quick red fox jumps', expectedVersion: 1,
    })
    expect(edited.statusCode, edited.body).toBe(200)

    const own = (await authed(author.accessToken, 'GET', `/v1/posts/${postId}/edits`)).json().data
    expect(own.edits).toHaveLength(1)
    expect(own.edits[0].editorRole).toBe('author')
    expect(own.edits[0].editorActorId).toBe(author.actorId)
    expect(own.edits[0].changes.available).toBe(true)
    const segments = own.edits[0].changes.segments as Array<{type: string; text: string}>
    expect(segments.filter(s => s.type !== 'added').map(s => s.text).join('')).toBe('the quick brown fox')
    expect(segments.filter(s => s.type !== 'removed').map(s => s.text).join('')).toBe('the quick red fox jumps')
    expect(segments.filter(s => s.type === 'removed').map(s => s.text)).toEqual(['brown'])
    // The limits the write path enforces: 1 hour from creation, 5 edits.
    const row = await db.selectFrom('posts').select('created_at').where('id', '=', postId).executeTakeFirstOrThrow()
    expect(own.correction).toEqual({
      viewerIsAuthor: true,
      windowEndsAt: new Date(row.created_at.getTime() + 60 * 60 * 1000).toISOString(),
      windowOpen: true,
      maxEdits: 5,
      editsUsed: 1,
      editsRemaining: 4,
    })
    expect(own.included).toEqual({text: true, audience: false, media: false, replyPermission: false})

    const other = (await authed(reader.accessToken, 'GET', `/v1/posts/${postId}/edits`)).json().data
    expect(other.correction.viewerIsAuthor).toBe(false)
    expect(other.edits).toHaveLength(1)

    // Past the window the same block says closed, matching the refusal.
    await db.updateTable('posts').set({created_at: new Date(Date.now() - 61 * 60 * 1000)})
      .where('id', '=', postId).execute()
    const closed = (await authed(author.accessToken, 'GET', `/v1/posts/${postId}/edits`)).json().data
    expect(closed.correction.windowOpen).toBe(false)
    expect((await authed(author.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'too late', expectedVersion: 2,
    })).statusCode).toBe(409)
  })

  it('find 105: a moderator-hidden community post does not hand earlier texts to non-authors', async () => {
    const author = await createVerifiedUser(`p13-supp-${suffix}`)
    const reader = await createVerifiedUser(`p13-supp-r-${suffix}`)
    const community = await authed(author.accessToken, 'POST', '/v1/communities', {
      slug: `p13-supp-${suffix}`, name: 'Suppression check', description: 'Edit history suppression.',
      category: 'Technology', visibility: 'public', membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(community.statusCode, community.body).toBe(201)
    const communityId = community.json().data.community.id as string
    const created = await authed(author.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'before suppression', idempotencyKey: `p13-supp-${suffix}`,
    })
    expect(created.statusCode, created.body).toBe(201)
    const postId = created.json().data.item.post.id as string
    expect((await authed(author.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'after edit', expectedVersion: 1,
    })).statusCode).toBe(200)
    expect((await authed(reader.accessToken, 'GET', `/v1/posts/${postId}/edits`)).statusCode).toBe(200)
    // The moderation state a community hide writes; the post row stays
    // reachable, so only the history route can close this.
    await db.updateTable('posts').set({community_moderation_state: 'hidden'}).where('id', '=', postId).execute()
    expect((await authed(reader.accessToken, 'GET', `/v1/posts/${postId}/edits`)).statusCode).toBe(404)
    const own = await authed(author.accessToken, 'GET', `/v1/posts/${postId}/edits`)
    expect(own.statusCode).toBe(200)
    expect(own.json().data.edits).toHaveLength(1)
    await db.updateTable('posts').set({community_moderation_state: 'removed'}).where('id', '=', postId).execute()
    expect((await authed(reader.accessToken, 'GET', `/v1/posts/${postId}/edits`)).statusCode).toBe(404)
  })

  it('finds 105/288: an article edited past the hour and past five edits gets no invented limits or complete history', async () => {
    const author = await createVerifiedUser(`p13-art-${suffix}`)
    const reader = await createVerifiedUser(`p13-art-r-${suffix}`)
    const created = await authed(author.accessToken, 'POST', '/v1/posts', {
      text: '',
      article: {
        title: 'The long read',
        body: [{type: 'paragraph', spans: [{text: 'Original article body.'}]}],
      },
    })
    expect(created.statusCode, created.body).toBe(201)
    const postId = created.json().data.id as string
    expect(created.json().data.kind).toBe('article')
    // Well past the ordinary 1-hour post window, then six real article
    // edits -- one more than the ordinary 5-edit cap. The article write
    // path accepts every one: it has no window, no cap and records no
    // revision row, so the history route must not claim otherwise.
    await db.updateTable('posts').set({created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)})
      .where('id', '=', postId).execute()
    for (let version = 1; version <= 6; version += 1) {
      const updated = await authed(author.accessToken, 'PATCH', `/v1/posts/${postId}/article`, {
        expectedVersion: version,
        body: [{type: 'paragraph', spans: [{text: `Article body, revision ${version + 1}.`}]}],
      })
      expect(updated.statusCode, updated.body).toBe(200)
    }

    const history = await authed(author.accessToken, 'GET', `/v1/posts/${postId}/edits`)
    expect(history.statusCode, history.body).toBe(200)
    // Not zero edits, not a complete empty history, not a closed window:
    // unavailable, with no window and no cap.
    expect(history.json().data).toEqual({
      edits: [],
      correction: {
        viewerIsAuthor: true,
        windowEndsAt: null,
        windowOpen: null,
        maxEdits: null,
        editsUsed: null,
        editsRemaining: null,
      },
      included: {text: false, audience: false, media: false, replyPermission: false},
      unavailableReason: 'article-revisions-not-recorded',
    })
    const other = (await authed(reader.accessToken, 'GET', `/v1/posts/${postId}/edits`)).json().data
    expect(other.correction.viewerIsAuthor).toBe(false)
    expect(other.included.text).toBe(false)
    expect(other.unavailableReason).toBe('article-revisions-not-recorded')
  })
})
