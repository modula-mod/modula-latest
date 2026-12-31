import {randomUUID} from 'node:crypto'
import type {
  CreateArticleInput,
  CreatePostContentInput,
  CreateScheduledPostInput,
  RetryScheduledPostInput,
  ScheduledPostDto,
  UpdateScheduledPostInput,
} from '@modula/api-contracts'
import {sql, type Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'
import {LONG_POST_TEXT_MAX, POST_TEXT_MAX, normalizeArticleInput, toCreateArticleInput} from './article-content.js'
import {assertArticleAttachments} from './articles.js'
import {disclosuresFromRow, normalizeDisclosures} from './disclosures.js'
import type {PostDisclosures} from '@modula/api-contracts'

/**
 * Post scheduling (P13, migration 149).
 *
 * A scheduled post is the same payload as a draft (domains/drafts/service.ts)
 * plus a `publishAt`. Drafts are NOT rebuilt here — they already exist end
 * to end (migration 087, /v1/me/drafts). Scheduling from a draft is a
 * follow-up: the native composer can create a scheduled post from draft
 * content client-side, and the server can add a draft-to-schedule
 * conversion once the native flow needs it.
 *
 * Publishing is the worker's job, not the API's: creating a scheduled post
 * enqueues a `scheduled-post.publish` row on the background_jobs fabric in
 * the same transaction (available_at = publish_at, same shape as
 * OutboxRepository.enqueue), and the worker claims it when due. Reschedule
 * moves the job's available_at; cancel leaves the job queued and the worker
 * no-ops on a cancelled row, so a job claimed mid-cancel can never publish
 * a post the user cancelled. `send-now` moves the job to due immediately.
 *
 * Limits (configurable defaults, flagged for Andrei): schedule 1 minute to
 * 30 days ahead, at most 50 pending scheduled posts per actor.
 */
export const SCHEDULED_POST_JOB_TYPE = 'scheduled-post.publish'
export const SCHEDULED_POST_MIN_LEAD_MS = 60_000
export const SCHEDULED_POST_MAX_LEAD_MS = 30 * 24 * 60 * 60 * 1000
export const SCHEDULED_POST_PENDING_MAX = 50

export type ScheduledPostRequestContext = {
  accountId?: string | null
  requestId?: string | null
  correlationId?: string | null
}

export class ScheduledPostService {
  constructor(private readonly db: ModulaDb, _config: AppConfig) {}

  async list(actorId: string, limit: number, cursor: string | null, state?: string | null): Promise<ScheduledPostDto[]> {
    const decoded = decodeCursor(cursor)
    if (state && !['pending', 'publishing', 'sent', 'failed', 'cancelled'].includes(state)) {
      throw domainError('Invalid scheduled post state', 'VALIDATION_FAILED')
    }
    let query = this.db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('owner_actor_id', '=', actorId)
      .orderBy('updated_at', 'desc').orderBy('scheduled_post_id', 'desc').limit(limit + 1)
    if (state) query = query.where('state', '=', state as Database['greenfield_scheduled_posts']['state'])
    if (decoded) {
      query = query.where(eb => eb.or([
        eb('updated_at', '<', decoded.updatedAt),
        eb.and([eb('updated_at', '=', decoded.updatedAt), eb('scheduled_post_id', '<', decoded.id)]),
      ]))
    }
    return Promise.all((await query.execute()).map(row => this.toDto(row)))
  }

  async get(actorId: string, scheduledPostId: string): Promise<ScheduledPostDto> {
    return this.toDto(await this.ownedRow(actorId, scheduledPostId))
  }

  async create(
    actorId: string,
    input: CreateScheduledPostInput,
    context: ScheduledPostRequestContext = {},
  ): Promise<{scheduled: ScheduledPostDto; created: boolean}> {
    const normalized = normalizeScheduled(input)
    if (normalized.idempotencyKey) {
      const existing = await this.db.selectFrom('greenfield_scheduled_posts').selectAll()
        .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
        .executeTakeFirst()
      if (existing) return {scheduled: await this.assertIdempotentPayload(existing, normalized), created: false}
    }
    const id = randomUUID()
    const jobId = `job-${randomUUID()}`
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        await sql`SELECT pg_advisory_xact_lock(hashtext(${'scheduled-post:' + actorId}))`.execute(trx)
        const pending = await trx.selectFrom('greenfield_scheduled_posts').select(eb => eb.fn.countAll<number>().as('count'))
          .where('owner_actor_id', '=', actorId).where('state', '=', 'pending').executeTakeFirst()
        if (Number(pending?.count ?? 0) >= SCHEDULED_POST_PENDING_MAX) {
          throw domainError('Too many scheduled posts', 'CONFLICT')
        }
        await trx.insertInto('greenfield_scheduled_posts').values({
          scheduled_post_id: id, owner_actor_id: actorId, idempotency_key: normalized.idempotencyKey,
          text: normalized.text, kind: normalized.kind,
          article: normalized.article ? JSON.stringify(normalized.article) : null,
          feed: normalized.feed, audience: normalized.audience,
          reply_permission: normalized.replyPermission, disclosure_ai_made: normalized.disclosures.aiMade,
          disclosure_paid_partnership: normalized.disclosures.paidPartnership, publish_to_atproto: normalized.publishToAtproto,
          state: 'pending', publish_at: normalized.publishAt, published_post_id: null,
          failure_reason: null, attempts: 0, background_job_id: jobId,
          created_at: now, updated_at: now, version: 1,
        }).execute()
        await assertScheduledArticleAttachments(trx, actorId, normalized)
        await replaceScheduledContent(trx, actorId, id, normalized.content, now)
        await enqueuePublishJob(trx, jobId, id, normalized.publishAt, now)
        await new AuditRepository(trx).append('post-scheduled.created',
          {attachmentCount: normalized.content.length, publishAt: normalized.publishAt.toISOString()},
          {type: 'scheduledPost', id, actorId}, auditContext(context))
      })
    } catch (error) {
      if (normalized.idempotencyKey && (error as {code?: string})?.code === '23505') {
        const existing = await this.db.selectFrom('greenfield_scheduled_posts').selectAll()
          .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
          .executeTakeFirst()
        if (existing) return {scheduled: await this.assertIdempotentPayload(existing, normalized), created: false}
      }
      if ((error as {code?: string})?.code === '23505') {
        throw domainError('An attachment is already reserved by another draft or scheduled post', 'CONFLICT')
      }
      throw error
    }
    return {scheduled: await this.get(actorId, id), created: true}
  }

  async update(
    actorId: string,
    scheduledPostId: string,
    input: UpdateScheduledPostInput,
    context: ScheduledPostRequestContext = {},
  ): Promise<ScheduledPostDto> {
    try {
      await this.db.transaction().execute(async trx => {
        const row = await trx.selectFrom('greenfield_scheduled_posts').selectAll()
          .where('scheduled_post_id', '=', scheduledPostId).where('owner_actor_id', '=', actorId)
          .forUpdate().executeTakeFirst()
        if (!row) throw domainError('Scheduled post not found', 'NOT_FOUND')
        if (row.state !== 'pending') throw domainError('Only a pending scheduled post can be changed', 'CONFLICT')
        if (row.version !== input.expectedVersion) throw domainError('Scheduled post version conflict', 'CONFLICT')
        const currentContent = await scheduledContent(trx, scheduledPostId)
        // A-S1: kind/article are patched as a pair — sending either one
        // replaces both, so a scheduled article can become a text/long
        // scheduled post (article: null) and back.
        const touchesLongForm = input.kind !== undefined || 'article' in input
        // A text-only edit must not re-validate the publish time: a post
        // scheduled 2 minutes ahead is under the 1-minute lead 60 seconds
        // later, and the user is not moving it.
        const normalized = normalizeScheduled({
          text: input.text ?? row.text,
          feed: input.feed ?? row.feed,
          audience: input.audience ?? row.audience,
          replyPermission: input.replyPermission ?? row.reply_permission,
          disclosures: input.disclosures ?? disclosuresFromRow(row),
          content: input.content ?? currentContent,
          publishToAtproto: input.publishToAtproto ?? row.publish_to_atproto,
          kind: touchesLongForm ? input.kind : row.kind === 'long' ? 'long' : undefined,
          article: touchesLongForm
            ? (input.article ?? undefined)
            : row.article
              ? (row.article as CreateArticleInput)
              : undefined,
          publishAt: input.publishAt ?? row.publish_at.toISOString(),
        }, {validateLead: input.publishAt !== undefined})
        const now = new Date()
        await trx.updateTable('greenfield_scheduled_posts').set({
          text: normalized.text, kind: normalized.kind,
          article: normalized.article ? JSON.stringify(normalized.article) : null,
          feed: normalized.feed, audience: normalized.audience,
          reply_permission: normalized.replyPermission, disclosure_ai_made: normalized.disclosures.aiMade,
          disclosure_paid_partnership: normalized.disclosures.paidPartnership, publish_to_atproto: normalized.publishToAtproto,
          publish_at: normalized.publishAt, updated_at: now, version: row.version + 1,
        }).where('scheduled_post_id', '=', scheduledPostId).where('version', '=', input.expectedVersion).executeTakeFirstOrThrow()
        await assertScheduledArticleAttachments(trx, actorId, normalized)
        await replaceScheduledContent(trx, actorId, scheduledPostId, normalized.content, now)
        if (row.background_job_id) {
          await trx.updateTable('background_jobs').set({available_at: normalized.publishAt, updated_at: now})
            .where('id', '=', row.background_job_id).where('status', '=', 'QUEUED').execute()
        }
        await new AuditRepository(trx).append('post-scheduled.updated',
          {expectedVersion: input.expectedVersion, attachmentCount: normalized.content.length,
            publishAt: normalized.publishAt.toISOString()},
          {type: 'scheduledPost', id: scheduledPostId, actorId}, auditContext(context))
      })
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') {
        throw domainError('An attachment is already reserved by another draft or scheduled post', 'CONFLICT')
      }
      throw error
    }
    return this.get(actorId, scheduledPostId)
  }

  async cancel(
    actorId: string,
    scheduledPostId: string,
    expectedVersion: number,
    context: ScheduledPostRequestContext = {},
  ): Promise<ScheduledPostDto> {
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_scheduled_posts').selectAll()
        .where('scheduled_post_id', '=', scheduledPostId).where('owner_actor_id', '=', actorId)
        .forUpdate().executeTakeFirst()
      if (!row) throw domainError('Scheduled post not found', 'NOT_FOUND')
      // Find 179: a failed row can be discarded too. Before this it could
      // not be retried, rescheduled or removed, and sat in the Failed
      // filter forever. Publishing/sent/cancelled still refuse.
      if (row.state !== 'pending' && row.state !== 'failed') {
        throw domainError('Only a pending or failed scheduled post can be cancelled', 'CONFLICT')
      }
      if (row.version !== expectedVersion) throw domainError('Scheduled post version conflict', 'CONFLICT')
      const now = new Date()
      // The queued publish job is left in place on purpose: the worker
      // no-ops on a cancelled row, so a job claimed mid-cancel can never
      // publish a post the user cancelled.
      await trx.updateTable('greenfield_scheduled_posts')
        .set({state: 'cancelled', updated_at: now, version: row.version + 1})
        .where('scheduled_post_id', '=', scheduledPostId).execute()
      await new AuditRepository(trx).append('post-scheduled.cancelled',
        {expectedVersion, previousState: row.state},
        {type: 'scheduledPost', id: scheduledPostId, actorId}, auditContext(context))
    })
    return this.get(actorId, scheduledPostId)
  }

  /**
   * Find 179: failed is no longer a dead end. Only a failed row can be
   * retried; its attachments go through the same ownership/ready/kind
   * checks as create, so a row that would fail identically is refused by
   * name here instead of being re-queued to fail again. Attempts and the
   * failure reason reset, and a NEW publish job is enqueued and recorded
   * (the old job is finished, so moving only QUEUED rows the way update
   * and send-now do would leave the retry to the 60 s safety-net pass).
   * The pending cap is checked under the same advisory lock as create, so
   * a retry cannot race a create past 50. Publishing stays idempotent on
   * `scheduled-post:<id>`, so a retry can never publish twice.
   */
  async retry(
    actorId: string,
    scheduledPostId: string,
    input: RetryScheduledPostInput,
    context: ScheduledPostRequestContext = {},
  ): Promise<ScheduledPostDto> {
    await this.db.transaction().execute(async trx => {
      // Advisory lock before the row lock: create takes the advisory lock
      // and never a scheduled row, update/cancel/send-now take the row and
      // never the advisory lock, so this order cannot cycle.
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'scheduled-post:' + actorId}))`.execute(trx)
      const row = await trx.selectFrom('greenfield_scheduled_posts').selectAll()
        .where('scheduled_post_id', '=', scheduledPostId).where('owner_actor_id', '=', actorId)
        .forUpdate().executeTakeFirst()
      if (!row) throw domainError('Scheduled post not found', 'NOT_FOUND')
      if (row.state !== 'failed') throw domainError('Only a failed scheduled post can be retried', 'CONFLICT')
      // REVISION_CONFLICT, not the CONFLICT the older mutations use: the
      // native client only keeps the error code, and a retry has three
      // other 409s (not failed, dead attachment, pending cap) it must not
      // misreport as "this schedule changed".
      if (row.version !== input.expectedVersion) throw domainError('Scheduled post version conflict', 'REVISION_CONFLICT')
      const now = new Date()
      const publishAt = input.publishAt === undefined ? now : parsePublishAt(input.publishAt)
      const pending = await trx.selectFrom('greenfield_scheduled_posts').select(eb => eb.fn.countAll<number>().as('count'))
        .where('owner_actor_id', '=', actorId).where('state', '=', 'pending').executeTakeFirst()
      if (Number(pending?.count ?? 0) >= SCHEDULED_POST_PENDING_MAX) {
        throw domainError('Too many scheduled posts', 'CONFLICT')
      }
      const content = await scheduledContent(trx, scheduledPostId)
      await replaceScheduledContent(trx, actorId, scheduledPostId, content, now)
      // A-S1: a failed scheduled article re-validates its article media
      // the same way, so a retry whose header or body attachment is gone is
      // refused here instead of being re-queued to fail at publish.
      if (row.kind === 'article' && row.article) {
        const stored = normalizeArticleInput(row.article)
        if (stored) {
          await assertScheduledArticleAttachments(trx, actorId, {
            article: toCreateArticleInput(stored),
            articleImageAttachmentIds: stored.imageAttachmentIds,
            articleVideoAttachmentIds: stored.videoAttachmentIds,
          })
        }
      }
      const jobId = `job-${randomUUID()}`
      await trx.updateTable('greenfield_scheduled_posts').set({
        state: 'pending', publish_at: publishAt, failure_reason: null, attempts: 0,
        background_job_id: jobId, updated_at: now, version: row.version + 1,
      }).where('scheduled_post_id', '=', scheduledPostId).execute()
      await enqueuePublishJob(trx, jobId, scheduledPostId, publishAt, now)
      await new AuditRepository(trx).append('post-scheduled.retried',
        {expectedVersion: input.expectedVersion, publishAt: publishAt.toISOString(),
          previousFailureReason: row.failure_reason, previousAttempts: row.attempts},
        {type: 'scheduledPost', id: scheduledPostId, actorId}, auditContext(context))
    })
    return this.get(actorId, scheduledPostId)
  }

  async sendNow(
    actorId: string,
    scheduledPostId: string,
    context: ScheduledPostRequestContext = {},
  ): Promise<ScheduledPostDto> {
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_scheduled_posts').selectAll()
        .where('scheduled_post_id', '=', scheduledPostId).where('owner_actor_id', '=', actorId)
        .forUpdate().executeTakeFirst()
      if (!row) throw domainError('Scheduled post not found', 'NOT_FOUND')
      if (row.state !== 'pending') throw domainError('Only a pending scheduled post can be sent now', 'CONFLICT')
      const now = new Date()
      await trx.updateTable('greenfield_scheduled_posts')
        .set({publish_at: now, updated_at: now, version: row.version + 1})
        .where('scheduled_post_id', '=', scheduledPostId).execute()
      if (row.background_job_id) {
        await trx.updateTable('background_jobs').set({available_at: now, updated_at: now})
          .where('id', '=', row.background_job_id).where('status', '=', 'QUEUED').execute()
      }
      await new AuditRepository(trx).append('post-scheduled.send-now', {},
        {type: 'scheduledPost', id: scheduledPostId, actorId}, auditContext(context))
    })
    return this.get(actorId, scheduledPostId)
  }

  private async ownedRow(actorId: string, scheduledPostId: string) {
    const row = await this.db.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', scheduledPostId).where('owner_actor_id', '=', actorId)
      .executeTakeFirst()
    if (!row) throw domainError('Scheduled post not found', 'NOT_FOUND')
    return row
  }

  private async toDto(row: Database['greenfield_scheduled_posts']): Promise<ScheduledPostDto> {
    return {
      id: row.scheduled_post_id, idempotencyKey: row.idempotency_key, text: row.text, feed: row.feed,
      audience: row.audience, replyPermission: row.reply_permission, disclosures: disclosuresFromRow(row),
      content: await scheduledContent(this.db, row.scheduled_post_id),
      publishToAtproto: row.publish_to_atproto, kind: row.kind,
      ...(row.article ? {article: row.article as CreateArticleInput} : {}),
      publishAt: row.publish_at.toISOString(),
      state: row.state, publishedPostId: row.published_post_id, failureReason: row.failure_reason,
      attempts: row.attempts, version: row.version,
      createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }
  }

  private async assertIdempotentPayload(
    row: Database['greenfield_scheduled_posts'],
    normalized: NormalizedScheduled,
  ): Promise<ScheduledPostDto> {
    const scheduled = await this.toDto(row)
    // The stored publishAt may already be in the past (replay after the
    // publish time); the lead window only constrains new schedules.
    const existing = normalizeScheduled(scheduled, {validateLead: false})
    if (JSON.stringify(payloadIdentity(existing)) !== JSON.stringify(payloadIdentity(normalized))) {
      throw domainError('Scheduled post idempotency key was reused with different content', 'CONFLICT')
    }
    return scheduled
  }
}

type NormalizedScheduled = {
  idempotencyKey: string | null
  text: string
  kind: Database['greenfield_scheduled_posts']['kind']
  /** The canonical article payload (CreateArticleInput shape), or null. */
  article: CreateArticleInput | null
  articleImageAttachmentIds: string[]
  articleVideoAttachmentIds: string[]
  feed: Database['greenfield_scheduled_posts']['feed']
  audience: Database['greenfield_scheduled_posts']['audience']
  replyPermission: Database['greenfield_scheduled_posts']['reply_permission']
  disclosures: PostDisclosures
  content: CreatePostContentInput[]
  publishToAtproto: boolean
  publishAt: Date
}

function normalizeScheduled(input: CreateScheduledPostInput | ScheduledPostDto, options: {validateLead?: boolean} = {}): NormalizedScheduled {
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  const content = normalizeContent(input.content)
  // A-S1 long-form: the same payload rules as PostWriteService.create —
  // an article payload derives kind 'article', kind 'long' raises the
  // text cap, and the two never combine. The row stores the article
  // payload itself (not the derived body text); the worker derives the
  // published post's text from the blocks when the schedule fires.
  const rawArticle = (input as {article?: unknown}).article
  const articleInput = rawArticle === null || rawArticle === undefined
    ? null
    : normalizeArticleInput(rawArticle)
  const requestedKind = (input as {kind?: string}).kind
  if (requestedKind !== undefined && requestedKind !== 'long' && requestedKind !== 'article' && requestedKind !== 'text') {
    throw domainError('Invalid scheduled post kind', 'VALIDATION_FAILED')
  }
  const isLong = requestedKind === 'long'
  if (articleInput && isLong) {
    throw domainError('An article post cannot also be a long post', 'VALIDATION_FAILED')
  }
  if (articleInput && text) {
    throw domainError('Post text must be empty when creating an article', 'VALIDATION_FAILED')
  }
  if (articleInput && content.length > 0) {
    throw domainError('An article carries its media in blocks, not as post media', 'VALIDATION_FAILED')
  }
  if (!articleInput && !text && content.length === 0) throw domainError('A scheduled post must contain text or an attachment', 'VALIDATION_FAILED')
  const maxText = isLong ? LONG_POST_TEXT_MAX : POST_TEXT_MAX
  if (text.length > maxText) throw domainError('Scheduled post text is too long', 'VALIDATION_FAILED')
  const feed = input.feed ?? 'following'
  const audience = input.audience ?? 'public'
  const replyPermission = input.replyPermission ?? 'everyone'
  if (!['following', 'forYou', 'modules'].includes(feed)) throw domainError('Invalid scheduled post feed', 'VALIDATION_FAILED')
  if (!['public', 'followers', 'private'].includes(audience)) throw domainError('Invalid scheduled post audience', 'VALIDATION_FAILED')
  if (!['everyone', 'followers', 'mentioned', 'none'].includes(replyPermission)) throw domainError('Invalid scheduled post reply permission', 'VALIDATION_FAILED')
  const publishToAtproto = input.publishToAtproto ?? false
  if (publishToAtproto && (articleInput || isLong)) {
    throw domainError('AT Protocol publishing is not supported for long-form posts', 'VALIDATION_FAILED')
  }
  if (publishToAtproto && content.length > 0) throw domainError('AT Protocol media publishing is not supported', 'VALIDATION_FAILED')
  const publishAt = parsePublishAt(input.publishAt, options.validateLead ?? true)
  const idempotencyKey = 'idempotencyKey' in input && typeof input.idempotencyKey === 'string'
    ? input.idempotencyKey.trim() : null
  if (idempotencyKey && idempotencyKey.length > 200) throw domainError('Scheduled post idempotency key is too long', 'VALIDATION_FAILED')
  return {
    idempotencyKey: idempotencyKey || null,
    // A scheduled article stores empty text: the article body is the
    // content, and the published post derives its text from the body.
    text: articleInput ? '' : text,
    kind: articleInput ? 'article' : isLong ? 'long' : 'text',
    article: articleInput ? toCreateArticleInput(articleInput) : null,
    articleImageAttachmentIds: articleInput?.imageAttachmentIds ?? [],
    articleVideoAttachmentIds: articleInput?.videoAttachmentIds ?? [],
    feed, audience, replyPermission, disclosures: normalizeDisclosures(input.disclosures), content, publishToAtproto, publishAt,
  }
}

/**
 * A-S1: a scheduled article's media are validated at save time with the
 * same rules publication applies (owned, ready, correct kind, unattached), so
 * a scheduled post can never hold media the publish would refuse.
 */
async function assertScheduledArticleAttachments(
  trx: Transaction<Database>,
  actorId: string,
  normalized: {article: CreateArticleInput | null; articleImageAttachmentIds: string[]; articleVideoAttachmentIds: string[]},
): Promise<void> {
  if (!normalized.article) return
  const actor = await trx.selectFrom('actors').select('account_id').where('id', '=', actorId).executeTakeFirst()
  if (!actor?.account_id) throw domainError('Scheduled post owner account is unavailable', 'FORBIDDEN')
  await assertArticleAttachments(trx, normalized.articleImageAttachmentIds, actor.account_id, 'image')
  await assertArticleAttachments(trx, normalized.articleVideoAttachmentIds, actor.account_id, 'video')
}

function parsePublishAt(raw: unknown, validateLead = true): Date {
  if (typeof raw !== 'string' || !raw) throw domainError('publishAt is required', 'VALIDATION_FAILED')
  const at = new Date(raw)
  if (Number.isNaN(at.getTime())) throw domainError('publishAt must be an ISO 8601 date', 'VALIDATION_FAILED')
  if (!validateLead) return at
  const lead = at.getTime() - Date.now()
  if (lead < SCHEDULED_POST_MIN_LEAD_MS) throw domainError('Scheduled posts must be at least 1 minute in the future', 'VALIDATION_FAILED')
  if (lead > SCHEDULED_POST_MAX_LEAD_MS) throw domainError('Scheduled posts can be at most 30 days in the future', 'VALIDATION_FAILED')
  return at
}

function normalizeContent(input: CreatePostContentInput[] | undefined): CreatePostContentInput[] {
  if (!input) return []
  if (!Array.isArray(input) || input.length > 10) throw domainError('A scheduled post supports at most 10 attachments', 'VALIDATION_FAILED')
  const seen = new Set<string>()
  return input.map(item => {
    if (!item || !['image', 'video', 'audio', 'pdf', 'document'].includes(item.type) || typeof item.attachmentId !== 'string') {
      throw domainError('Invalid scheduled post attachment', 'VALIDATION_FAILED')
    }
    if (seen.has(item.attachmentId)) throw domainError('Scheduled post attachments must be unique', 'VALIDATION_FAILED')
    seen.add(item.attachmentId)
    const caption = typeof item.caption === 'string' ? item.caption.trim() : undefined
    if (caption && caption.length > 1000) throw domainError('Scheduled post attachment caption is too long', 'VALIDATION_FAILED')
    return {type: item.type, attachmentId: item.attachmentId, ...(caption ? {caption} : {})}
  })
}

/**
 * Reserve attachments for the scheduled post (mirrors the draft reservation
 * in domains/drafts/service.ts). An attachment reserved by a draft or by a
 * pending scheduled post cannot be published directly either — see the
 * reservation check in domains/posts/writes.ts create().
 */
async function replaceScheduledContent(
  trx: Transaction<Database>,
  actorId: string,
  scheduledPostId: string,
  content: CreatePostContentInput[],
  now: Date,
): Promise<void> {
  const actor = await trx.selectFrom('actors').select('account_id').where('id', '=', actorId).executeTakeFirst()
  if (!actor?.account_id) throw domainError('Scheduled post owner account is unavailable', 'FORBIDDEN')
  const attachments = content.length === 0 ? [] : await trx.selectFrom('attachments').selectAll()
    .where('attachment_id', 'in', content.map(item => item.attachmentId)).forUpdate().execute()
  if (attachments.length !== content.length) throw domainError('One or more scheduled post attachments are unavailable', 'VALIDATION_FAILED')
  const byId = new Map(attachments.map(item => [item.attachment_id, item]))
  for (const item of content) {
    const attachment = byId.get(item.attachmentId)
    if (!attachment || attachment.owner_account_id !== actor.account_id) {
      throw domainError('Cross-account attachment binding denied', 'FORBIDDEN')
    }
    if (attachment.status !== 'ready' || attachment.attached_at) throw domainError('Scheduled post attachment is not ready', 'CONFLICT')
    if (attachment.kind !== item.type) throw domainError('Scheduled post attachment type mismatch', 'VALIDATION_FAILED')
  }
  await trx.deleteFrom('greenfield_scheduled_post_content').where('scheduled_post_id', '=', scheduledPostId).execute()
  for (const [position, item] of content.entries()) {
    await trx.insertInto('greenfield_scheduled_post_content').values({
      scheduled_post_id: scheduledPostId, attachment_id: item.attachmentId, content_type: item.type,
      caption: item.caption?.trim() || null, position, created_at: now,
    }).execute()
  }
}

async function scheduledContent(db: ModulaDb | Transaction<Database>, scheduledPostId: string): Promise<CreatePostContentInput[]> {
  return (await db.selectFrom('greenfield_scheduled_post_content').selectAll()
    .where('scheduled_post_id', '=', scheduledPostId).orderBy('position', 'asc').execute()).map(row => ({
      type: row.content_type, attachmentId: row.attachment_id, ...(row.caption ? {caption: row.caption} : {}),
    }))
}

/** Same row shape as OutboxRepository.enqueue; the worker claims on available_at. */
async function enqueuePublishJob(
  trx: Transaction<Database>,
  jobId: string,
  scheduledPostId: string,
  publishAt: Date,
  now: Date,
): Promise<void> {
  await trx.insertInto('background_jobs').values({
    id: jobId,
    job_type: SCHEDULED_POST_JOB_TYPE,
    payload: {scheduledPostId},
    status: 'QUEUED',
    action: SCHEDULED_POST_JOB_TYPE,
    trace_id: jobId,
    priority: 100,
    available_at: publishAt,
    lease_owner: null,
    lease_expires_at: null,
    attempt_count: 0,
    maximum_attempts: 5,
    last_error: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  }).execute()
}

function payloadIdentity(value: NormalizedScheduled) {
  return {text: value.text, kind: value.kind, article: value.article, feed: value.feed, audience: value.audience,
    replyPermission: value.replyPermission, disclosures: value.disclosures, content: value.content, publishToAtproto: value.publishToAtproto,
    publishAt: value.publishAt.toISOString()}
}

function decodeCursor(cursor: string | null): {updatedAt: Date; id: string} | null {
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  const updatedAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || Number.isNaN(updatedAt.valueOf()) || !id) throw domainError('Invalid scheduled post cursor', 'VALIDATION_FAILED')
  return {updatedAt, id}
}

function auditContext(context: ScheduledPostRequestContext) {
  return {accountId: context.accountId ?? null, requestId: context.requestId ?? null,
    correlationId: context.correlationId ?? context.requestId ?? null}
}

function domainError(message: string, code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'REVISION_CONFLICT') {
  return Object.assign(new Error(message), {code})
}
