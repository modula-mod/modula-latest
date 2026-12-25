import {randomUUID} from 'node:crypto'
import type {
  ArticleSeriesDetailDto,
  ArticleSeriesDto,
  CreateArticleSeriesInput,
  PostArticleSeriesRefDto,
  SetArticleSeriesItemsInput,
  UpdateArticleSeriesInput,
} from '@modula/api-contracts'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'
import {ProfileRepository} from '../profiles/repository.js'
import {PostRepository} from './repository.js'

type SeriesRow = Database['greenfield_article_series']

export const ARTICLE_SERIES_TITLE_MAX = 200
export const ARTICLE_SERIES_DESCRIPTION_MAX = 2000
export const ARTICLE_SERIES_ITEMS_MAX = 100

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'Series title must be text')
  const title = value.normalize('NFKC').trim()
  if (!title || title.length > ARTICLE_SERIES_TITLE_MAX) {
    throw domainError('VALIDATION_FAILED', `Series title must contain 1-${ARTICLE_SERIES_TITLE_MAX} characters`)
  }
  return title
}

function normalizeDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'Series description must be text')
  const description = value.normalize('NFKC').trim()
  if (description.length > ARTICLE_SERIES_DESCRIPTION_MAX) {
    throw domainError('VALIDATION_FAILED', `Series description must contain at most ${ARTICLE_SERIES_DESCRIPTION_MAX} characters`)
  }
  return description === '' ? null : description
}

/**
 * Author series (A-S2, migration 194): an author-owned, explicitly
 * ordered collection of their own article posts — the publishing
 * structure the audit found missing (saved collections are a reader's
 * bookmark shelves, a different thing).
 *
 * Visibility rule: a series read never widens an article's audience.
 * Every item is resolved through PostRepository.getById, which runs the
 * same post.read policy as opening the article directly; items the
 * viewer may not read are omitted entirely (no title, no excerpt, no
 * placeholder), and prev/next navigation in the article payload is
 * computed over the viewer-readable items only, so an only-me or
 * followers-only article cannot leak through a public series.
 */
export class ArticleSeriesService {
  private readonly posts: PostRepository
  private readonly profiles: ProfileRepository

  constructor(
    private readonly db: ModulaDb,
    config: AppConfig,
  ) {
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.profiles = new ProfileRepository(db)
  }

  async createSeries(actorId: string, input: CreateArticleSeriesInput): Promise<ArticleSeriesDto> {
    const title = normalizeTitle(input?.title)
    const description = normalizeDescription(input?.description)
    const now = new Date()
    const seriesId = randomUUID()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_article_series')
        .values({
          series_id: seriesId,
          author_actor_id: actorId,
          title,
          description,
          version: 1,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        })
        .execute()
      await new AuditRepository(trx).append('article-series.created', {title}, {
        type: 'articleSeries', id: seriesId, actorId,
      })
    })
    const created = await this.getSeriesRow(seriesId)
    if (!created) throw new Error('Failed to load created series')
    return this.toDto(created, 0)
  }

  /** Series of one author, newest first. Null when the profile itself is not visible to the viewer. */
  async listForHandle(handle: string, viewerActorId: string | null): Promise<ArticleSeriesDto[] | null> {
    const profile = await this.profiles.getByHandle(handle, viewerActorId)
    if (!profile) return null
    const actor = await this.db
      .selectFrom('profiles')
      .select('actor_id')
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()
    const rows = await this.db
      .selectFrom('greenfield_article_series')
      .selectAll()
      .where('author_actor_id', '=', actor.actor_id)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('series_id', 'desc')
      .execute()
    const result: ArticleSeriesDto[] = []
    for (const row of rows) {
      result.push(this.toDto(row, await this.visibleItemCount(row.series_id, viewerActorId)))
    }
    return result
  }

  async getSeries(seriesId: string, viewerActorId: string | null): Promise<ArticleSeriesDetailDto> {
    const row = await this.getSeriesRow(seriesId)
    if (!row) throw domainError('NOT_FOUND', 'Series not found')
    const itemRows = await this.db
      .selectFrom('greenfield_article_series_items')
      .select(['post_id', 'position'])
      .where('series_id', '=', seriesId)
      .orderBy('position', 'asc')
      .execute()
    const items: ArticleSeriesDetailDto['items'] = []
    for (const item of itemRows) {
      const post = await this.posts.getById(item.post_id, viewerActorId)
      if (post) items.push({position: item.position, post})
    }
    return {...this.toDto(row, items.length), items}
  }

  async updateSeries(actorId: string, seriesId: string, input: UpdateArticleSeriesInput): Promise<ArticleSeriesDto> {
    const row = await this.requireOwnedSeries(actorId, seriesId)
    if (row.version !== input?.expectedVersion) throw domainError('CONFLICT', 'Series version conflict')
    const hasTitle = input.title !== undefined
    const hasDescription = input.description !== undefined
    if (!hasTitle && !hasDescription) throw domainError('VALIDATION_FAILED', 'Nothing to update')
    const title = hasTitle ? normalizeTitle(input.title) : row.title
    const description = hasDescription ? normalizeDescription(input.description) : row.description
    const now = new Date()
    const nextVersion = row.version + 1
    await this.db.transaction().execute(async trx => {
      const updated = await trx
        .updateTable('greenfield_article_series')
        .set({title, description, version: nextVersion, updated_at: now})
        .where('series_id', '=', seriesId)
        .where('version', '=', row.version)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (Number(updated.numUpdatedRows ?? 0) !== 1) throw domainError('CONFLICT', 'Series version conflict')
      await new AuditRepository(trx).append('article-series.updated', {expectedVersion: input.expectedVersion}, {
        type: 'articleSeries', id: seriesId, actorId,
      })
    })
    const updated = await this.getSeriesRow(seriesId)
    if (!updated) throw domainError('NOT_FOUND', 'Series not found')
    return this.toDto(updated, await this.visibleItemCount(seriesId, actorId))
  }

  async deleteSeries(actorId: string, seriesId: string): Promise<void> {
    const row = await this.requireOwnedSeries(actorId, seriesId)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_article_series')
        .set({deleted_at: now, updated_at: now, version: row.version + 1})
        .where('series_id', '=', seriesId)
        .where('deleted_at', 'is', null)
        .execute()
      await new AuditRepository(trx).append('article-series.deleted', {}, {
        type: 'articleSeries', id: seriesId, actorId,
      })
    })
  }

  /**
   * Replace membership + order atomically: the payload is the full
   * ordered list of post ids (position = index). Only the author's own
   * article posts may be listed.
   */
  async setItems(actorId: string, seriesId: string, input: SetArticleSeriesItemsInput): Promise<ArticleSeriesDetailDto> {
    const row = await this.requireOwnedSeries(actorId, seriesId)
    const postIds = input?.postIds
    if (!Array.isArray(postIds) || postIds.some(id => typeof id !== 'string')) {
      throw domainError('VALIDATION_FAILED', 'postIds must be an array of post ids')
    }
    if (postIds.length > ARTICLE_SERIES_ITEMS_MAX) {
      throw domainError('VALIDATION_FAILED', `A series supports at most ${ARTICLE_SERIES_ITEMS_MAX} articles`)
    }
    if (new Set(postIds).size !== postIds.length) {
      throw domainError('VALIDATION_FAILED', 'A series cannot list the same article twice')
    }
    if (postIds.length > 0) {
      const posts = await this.db
        .selectFrom('posts')
        .select(['id', 'author_actor_id', 'kind'])
        .where('id', 'in', postIds)
        .where('deleted_at', 'is', null)
        .execute()
      const byId = new Map(posts.map(post => [post.id, post]))
      for (const postId of postIds) {
        const post = byId.get(postId)
        if (!post) throw domainError('NOT_FOUND', 'One or more articles were not found')
        if (post.author_actor_id !== actorId) {
          throw domainError('FORBIDDEN', 'Only your own articles can be added to a series')
        }
        if (post.kind !== 'article') {
          throw domainError('VALIDATION_FAILED', 'Only article posts can be added to a series')
        }
      }
    }
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.deleteFrom('greenfield_article_series_items').where('series_id', '=', seriesId).execute()
      for (const [position, postId] of postIds.entries()) {
        await trx
          .insertInto('greenfield_article_series_items')
          .values({series_id: seriesId, post_id: postId, position, created_at: now})
          .execute()
      }
      await trx
        .updateTable('greenfield_article_series')
        .set({version: row.version + 1, updated_at: now})
        .where('series_id', '=', seriesId)
        .execute()
      await new AuditRepository(trx).append('article-series.items-set', {itemCount: postIds.length}, {
        type: 'articleSeries', id: seriesId, actorId,
      })
    })
    return this.getSeries(seriesId, actorId)
  }

  /**
   * Series memberships of one article, for the article payload. With
   * `withNavigation`, previous/next are the nearest items the viewer may
   * read in each direction (never an unreadable article's id).
   */
  async refsForPost(
    postId: string,
    viewerActorId: string | null,
    options: {withNavigation?: boolean} = {},
  ): Promise<PostArticleSeriesRefDto[]> {
    const memberships = await this.db
      .selectFrom('greenfield_article_series_items as item')
      .innerJoin('greenfield_article_series as series', 'series.series_id', 'item.series_id')
      .select(['series.series_id', 'series.title', 'item.position'])
      .where('item.post_id', '=', postId)
      .where('series.deleted_at', 'is', null)
      .orderBy('series.created_at', 'asc')
      .orderBy('series.series_id', 'asc')
      .execute()
    const refs: PostArticleSeriesRefDto[] = []
    for (const membership of memberships) {
      const ref: PostArticleSeriesRefDto = {
        seriesId: membership.series_id,
        title: membership.title,
        position: membership.position,
      }
      if (options.withNavigation) {
        const siblings = await this.db
          .selectFrom('greenfield_article_series_items')
          .select(['post_id', 'position'])
          .where('series_id', '=', membership.series_id)
          .orderBy('position', 'asc')
          .execute()
        let previousPostId: string | null = null
        let nextPostId: string | null = null
        for (const sibling of siblings) {
          if (sibling.post_id === postId) continue
          const readable = await this.posts.getById(sibling.post_id, viewerActorId)
          if (!readable) continue
          if (sibling.position < membership.position) previousPostId = sibling.post_id
          if (sibling.position > membership.position && nextPostId === null) nextPostId = sibling.post_id
        }
        ref.previousPostId = previousPostId
        ref.nextPostId = nextPostId
      }
      refs.push(ref)
    }
    return refs
  }

  private async getSeriesRow(seriesId: string): Promise<SeriesRow | undefined> {
    return this.db
      .selectFrom('greenfield_article_series')
      .selectAll()
      .where('series_id', '=', seriesId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
  }

  private async requireOwnedSeries(actorId: string, seriesId: string): Promise<SeriesRow> {
    const row = await this.getSeriesRow(seriesId)
    if (!row) throw domainError('NOT_FOUND', 'Series not found')
    if (row.author_actor_id !== actorId) {
      throw domainError('FORBIDDEN', 'Only the series author can change it')
    }
    return row
  }

  /**
   * Count of items the viewer can see in list views: public articles,
   * plus the author's own at any audience. (The detail read is exact —
   * it resolves every item through the post read policy; the list count
   * is the cheap SQL approximation of the same rule and never counts an
   * article the viewer could not open from the author's public list.)
   */
  private async visibleItemCount(seriesId: string, viewerActorId: string | null): Promise<number> {
    const row = await this.db
      .selectFrom('greenfield_article_series_items as item')
      .innerJoin('posts', 'posts.id', 'item.post_id')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('item.series_id', '=', seriesId)
      .where('posts.deleted_at', 'is', null)
      .where(eb => viewerActorId
        ? eb.or([
            eb('posts.audience', '=', 'public'),
            eb('posts.author_actor_id', '=', viewerActorId),
          ])
        : eb('posts.audience', '=', 'public'))
      .executeTakeFirstOrThrow()
    return Number(row.count)
  }

  private toDto(row: SeriesRow, articleCount: number): ArticleSeriesDto {
    return {
      id: row.series_id,
      authorActorId: row.author_actor_id,
      title: row.title,
      ...(row.description ? {description: row.description} : {}),
      articleCount,
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }
}
