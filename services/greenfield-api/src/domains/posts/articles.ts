import type {ArticleBlock, PostArticleDto, PostArticlePatchInput} from '@modula/api-contracts'
import type {Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {toDto as attachmentDto} from '../attachments/service.js'
import {AuditRepository} from '../audit/repository.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {
  excerptFor,
  normalizeArticleInput,
  renderArticleHtml,
  type NormalizedArticleInput,
} from './article-content.js'
import {normalizeArticleTags} from './article-tags.js'
import {PostRepository} from './repository.js'
import {ArticleSeriesService} from './series.js'
import type {PostWriteContext} from './writes.js'

type DbTransaction = Transaction<Database>
type PostArticleRow = Database['greenfield_post_articles']

export type PostArticleRequestContext = PostWriteContext & {accountId?: string | null}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/**
 * Post articles (P12, migration 156). The article itself is created
 * inline with its post (POST /v1/posts with `article`); this service
 * owns the read and the author-only update. Creation inserts from the
 * post write service, inside the same transaction, via persistArticle.
 *
 * An article edit updates the article row AND posts.text (the derived
 * plain-text body) in one transaction, bumps both versions, and publishes
 * the existing post.updated event — no new event type, so the event
 * registry is untouched. The post edit endpoint (PATCH /v1/posts/:id)
 * refuses article posts and points at PATCH /v1/posts/:id/article.
 */
export class PostArticleService {
  private readonly posts: PostRepository
  private readonly series: ArticleSeriesService
  private readonly publicApiUrl: string

  constructor(
    private readonly db: ModulaDb,
    config: AppConfig,
  ) {
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.series = new ArticleSeriesService(db, config)
    this.publicApiUrl = config.publicApiUrl
  }

  async getArticle(postId: string, viewerActorId: string | null): Promise<PostArticleDto> {
    const post = await this.posts.getById(postId, viewerActorId)
    if (!post || post.kind !== 'article') throw domainError('NOT_FOUND', 'Post article not found')
    const row = await this.db
      .selectFrom('greenfield_post_articles')
      .selectAll()
      .where('post_id', '=', postId)
      .executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Post article not found')
    return this.articleDto(row, viewerActorId)
  }

  async updateArticle(
    actorId: string,
    postId: string,
    input: PostArticlePatchInput,
    context: PostArticleRequestContext = {},
  ): Promise<PostArticleDto> {
    const post = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    if (post.author_actor_id !== actorId) {
      throw domainError('FORBIDDEN', 'Only the post author can edit its article')
    }
    if (post.kind !== 'article') {
      throw domainError('VALIDATION_FAILED', 'Only article posts carry an article')
    }
    const row = await this.db
      .selectFrom('greenfield_post_articles')
      .selectAll()
      .where('post_id', '=', postId)
      .executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Post article not found')
    if (row.version !== input.expectedVersion) throw domainError('CONFLICT', 'Article version conflict')

    const hasTitle = input.title !== undefined
    const hasSubtitle = input.subtitle !== undefined
    const hasHeader = input.headerImageAttachmentId !== undefined
    const hasBody = input.body !== undefined
    const hasTags = input.tags !== undefined
    if (!hasTitle && !hasSubtitle && !hasHeader && !hasBody && !hasTags) {
      throw domainError('VALIDATION_FAILED', 'Nothing to update')
    }
    // A-S2: tags replace wholesale when present (an empty array clears
    // them); absent leaves the stored tags untouched.
    const nextTags = hasTags ? normalizeArticleTags(input.tags) : null
    const normalized = normalizeArticleInput({
      title: hasTitle ? input.title : row.title,
      subtitle: hasSubtitle ? input.subtitle : (row.subtitle ?? undefined),
      headerImageAttachmentId: hasHeader ? input.headerImageAttachmentId : row.header_image_attachment_id,
      body: hasBody ? input.body : (row.body as ArticleBlock[]),
    })
    if (!normalized) throw domainError('VALIDATION_FAILED', 'article must be an object')
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    const now = new Date()
    const nextArticleVersion = row.version + 1
    const nextPostVersion = post.version + 1
    // Attachments already bound to this article stay bound: re-validating
    // them must not trip the "already attached" guard — only newly added
    // images have to be unattached.
    const alreadyAttached = new Set([
      ...(row.header_image_attachment_id ? [row.header_image_attachment_id] : []),
      ...(row.body as ArticleBlock[])
        .filter((block): block is Extract<ArticleBlock, {type: 'image'}> => block.type === 'image')
        .flatMap(block => (block.attachmentId ? [block.attachmentId] : [])),
    ])
    await this.db.transaction().execute(async trx => {
      await assertArticleAttachments(trx, normalized.imageAttachmentIds, accountId, alreadyAttached)
      await markArticleAttachmentsAttached(trx, normalized.imageAttachmentIds, accountId, now)
      const updatedArticle = await trx
        .updateTable('greenfield_post_articles')
        .set({
          title: normalized.title,
          subtitle: normalized.subtitle,
          header_image_attachment_id: normalized.headerImageAttachmentId,
          body: JSON.stringify(normalized.body),
          body_text: normalized.bodyText,
          reading_time_minutes: normalized.readingTimeMinutes,
          word_count: normalized.wordCount,
          version: nextArticleVersion,
          updated_at: now,
        })
        .where('post_id', '=', postId)
        .where('version', '=', input.expectedVersion)
        .executeTakeFirst()
      if (Number(updatedArticle.numUpdatedRows ?? 0) !== 1) {
        throw domainError('CONFLICT', 'Article version conflict')
      }
      const updatedPost = await trx
        .updateTable('posts')
        .set({text: normalized.bodyText, updated_at: now, version: nextPostVersion})
        .where('id', '=', postId)
        .where('version', '=', post.version)
        .executeTakeFirst()
      if (Number(updatedPost.numUpdatedRows ?? 0) !== 1) {
        throw domainError('CONFLICT', 'Post version conflict')
      }
      if (nextTags) {
        await trx.deleteFrom('greenfield_post_article_tags').where('post_id', '=', postId).execute()
        for (const tag of nextTags) {
          await trx
            .insertInto('greenfield_post_article_tags')
            .values({post_id: postId, tag, created_at: now})
            .execute()
        }
      }
      await new AuditRepository(trx).append('post.updated', {articleUpdated: true, tagsUpdated: hasTags, expectedVersion: input.expectedVersion}, {
        type: 'post', id: postId, actorId,
      })
      await new GreenfieldEventBus(trx).publish({
        eventType: 'post.updated',
        aggregateType: 'post',
        aggregateId: postId,
        aggregateVersion: nextPostVersion,
        accountId,
        actorId,
        requestId: context.requestId ?? null,
        correlationId: context.correlationId ?? context.requestId ?? null,
        visibility: post.audience === 'public' ? 'public' : 'actor',
        classification: 'internal',
        payload: {postId, actorId, audience: post.audience, sourceVersion: nextPostVersion},
        metadata: {source: 'greenfield.posts'},
        occurredAt: now,
      })
    })
    return this.getArticle(postId, actorId)
  }

  private async accountIdForActor(actorId: string): Promise<string> {
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor?.account_id) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return actor.account_id
  }

  private async articleDto(row: PostArticleRow, viewerActorId: string | null): Promise<PostArticleDto> {
    const body = row.body as ArticleBlock[]
    const attachmentIds = [
      ...(row.header_image_attachment_id ? [row.header_image_attachment_id] : []),
      ...body
        .filter((block): block is Extract<ArticleBlock, {type: 'image'}> => block.type === 'image')
        .flatMap(block => (block.attachmentId ? [block.attachmentId] : [])),
    ]
    const urls = await this.attachmentUrls([...new Set(attachmentIds)])
    const headerImageUrl = row.header_image_attachment_id
      ? urls.get(row.header_image_attachment_id)
      : undefined
    // Find 226: native block renderers cannot read renderedHtml, so the
    // URLs already resolved for it and the header also go out as a map.
    // Blocks themselves stay raw (attachmentId XOR url on input).
    const imageUrls = urls.size > 0 ? Object.fromEntries(urls) : undefined
    // A-S2: tags + series navigation. The post read policy has already
    // run for this viewer (getArticle resolves the post first), and the
    // series refs compute prev/next over viewer-readable items only.
    const tagRows = await this.db
      .selectFrom('greenfield_post_article_tags')
      .select('tag')
      .where('post_id', '=', row.post_id)
      .orderBy('tag', 'asc')
      .execute()
    const seriesRefs = await this.series.refsForPost(row.post_id, viewerActorId, {withNavigation: true})
    return {
      postId: row.post_id,
      title: row.title,
      ...(row.subtitle ? {subtitle: row.subtitle} : {}),
      headerImageUrl,
      excerpt: excerptFor(row.body_text),
      readingTimeMinutes: row.reading_time_minutes,
      wordCount: row.word_count,
      tags: tagRows.map(tagRow => tagRow.tag),
      ...(seriesRefs.length > 0 ? {series: seriesRefs} : {}),
      body,
      imageUrls,
      renderedHtml: renderArticleHtml(body, id => urls.get(id)),
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private async attachmentUrls(attachmentIds: string[]): Promise<Map<string, string>> {
    const urls = new Map<string, string>()
    if (attachmentIds.length === 0) return urls
    const rows = await this.db
      .selectFrom('attachments')
      .selectAll()
      .where('attachment_id', 'in', attachmentIds)
      .execute()
    for (const row of rows) {
      const url = attachmentDto(row, this.publicApiUrl).originalURL
      if (url) urls.set(row.attachment_id, url)
    }
    return urls
  }
}

/**
 * Create-time insert, called by PostWriteService inside the post
 * transaction. Attachments are validated (owned, ready, image) and
 * marked attached so they cannot be bound to a second post — the same
 * treatment post content attachments get.
 */
export async function persistArticle(
  trx: DbTransaction,
  input: {postId: string; accountId: string; article: NormalizedArticleInput; now: Date},
): Promise<void> {
  const {postId, accountId, article, now} = input
  await assertArticleAttachments(trx, article.imageAttachmentIds, accountId)
  await trx
    .insertInto('greenfield_post_articles')
    .values({
      post_id: postId,
      title: article.title,
      subtitle: article.subtitle,
      header_image_attachment_id: article.headerImageAttachmentId,
      body: JSON.stringify(article.body),
      body_text: article.bodyText,
      reading_time_minutes: article.readingTimeMinutes,
      word_count: article.wordCount,
      version: 1,
      created_at: now,
      updated_at: now,
    })
    .execute()
  for (const tag of article.tags) {
    await trx
      .insertInto('greenfield_post_article_tags')
      .values({post_id: postId, tag, created_at: now})
      .execute()
  }
  await markArticleAttachmentsAttached(trx, article.imageAttachmentIds, accountId, now)
}

/**
 * Exported for the draft and scheduled-post services (A-S1): an article
 * payload saved for later publication validates its images the same way
 * at save time, so a draft or scheduled post can never hold an image
 * that publication would refuse.
 */
export async function assertArticleAttachments(
  trx: DbTransaction,
  attachmentIds: string[],
  accountId: string,
  alreadyAttachedIds: Set<string> = new Set(),
): Promise<void> {
  if (attachmentIds.length === 0) return
  const rows = await trx
    .selectFrom('attachments')
    .select(['attachment_id', 'owner_account_id', 'status', 'kind', 'attached_at'])
    .where('attachment_id', 'in', attachmentIds)
    .forUpdate()
    .execute()
  if (rows.length !== attachmentIds.length) {
    throw domainError('VALIDATION_FAILED', 'One or more article images are unavailable')
  }
  for (const row of rows) {
    if (row.owner_account_id !== accountId) throw domainError('FORBIDDEN', 'Cross-account attachment binding denied')
    if (row.kind !== 'image') throw domainError('VALIDATION_FAILED', 'Article images must be images')
    if (row.status !== 'ready') throw domainError('CONFLICT', 'Attachment is not ready for publication')
    if (row.attached_at && !alreadyAttachedIds.has(row.attachment_id)) {
      throw domainError('CONFLICT', 'Attachment is already bound to another post')
    }
  }
}

async function markArticleAttachmentsAttached(
  trx: DbTransaction,
  attachmentIds: string[],
  accountId: string,
  now: Date,
): Promise<void> {
  if (attachmentIds.length === 0) return
  await trx
    .updateTable('attachments')
    .set({attached_at: now, updated_at: now})
    .where('attachment_id', 'in', attachmentIds)
    .where('owner_account_id', '=', accountId)
    .where('status', '=', 'ready')
    .execute()
}
