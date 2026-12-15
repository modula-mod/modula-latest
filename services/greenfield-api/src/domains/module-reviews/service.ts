import {sql} from 'kysely'

import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import {isSemver} from '@modula/greenfield-module-manifest'
import {AuditRepository} from '../audit/repository.js'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {canonicalProductRating} from '../../modules/catalogue-truth.js'

/**
 * MODULE-REVIEWS-01. Ratings + text reviews for registry modules, one
 * review per account per module version.
 *
 * The older greenfield_module_ratings table (migration 038) holds one bare
 * 1-5 rating per account per module (no version, no text). The tables stay
 * separate, the RATING does not: the unfiltered aggregate here and the
 * marketplace rating on the detail page are the same canonical number
 * (modules/catalogue-truth.ts — one rating per account, most recent signal
 * wins, hidden reviews excluded), so the two can never disagree on one
 * page. A version-filtered aggregate is reviews of that version only,
 * because a bare rating carries no version. There is no aggregate table.
 *
 * Reviews are public-readable: the only author fact ever returned is the
 * account's public primary handle, joined at read time and never stored
 * on the review row. Moderation (migration 121) adds hide state: hidden
 * reviews are excluded from public lists and aggregates, and admins triage
 * them through the generic reports queue plus the hide/unhide endpoints
 * in register-module-reviews-routes.ts.
 */
export const MODULE_REVIEW_MAX_TEXT_LENGTH = 2000
export const MODULE_REVIEW_DEFAULT_PAGE_SIZE = 20
export const MODULE_REVIEW_MAX_PAGE_SIZE = 100
export const MODULE_REVIEW_MAX_HIDE_REASON_LENGTH = 500

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export function isValidReviewRating(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5
}

/** Review text is optional; when present it must be a string of at most 2000 characters. */
export function isValidReviewText(value: unknown): value is string | null | undefined {
  return value === undefined || value === null
    || (typeof value === 'string' && value.length <= MODULE_REVIEW_MAX_TEXT_LENGTH)
}

/** A review targets a real published registry version, so it must be a semantic version. */
export function parseReviewVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > 64 || !isSemver(trimmed)) return null
  return trimmed
}

export function parseReviewPageSize(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return MODULE_REVIEW_DEFAULT_PAGE_SIZE
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MODULE_REVIEW_MAX_PAGE_SIZE) return null
  return parsed
}

export type ReviewCursor = {createdAt: string; reviewId: string}

export function encodeReviewCursor(cursor: ReviewCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

export function decodeReviewCursor(value: unknown): ReviewCursor | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const {createdAt, reviewId} = parsed as Record<string, unknown>
    if (typeof createdAt !== 'string' || Number.isNaN(new Date(createdAt).getTime())) return null
    if (typeof reviewId !== 'string' || reviewId.length === 0) return null
    return {createdAt, reviewId}
  } catch {
    return null
  }
}

export type ModuleReview = {
  reviewId: string
  moduleId: string
  version: string
  rating: number
  reviewText: string | null
  authorHandle: string | null
  isOwnReview: boolean
  createdAt: string
  updatedAt: string
}

export type ModuleReviewAggregates = {
  count: number
  average: number | null
  distribution: {1: number; 2: number; 3: number; 4: number; 5: number}
}

export type ModuleReviewList = {
  reviews: ModuleReview[]
  aggregates: ModuleReviewAggregates
  nextCursor: string | null
}

export type CreateReviewInput = {
  version: unknown
  rating: unknown
  reviewText?: unknown
}

export type UpdateReviewInput = {
  rating?: unknown
  reviewText?: unknown
}

export type ListReviewsQuery = {
  version?: unknown
  limit?: unknown
  cursor?: unknown
}

type ReviewRow = {
  review_id: string
  account_id: string
  module_id: string
  version: string
  rating: number
  review_text: string | null
  hidden_at: Date | null
  hidden_by_account_id: string | null
  hidden_reason: string | null
  created_at: Date
  updated_at: Date
  primary_handle: string | null
}

export type ModeratedModuleReview = ModuleReview & {
  hidden: boolean
  hiddenAt: string | null
  hiddenByAccountId: string | null
  hiddenReason: string | null
  reportCount: number
}

export type ListModeratedReviewsQuery = {
  hidden?: unknown
  limit?: unknown
  cursor?: unknown
}

type ModeratedReviewRow = ReviewRow & {report_count: string | number}

/** Hide reason is optional free text, at most 500 characters; blank means "no reason given". Returns undefined when invalid. */
export function parseModerationReason(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length > MODULE_REVIEW_MAX_HIDE_REASON_LENGTH) return undefined
  return trimmed === '' ? null : trimmed
}

/** Admin-list hidden filter: null means "no filter". Returns undefined when invalid. */
export function parseHiddenFilter(value: unknown): boolean | null | undefined {
  if (value === undefined || value === null || value === '') return null
  if (value === 'true' || value === true) return true
  if (value === 'false' || value === false) return false
  return undefined
}

function toPublicReview(row: ReviewRow, accountId: string): ModuleReview {
  return {
    reviewId: row.review_id,
    moduleId: row.module_id,
    version: row.version,
    rating: row.rating,
    reviewText: row.review_text,
    authorHandle: row.primary_handle,
    isOwnReview: row.account_id === accountId,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }
}

function toModeratedReview(row: ModeratedReviewRow, accountId: string): ModeratedModuleReview {
  return {
    ...toPublicReview(row, accountId),
    hidden: row.hidden_at !== null && row.hidden_at !== undefined,
    hiddenAt: row.hidden_at instanceof Date ? row.hidden_at.toISOString() : row.hidden_at == null ? null : String(row.hidden_at),
    hiddenByAccountId: row.hidden_by_account_id,
    hiddenReason: row.hidden_reason,
    reportCount: Number(row.report_count ?? 0),
  }
}

function emptyAggregates(): ModuleReviewAggregates {
  return {count: 0, average: null, distribution: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0}}
}

export class ModuleReviewsService {
  constructor(private readonly db: ModulaDb) {}

  async createReview(moduleIdInput: string, accountId: string, input: CreateReviewInput): Promise<ModuleReview> {
    const moduleId = resolveCanonicalModuleId(moduleIdInput)
    const version = parseReviewVersion(input.version)
    if (!version) throw fail('VALIDATION_FAILED', 'version must be a semantic version')
    if (!isValidReviewRating(input.rating)) {
      throw fail('VALIDATION_FAILED', 'Rating must be an integer from 1 to 5')
    }
    if (!isValidReviewText(input.reviewText)) {
      throw fail('VALIDATION_FAILED', `Review text must be at most ${MODULE_REVIEW_MAX_TEXT_LENGTH} characters`)
    }
    await this.requirePublishedVersion(moduleId, version)
    const existing = await this.db
      .selectFrom('greenfield_module_reviews')
      .select('review_id')
      .where('account_id', '=', accountId)
      .where('module_id', '=', moduleId)
      .where('version', '=', version)
      .executeTakeFirst()
    if (existing) {
      throw fail('CONFLICT', 'A review already exists for this version — use PUT to edit it')
    }
    const now = new Date()
    const reviewId = uuidv7()
    try {
      await this.db
        .insertInto('greenfield_module_reviews')
        .values({
          review_id: reviewId,
          account_id: accountId,
          module_id: moduleId,
          version,
          rating: input.rating,
          review_text: typeof input.reviewText === 'string' ? input.reviewText : null,
          created_at: now,
          updated_at: now,
        })
        .execute()
    } catch (error) {
      if ((error as {code?: unknown})?.code === '23505') {
        throw fail('CONFLICT', 'A review already exists for this version — use PUT to edit it')
      }
      throw error
    }
    return this.getReviewOrThrow(reviewId, accountId)
  }

  async listReviews(moduleIdInput: string, accountId: string, query: ListReviewsQuery): Promise<ModuleReviewList> {
    const moduleId = resolveCanonicalModuleId(moduleIdInput)
    const version = query.version === undefined || query.version === null || query.version === ''
      ? null
      : parseReviewVersion(query.version)
    if (query.version !== undefined && query.version !== null && query.version !== '' && !version) {
      throw fail('VALIDATION_FAILED', 'version must be a semantic version')
    }
    const limit = parseReviewPageSize(query.limit)
    if (limit === null) {
      throw fail('VALIDATION_FAILED', `limit must be an integer from 1 to ${MODULE_REVIEW_MAX_PAGE_SIZE}`)
    }
    const cursor = query.cursor === undefined || query.cursor === null || query.cursor === ''
      ? null
      : decodeReviewCursor(query.cursor)
    if (query.cursor !== undefined && query.cursor !== null && query.cursor !== '' && !cursor) {
      throw fail('INVALID_CURSOR', 'cursor is invalid')
    }
    if (version) {
      await this.requirePublishedVersion(moduleId, version)
    } else {
      await this.requirePublishedModule(moduleId)
    }
    const aggregates = await this.aggregates(moduleId, version)
    let rowsQuery = this.db
      .selectFrom('greenfield_module_reviews')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_module_reviews.account_id')
      .select([
        'greenfield_module_reviews.review_id',
        'greenfield_module_reviews.account_id',
        'greenfield_module_reviews.module_id',
        'greenfield_module_reviews.version',
        'greenfield_module_reviews.rating',
        'greenfield_module_reviews.review_text',
        'greenfield_module_reviews.created_at',
        'greenfield_module_reviews.updated_at',
        'greenfield_accounts.primary_handle',
      ])
      .where('greenfield_module_reviews.module_id', '=', moduleId)
      .where('greenfield_module_reviews.hidden_at', 'is', null)
      .orderBy('greenfield_module_reviews.created_at', 'desc')
      .orderBy('greenfield_module_reviews.review_id', 'desc')
      .limit(limit + 1)
    if (version) rowsQuery = rowsQuery.where('greenfield_module_reviews.version', '=', version)
    if (cursor) {
      rowsQuery = rowsQuery.where(sql<boolean>`(greenfield_module_reviews.created_at, greenfield_module_reviews.review_id) < (${new Date(cursor.createdAt)}, ${cursor.reviewId})`)
    }
    const rows = await rowsQuery.execute() as ReviewRow[]
    const page = rows.slice(0, limit)
    const nextCursor = rows.length > limit
      ? encodeReviewCursor({createdAt: page.at(-1)!.created_at instanceof Date ? page.at(-1)!.created_at.toISOString() : String(page.at(-1)!.created_at), reviewId: page.at(-1)!.review_id})
      : null
    return {reviews: page.map(row => toPublicReview(row, accountId)), aggregates, nextCursor}
  }

  async updateReview(reviewId: string, accountId: string, input: UpdateReviewInput): Promise<ModuleReview> {
    const hasRating = input !== null && typeof input === 'object' && 'rating' in input
    const hasText = input !== null && typeof input === 'object' && 'reviewText' in input
    if (!hasRating && !hasText) throw fail('VALIDATION_FAILED', 'Nothing to update')
    if (hasRating && !isValidReviewRating(input.rating)) {
      throw fail('VALIDATION_FAILED', 'Rating must be an integer from 1 to 5')
    }
    if (hasText && !isValidReviewText(input.reviewText)) {
      throw fail('VALIDATION_FAILED', `Review text must be at most ${MODULE_REVIEW_MAX_TEXT_LENGTH} characters`)
    }
    const existing = await this.db
      .selectFrom('greenfield_module_reviews')
      .select(['review_id', 'account_id'])
      .where('review_id', '=', reviewId)
      .executeTakeFirst()
    if (!existing) throw fail('NOT_FOUND', 'Review not found')
    if (existing.account_id !== accountId) throw fail('FORBIDDEN', 'You can only edit your own review')
    await this.db
      .updateTable('greenfield_module_reviews')
      .set({
        ...(hasRating ? {rating: input.rating as number} : {}),
        ...(hasText ? {review_text: typeof input.reviewText === 'string' ? input.reviewText : null} : {}),
        updated_at: new Date(),
      })
      .where('review_id', '=', reviewId)
      .execute()
    return this.getReviewOrThrow(reviewId, accountId)
  }

  async deleteReview(reviewId: string, accountId: string): Promise<{deleted: boolean; reviewId: string}> {
    const existing = await this.db
      .selectFrom('greenfield_module_reviews')
      .select(['review_id', 'account_id'])
      .where('review_id', '=', reviewId)
      .executeTakeFirst()
    if (!existing) throw fail('NOT_FOUND', 'Review not found')
    if (existing.account_id !== accountId) throw fail('FORBIDDEN', 'You can only delete your own review')
    await this.db.deleteFrom('greenfield_module_reviews').where('review_id', '=', reviewId).execute()
    return {deleted: true, reviewId}
  }

  async hideReview(reviewId: string, input: {adminAccountId: string; adminActorId: string; reason?: unknown}): Promise<ModeratedModuleReview> {
    const reason = parseModerationReason(input.reason)
    if (reason === undefined) {
      throw fail('VALIDATION_FAILED', `Hide reason must be at most ${MODULE_REVIEW_MAX_HIDE_REASON_LENGTH} characters`)
    }
    await this.db.transaction().execute(async trx => {
      const existing = await trx
        .selectFrom('greenfield_module_reviews')
        .select(['review_id', 'hidden_at'])
        .where('review_id', '=', reviewId)
        .forUpdate()
        .executeTakeFirst()
      if (!existing) throw fail('NOT_FOUND', 'Review not found')
      if (existing.hidden_at !== null) throw fail('CONFLICT', 'Review is already hidden')
      const now = new Date()
      await trx
        .updateTable('greenfield_module_reviews')
        .set({hidden_at: now, hidden_by_account_id: input.adminAccountId, hidden_reason: reason, updated_at: now})
        .where('review_id', '=', reviewId)
        .execute()
      await new AuditRepository(trx).append(
        'moderation.review.hidden',
        {reason},
        {type: 'module_review', id: reviewId, actorId: input.adminActorId},
        {accountId: input.adminAccountId},
      )
    })
    return this.getModeratedReviewOrThrow(reviewId, input.adminAccountId)
  }

  async unhideReview(reviewId: string, input: {adminAccountId: string; adminActorId: string}): Promise<ModeratedModuleReview> {
    await this.db.transaction().execute(async trx => {
      const existing = await trx
        .selectFrom('greenfield_module_reviews')
        .select(['review_id', 'hidden_at'])
        .where('review_id', '=', reviewId)
        .forUpdate()
        .executeTakeFirst()
      if (!existing) throw fail('NOT_FOUND', 'Review not found')
      if (existing.hidden_at === null) throw fail('CONFLICT', 'Review is not hidden')
      await trx
        .updateTable('greenfield_module_reviews')
        .set({hidden_at: null, hidden_by_account_id: null, hidden_reason: null, updated_at: new Date()})
        .where('review_id', '=', reviewId)
        .execute()
      await new AuditRepository(trx).append(
        'moderation.review.unhidden',
        {},
        {type: 'module_review', id: reviewId, actorId: input.adminActorId},
        {accountId: input.adminAccountId},
      )
    })
    return this.getModeratedReviewOrThrow(reviewId, input.adminAccountId)
  }

  async listModeratedReviews(accountId: string, query: ListModeratedReviewsQuery): Promise<{reviews: ModeratedModuleReview[]; nextCursor: string | null}> {
    const hidden = parseHiddenFilter(query.hidden)
    if (hidden === undefined) throw fail('VALIDATION_FAILED', 'hidden must be true or false')
    const limit = parseReviewPageSize(query.limit)
    if (limit === null) {
      throw fail('VALIDATION_FAILED', `limit must be an integer from 1 to ${MODULE_REVIEW_MAX_PAGE_SIZE}`)
    }
    const cursor = query.cursor === undefined || query.cursor === null || query.cursor === ''
      ? null
      : decodeReviewCursor(query.cursor)
    if (query.cursor !== undefined && query.cursor !== null && query.cursor !== '' && !cursor) {
      throw fail('INVALID_CURSOR', 'cursor is invalid')
    }
    let rowsQuery = this.db
      .selectFrom('greenfield_module_reviews')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_module_reviews.account_id')
      .select([
        'greenfield_module_reviews.review_id',
        'greenfield_module_reviews.account_id',
        'greenfield_module_reviews.module_id',
        'greenfield_module_reviews.version',
        'greenfield_module_reviews.rating',
        'greenfield_module_reviews.review_text',
        'greenfield_module_reviews.hidden_at',
        'greenfield_module_reviews.hidden_by_account_id',
        'greenfield_module_reviews.hidden_reason',
        'greenfield_module_reviews.created_at',
        'greenfield_module_reviews.updated_at',
        'greenfield_accounts.primary_handle',
        sql<string>`(SELECT count(*) FROM reports WHERE reports.target_type = 'module_review' AND reports.target_id = greenfield_module_reviews.review_id AND reports.deleted_at IS NULL)`.as('report_count'),
      ])
      .orderBy('greenfield_module_reviews.created_at', 'desc')
      .orderBy('greenfield_module_reviews.review_id', 'desc')
      .limit(limit + 1)
    if (hidden === true) rowsQuery = rowsQuery.where('greenfield_module_reviews.hidden_at', 'is not', null)
    if (hidden === false) rowsQuery = rowsQuery.where('greenfield_module_reviews.hidden_at', 'is', null)
    if (cursor) {
      rowsQuery = rowsQuery.where(sql<boolean>`(greenfield_module_reviews.created_at, greenfield_module_reviews.review_id) < (${new Date(cursor.createdAt)}, ${cursor.reviewId})`)
    }
    const rows = await rowsQuery.execute() as ModeratedReviewRow[]
    const page = rows.slice(0, limit)
    const nextCursor = rows.length > limit
      ? encodeReviewCursor({createdAt: page.at(-1)!.created_at instanceof Date ? page.at(-1)!.created_at.toISOString() : String(page.at(-1)!.created_at), reviewId: page.at(-1)!.review_id})
      : null
    return {reviews: page.map(row => toModeratedReview(row, accountId)), nextCursor}
  }

  private async getModeratedReviewOrThrow(reviewId: string, accountId: string): Promise<ModeratedModuleReview> {
    const row = await this.db
      .selectFrom('greenfield_module_reviews')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_module_reviews.account_id')
      .select([
        'greenfield_module_reviews.review_id',
        'greenfield_module_reviews.account_id',
        'greenfield_module_reviews.module_id',
        'greenfield_module_reviews.version',
        'greenfield_module_reviews.rating',
        'greenfield_module_reviews.review_text',
        'greenfield_module_reviews.hidden_at',
        'greenfield_module_reviews.hidden_by_account_id',
        'greenfield_module_reviews.hidden_reason',
        'greenfield_module_reviews.created_at',
        'greenfield_module_reviews.updated_at',
        'greenfield_accounts.primary_handle',
        sql<string>`(SELECT count(*) FROM reports WHERE reports.target_type = 'module_review' AND reports.target_id = greenfield_module_reviews.review_id AND reports.deleted_at IS NULL)`.as('report_count'),
      ])
      .where('greenfield_module_reviews.review_id', '=', reviewId)
      .executeTakeFirst() as ModeratedReviewRow | undefined
    if (!row) throw fail('NOT_FOUND', 'Review not found')
    return toModeratedReview(row, accountId)
  }

  private async getReviewOrThrow(reviewId: string, accountId: string): Promise<ModuleReview> {
    const row = await this.db
      .selectFrom('greenfield_module_reviews')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_module_reviews.account_id')
      .select([
        'greenfield_module_reviews.review_id',
        'greenfield_module_reviews.account_id',
        'greenfield_module_reviews.module_id',
        'greenfield_module_reviews.version',
        'greenfield_module_reviews.rating',
        'greenfield_module_reviews.review_text',
        'greenfield_module_reviews.created_at',
        'greenfield_module_reviews.updated_at',
        'greenfield_accounts.primary_handle',
      ])
      .where('greenfield_module_reviews.review_id', '=', reviewId)
      .executeTakeFirst() as ReviewRow | undefined
    if (!row) throw fail('NOT_FOUND', 'Review not found')
    return toPublicReview(row, accountId)
  }

  private async aggregates(moduleId: string, version: string | null): Promise<ModuleReviewAggregates> {
    if (!version) {
      const {average, count, distribution} = await canonicalProductRating(this.db, moduleId)
      return {count, average, distribution}
    }
    let query = this.db
      .selectFrom('greenfield_module_reviews')
      .select([
        sql<string>`count(*)`.as('review_count'),
        sql<string | null>`avg(rating)`.as('rating_average'),
        sql<string>`count(*) filter (where rating = 1)`.as('one_star'),
        sql<string>`count(*) filter (where rating = 2)`.as('two_star'),
        sql<string>`count(*) filter (where rating = 3)`.as('three_star'),
        sql<string>`count(*) filter (where rating = 4)`.as('four_star'),
        sql<string>`count(*) filter (where rating = 5)`.as('five_star'),
      ])
      .where('module_id', '=', moduleId)
      .where('hidden_at', 'is', null)
    if (version) query = query.where('version', '=', version)
    const row = await query.executeTakeFirst()
    if (!row) return emptyAggregates()
    const count = Number(row.review_count ?? 0)
    const average = row.rating_average === null || row.rating_average === undefined ? null : Number(row.rating_average)
    return {
      count: Number.isFinite(count) ? count : 0,
      average: average === null || !Number.isFinite(average) ? null : Math.round(average * 10) / 10,
      distribution: {
        1: Number(row.one_star ?? 0),
        2: Number(row.two_star ?? 0),
        3: Number(row.three_star ?? 0),
        4: Number(row.four_star ?? 0),
        5: Number(row.five_star ?? 0),
      },
    }
  }

  private async requirePublishedVersion(moduleId: string, version: string): Promise<void> {
    const release = await this.db
      .selectFrom('greenfield_module_releases')
      .select('release_id')
      .where('module_id', 'in', [...moduleIdFamily(moduleId)])
      .where('version', '=', version)
      .where('release_state', '=', 'published')
      .executeTakeFirst()
    if (!release) throw fail('NOT_FOUND', `Module ${moduleId} version ${version} not found`)
  }

  private async requirePublishedModule(moduleId: string): Promise<void> {
    const release = await this.db
      .selectFrom('greenfield_module_releases')
      .select('release_id')
      .where('module_id', 'in', [...moduleIdFamily(moduleId)])
      .where('release_state', '=', 'published')
      .executeTakeFirst()
    if (!release) throw fail('NOT_FOUND', `Module ${moduleId} not found`)
  }
}
