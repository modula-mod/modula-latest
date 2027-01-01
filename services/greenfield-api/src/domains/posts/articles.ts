import {createHash, randomUUID} from 'node:crypto'
import type {ArticleBlock, ArticleEmbedDto, PostArticleDto, PostArticlePatchInput} from '@modula/api-contracts'
import type {Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {toDto as attachmentDto} from '../attachments/service.js'
import {AuditRepository} from '../audit/repository.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {
  articleEmbedPostIds,
  excerptFor,
  normalizeArticleInput,
  renderArticleHtml,
  type NormalizedArticleInput,
} from './article-content.js'
import {normalizeArticleTags} from './article-tags.js'
import {ArticleCoAuthorService} from './co-authors.js'
import {PostRepository} from './repository.js'
import {ArticleSeriesService} from './series.js'
import type {PostWriteContext} from './writes.js'

type DbTransaction = Transaction<Database>
type PostArticleRow = Database['greenfield_post_articles']

export type PostArticleRequestContext = PostWriteContext & {accountId?: string | null}

/**
 * Best available reader identity for view recording (A-S4). `ip` and
 * `userAgent` are only used to derive the anonymous dedup key — the raw
 * values are never stored.
 */
export type ArticleViewContext = {ip?: string | null; userAgent?: string | null}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/**
 * Post articles (P12, migration 156). The article itself is created
 * inline with its post (POST /v1/posts with `article`); this service
 * owns the read and the update. Since A-S6 (migration 204) the update
 * is open to the author and to ACCEPTED co-authors; publishing,
 * audience changes and deletion remain owner-only. Creation inserts
 * from the post write service, inside the same transaction, via
 * persistArticle.
 *
 * An article edit updates the article row AND posts.text (the derived
 * plain-text body) in one transaction, bumps both versions, and publishes
 * the existing post.updated event — no new event type, so the event
 * registry is untouched. The post edit endpoint (PATCH /v1/posts/:id)
 * refuses article posts and points at PATCH /v1/posts/:id/article.
 *
 * Reads through getArticle also record an aggregate view count
 * (A-S4, migration 198 — see recordArticleView) and expose the total
 * to the author only, as PostArticleDto.viewCount.
 */
export class PostArticleService {
  private readonly posts: PostRepository
  private readonly series: ArticleSeriesService
  private readonly coAuthors: ArticleCoAuthorService
  private readonly publicApiUrl: string

  constructor(
    private readonly db: ModulaDb,
    config: AppConfig,
  ) {
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.series = new ArticleSeriesService(db, config)
    this.coAuthors = new ArticleCoAuthorService(db)
    this.publicApiUrl = config.publicApiUrl
  }

  async getArticle(
    postId: string,
    viewerActorId: string | null,
    viewContext: ArticleViewContext = {},
  ): Promise<PostArticleDto> {
    const post = await this.posts.getById(postId, viewerActorId)
    if (!post || post.kind !== 'article') throw domainError('NOT_FOUND', 'Post article not found')
    const row = await this.db
      .selectFrom('greenfield_post_articles')
      .selectAll()
      .where('post_id', '=', postId)
      .executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Post article not found')
    const author = await this.db
      .selectFrom('posts')
      .select('author_actor_id')
      .where('id', '=', postId)
      .executeTakeFirst()
    const isAuthor = viewerActorId !== null && author?.author_actor_id === viewerActorId
    // A read that reached this point is authorised (getById applied the
    // post.read policy), so it counts as a view — recorded after the
    // article row is known to exist, never for a 404.
    await this.recordArticleView(postId, viewerActorId, isAuthor, viewContext)
    const viewCount = isAuthor ? await this.articleViewCount(postId) : undefined
    return this.articleDto(row, viewerActorId, viewCount)
  }

  /**
   * Article view counting (A-S4, migration 198) — an aggregate counter
   * only, following the codebase's existing view-tracking pattern
   * (greenfield_creator_post_views, migration 134):
   *
   * - DEDUP: one view per viewer per article per UTC day. The
   *   UNIQUE(viewer_key, post_id, viewed_date) constraint is the dedup;
   *   ingestion inserts ON CONFLICT DO NOTHING, so re-opening the
   *   article, a retry, or a double-send can never inflate the count.
   *   viewed_date is the UTC date the server received the read — no
   *   client timestamp is accepted.
   * - IDENTITY: a signed-in reader's key is `actor:<actorId>`. An
   *   anonymous reader has no actor, so the key is
   *   `anon:<sha256(ip + user-agent)>` — the best identity available on
   *   a public read. The raw IP and user-agent are never stored, only
   *   the hash, and only so the same anonymous reader re-opening the
   *   article on the same day dedups like a signed-in one.
   * - AUTHOR'S OWN VIEWS are never recorded, matching migration 134's
   *   rule for post views (and the insights rule that excludes the
   *   author's own likes/reactions/comments): an author re-reading or
   *   previewing their own article must not inflate its count.
   * - PRIVACY / SCOPE: viewer_key exists only for dedup. No endpoint
   *   returns per-viewer rows, and nothing about the read beyond the
   *   day is kept — no progress, position, completion or reading
   *   history. That stays true to the reading domain's documented
   *   decision (src/domains/reading/service.ts, finds 425/426: modula
   *   does not record reading progress); this is a count of reads, not
   *   a record of reading.
   * - FAILURE: recording is best-effort. A stats write must never fail
   *   an authorised article read, so errors are swallowed here.
   */
  private async recordArticleView(
    postId: string,
    viewerActorId: string | null,
    isAuthor: boolean,
    viewContext: ArticleViewContext,
  ): Promise<void> {
    if (isAuthor) return
    let viewerKey: string | null = null
    if (viewerActorId) {
      viewerKey = `actor:${viewerActorId}`
    } else if (viewContext.ip) {
      const digest = createHash('sha256')
        .update(`${viewContext.ip}\n${viewContext.userAgent ?? ''}`)
        .digest('hex')
      viewerKey = `anon:${digest}`
    }
    if (!viewerKey) return
    const viewedDate = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
    try {
      await this.db
        .insertInto('greenfield_article_views')
        .values({
          view_id: randomUUID(),
          post_id: postId,
          viewer_key: viewerKey,
          viewed_date: viewedDate,
          created_at: new Date(),
        })
        .onConflict(oc => oc.columns(['viewer_key', 'post_id', 'viewed_date']).doNothing())
        .execute()
    } catch {
      // Best-effort by design (see above): the read has already been
      // authorised and must not fail because counting did.
    }
  }

  private async articleViewCount(postId: string): Promise<number> {
    const row = await this.db
      .selectFrom('greenfield_article_views')
      .select(eb => eb.fn.countAll<number>().as('count'))
      .where('post_id', '=', postId)
      .executeTakeFirstOrThrow()
    return Number(row.count)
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
    if (post.kind !== 'article') {
      throw domainError('VALIDATION_FAILED', 'Only article posts carry an article')
    }
    // A-S6 co-authoring: the author and ACCEPTED co-authors may edit the
    // article content. Publishing, audience changes and deletion stay
    // owner-only in PostWriteService — co-authorship grants no access
    // to those paths.
    if (post.author_actor_id !== actorId && !(await this.coAuthors.isAcceptedCoAuthor(postId, actorId))) {
      throw domainError('FORBIDDEN', 'Only the post author or an accepted co-author can edit its article')
    }
    if (post.author_actor_id !== actorId && !(await this.posts.getById(postId, actorId))) {
      throw domainError('NOT_FOUND', 'Post article not found')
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
    // Find 414: only a changed body is revalidated for embeds. An
    // untouched body may hold an embed that has since been deleted or
    // blocked; that reads as a tombstone, it does not block a title fix.
    if (hasBody) await assertEmbedsReadable(this.posts, normalized.body, actorId, postId)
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
      ...(row.body as ArticleBlock[])
        .filter((block): block is Extract<ArticleBlock, {type: 'video'}> => block.type === 'video')
        .flatMap(block => (block.attachmentId ? [block.attachmentId] : [])),
    ])
    await this.db.transaction().execute(async trx => {
      if (post.author_actor_id !== actorId) {
        const accepted = await trx.selectFrom('greenfield_article_co_authors').select('post_id')
          .where('post_id', '=', postId).where('co_author_actor_id', '=', actorId)
          .where('status', '=', 'accepted').forShare().executeTakeFirst()
        if (!accepted) throw domainError('FORBIDDEN', 'Co-author access ended')
      }
      await assertArticleAttachments(trx, normalized.imageAttachmentIds, accountId, 'image', alreadyAttached)
      await assertArticleAttachments(trx, normalized.videoAttachmentIds, accountId, 'video', alreadyAttached)
      await markArticleAttachmentsAttached(trx, normalized.imageAttachmentIds, accountId, now)
      await markArticleAttachmentsAttached(trx, normalized.videoAttachmentIds, accountId, now)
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

  private async articleDto(row: PostArticleRow, viewerActorId: string | null, viewCount?: number): Promise<PostArticleDto> {
    const body = row.body as ArticleBlock[]
    const imageAttachmentIds = [
      ...(row.header_image_attachment_id ? [row.header_image_attachment_id] : []),
      ...body
        .filter((block): block is Extract<ArticleBlock, {type: 'image'}> => block.type === 'image')
        .flatMap(block => (block.attachmentId ? [block.attachmentId] : [])),
    ]
    const videoAttachmentIds = body
      .filter((block): block is Extract<ArticleBlock, {type: 'video'}> => block.type === 'video')
      .flatMap(block => (block.attachmentId ? [block.attachmentId] : []))
    const urls = await this.attachmentUrls([...new Set([...imageAttachmentIds, ...videoAttachmentIds])])
    const headerImageUrl = row.header_image_attachment_id
      ? urls.get(row.header_image_attachment_id)
      : undefined
    // Find 226: native block renderers cannot read renderedHtml, so the
    // URLs already resolved for it and the header also go out as a map.
    // Blocks themselves stay raw (attachmentId XOR url on input).
    // A-S3: video attachments resolve into their own `videoUrls` map
    // under the same rule — the two maps never mix kinds.
    const urlsFor = (ids: string[]) => {
      const entries = ids.filter(id => urls.has(id)).map(id => [id, urls.get(id) as string] as const)
      return entries.length > 0 ? Object.fromEntries(entries) : undefined
    }
    const imageUrls = urlsFor([...new Set(imageAttachmentIds)])
    const videoUrls = urlsFor([...new Set(videoAttachmentIds)])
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
    // Find 414: resolve every embed for THIS viewer, now. getById is
    // the ordinary post read, so audience, blocks either way and
    // deletion are the same policy a direct read gets; anything it
    // refuses becomes the one neutral tombstone.
    const embeds: ArticleEmbedDto[] = await Promise.all(articleEmbedPostIds(body).map(async embedPostId => {
      const post = embedPostId === row.post_id ? null : await this.posts.getById(embedPostId, viewerActorId)
      return post
        ? {postId: embedPostId, state: 'available' as const, post}
        : {postId: embedPostId, state: 'unavailable' as const}
    }))
    const embedById = new Map(embeds.map(embed => [embed.postId, embed]))
    return {
      postId: row.post_id,
      coAuthors: await this.coAuthors.acceptedByline(row.post_id),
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
      videoUrls,
      embeds,
      renderedHtml: renderArticleHtml(body, id => urls.get(id), id => embedById.get(id)),
      // A-S4: only ever set for the author (see getArticle); the field
      // is omitted entirely for everyone else, never sent as 0 or null.
      ...(viewCount !== undefined ? {viewCount} : {}),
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
 * transaction. Attachments are validated (owned, ready, kind matching
 * the block — image attachments for image blocks, video attachments
 * for video blocks) and marked attached so they cannot be bound to a
 * second post — the same treatment post content attachments get.
 */
export async function persistArticle(
  trx: DbTransaction,
  input: {postId: string; accountId: string; article: NormalizedArticleInput; now: Date},
): Promise<void> {
  const {postId, accountId, article, now} = input
  await assertArticleAttachments(trx, article.imageAttachmentIds, accountId, 'image')
  await assertArticleAttachments(trx, article.videoAttachmentIds, accountId, 'video')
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
  await markArticleAttachmentsAttached(trx, article.videoAttachmentIds, accountId, now)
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
  kind: 'image' | 'video',
  alreadyAttachedIds: Set<string> = new Set(),
): Promise<void> {
  if (attachmentIds.length === 0) return
  const noun = kind === 'video' ? 'videos' : 'images'
  const rows = await trx
    .selectFrom('attachments')
    .select(['attachment_id', 'owner_account_id', 'status', 'kind', 'attached_at'])
    .where('attachment_id', 'in', attachmentIds)
    .forUpdate()
    .execute()
  if (rows.length !== attachmentIds.length) {
    throw domainError('VALIDATION_FAILED', `One or more article ${noun} are unavailable`)
  }
  for (const row of rows) {
    // A collaborator may keep an already bound attachment from this exact
    // article. Every new binding still requires the editor's own media.
    if (row.owner_account_id !== accountId && !(row.attached_at && alreadyAttachedIds.has(row.attachment_id))) {
      throw domainError('FORBIDDEN', 'Cross-account attachment binding denied')
    }
    if (row.kind !== kind) throw domainError('VALIDATION_FAILED', `Article ${noun} must be ${noun}`)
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

/**
 * Find 414, write side: the author must currently be able to read every
 * post they embed, and an article cannot embed itself. The refusal is
 * the same for missing, private and blocked, so the write path is not an
 * existence oracle either.
 */
export async function assertEmbedsReadable(
  posts: PostRepository,
  body: ArticleBlock[],
  actorId: string,
  ownPostId?: string,
): Promise<void> {
  for (const embedPostId of articleEmbedPostIds(body)) {
    if (embedPostId === ownPostId || !(await posts.getById(embedPostId, actorId))) {
      throw domainError('VALIDATION_FAILED', 'An embedded post is unavailable')
    }
  }
}
