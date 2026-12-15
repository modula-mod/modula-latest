import {randomUUID} from 'node:crypto'
import type {PostPollDto, PostPollOptionCreateInput} from '@modula/api-contracts'
import {sql, type Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {assertAttachmentBindable} from '../drafts/attachment-binding.js'
import {PostRepository} from './repository.js'
import type {PostWriteContext} from './writes.js'

type DbTransaction = Transaction<Database>
type PostPollRow = Database['greenfield_post_polls']

/**
 * Post-level polls (P6, cheap win; migration 137). X model: one poll per
 * post, 2-4 options of at most 25 characters, open between 5 minutes
 * and 7 days. The machinery is the community-poll machinery (migration
 * 086) extended to posts: one vote per actor, changeable when
 * allowVoteChanges, advisory-locked voting, results visibility
 * always / afterVote / afterClose, audit + outbox events
 * (post.poll-created / post.poll-voted / post.poll-updated).
 *
 * The post text is the poll question: `question` is optional and at
 * most 200 characters when supplied. Only the post author can create
 * or cancel the poll; anyone who can read the post can read the poll
 * and vote on it (post visibility / blocks / mutes enforced through
 * PostRepository.getById).
 *
 * Choice images (find 405, provisional migration 188): a choice may
 * carry one ready image attachment with required alt text. The image
 * gets the post-content treatment whole — owned by the author account,
 * ready, unattached, not reserved by a draft or a pending scheduled
 * post, bound (attached_at) inside the poll transaction — and the
 * attachment read route grants it exactly where the post is visible.
 */
export type PostPollCreateInput = {
  question?: string | null
  options: PostPollOptionCreateInput[]
  closesAt: string
  allowVoteChanges?: boolean
  resultsVisibility?: 'always' | 'afterVote' | 'afterClose'
}

export type PostPollPatchInput = {status: 'cancelled'; expectedVersion: number}

export type PostPollRequestContext = PostWriteContext & {accountId?: string | null}

const MIN_DURATION_MS = 5 * 60 * 1000
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000

export class PostPollService {
  private readonly posts: PostRepository
  private readonly publicApiUrl: string

  constructor(
    private readonly db: ModulaDb,
    config: AppConfig,
  ) {
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.publicApiUrl = config.publicApiUrl
  }

  async createPoll(
    actorId: string,
    postId: string,
    input: PostPollCreateInput,
    context: PostPollRequestContext = {},
  ): Promise<PostPollDto> {
    const post = await this.loadOwnedPost(postId, actorId)
    const existing = await this.db.selectFrom('greenfield_post_polls').select('poll_id')
      .where('post_id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'This post already has a poll')
    const question = normalizePollQuestion(input.question)
    const options = normalizePostPollChoiceOptions(input.options)
    const closesAt = parsePollClosesAt(input.closesAt)
    const resultsVisibility = input.resultsVisibility ?? 'afterVote'
    assertEnum(resultsVisibility, ['always', 'afterVote', 'afterClose'], 'resultsVisibility')
    const pollId = randomUUID()
    const now = new Date()
    // Images must belong to the AUTHOR account, whatever account the
    // request context carries for audit.
    const authorAccountId = await this.accountIdForActor(actorId)
    const accountId = context.accountId ?? authorAccountId
    // Sorted so concurrent creates lock shared attachment rows in one
    // order and cannot deadlock each other.
    const imageAttachmentIds = options
      .flatMap(option => (option.imageAttachmentId ? [option.imageAttachmentId] : []))
      .sort()
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `post-poll-create:${postId}`)
      const raced = await trx.selectFrom('greenfield_post_polls').select('poll_id')
        .where('post_id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
      if (raced) throw domainError('CONFLICT', 'This post already has a poll')
      // The shared binding rules lock each attachment row FOR UPDATE:
      // owned by the author account, ready, image kind, unattached, and
      // not reserved by a live draft or a pending scheduled post. The
      // lock is held to commit, so no concurrent bind can steal one.
      for (const attachmentId of imageAttachmentIds) {
        await assertAttachmentBindable(trx, authorAccountId, attachmentId, {
          expectedKind: 'image',
          kindMismatchMessage: 'Poll choice image must be an image attachment',
          unavailableMessage: 'One or more poll choice images are unavailable',
          notReadyMessage: 'Poll choice image is not ready for publication',
        })
      }
      await trx.insertInto('greenfield_post_polls').values({
        poll_id: pollId, post_id: postId, creator_actor_id: actorId, question,
        closes_at: closesAt, allow_vote_changes: input.allowVoteChanges ?? true,
        results_visibility: resultsVisibility, status: 'open', created_at: now, updated_at: now,
        deleted_at: null, version: 1,
      }).execute()
      await trx.insertInto('greenfield_post_poll_options').values(options.map((option, position) => ({
        poll_id: pollId, option_id: randomUUID(), position, text: option.text,
        image_attachment_id: option.imageAttachmentId, image_alt_text: option.imageAltText,
      }))).execute()
      for (const attachmentId of imageAttachmentIds) {
        const bound = await trx.updateTable('attachments').set({attached_at: now, updated_at: now})
          .where('attachment_id', '=', attachmentId)
          .where('owner_account_id', '=', authorAccountId)
          .where('status', '=', 'ready')
          .where('attached_at', 'is', null)
          .executeTakeFirst()
        if (Number(bound.numUpdatedRows ?? 0) !== 1) {
          throw domainError('CONFLICT', 'Poll choice image is not ready for publication')
        }
      }
      await new AuditRepository(trx).append('post.poll-created', {optionCount: options.length, imageOptionCount: imageAttachmentIds.length}, {
        type: 'postPoll', id: pollId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'post.poll-created', aggregateType: 'postPoll', aggregateId: pollId,
        actorId, accountId, version: 1, visibility: postVisibility(post.audience),
        payload: {postId, pollId, optionCount: options.length, imageOptionCount: imageAttachmentIds.length}, context,
      })
    })
    return this.getPoll(postId, actorId)
  }

  async getPoll(postId: string, viewerActorId: string | null): Promise<PostPollDto> {
    const post = await this.posts.getById(postId, viewerActorId)
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    const row = await this.db.selectFrom('greenfield_post_polls').selectAll()
      .where('post_id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Post poll not found')
    return this.pollDto(row, viewerActorId)
  }

  async vote(
    actorId: string,
    postId: string,
    optionId: string,
    context: PostPollRequestContext = {},
  ): Promise<PostPollDto> {
    const post = await this.posts.getById(postId, actorId)
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `post-poll-vote:${postId}:${actorId}`)
      const poll = await trx.selectFrom('greenfield_post_polls').selectAll()
        .where('post_id', '=', postId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!poll) throw domainError('NOT_FOUND', 'Post poll not found')
      if (poll.status !== 'open' || poll.closes_at <= new Date()) throw domainError('CONFLICT', 'Post poll is closed')
      const option = await trx.selectFrom('greenfield_post_poll_options').select('option_id')
        .where('poll_id', '=', poll.poll_id).where('option_id', '=', optionId).executeTakeFirst()
      if (!option) throw domainError('VALIDATION_FAILED', 'Poll option is invalid')
      const existing = await trx.selectFrom('greenfield_post_poll_votes').selectAll()
        .where('poll_id', '=', poll.poll_id).where('actor_id', '=', actorId).executeTakeFirst()
      if (existing?.option_id === optionId) return
      if (existing && !poll.allow_vote_changes) throw domainError('CONFLICT', 'This poll does not allow vote changes')
      const now = new Date()
      await trx.insertInto('greenfield_post_poll_votes').values({
        poll_id: poll.poll_id, option_id: optionId, actor_id: actorId,
        created_at: existing?.created_at ?? now, updated_at: now,
      }).onConflict(conflict => conflict.columns(['poll_id', 'actor_id']).doUpdateSet({option_id: optionId, updated_at: now})).execute()
      await new AuditRepository(trx).append('post.poll-voted', {optionChanged: Boolean(existing)}, {
        type: 'postPollVote', id: `${poll.poll_id}:${actorId}`, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'post.poll-voted', aggregateType: 'postPollVote', aggregateId: `${poll.poll_id}:${actorId}`,
        actorId, accountId, visibility: 'private', payload: {postId, pollId: poll.poll_id, actorId, optionId}, context,
      })
    })
    return this.getPoll(postId, actorId)
  }

  async cancelPoll(
    actorId: string,
    postId: string,
    input: PostPollPatchInput,
    context: PostPollRequestContext = {},
  ): Promise<PostPollDto> {
    await this.loadOwnedPost(postId, actorId)
    const row = await this.db.selectFrom('greenfield_post_polls').selectAll()
      .where('post_id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Post poll not found')
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      const result = await trx.updateTable('greenfield_post_polls').set({
        status: 'cancelled', updated_at: now, version: input.expectedVersion + 1,
      }).where('poll_id', '=', row.poll_id).where('post_id', '=', postId)
        .where('version', '=', input.expectedVersion).executeTakeFirst()
      if (Number(result.numUpdatedRows ?? 0) !== 1) throw domainError('CONFLICT', 'Post poll version conflict')
      await new AuditRepository(trx).append('post.poll-updated', {status: 'cancelled'}, {
        type: 'postPoll', id: row.poll_id, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'post.poll-updated', aggregateType: 'postPoll', aggregateId: row.poll_id,
        actorId, accountId, version: input.expectedVersion + 1, visibility: 'private',
        payload: {postId, pollId: row.poll_id, status: 'cancelled'}, context,
      })
    })
    return this.getPoll(postId, actorId)
  }

  private async loadOwnedPost(postId: string, actorId: string): Promise<Database['posts']> {
    const post = await this.db.selectFrom('posts').selectAll()
      .where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    if (post.author_actor_id !== actorId) throw domainError('FORBIDDEN', 'Only the post author can manage its poll')
    return post
  }

  private async accountIdForActor(actorId: string): Promise<string> {
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor?.account_id) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return actor.account_id
  }

  private async pollDto(row: PostPollRow, viewerActorId: string | null): Promise<PostPollDto> {
    return (await this.pollDtos([row], viewerActorId))[0]!
  }

  private async pollDtos(
    rows: PostPollRow[],
    viewerActorId: string | null,
  ): Promise<PostPollDto[]> {
    if (rows.length === 0) return []
    const pollIds = rows.map(row => row.poll_id)
    const [optionRows, viewerRows, totalRows] = await Promise.all([
      this.db.selectFrom('greenfield_post_poll_options as option')
        .leftJoin('attachments as image', 'image.attachment_id', 'option.image_attachment_id')
        .selectAll('option').select([
          'image.status as image_status',
          sql<number>`(SELECT count(*)::int FROM greenfield_post_poll_votes vote WHERE vote.poll_id = option.poll_id AND vote.option_id = option.option_id)`.as('vote_count'),
        ]).where('option.poll_id', 'in', pollIds).orderBy('option.poll_id', 'asc').orderBy('option.position', 'asc').execute(),
      viewerActorId
        ? this.db.selectFrom('greenfield_post_poll_votes').select(['poll_id', 'option_id'])
            .where('poll_id', 'in', pollIds).where('actor_id', '=', viewerActorId).execute()
        : Promise.resolve([]),
      this.db.selectFrom('greenfield_post_poll_votes').select([
        'poll_id', sql<number>`count(*)::int`.as('count'),
      ]).where('poll_id', 'in', pollIds).groupBy('poll_id').execute(),
    ])
    const options = new Map<string, typeof optionRows>()
    for (const option of optionRows) options.set(option.poll_id, [...(options.get(option.poll_id) ?? []), option])
    const viewer = new Map(viewerRows.map(row => [row.poll_id, row.option_id]))
    const totals = new Map(totalRows.map(row => [row.poll_id, row.count]))
    const now = new Date()
    return rows.map(row => {
      const viewerOptionId = viewer.get(row.poll_id) ?? null
      const closed = row.status !== 'open' || row.closes_at <= now
      const resultsVisible = row.results_visibility === 'always'
        || (row.results_visibility === 'afterVote' && viewerOptionId !== null)
        || (row.results_visibility === 'afterClose' && closed)
      return {
        id: row.poll_id,
        postId: row.post_id,
        creatorActorId: row.creator_actor_id,
        question: row.question,
        options: (options.get(row.poll_id) ?? []).map(option => ({
          id: option.option_id, position: option.position, text: option.text,
          voteCount: resultsVisible ? option.vote_count : null,
          // A choice image is advertised only while its attachment is
          // ready, the same rule the attachment DTO applies to its URL.
          image: option.image_attachment_id && option.image_alt_text && option.image_status === 'ready'
            ? {
                attachmentId: option.image_attachment_id,
                url: `${this.publicApiUrl.replace(/\/+$/, '')}/v1/attachments/${option.image_attachment_id}/content`,
                altText: option.image_alt_text,
              }
            : null,
        })),
        closesAt: row.closes_at.toISOString(),
        allowVoteChanges: row.allow_vote_changes,
        resultsVisibility: row.results_visibility,
        status: row.status,
        closed,
        viewerOptionId,
        totalVotes: resultsVisible ? (totals.get(row.poll_id) ?? 0) : null,
        version: row.version,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      }
    })
  }

  private async publish(trx: DbTransaction, input: {
    eventType: string
    aggregateType: string
    aggregateId: string
    actorId: string
    accountId: string
    version?: number
    visibility: 'public' | 'private' | 'internal'
    payload: Record<string, unknown>
    context: PostPollRequestContext
  }): Promise<void> {
    await new GreenfieldEventBus(trx).publish({
      eventType: input.eventType,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      aggregateVersion: input.version ?? null,
      accountId: input.accountId,
      actorId: input.actorId,
      requestId: input.context.requestId ?? null,
      correlationId: input.context.correlationId ?? input.context.requestId ?? null,
      visibility: input.visibility === 'private' ? 'actor' : input.visibility,
      classification: input.visibility === 'private' ? 'private' : 'internal',
      payload: input.payload,
      metadata: {source: 'greenfield.posts'},
    })
  }
}

function postVisibility(audience: Database['posts']['audience']): 'public' | 'private' {
  return audience === 'public' ? 'public' : 'private'
}

function normalizePollQuestion(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'question must be text')
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > 200) throw domainError('VALIDATION_FAILED', 'question must contain 1-200 characters')
  return text
}

function assertPollOptionCount(values: unknown): asserts values is unknown[] {
  if (!Array.isArray(values) || values.length < 2 || values.length > 4) {
    throw domainError('VALIDATION_FAILED', 'Polls require between 2 and 4 options')
  }
}

function normalizePollOptionText(value: unknown): string {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'option is required')
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > 25) throw domainError('VALIDATION_FAILED', 'option must contain 1-25 characters')
  return text
}

function assertUniquePollOptionTexts(texts: string[]): void {
  if (new Set(texts.map(value => value.toLocaleLowerCase())).size !== texts.length) {
    throw domainError('VALIDATION_FAILED', 'Poll options must be unique')
  }
}

/** X model: 2-4 options, each 1-25 characters, unique (case-insensitive). */
export function normalizePostPollOptions(values: unknown): string[] {
  assertPollOptionCount(values)
  const options = values.map(normalizePollOptionText)
  assertUniquePollOptionTexts(options)
  return options
}

export type NormalizedPostPollChoice = {
  text: string
  imageAttachmentId: string | null
  imageAltText: string | null
}

const ATTACHMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * Post-poll choices (find 405): the original plain string, or
 * {text, imageAttachmentId, imageAltText} with at most one image per
 * choice. An image requires 1-500 characters of alt text, alt text
 * without an image is refused, and one attachment may appear at most
 * once across the poll (the partial unique index in migration 188
 * enforces the same rule in the database). Channel polls keep the
 * string-only normalizePostPollOptions above.
 */
export function normalizePostPollChoiceOptions(values: unknown): NormalizedPostPollChoice[] {
  assertPollOptionCount(values)
  const options = values.map((value): NormalizedPostPollChoice => {
    if (typeof value === 'string') {
      return {text: normalizePollOptionText(value), imageAttachmentId: null, imageAltText: null}
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw domainError('VALIDATION_FAILED', 'option is required')
    }
    const source = value as {text?: unknown; imageAttachmentId?: unknown; imageAltText?: unknown}
    const text = normalizePollOptionText(source.text)
    if (source.imageAttachmentId === undefined || source.imageAttachmentId === null) {
      if (source.imageAltText !== undefined && source.imageAltText !== null) {
        throw domainError('VALIDATION_FAILED', 'imageAltText requires imageAttachmentId')
      }
      return {text, imageAttachmentId: null, imageAltText: null}
    }
    if (typeof source.imageAttachmentId !== 'string' || !ATTACHMENT_ID_RE.test(source.imageAttachmentId)) {
      throw domainError('VALIDATION_FAILED', 'Invalid poll choice image attachment ID')
    }
    if (typeof source.imageAltText !== 'string') {
      throw domainError('VALIDATION_FAILED', 'imageAltText is required with a poll choice image')
    }
    const imageAltText = source.imageAltText.normalize('NFKC').trim()
    // Code points, matching the migration 188 char_length check.
    if (!imageAltText || [...imageAltText].length > 500) {
      throw domainError('VALIDATION_FAILED', 'imageAltText must contain 1-500 characters')
    }
    return {text, imageAttachmentId: source.imageAttachmentId, imageAltText}
  })
  assertUniquePollOptionTexts(options.map(option => option.text))
  const imageIds = options.flatMap(option => (option.imageAttachmentId ? [option.imageAttachmentId] : []))
  if (new Set(imageIds).size !== imageIds.length) {
    throw domainError('VALIDATION_FAILED', 'Poll choice images must be unique across the poll')
  }
  return options
}

/** X model: open between 5 minutes and 7 days from now. */
export function parsePollClosesAt(value: unknown): Date {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'closesAt must be an ISO date-time')
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw domainError('VALIDATION_FAILED', 'closesAt must be an ISO date-time')
  const now = Date.now()
  if (parsed.getTime() <= now + MIN_DURATION_MS) throw domainError('VALIDATION_FAILED', 'closesAt must be at least 5 minutes in the future')
  if (parsed.getTime() > now + MAX_DURATION_MS) throw domainError('VALIDATION_FAILED', 'closesAt must be at most 7 days in the future')
  return parsed
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): asserts value is T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw domainError('VALIDATION_FAILED', `Invalid ${field}`)
}

function auditContext(context: PostPollRequestContext, accountId: string) {
  return {accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null}
}

async function advisoryLock(trx: DbTransaction, key: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx)
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}
