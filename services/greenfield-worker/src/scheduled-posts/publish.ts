import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

/**
 * Scheduled-post publishing (P13, migration 149).
 *
 * The worker cannot import API code (see services/greenfield-worker
 * trending/compute.ts header), so publishing a scheduled post repeats the
 * essential writes of the API's PostWriteService.create — for the scheduled
 * scope only (text + attachment content, no legacy base64 media, no
 * community posts; the same scope as drafts). The two implementations must
 * stay in step: a scheduled post must publish exactly what a direct post
 * with the same payload would have produced.
 *
 * A-S1 (migration 196): the scheduled scope now includes long posts and
 * articles. The API validated and normalized the article payload when
 * the schedule was created; publishing re-derives the plain-text body,
 * word count and reading time from the stored blocks (the local mirror
 * below of the API's article-content.ts, 200 words per minute) and
 * inserts the greenfield_post_articles row in the same transaction.
 *
 * Two triggers share this pass:
 *   - the `scheduled-post.publish` background job (available_at = publish_at,
 *     enqueued by the API in the same transaction as the scheduled row), and
 *   - a 60 s periodic pass in main.ts, the safety net for a lost or
 *     dead-lettered job.
 * Both claim with FOR UPDATE SKIP LOCKED (the DM claimDue shape), so
 * concurrent workers never publish the same row twice; the published post
 * carries idempotency_key `scheduled-post:<id>`, so a retried job or a
 * re-claimed stale `publishing` row is a no-op replay instead of a duplicate.
 *
 * Permanent failures (attachment gone, author gone) mark the row `failed`
 * with a reason and never throw. Transient failures are isolated per row:
 * the rest of the batch still publishes, the first transient error is
 * rethrown afterwards so the job fabric retries it, and a row whose
 * attempts reach SCHEDULED_POST_MAX_ATTEMPTS is marked `failed`
 * ('attempts-exhausted') instead of being re-claimed on every pass.
 */
export const SCHEDULED_POST_PUBLISH_JOB_TYPE = 'scheduled-post.publish'
export const SCHEDULED_POST_PUBLISH_BATCH = 20
/** Same default as the background-jobs fabric (`maximum_attempts: 5`). */
export const SCHEDULED_POST_MAX_ATTEMPTS = 5
const ATTEMPTS_EXHAUSTED_REASON = 'attempts-exhausted'
const STALE_PUBLISHING_MS = 5 * 60 * 1000

export type ScheduledPostPublishResult = {
  published: number
  failed: number
  skipped: number
  publishedPostIds: string[]
}

type ScheduledRow = {
  scheduled_post_id: string
  owner_actor_id: string
  text: string
  kind: 'text' | 'long' | 'article'
  article: unknown
  feed: 'following' | 'forYou' | 'modules'
  audience: 'public' | 'followers' | 'private'
  reply_permission: 'everyone' | 'followers' | 'mentioned' | 'none'
  publish_to_atproto: boolean
  state: string
  publish_at: Date
  published_post_id: string | null
  attempts: number
}

export async function publishDueScheduledPosts(
  db: ModulaWorkerDb,
  options: {onlyId?: string; limit?: number; now?: Date} = {},
): Promise<ScheduledPostPublishResult> {
  const now = options.now ?? new Date()
  const rows = await claimDue(db, options.limit ?? SCHEDULED_POST_PUBLISH_BATCH, options.onlyId, now)
  let published = 0
  let failed = 0
  let skipped = 0
  const publishedPostIds: string[] = []
  let firstTransientError: unknown = null
  for (const row of rows) {
    const scheduledRow = row as ScheduledRow
    let outcome: {postId: string | null; failed: boolean}
    try {
      outcome = await publishOne(db, scheduledRow, now)
    } catch (error) {
      // Per-row isolation: one row's transient failure must not abort the
      // rest of the batch. The row stays in `publishing` and is re-claimed
      // after the stale window — unless this claim exhausted its attempts,
      // in which case it is failed for good instead of being re-claimed
      // first on every pass and starving every later row behind it.
      if (scheduledRow.attempts >= SCHEDULED_POST_MAX_ATTEMPTS) {
        await markFailed(db, scheduledRow.scheduled_post_id, ATTEMPTS_EXHAUSTED_REASON, now)
        failed += 1
      } else if (firstTransientError === null) {
        firstTransientError = error
      }
      continue
    }
    if (outcome.postId) {
      published += 1
      publishedPostIds.push(outcome.postId)
    } else if (outcome.failed) {
      failed += 1
    } else {
      skipped += 1
    }
  }
  // The batch finished every other row; now surface the first transient
  // failure so the job fabric still retries it (the periodic pass simply
  // logs it), exactly as a single-row pass did before per-row isolation.
  if (firstTransientError !== null) throw firstTransientError
  return {published, failed, skipped, publishedPostIds}
}

/** Claim due rows (SKIP LOCKED, safe with several workers). Rows stuck in `publishing` for 5 minutes are re-claimed. */
async function claimDue(db: ModulaWorkerDb, limit: number, onlyId: string | undefined, now: Date) {
  const stale = new Date(now.getTime() - STALE_PUBLISHING_MS)
  // Rows that exhausted their attempts but were never marked failed (the
  // worker died mid-publish on the last attempt, so the catch in
  // publishDueScheduledPosts never ran) are failed here instead of being
  // re-claimed forever.
  await sql`
    UPDATE greenfield_scheduled_posts
    SET state = 'failed', failure_reason = ${ATTEMPTS_EXHAUSTED_REASON}, updated_at = NOW()
    WHERE state = 'publishing' AND updated_at < ${stale} AND attempts >= ${SCHEDULED_POST_MAX_ATTEMPTS}
      ${onlyId ? sql`AND scheduled_post_id = ${onlyId}` : sql``}`.execute(db)
  const result = await sql<any>`
    UPDATE greenfield_scheduled_posts SET state = 'publishing', attempts = attempts + 1, updated_at = NOW()
    WHERE scheduled_post_id IN (
      SELECT scheduled_post_id FROM greenfield_scheduled_posts
      WHERE ((state = 'pending' AND publish_at <= NOW()) OR (state = 'publishing' AND updated_at < ${stale} AND attempts < ${SCHEDULED_POST_MAX_ATTEMPTS}))
        ${onlyId ? sql`AND scheduled_post_id = ${onlyId}` : sql``}
      ORDER BY publish_at FOR UPDATE SKIP LOCKED LIMIT ${limit}
    )
    RETURNING *`.execute(db)
  return result.rows
}

/**
 * Publish one claimed row. `postId` is set when a post was published (or an
 * earlier attempt already had); `failed` when the row was permanently
 * failed (attachment/author gone); otherwise the row was skipped
 * (cancelled, already sent, already failed).
 */
async function publishOne(db: ModulaWorkerDb, claimed: ScheduledRow, now: Date): Promise<{postId: string | null; failed: boolean}> {
  return db.transaction().execute(async trx => {
    const row = await trx.selectFrom('greenfield_scheduled_posts').selectAll()
      .where('scheduled_post_id', '=', claimed.scheduled_post_id).forUpdate().executeTakeFirst()
    if (!row) return {postId: null, failed: false}
    if (row.state === 'sent') return {postId: row.published_post_id, failed: false}
    if (row.state === 'cancelled') return {postId: null, failed: false}
    if (row.state === 'failed') return {postId: null, failed: false}
    // Idempotent replay: a previous attempt already published this post
    // (crash between the post insert and the row update, or a retried job).
    const idempotencyKey = `scheduled-post:${row.scheduled_post_id}`
    const replayed = await trx.selectFrom('posts').select('id')
      .where('idempotency_key', '=', idempotencyKey).where('deleted_at', 'is', null).executeTakeFirst()
    if (replayed) {
      await markSent(trx, row.scheduled_post_id, replayed.id, now)
      return {postId: replayed.id, failed: false}
    }
    // Find 179: permission is re-checked at publish, not only at create.
    // Create requires post:create, but a post scheduled before a
    // suspension used to publish anyway, because this only asked whether
    // the actor still had an account. Community posts are out of scope
    // here, so account status is the whole re-check: only an active
    // account publishes (sign-in refuses everything else too), which
    // covers suspended, deactivated, deleted and pending verification,
    // plus a deleted actor or a missing account row. The idempotent
    // replay above runs first on purpose — a post that already published
    // is recorded sent, never rewritten as failed. The worker already
    // holds SELECT on greenfield_accounts (migration 063).
    const actor = await trx.selectFrom('actors')
      .leftJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'actors.account_id')
      .select(['actors.account_id', 'actors.deleted_at', 'greenfield_accounts.status as account_status'])
      .where('actors.id', '=', row.owner_actor_id).executeTakeFirst()
    if (!actor?.account_id || actor.deleted_at || actor.account_status !== 'active') {
      await markFailed(trx, row.scheduled_post_id, 'author-unavailable', now)
      return {postId: null, failed: true}
    }
    const content = await trx.selectFrom('greenfield_scheduled_post_content').selectAll()
      .where('scheduled_post_id', '=', row.scheduled_post_id).orderBy('position', 'asc').execute()
    const attachments = content.length === 0 ? [] : await trx.selectFrom('attachments').selectAll()
      .where('attachment_id', 'in', content.map(item => item.attachment_id)).forUpdate().execute()
    if (attachments.length !== content.length) {
      await markFailed(trx, row.scheduled_post_id, 'attachment-unavailable', now)
      return {postId: null, failed: true}
    }
    const byId = new Map(attachments.map(item => [item.attachment_id, item]))
    for (const item of content) {
      const attachment = byId.get(item.attachment_id)
      if (!attachment || attachment.owner_account_id !== actor.account_id
        || attachment.status !== 'ready' || attachment.attached_at
        || attachment.kind !== item.content_type) {
        await markFailed(trx, row.scheduled_post_id, 'attachment-unavailable', now)
        return {postId: null, failed: true}
      }
    }
    // A-S1: a scheduled article carries its payload on the row (the API
    // validated and normalized it at schedule time). It publishes as a
    // real article post: posts.text is the derived plain-text body and
    // the article row is inserted in this same transaction, mirroring
    // the API's persistArticle. Article images get the same checks as
    // content attachments, plus the article-only image kind rule.
    const storedArticle = row.kind === 'article' ? parseStoredArticle(row.article) : null
    if (row.kind === 'article' && (!storedArticle || content.length > 0)) {
      await markFailed(trx, row.scheduled_post_id, 'article-invalid', now)
      return {postId: null, failed: true}
    }
    let articleAttachments: typeof attachments = []
    if (storedArticle) {
      const ids = storedArticle.imageAttachmentIds
      articleAttachments = ids.length === 0 ? [] : await trx.selectFrom('attachments').selectAll()
        .where('attachment_id', 'in', ids).forUpdate().execute()
      if (articleAttachments.length !== ids.length) {
        await markFailed(trx, row.scheduled_post_id, 'attachment-unavailable', now)
        return {postId: null, failed: true}
      }
      for (const attachment of articleAttachments) {
        if (attachment.owner_account_id !== actor.account_id
          || attachment.status !== 'ready' || attachment.attached_at
          || attachment.kind !== 'image') {
          await markFailed(trx, row.scheduled_post_id, 'attachment-unavailable', now)
          return {postId: null, failed: true}
        }
      }
    }
    const postId = randomUUID()
    const kind = storedArticle ? 'article' : content.length > 0 ? 'media' : row.kind === 'long' ? 'long' : 'text'
    const postText = storedArticle ? storedArticle.bodyText : row.text
    await trx.insertInto('posts').values({
      id: postId,
      author_actor_id: row.owner_actor_id,
      kind,
      text: postText,
      feed: row.feed,
      audience: row.audience,
      reply_permission: row.reply_permission,
      disclosure_ai_made: row.disclosure_ai_made,
      disclosure_paid_partnership: row.disclosure_paid_partnership,
      idempotency_key: idempotencyKey,
      link_domain: null,
      link_title: null,
      link_description: null,
      link_image: null,
      module_name: null,
      module_action_label: null,
      module_status: null,
      glow_colour: kind === 'media' ? '#369CAA' : null,
      like_count: 0,
      reaction_count: 0,
      quote_count: 0,
      reply_count: 0,
      repost_count: 0,
      community_id: null,
      community_moderation_state: null,
      community_featured_at: null,
      edited_at: null,
      edit_count: 0,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      version: 1,
    }).execute()
    for (const [index, item] of content.entries()) {
      await trx.insertInto('post_content').values({
        content_id: randomUUID(), post_id: postId, content_type: item.content_type,
        attachment_id: item.attachment_id, sort_order: index,
        caption: item.caption ?? null, created_at: now,
      }).execute()
      await trx.updateTable('attachments').set({attached_at: now, updated_at: now})
        .where('attachment_id', '=', item.attachment_id)
        .where('owner_account_id', '=', actor.account_id)
        .where('status', '=', 'ready')
        .execute()
    }
    if (storedArticle) {
      await trx.insertInto('greenfield_post_articles').values({
        post_id: postId,
        title: storedArticle.title,
        subtitle: storedArticle.subtitle,
        header_image_attachment_id: storedArticle.headerImageAttachmentId,
        body: JSON.stringify(storedArticle.body),
        body_text: storedArticle.bodyText,
        reading_time_minutes: storedArticle.readingTimeMinutes,
        word_count: storedArticle.wordCount,
        version: 1,
        created_at: now,
        updated_at: now,
      }).execute()
      for (const attachment of articleAttachments) {
        await trx.updateTable('attachments').set({attached_at: now, updated_at: now})
          .where('attachment_id', '=', attachment.attachment_id)
          .where('owner_account_id', '=', actor.account_id)
          .where('status', '=', 'ready')
          .execute()
      }
    }
    await enqueueOutbox(trx, {
      eventType: 'search.index.post', aggregateType: 'post', aggregateId: postId,
      payload: {postId},
    }, now)
    // AT Protocol publishing is public-posts only (same rule as the API
    // create path) and never carries media.
    if (row.publish_to_atproto && row.audience === 'public' && content.length === 0) {
      await enqueueOutbox(trx, {
        eventType: 'atproto.publish.create', aggregateType: 'post', aggregateId: postId,
        payload: {
          actorId: row.owner_actor_id,
          localRecordType: 'post',
          localRecordId: postId,
          collection: 'app.bsky.feed.post',
          record: {text: row.text, createdAt: now.toISOString()},
        },
      }, now)
    }
    const auditId = `audit-${randomUUID()}`
    await trx.insertInto('audit_events').values({
      id: auditId,
      audit_id: auditId,
      event_type: 'post.scheduled-published',
      account_id: actor.account_id,
      actor_id: row.owner_actor_id,
      action: 'post.scheduled-published',
      resource_type: 'post',
      resource_id: postId,
      result: 'succeeded',
      request_id: null,
      correlation_id: null,
      ip_classification: 'unknown',
      user_agent_classification: 'unknown',
      metadata_schema_version: 1,
      metadata: {scheduledPostId: row.scheduled_post_id},
      created_at: now,
    }).execute()
    await appendPostCreatedEvent(trx, {
      postId,
      actorId: row.owner_actor_id,
      accountId: actor.account_id,
      audience: row.audience,
      feed: row.feed,
      kind,
      mediaCount: content.length,
      idempotencyKey: `post.create:${row.owner_actor_id}:${idempotencyKey}`,
      now,
    })
    await markSent(trx, row.scheduled_post_id, postId, now)
    return {postId, failed: false}
  })
}

type StoredArticle = {
  title: string
  subtitle: string | null
  headerImageAttachmentId: string | null
  body: unknown[]
  bodyText: string
  wordCount: number
  readingTimeMinutes: number
  imageAttachmentIds: string[]
}

/**
 * A-S1: read back the article payload the API stored on the scheduled
 * row. The payload was validated and normalized at schedule time
 * (normalizeArticleInput in the API's article-content.ts), so this only
 * checks the shape is still the shape that was written and re-derives
 * the publish-time facts from the blocks. Null means the stored payload
 * is not publishable as an article.
 */
function parseStoredArticle(value: unknown): StoredArticle | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.title !== 'string' || !Array.isArray(record.body) || record.body.length === 0) return null
  const body = record.body as Record<string, unknown>[]
  const bodyText = articleBlocksToPlainText(body)
  if (!bodyText) return null
  const headerImageAttachmentId = typeof record.headerImageAttachmentId === 'string'
    ? record.headerImageAttachmentId
    : null
  const imageAttachmentIds = [...new Set([
    ...(headerImageAttachmentId ? [headerImageAttachmentId] : []),
    ...body.flatMap(block => (block.type === 'image' && typeof block.attachmentId === 'string'
      ? [block.attachmentId as string]
      : [])),
  ])]
  const wordCount = bodyText.split(/\s+/).filter(word => word.length > 0).length
  return {
    title: record.title,
    subtitle: typeof record.subtitle === 'string' ? record.subtitle : null,
    headerImageAttachmentId,
    body: record.body,
    bodyText,
    wordCount,
    // ARTICLE_READING_WORDS_PER_MINUTE in the API's article-content.ts.
    readingTimeMinutes: Math.max(1, Math.ceil(wordCount / 200)),
    imageAttachmentIds,
  }
}

/** Mirror of the API's articleBlocksToPlainText (article-content.ts). */
function articleBlocksToPlainText(body: Record<string, unknown>[]): string {
  const spanText = (spans: unknown): string => (Array.isArray(spans)
    ? spans.map(span => (span && typeof span === 'object' && typeof (span as {text?: unknown}).text === 'string'
      ? (span as {text: string}).text
      : '')).join('')
    : '')
  const parts: string[] = []
  for (const block of body) {
    switch (block.type) {
      case 'heading':
      case 'paragraph':
      case 'quote':
        parts.push(spanText(block.spans))
        break
      case 'list':
        if (Array.isArray(block.items)) {
          for (const item of block.items) parts.push(spanText(item))
        }
        break
      case 'image':
        if (typeof block.caption === 'string') parts.push(block.caption)
        break
      case 'code':
        if (typeof block.text === 'string') parts.push(block.text)
        break
      default:
        break
    }
  }
  return parts.map(part => part.trim()).filter(part => part.length > 0).join('\n\n').trim()
}

async function markSent(trx: any, scheduledPostId: string, postId: string, now: Date): Promise<void> {
  await trx.updateTable('greenfield_scheduled_posts')
    .set({state: 'sent', published_post_id: postId, failure_reason: null, updated_at: now})
    .where('scheduled_post_id', '=', scheduledPostId).execute()
}

async function markFailed(trx: any, scheduledPostId: string, reason: string, now: Date): Promise<void> {
  await trx.updateTable('greenfield_scheduled_posts')
    .set({state: 'failed', failure_reason: reason, updated_at: now})
    .where('scheduled_post_id', '=', scheduledPostId).execute()
}

/** Same row shape as the API's OutboxRepository.enqueue (outbox_events + background_jobs). */
async function enqueueOutbox(
  trx: any,
  input: {eventType: string; aggregateType: string; aggregateId: string; payload: Record<string, unknown>},
  now: Date,
): Promise<void> {
  const outboxId = `outbox-${randomUUID()}`
  const jobId = `job-${randomUUID()}`
  await trx.insertInto('outbox_events').values({
    id: outboxId,
    event_type: input.eventType,
    aggregate_type: input.aggregateType,
    aggregate_id: input.aggregateId,
    payload: input.payload,
    created_at: now,
    published_at: null,
    attempt_count: 0,
    last_error: null,
  }).execute()
  await trx.insertInto('background_jobs').values({
    id: jobId,
    job_type: input.eventType,
    payload: {...input.payload, outboxEventId: outboxId, aggregateType: input.aggregateType, aggregateId: input.aggregateId},
    status: 'QUEUED',
    action: input.eventType,
    trace_id: outboxId,
    priority: 100,
    available_at: now,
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

/**
 * The `post.created` domain event, mirroring the API's
 * GreenfieldDomainEventRepository.append for this one event type (the
 * worker cannot import it). Deliveries are created for the same
 * subscriptions the API would have routed to — canRouteEvent is repeated
 * here, not redefined (services/greenfield-api/src/events/domain-events.ts).
 */
async function appendPostCreatedEvent(
  trx: any,
  input: {postId: string; actorId: string; accountId: string; audience: string; feed: string; kind: string; mediaCount: number; idempotencyKey: string; now: Date},
): Promise<void> {
  const eventId = `event-${randomUUID()}`
  const visibility = input.audience === 'public' ? 'public' : 'actor'
  const payload = {
    postId: input.postId, actorId: input.actorId, audience: input.audience,
    feed: input.feed, kind: input.kind, mediaCount: input.mediaCount,
  }
  const inserted = await trx.insertInto('greenfield_domain_events').values({
    event_id: eventId,
    event_type: 'post.created',
    event_version: '1.0.0',
    aggregate_type: 'post',
    aggregate_id: input.postId,
    aggregate_version: 1,
    account_id: input.accountId,
    actor_id: input.actorId,
    producer_kind: 'service',
    producer_id: 'service.greenfield-worker',
    product_id: null,
    installation_id: null,
    release_id: null,
    trace_id: eventId,
    request_id: eventId,
    correlation_id: eventId,
    causation_id: null,
    idempotency_key: input.idempotencyKey,
    visibility,
    classification: 'internal',
    payload,
    metadata: {source: 'greenfield.scheduled-posts'},
    occurred_at: input.now,
    recorded_at: input.now,
  }).returningAll().executeTakeFirstOrThrow()
  const subscriptions = await trx.selectFrom('greenfield_event_subscriptions').selectAll()
    .where('event_type', '=', 'post.created').where('enabled', '=', true).execute()
  const permitted = subscriptions.filter((subscription: any) => {
    if (!subscription.permitted_visibility.includes(visibility)) return false
    if (!subscription.permitted_classifications.includes('internal')) return false
    const filters = subscription.filters && typeof subscription.filters === 'object' ? subscription.filters : {}
    if (typeof filters.accountId === 'string' && filters.accountId !== input.accountId) return false
    if (typeof filters.aggregateType === 'string' && filters.aggregateType !== 'post') return false
    if (typeof filters.aggregateId === 'string' && filters.aggregateId !== input.postId) return false
    return true
  })
  if (permitted.length === 0) return
  await trx.insertInto('greenfield_event_deliveries').values(permitted.map((subscription: any) => ({
    delivery_id: `delivery-${randomUUID()}`,
    event_id: inserted.event_id,
    subscriber_id: subscription.subscriber_id,
    target_type: subscription.target_type,
    target_key: subscription.target_key,
    status: 'pending',
    payload: {
      eventId: inserted.event_id,
      eventType: 'post.created',
      aggregateType: 'post',
      aggregateId: input.postId,
      requestId: eventId,
      correlationId: eventId,
      traceId: eventId,
      producerKind: 'service',
      producerId: 'service.greenfield-worker',
      productId: null,
      installationId: null,
      releaseId: null,
      visibility,
      classification: 'internal',
    },
    available_at: input.now,
    lease_owner: null,
    lease_expires_at: null,
    attempt_count: 0,
    maximum_attempts: 5,
    failure_code: null,
    failure_message: null,
    delivered_at: null,
    created_at: input.now,
    updated_at: input.now,
  }))).execute()
}
