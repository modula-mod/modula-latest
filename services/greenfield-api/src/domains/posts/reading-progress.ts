import type {
  ArticleReadingProgressDto,
  ArticleReadingProgressInput,
  ArticleReadingStatsDto,
  AuthorArticleReadingStatsDto,
} from '@modula/api-contracts'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {PostRepository} from './repository.js'

type ProgressRow = Database['greenfield_article_reading_progress']

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/** A read counts as finished at 95% progress, or when the final block is reached. */
export const ARTICLE_FINISH_PROGRESS_THRESHOLD = 0.95
/** One progress report can add at most one hour of reading time. */
export const ARTICLE_READING_DELTA_MAX_SECONDS = 3600

/**
 * Article reading progress + author stats (A-S5, migration 203).
 *
 * This reverses the finds 425/426 decision not to record reading
 * progress (src/domains/reading/service.ts), on Andrei's explicit
 * instruction of 2026-12-25 (17:10 GMT, main chat). Watching progress
 * is still not recorded anywhere; article reading progress is, and
 * only from signed-in readers whose clients report it — there is no
 * anonymous progress and no implicit recording.
 *
 * Writes: a reader reports their own furthest progress (fraction and/or
 * furthest block index) plus a reading-time delta. The row upserts per
 * (reader, article): furthest values only move forward, reading
 * seconds accumulate. The write first passes the same post.read policy
 * as every other article read (PostRepository.getById), so progress on
 * an article the reader cannot read answers NOT_FOUND, exactly like
 * the article itself. The finished flag and the block count are
 * derived server-side from the stored article body — a client cannot
 * inflate its own finish or shrink the article.
 *
 * Reads: a reader can read back only their own row (cross-device
 * resume; native also keeps the position on-device). Author stats are
 * aggregates only — unique readers, finishes, finish rate, average
 * furthest progress, average/total reading seconds — computed over
 * this table at request time, following the migration 134 creator
 * views rule: per-reader rows are never returned to anyone but the
 * reader themselves. The author's own reads are excluded from their
 * stats, matching the creator-insights rule for own engagement.
 */
export class ArticleReadingProgressService {
  private readonly posts: PostRepository

  constructor(
    private readonly db: ModulaDb,
    publicApiUrl = '',
  ) {
    this.posts = new PostRepository(db, publicApiUrl)
  }

  async recordProgress(
    readerActorId: string,
    postId: string,
    input: ArticleReadingProgressInput,
  ): Promise<ArticleReadingProgressDto> {
    // @atlas-reads posts greenfield_post_articles
    // @atlas-writes greenfield_article_reading_progress
    const {progress, furthestBlockIndex, readingSeconds} = validateProgressInput(input)
    const post = await this.posts.getById(postId, readerActorId)
    if (!post || post.kind !== 'article') throw domainError('NOT_FOUND', 'Post article not found')
    const article = await this.db
      .selectFrom('greenfield_post_articles')
      .select('body')
      .where('post_id', '=', postId)
      .executeTakeFirst()
    if (!article) throw domainError('NOT_FOUND', 'Post article not found')
    const blockCount = Array.isArray(article.body) ? article.body.length : 0
    const blockIndex = blockCount > 0
      ? Math.min(furthestBlockIndex, blockCount - 1)
      : furthestBlockIndex
    const finished = progress >= ARTICLE_FINISH_PROGRESS_THRESHOLD
      || (input.furthestBlockIndex !== undefined && blockCount > 0 && blockIndex >= blockCount - 1)
    const now = new Date()
    await this.db
      .insertInto('greenfield_article_reading_progress')
      .values({
        reader_actor_id: readerActorId,
        post_id: postId,
        furthest_progress: progress,
        furthest_block_index: blockIndex,
        block_count: blockCount,
        finished,
        finished_at: finished ? now : null,
        reading_seconds: readingSeconds,
        created_at: now,
        updated_at: now,
      })
      .onConflict(oc => oc
        .columns(['reader_actor_id', 'post_id'])
        .doUpdateSet({
          furthest_progress: sql<number>`greatest(greenfield_article_reading_progress.furthest_progress, excluded.furthest_progress)`,
          furthest_block_index: sql<number>`greatest(greenfield_article_reading_progress.furthest_block_index, excluded.furthest_block_index)`,
          block_count: sql<number>`excluded.block_count`,
          finished: sql<boolean>`greenfield_article_reading_progress.finished or excluded.finished`,
          finished_at: sql<Date | null>`coalesce(greenfield_article_reading_progress.finished_at, excluded.finished_at)`,
          reading_seconds: sql<number>`greenfield_article_reading_progress.reading_seconds + excluded.reading_seconds`,
          updated_at: sql<Date>`excluded.updated_at`,
        }))
      .execute()
    const row = await this.ownRow(readerActorId, postId)
    if (!row) throw domainError('NOT_FOUND', 'Post article not found')
    return progressDto(row)
  }

  async getOwnProgress(readerActorId: string, postId: string): Promise<ArticleReadingProgressDto> {
    // @atlas-reads posts greenfield_article_reading_progress
    const post = await this.posts.getById(postId, readerActorId)
    if (!post || post.kind !== 'article') throw domainError('NOT_FOUND', 'Post article not found')
    const row = await this.ownRow(readerActorId, postId)
    if (!row) throw domainError('NOT_FOUND', 'No reading progress recorded for this article')
    return progressDto(row)
  }

  async statsForArticle(authorActorId: string, postId: string): Promise<ArticleReadingStatsDto> {
    // @atlas-reads posts greenfield_article_reading_progress
    await this.assertOwnArticle(authorActorId, postId)
    const result = await sql<AggregateRow>`
      SELECT count(*)::text AS unique_readers,
        count(*) FILTER (WHERE finished)::text AS reads_finished,
        coalesce(avg(furthest_progress), 0)::text AS average_progress,
        coalesce(avg(reading_seconds), 0)::text AS average_seconds,
        coalesce(sum(reading_seconds), 0)::text AS total_seconds,
        min(created_at) AS tracking_since
      FROM greenfield_article_reading_progress
      WHERE post_id = ${postId} AND reader_actor_id <> ${authorActorId}`.execute(this.db)
    return statsDto(postId, result.rows[0])
  }

  async statsForAuthor(authorActorId: string): Promise<AuthorArticleReadingStatsDto> {
    // @atlas-reads posts greenfield_article_reading_progress
    const perArticle = await sql<PerArticleRow>`
      SELECT p.id AS post_id,
        count(pr.reader_actor_id)::text AS unique_readers,
        count(pr.reader_actor_id) FILTER (WHERE pr.finished)::text AS reads_finished,
        coalesce(avg(pr.furthest_progress), 0)::text AS average_progress,
        coalesce(avg(pr.reading_seconds), 0)::text AS average_seconds,
        coalesce(sum(pr.reading_seconds), 0)::text AS total_seconds,
        min(pr.created_at) AS tracking_since
      FROM posts p
      LEFT JOIN greenfield_article_reading_progress pr
        ON pr.post_id = p.id AND pr.reader_actor_id <> ${authorActorId}
      WHERE p.author_actor_id = ${authorActorId} AND p.kind = 'article' AND p.deleted_at IS NULL
      GROUP BY p.id, p.created_at
      ORDER BY p.created_at DESC`.execute(this.db)
    const articles = perArticle.rows.map(row => statsDto(row.post_id, row))
    const totalsResult = await sql<AggregateRow & {finished_readers: string}>`
      SELECT count(DISTINCT pr.reader_actor_id)::text AS unique_readers,
        count(DISTINCT pr.reader_actor_id) FILTER (WHERE pr.finished)::text AS finished_readers,
        count(*) FILTER (WHERE pr.finished)::text AS reads_finished,
        coalesce(avg(pr.furthest_progress), 0)::text AS average_progress,
        coalesce(avg(pr.reading_seconds), 0)::text AS average_seconds,
        coalesce(sum(pr.reading_seconds), 0)::text AS total_seconds,
        min(pr.created_at) AS tracking_since
      FROM greenfield_article_reading_progress pr
      INNER JOIN posts p ON p.id = pr.post_id
      WHERE p.author_actor_id = ${authorActorId} AND p.kind = 'article' AND p.deleted_at IS NULL
        AND pr.reader_actor_id <> ${authorActorId}`.execute(this.db)
    const totals = statsDto('', totalsResult.rows[0])
    return {
      articles,
      totals: {
        uniqueReaders: totals.uniqueReaders,
        readsFinished: totals.readsFinished,
        finishRate: totals.uniqueReaders > 0 ? Number(totalsResult.rows[0]?.finished_readers ?? 0) / totals.uniqueReaders : 0,
        averageFurthestProgress: totals.averageFurthestProgress,
        averageReadingSeconds: totals.averageReadingSeconds,
        totalReadingSeconds: totals.totalReadingSeconds,
      },
    }
  }

  private async ownRow(readerActorId: string, postId: string): Promise<ProgressRow | undefined> {
    return this.db
      .selectFrom('greenfield_article_reading_progress')
      .selectAll()
      .where('reader_actor_id', '=', readerActorId)
      .where('post_id', '=', postId)
      .executeTakeFirst()
  }

  private async assertOwnArticle(authorActorId: string, postId: string): Promise<void> {
    const post = await this.db
      .selectFrom('posts')
      .select(['id', 'author_actor_id', 'kind'])
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    // Non-authors get the same answer as a missing article: the stats
    // endpoint never confirms anything about somebody else's article.
    if (!post || post.author_actor_id !== authorActorId || post.kind !== 'article') {
      throw domainError('NOT_FOUND', 'Article reading stats not found')
    }
  }
}

type AggregateRow = {
  unique_readers: string
  reads_finished: string
  average_progress: string
  average_seconds: string
  total_seconds: string
  tracking_since: Date | null
}

type PerArticleRow = AggregateRow & {post_id: string}

function statsDto(postId: string, row: AggregateRow | undefined): ArticleReadingStatsDto {
  const uniqueReaders = Number(row?.unique_readers ?? 0)
  const readsFinished = Number(row?.reads_finished ?? 0)
  return {
    postId,
    uniqueReaders,
    readsFinished,
    finishRate: uniqueReaders > 0 ? readsFinished / uniqueReaders : 0,
    averageFurthestProgress: Number(row?.average_progress ?? 0),
    averageReadingSeconds: Number(row?.average_seconds ?? 0),
    totalReadingSeconds: Number(row?.total_seconds ?? 0),
    progressTrackingSince: row?.tracking_since ? new Date(row.tracking_since).toISOString() : null,
  }
}

function progressDto(row: ProgressRow): ArticleReadingProgressDto {
  return {
    postId: row.post_id,
    progress: row.furthest_progress,
    furthestBlockIndex: row.furthest_block_index,
    blockCount: row.block_count,
    finished: row.finished,
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    readingSeconds: row.reading_seconds,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  }
}

function validateProgressInput(input: ArticleReadingProgressInput): {
  progress: number
  furthestBlockIndex: number
  readingSeconds: number
} {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw domainError('VALIDATION_FAILED', 'progress report must be an object')
  }
  const progress = input.progress
  if (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1) {
    throw domainError('VALIDATION_FAILED', 'progress must be a number between 0 and 1')
  }
  let furthestBlockIndex = 0
  if (input.furthestBlockIndex !== undefined) {
    if (!Number.isInteger(input.furthestBlockIndex) || input.furthestBlockIndex < 0) {
      throw domainError('VALIDATION_FAILED', 'furthestBlockIndex must be a non-negative integer')
    }
    furthestBlockIndex = input.furthestBlockIndex
  }
  let readingSeconds = 0
  if (input.readingTimeDeltaSeconds !== undefined) {
    if (!Number.isInteger(input.readingTimeDeltaSeconds)
      || input.readingTimeDeltaSeconds < 0
      || input.readingTimeDeltaSeconds > ARTICLE_READING_DELTA_MAX_SECONDS) {
      throw domainError(
        'VALIDATION_FAILED',
        `readingTimeDeltaSeconds must be an integer between 0 and ${ARTICLE_READING_DELTA_MAX_SECONDS}`,
      )
    }
    readingSeconds = input.readingTimeDeltaSeconds
  }
  return {progress, furthestBlockIndex, readingSeconds}
}
