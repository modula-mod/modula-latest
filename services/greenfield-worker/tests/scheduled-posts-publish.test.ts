import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import type {WorkerConfig} from '../src/config.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {processOneJob} from '../src/jobs/runner.js'
import {publishDueScheduledPosts, SCHEDULED_POST_PUBLISH_JOB_TYPE} from '../src/scheduled-posts/publish.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

// Worker half of P13 (migration 149): the `scheduled-post.publish` job and
// the periodic pass publish due scheduled posts exactly once, with the same
// side effects a direct post create produces (search index outbox, audit,
// post.created domain event). Skipped without MODULA_TEST_DATABASE_URL.
describeLive('P13 scheduled-post publishing (live Postgres)', () => {
  let db: ModulaWorkerDb
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const accountId = `acct-p13-${suffix}`
  const actorId = `actor-p13-${suffix}`

  function config(workerId: string): WorkerConfig {
    return {
      nodeEnv: 'test', environment: 'development', workerId, logLevel: 'silent', databaseUrl: testDatabaseUrl as string,
      pollIntervalMs: 1, emptyPollBackoffMs: 1, leaseDurationMs: 60_000, leaseReapIntervalMs: 30_000,
      leaseRenewIntervalMs: 20_000, heartbeatIntervalMs: 15_000,
      outboxDrainIntervalMs: 1_000, outboxBatchSize: 10, eventSubscriberTimeoutMs: 1_000, databaseBackoffMaxMs: 60_000,
      shutdownTimeoutMs: 30_000, ingestIntervalMs: 60_000, ingestEnabled: false, mediaRoot: '/tmp/modula-greenfield-test-media',
      mediaCleanupMode: 'disabled', mediaCleanupIntervalMs: 3_600_000, mediaCleanupRetentionMs: 86_400_000,
      mediaCleanupActiveUploadGraceMs: 3_600_000, mediaCleanupBatchSize: 10, mailTransport: 'disabled',
      mailProvisionerMode: 'disabled', mailDomain: 'modula.test', mailProvisionerCommandTimeoutMs: 1_000,
      mailDefaultQuotaBytes: 1, mailRequired: false, mailFrom: 'test@modula.test', smtpPort: 587, smtpSecure: false,
      smtpRequireTls: true, smtpTlsRejectUnauthorized: true, encryptionKeysByVersion: new Map([[1, Buffer.alloc(32, 7)]]),
      encryptionKeyIsEphemeral: true, ssrfAllowPrivateNetworks: false, moduleRemoteFunctionsEnabled: false,
      moduleCommunityExecutionEnabled: false, moduleAllowUntrustedDevelopmentReleases: false, moduleGithubSyncEnabled: false,
      newsIngestIntervalMs: 15 * 60_000, trendingIntervalMs: 15 * 60_000, scheduledPostsIntervalMs: 60_000,
      sessionExpiryIntervalMs: 3_600_000, sessionExpiryBatchSize: 100,
    } as WorkerConfig
  }

  async function seedActor() {
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId, primary_handle: `p13user-${suffix}`, status: 'active',
    } as any).execute()
    await db.insertInto('actors').values({id: actorId, account_id: accountId, kind: 'person'} as any).execute()
  }

  async function seedAttachment(status: 'ready' | 'failed' = 'ready'): Promise<string> {
    const attachmentId = randomUUID()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: accountId, kind: 'image', mime_type: 'image/png',
      original_filename: `p13-${suffix}.png`, byte_size: '1', checksum: null, storage_key: null,
      storage_provider: 'filesystem', status, width: null, height: null, duration_seconds: null,
      page_count: null, thumbnail_key: null, preview_key: null, metadata: {}, attached_at: null,
    }).execute()
    return attachmentId
  }

  async function seedScheduled(input: {
    text?: string
    publishAt?: Date
    state?: 'pending' | 'cancelled'
    content?: {attachmentId: string; type: 'image'}[]
    publishToAtproto?: boolean
  } = {}): Promise<string> {
    const id = randomUUID()
    const now = new Date()
    await db.insertInto('greenfield_scheduled_posts').values({
      scheduled_post_id: id, owner_actor_id: actorId, idempotency_key: null,
      text: input.text ?? 'Scheduled hello', feed: 'following', audience: 'public',
      reply_permission: 'everyone', publish_to_atproto: input.publishToAtproto ?? false,
      state: input.state ?? 'pending', publish_at: input.publishAt ?? new Date(now.getTime() - 1000),
      published_post_id: null, failure_reason: null, attempts: 0, background_job_id: null,
      created_at: now, updated_at: now, version: 1,
    }).execute()
    for (const [position, item] of (input.content ?? []).entries()) {
      await db.insertInto('greenfield_scheduled_post_content').values({
        scheduled_post_id: id, attachment_id: item.attachmentId, content_type: item.type,
        caption: null, position, created_at: now,
      }).execute()
    }
    return id
  }

  const scheduledRow = (id: string) => db.selectFrom('greenfield_scheduled_posts').selectAll()
    .where('scheduled_post_id', '=', id).executeTakeFirstOrThrow()
  const postsWithKey = (key: string) => db.selectFrom('posts').selectAll()
    .where('idempotency_key', '=', key).where('deleted_at', 'is', null).execute()

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    await seedActor()
  })

  afterAll(async () => {
    if (!db) return
    await db.deleteFrom('greenfield_scheduled_posts').where('owner_actor_id', '=', actorId).execute().catch(() => undefined)
    await db.destroy()
  })

  it('publishes a due text post with the direct-create side effects', async () => {
    const id = await seedScheduled({text: 'Hello from the future'})
    const result = await publishDueScheduledPosts(db)
    // The pass publishes every due row in the shared test database,
    // so assert on this row, not on the global counts.
    expect(result.published).toBeGreaterThanOrEqual(1)
    const row = await scheduledRow(id)
    expect(row.state).toBe('sent')
    const postId = row.published_post_id as string
    expect(result.publishedPostIds).toContain(postId)
    const post = await db.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirstOrThrow()
    expect(post.text).toBe('Hello from the future')
    expect(post.kind).toBe('text')
    expect(post.idempotency_key).toBe(`scheduled-post:${id}`)
    expect(post.edit_count).toBe(0)
    const outbox = await db.selectFrom('outbox_events').selectAll()
      .where('event_type', '=', 'search.index.post').where('aggregate_id', '=', postId).execute()
    expect(outbox).toHaveLength(1)
    const job = await db.selectFrom('background_jobs').selectAll()
      .where('job_type', '=', 'search.index.post').where('status', '=', 'QUEUED').execute()
    expect(job.some(item => (item.payload as {aggregateId?: string}).aggregateId === postId)).toBe(true)
    const audit = await db.selectFrom('audit_events').selectAll()
      .where('event_type', '=', 'post.scheduled-published').where('resource_id', '=', postId).execute()
    expect(audit).toHaveLength(1)
    const event = await db.selectFrom('greenfield_domain_events').selectAll()
      .where('event_type', '=', 'post.created').where('aggregate_id', '=', postId).execute()
    expect(event).toHaveLength(1)
    expect(event[0].idempotency_key).toBe(`post.create:${actorId}:scheduled-post:${id}`)
  })

  it('publishes a media post and attaches its content', async () => {
    const attachmentId = await seedAttachment('ready')
    const id = await seedScheduled({
      text: 'With media', content: [{attachmentId, type: 'image'}],
    })
    await publishDueScheduledPosts(db)
    const postId = (await scheduledRow(id)).published_post_id as string
    expect(postId).not.toBeNull()
    const post = await db.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirstOrThrow()
    expect(post.kind).toBe('media')
    const content = await db.selectFrom('post_content').selectAll().where('post_id', '=', postId).execute()
    expect(content).toHaveLength(1)
    expect(content[0].attachment_id).toBe(attachmentId)
    const attachment = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', attachmentId).executeTakeFirstOrThrow()
    expect(attachment.attached_at).not.toBeNull()
  })

  it('never publishes the same scheduled post twice', async () => {
    const id = await seedScheduled({text: 'Only once'})
    await publishDueScheduledPosts(db)
    expect((await scheduledRow(id)).state).toBe('sent')
    await publishDueScheduledPosts(db)
    expect((await scheduledRow(id)).state).toBe('sent')
    expect(await postsWithKey(`scheduled-post:${id}`)).toHaveLength(1)
  })

  it('skips cancelled rows without publishing', async () => {
    const id = await seedScheduled({text: 'Never sent', state: 'cancelled'})
    await publishDueScheduledPosts(db)
    expect((await scheduledRow(id)).state).toBe('cancelled')
    expect(await postsWithKey(`scheduled-post:${id}`)).toHaveLength(0)
  })

  it('fails a post whose attachment is gone instead of publishing half a post', async () => {
    const attachmentId = await seedAttachment('failed')
    const id = await seedScheduled({
      text: 'Broken media', content: [{attachmentId, type: 'image'}],
    })
    await publishDueScheduledPosts(db)
    const row = await scheduledRow(id)
    expect(row.state).toBe('failed')
    expect(row.failure_reason).toBe('attachment-unavailable')
    expect(await postsWithKey(`scheduled-post:${id}`)).toHaveLength(0)
  })

  it('publishes through the background job the API enqueues', async () => {
    const id = await seedScheduled({text: 'Via the job'})
    const jobId = `job-p13-${suffix}-${randomUUID().slice(0, 8)}`
    const now = new Date()
    await db.insertInto('background_jobs').values({
      id: jobId, job_type: SCHEDULED_POST_PUBLISH_JOB_TYPE, payload: {scheduledPostId: id},
      status: 'QUEUED', action: SCHEDULED_POST_PUBLISH_JOB_TYPE, trace_id: jobId,
      priority: 100, available_at: now, lease_owner: null, lease_expires_at: null,
      attempt_count: 0, maximum_attempts: 5, last_error: null,
      created_at: now, updated_at: now, completed_at: null,
    } as any).execute()
    const worked = await processOneJob(db, config(`worker-p13-${suffix}`), {jobIds: [jobId]})
    expect(worked).toBe(true)
    const row = await scheduledRow(id)
    expect(row.state).toBe('sent')
    expect(row.published_post_id).not.toBeNull()
    const job = await db.selectFrom('background_jobs').select('status').where('id', '=', jobId).executeTakeFirstOrThrow()
    expect(job.status).toBe('SUCCEEDED')
  })

  it('find 179: a suspended, deactivated or deleted account fails at publish instead of posting', async () => {
    for (const status of ['suspended', 'deactivated', 'deleted', 'pendingVerification'] as const) {
      const id = await seedScheduled({text: `Scheduled before ${status}`})
      await db.updateTable('greenfield_accounts').set({status})
        .where('account_id', '=', accountId).execute()
      try {
        await publishDueScheduledPosts(db, {onlyId: id})
      } finally {
        await db.updateTable('greenfield_accounts').set({status: 'active'})
          .where('account_id', '=', accountId).execute()
      }
      const row = await scheduledRow(id)
      expect(row.state, status).toBe('failed')
      expect(row.failure_reason).toBe('author-unavailable')
      expect(row.published_post_id).toBeNull()
      expect(await postsWithKey(`scheduled-post:${id}`)).toHaveLength(0)
    }
    // Active again, the same pass publishes normally.
    const id = await seedScheduled({text: 'Active again'})
    await publishDueScheduledPosts(db, {onlyId: id})
    expect((await scheduledRow(id)).state).toBe('sent')
  })

  it('find 179: an already-published row is recorded sent even if the account was then suspended', async () => {
    const id = await seedScheduled({text: 'Published before the suspension'})
    await publishDueScheduledPosts(db, {onlyId: id})
    const postId = (await scheduledRow(id)).published_post_id as string
    expect(postId).not.toBeNull()
    // Crash shape: the post exists, the row never got marked sent.
    await db.updateTable('greenfield_scheduled_posts')
      .set({state: 'pending', published_post_id: null, attempts: 0})
      .where('scheduled_post_id', '=', id).execute()
    await db.updateTable('greenfield_accounts').set({status: 'suspended'})
      .where('account_id', '=', accountId).execute()
    try {
      await publishDueScheduledPosts(db, {onlyId: id})
    } finally {
      await db.updateTable('greenfield_accounts').set({status: 'active'})
        .where('account_id', '=', accountId).execute()
    }
    const row = await scheduledRow(id)
    expect(row.state).toBe('sent')
    expect(row.published_post_id).toBe(postId)
    expect(await postsWithKey(`scheduled-post:${id}`)).toHaveLength(1)
  })

  it('leaves future scheduled posts alone', async () => {
    const id = await seedScheduled({text: 'Not yet', publishAt: new Date(Date.now() + 60 * 60 * 1000)})
    await publishDueScheduledPosts(db)
    const row = await scheduledRow(id)
    expect(row.state).toBe('pending')
    expect(await postsWithKey(`scheduled-post:${id}`)).toHaveLength(0)
  })
})
