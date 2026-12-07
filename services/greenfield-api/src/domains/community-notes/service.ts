import {createHash, randomUUID} from 'node:crypto'
import type {
  CommunityNoteDisplayDto,
  CommunityNoteDto,
  CommunityNoteEligibilityDto,
  CommunityNoteOpenDataDto,
  CommunityNoteRatingValue,
  CommunityNoteStatus,
} from '@modula/api-contracts'
import {sql, type Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {PostRepository} from '../posts/repository.js'
import type {PostWriteContext} from '../posts/writes.js'
import {
  evaluateNoteBridging,
  type BridgingRatingInput,
  type NoteBridgingOutcome,
} from './bridging.js'

type DbTransaction = Transaction<Database>
type CommunityNoteRow = Database['greenfield_community_notes']

/**
 * Community Notes (P15, migration 152) — X Community Notes model,
 * Modula way.
 *
 * - Anyone who can read a post and meets the contributor bar can
 *   write a note on it (one live note per author per post, body
 *   1-1000 chars, up to 5 https sources).
 * - Anyone meeting the bar can rate a note helpful / somewhat
 *   helpful / not helpful (one rating per actor per note,
 *   changeable, never on your own note).
 * - A note is SHOWN only when raters across viewpoints agree it is
 *   helpful: every rating write refits the bridging model
 *   (bridging.ts) over all ratings and persists the note's status +
 *   bridging score. Readers see the single top helpful note via the
 *   display endpoint; the full list is available for transparency.
 * - Ratings are account-private (only the rater sees their own);
 *   aggregate counts are public. The open dataset
 *   (GET /v1/community-notes/open-data) publishes notes + ratings
 *   with rater ids hashed, so anyone can reproduce the scores from
 *   the ranking code in bridging.ts.
 *
 * Contributor bar (v1, deliberately small and documented — see
 * docs/community-notes/OPEN-DATA.md): the account must be active
 * and at least MIN_ACCOUNT_AGE_DAYS old. No enrolment table yet;
 * violation-based exclusion is a follow-up, not a silent rule.
 */
export type CommunityNoteCreateInput = {
  body: string
  sources?: string[]
}

export type CommunityNoteRateInput = {
  rating: CommunityNoteRatingValue
}

export type CommunityNoteRequestContext = PostWriteContext & {accountId?: string | null}

export const MIN_ACCOUNT_AGE_DAYS = 7
const MAX_BODY_CHARS = 1000
const MAX_SOURCES = 5
const MAX_SOURCE_CHARS = 2048

/** Domain string for the open-data rater pseudonym (not a secret). */
const OPEN_DATA_RATER_DOMAIN = 'modula-community-notes-open-data-v1'

export class CommunityNoteService {
  private readonly posts: PostRepository

  constructor(
    private readonly db: ModulaDb,
    config: AppConfig,
  ) {
    this.posts = new PostRepository(db, config.publicApiUrl)
  }

  async createNote(
    actorId: string,
    postId: string,
    input: CommunityNoteCreateInput,
    context: CommunityNoteRequestContext = {},
  ): Promise<CommunityNoteDto> {
    const post = await this.loadReadablePost(postId, actorId)
    await this.requireContributor(actorId)
    const existing = await this.db.selectFrom('greenfield_community_notes').select('note_id')
      .where('post_id', '=', postId).where('author_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'You already have a note on this post')
    const body = normalizeNoteBody(input.body)
    const sources = normalizeNoteSources(input.sources)
    const noteId = randomUUID()
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    try {
      await this.db.transaction().execute(async trx => {
        await trx.insertInto('greenfield_community_notes').values({
          note_id: noteId, post_id: postId, author_actor_id: actorId, body,
          sources: JSON.stringify(sources), status: 'needs_more_ratings', bridging_score: null,
          helpful_count: 0, somewhat_helpful_count: 0, not_helpful_count: 0,
          created_at: now, updated_at: now, deleted_at: null, version: 1,
        }).execute()
        await new AuditRepository(trx).append('community-note.created', {sourceCount: sources.length}, {
          type: 'communityNote', id: noteId, actorId,
        }, auditContext(context, accountId))
        await this.publish(trx, {
          eventType: 'community-note.created', aggregateType: 'communityNote', aggregateId: noteId,
          actorId, accountId, version: 1, visibility: postVisibility(post.audience),
          payload: {postId, noteId, sourceCount: sources.length}, context,
        })
      })
    } catch (error: any) {
      if (error?.code === '23505') throw domainError('CONFLICT', 'You already have a note on this post')
      throw error
    }
    return this.getNote(noteId, actorId)
  }

  async listNotes(
    postId: string,
    viewerActorId: string | null,
    status?: CommunityNoteStatus,
  ): Promise<CommunityNoteDto[]> {
    await this.loadReadablePost(postId, viewerActorId)
    let query = this.db.selectFrom('greenfield_community_notes').selectAll()
      .where('post_id', '=', postId).where('deleted_at', 'is', null)
    if (status) query = query.where('status', '=', status)
    const rows = await query
      .orderBy(sql`CASE WHEN status = 'helpful' THEN 0 WHEN status = 'needs_more_ratings' THEN 1 ELSE 2 END`)
      .orderBy('bridging_score', 'desc')
      .orderBy('created_at', 'desc')
      .execute()
    return this.noteDtos(rows, viewerActorId)
  }

  /**
   * The note display data: the single note a reader should see under
   * the post — the top helpful note by bridging score (earliest wins
   * a tie) — plus the summary counts the UI shows alongside it.
   * When no note is helpful, note is null: nothing is shown.
   */
  async getDisplayNote(postId: string, viewerActorId: string | null): Promise<CommunityNoteDisplayDto> {
    await this.loadReadablePost(postId, viewerActorId)
    const rows = await this.db.selectFrom('greenfield_community_notes').selectAll()
      .where('post_id', '=', postId).where('deleted_at', 'is', null).execute()
    const summary = {
      total: rows.length,
      helpful: rows.filter(row => row.status === 'helpful').length,
      needsMoreRatings: rows.filter(row => row.status === 'needs_more_ratings').length,
      notHelpful: rows.filter(row => row.status === 'not_helpful').length,
    }
    const helpful = rows
      .filter(row => row.status === 'helpful')
      .sort((a, b) =>
        (b.bridging_score ?? 0) - (a.bridging_score ?? 0) ||
        a.created_at.getTime() - b.created_at.getTime(),
      )
    const dtos = helpful.length > 0 ? await this.noteDtos([helpful[0]!], viewerActorId) : []
    return {postId, note: dtos[0] ?? null, summary}
  }

  async getNote(noteId: string, viewerActorId: string | null): Promise<CommunityNoteDto> {
    const row = await this.loadLiveNote(noteId)
    await this.loadReadablePost(row.post_id, viewerActorId)
    return (await this.noteDtos([row], viewerActorId))[0]!
  }

  async rateNote(
    actorId: string,
    noteId: string,
    input: CommunityNoteRateInput,
    context: CommunityNoteRequestContext = {},
  ): Promise<CommunityNoteDto> {
    const rating = normalizeRating(input.rating)
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    let previousStatus: CommunityNoteStatus | null = null
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `community-note-rate:${noteId}`)
      const note = await trx.selectFrom('greenfield_community_notes').selectAll()
        .where('note_id', '=', noteId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!note) throw domainError('NOT_FOUND', 'Community note not found')
      const post = await this.loadReadablePost(note.post_id, actorId)
      if (note.author_actor_id === actorId) throw domainError('FORBIDDEN', 'You cannot rate your own note')
      await this.requireContributor(actorId)
      previousStatus = note.status
      const now = new Date()
      await trx.insertInto('greenfield_community_note_ratings').values({
        note_id: noteId, actor_id: actorId, rating, created_at: now, updated_at: now,
      }).onConflict(conflict => conflict.columns(['note_id', 'actor_id']).doUpdateSet({rating, updated_at: now})).execute()
      const outcome = await this.recomputeNote(trx, noteId)
      await new AuditRepository(trx).append('community-note.rated', {rating}, {
        type: 'communityNoteRating', id: `${noteId}:${actorId}`, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'community-note.rated', aggregateType: 'communityNoteRating',
        aggregateId: `${noteId}:${actorId}`, actorId, accountId, visibility: 'private',
        payload: {postId: note.post_id, noteId, actorId, rating}, context,
      })
      if (outcome.status !== previousStatus) {
        await this.publish(trx, {
          eventType: 'community-note.status-changed', aggregateType: 'communityNote', aggregateId: noteId,
          actorId, accountId, version: null, visibility: postVisibility(post.audience),
          payload: {postId: note.post_id, noteId, fromStatus: previousStatus, toStatus: outcome.status, bridgingScore: outcome.bridgingScore}, context,
        })
      }
    })
    return this.getNote(noteId, actorId)
  }

  async deleteRating(
    actorId: string,
    noteId: string,
    context: CommunityNoteRequestContext = {},
  ): Promise<CommunityNoteDto> {
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    let previousStatus: CommunityNoteStatus | null = null
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `community-note-rate:${noteId}`)
      const note = await trx.selectFrom('greenfield_community_notes').selectAll()
        .where('note_id', '=', noteId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!note) throw domainError('NOT_FOUND', 'Community note not found')
      const post = await this.loadReadablePost(note.post_id, actorId)
      previousStatus = note.status
      const deleted = await trx.deleteFrom('greenfield_community_note_ratings')
        .where('note_id', '=', noteId).where('actor_id', '=', actorId).executeTakeFirst()
      if (Number(deleted.numDeletedRows ?? 0) !== 1) throw domainError('NOT_FOUND', 'Rating not found')
      const outcome = await this.recomputeNote(trx, noteId)
      await new AuditRepository(trx).append('community-note.rated', {rating: null, removed: true}, {
        type: 'communityNoteRating', id: `${noteId}:${actorId}`, actorId,
      }, auditContext(context, accountId))
      if (outcome.status !== previousStatus) {
        await this.publish(trx, {
          eventType: 'community-note.status-changed', aggregateType: 'communityNote', aggregateId: noteId,
          actorId, accountId, version: null, visibility: postVisibility(post.audience),
          payload: {postId: note.post_id, noteId, fromStatus: previousStatus, toStatus: outcome.status, bridgingScore: outcome.bridgingScore}, context,
        })
      }
    })
    return this.getNote(noteId, actorId)
  }

  async deleteNote(
    actorId: string,
    noteId: string,
    context: CommunityNoteRequestContext = {},
  ): Promise<void> {
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      const note = await trx.selectFrom('greenfield_community_notes').selectAll()
        .where('note_id', '=', noteId).where('deleted_at', 'is', null).executeTakeFirst()
      if (!note) throw domainError('NOT_FOUND', 'Community note not found')
      if (note.author_actor_id !== actorId) throw domainError('FORBIDDEN', 'Only the note author can delete it')
      const now = new Date()
      await trx.updateTable('greenfield_community_notes').set({deleted_at: now, updated_at: now})
        .where('note_id', '=', noteId).execute()
      await new AuditRepository(trx).append('community-note.deleted', {}, {
        type: 'communityNote', id: noteId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'community-note.deleted', aggregateType: 'communityNote', aggregateId: noteId,
        actorId, accountId, version: null, visibility: 'private',
        payload: {postId: note.post_id, noteId}, context,
      })
    })
  }

  async getEligibility(actorId: string): Promise<CommunityNoteEligibilityDto> {
    const accountId = await this.accountIdForActor(actorId)
    const account = await this.db.selectFrom('greenfield_accounts').select(['status', 'created_at'])
      .where('account_id', '=', accountId).executeTakeFirst()
    const ageDays = account
      ? Math.max(0, Math.floor((Date.now() - account.created_at.getTime()) / (24 * 60 * 60 * 1000)))
      : 0
    const reasons: string[] = []
    if (!account || account.status !== 'active') reasons.push('account-not-active')
    if (ageDays < MIN_ACCOUNT_AGE_DAYS) reasons.push('account-too-new')
    return {
      canContribute: reasons.length === 0,
      reasons,
      accountAgeDays: ageDays,
      minimumAccountAgeDays: MIN_ACCOUNT_AGE_DAYS,
    }
  }

  /**
   * The open dataset: every live note with its bridging score, and
   * every rating with the rater replaced by a one-way pseudonym
   * (SHA-256 of a fixed domain string + actor id). Anyone can
   * re-run bridging.ts over this data and reproduce the scores.
   * Rater ids are never published; the hash is a pseudonym, not an
   * anonymisation proof — see docs/community-notes/OPEN-DATA.md.
   */
  async getOpenData(limit: number, offset: number): Promise<CommunityNoteOpenDataDto> {
    const notes = await this.db.selectFrom('greenfield_community_notes').selectAll()
      .where('deleted_at', 'is', null).orderBy('created_at', 'asc')
      .limit(limit).offset(offset).execute()
    const noteIds = notes.map(note => note.note_id)
    const ratings = noteIds.length > 0
      ? await this.db.selectFrom('greenfield_community_note_ratings').selectAll()
          .where('note_id', 'in', noteIds).orderBy('created_at', 'asc').execute()
      : []
    return {
      generatedAt: new Date().toISOString(),
      algorithm: {
        name: 'modula-bridging-v1',
        version: '1.0.0',
        minRatings: 5,
        helpfulThreshold: 0.6,
        notHelpfulThreshold: 0.4,
        source: 'services/greenfield-api/src/domains/community-notes/bridging.ts',
      },
      notes: notes.map(note => ({
        id: note.note_id,
        postId: note.post_id,
        authorActorId: note.author_actor_id,
        body: note.body,
        sources: parseSources(note.sources),
        status: note.status,
        bridgingScore: note.bridging_score === null ? null : Number(note.bridging_score),
        helpfulCount: note.helpful_count,
        somewhatHelpfulCount: note.somewhat_helpful_count,
        notHelpfulCount: note.not_helpful_count,
        createdAt: note.created_at.toISOString(),
        updatedAt: note.updated_at.toISOString(),
      })),
      ratings: ratings.map(rating => ({
        noteId: rating.note_id,
        raterId: hashRaterId(rating.actor_id),
        rating: rating.rating,
        createdAt: rating.created_at.toISOString(),
      })),
    }
  }

  /**
   * Refit the bridging model over ALL ratings and persist the
   * note's status, score and counts. The fit is global because a
   * rater's viewpoint factor comes from everything they rated, not
   * just this note. Called inside the per-note advisory lock.
   */
  private async recomputeNote(trx: DbTransaction, noteId: string): Promise<NoteBridgingOutcome> {
    const allRatings = await trx.selectFrom('greenfield_community_note_ratings')
      .select(['note_id', 'actor_id', 'rating']).execute()
    const inputs: BridgingRatingInput[] = allRatings.map(row => ({
      noteId: row.note_id, raterId: row.actor_id, value: row.rating,
    }))
    const outcome = evaluateNoteBridging(inputs, noteId)
    const counts = {helpful: 0, somewhat_helpful: 0, not_helpful: 0}
    for (const row of allRatings) {
      if (row.note_id === noteId) counts[row.rating]++
    }
    const note = await trx.selectFrom('greenfield_community_notes').select(['status', 'version'])
      .where('note_id', '=', noteId).executeTakeFirstOrThrow()
    await trx.updateTable('greenfield_community_notes').set({
      status: outcome.status,
      bridging_score: outcome.bridgingScore,
      helpful_count: counts.helpful,
      somewhat_helpful_count: counts.somewhat_helpful,
      not_helpful_count: counts.not_helpful,
      updated_at: new Date(),
      // A status change is the meaningful optimistic-concurrency
      // event; bare score/count movement does not bump the version.
      ...(outcome.status !== note.status ? {version: note.version + 1} : {}),
    }).where('note_id', '=', noteId).execute()
    return outcome
  }

  private async noteDtos(rows: CommunityNoteRow[], viewerActorId: string | null): Promise<CommunityNoteDto[]> {
    if (rows.length === 0) return []
    const noteIds = rows.map(row => row.note_id)
    const viewerRows = viewerActorId
      ? await this.db.selectFrom('greenfield_community_note_ratings').select(['note_id', 'rating'])
          .where('note_id', 'in', noteIds).where('actor_id', '=', viewerActorId).execute()
      : []
    const viewer = new Map(viewerRows.map(row => [row.note_id, row.rating]))
    return rows.map(row => ({
      id: row.note_id,
      postId: row.post_id,
      authorActorId: row.author_actor_id,
      body: row.body,
      sources: parseSources(row.sources),
      status: row.status,
      bridgingScore: row.bridging_score === null ? null : Number(row.bridging_score),
      helpfulCount: row.helpful_count,
      somewhatHelpfulCount: row.somewhat_helpful_count,
      notHelpfulCount: row.not_helpful_count,
      totalRatings: row.helpful_count + row.somewhat_helpful_count + row.not_helpful_count,
      viewerRating: viewer.get(row.note_id) ?? null,
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }))
  }

  private async loadReadablePost(postId: string, viewerActorId: string | null) {
    const post = await this.posts.getById(postId, viewerActorId)
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    return post
  }

  private async loadLiveNote(noteId: string): Promise<CommunityNoteRow> {
    const row = await this.db.selectFrom('greenfield_community_notes').selectAll()
      .where('note_id', '=', noteId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Community note not found')
    return row
  }

  private async requireContributor(actorId: string): Promise<void> {
    const eligibility = await this.getEligibility(actorId)
    if (!eligibility.canContribute) {
      throw domainError(
        'FORBIDDEN',
        eligibility.reasons.includes('account-not-active')
          ? 'Community Notes need an active account'
          : `Community Notes need an account at least ${MIN_ACCOUNT_AGE_DAYS} days old`,
      )
    }
  }

  private async accountIdForActor(actorId: string): Promise<string> {
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor?.account_id) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return actor.account_id
  }

  private async publish(trx: DbTransaction, input: {
    eventType: string
    aggregateType: string
    aggregateId: string
    actorId: string
    accountId: string
    version?: number | null
    visibility: 'public' | 'private' | 'internal'
    payload: Record<string, unknown>
    context: CommunityNoteRequestContext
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
      metadata: {source: 'greenfield.community-notes'},
    })
  }
}

export function hashRaterId(actorId: string): string {
  return createHash('sha256').update(`${OPEN_DATA_RATER_DOMAIN}:${actorId}`).digest('hex')
}

function postVisibility(audience: string | undefined): 'public' | 'private' {
  return audience === 'public' ? 'public' : 'private'
}

function normalizeNoteBody(value: unknown): string {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'body must be text')
  const body = value.normalize('NFKC').trim()
  if (!body || body.length > MAX_BODY_CHARS) {
    throw domainError('VALIDATION_FAILED', `body must contain 1-${MAX_BODY_CHARS} characters`)
  }
  return body
}

function normalizeNoteSources(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw domainError('VALIDATION_FAILED', 'sources must be an array of URLs')
  if (value.length > MAX_SOURCES) throw domainError('VALIDATION_FAILED', `at most ${MAX_SOURCES} sources`)
  return value.map(source => {
    if (typeof source !== 'string') throw domainError('VALIDATION_FAILED', 'source must be a URL')
    const url = source.normalize('NFKC').trim()
    if (!url || url.length > MAX_SOURCE_CHARS) throw domainError('VALIDATION_FAILED', 'source must be a URL of at most 2048 characters')
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw domainError('VALIDATION_FAILED', 'source must be a valid URL')
    }
    if (parsed.protocol !== 'https:') throw domainError('VALIDATION_FAILED', 'sources must use https')
    return url
  })
}

function normalizeRating(value: unknown): CommunityNoteRatingValue {
  if (value === 'helpful' || value === 'somewhat_helpful' || value === 'not_helpful') return value
  throw domainError('VALIDATION_FAILED', 'rating must be helpful, somewhat_helpful or not_helpful')
}

function parseSources(value: unknown): string[] {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
    } catch {
      return []
    }
  }
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  return []
}

function auditContext(context: CommunityNoteRequestContext, accountId: string) {
  return {accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null}
}

async function advisoryLock(trx: DbTransaction, key: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx)
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}
