import {randomUUID} from 'node:crypto'
import type {CreatePostInput, PostEditHistoryDto, SocialPostDto, TightenReplyPermissionInput, UpdatePostInput} from '@modula/api-contracts'
import {sql, type Kysely, type Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {PostMediaStorage} from '../media/post-media-storage.js'
import {OutboxRepository} from '../outbox/repository.js'
import {GreenfieldPolicyEngine} from '../policy/index.js'
import {wordChanges} from '../../lib/word-diff.js'
import {ARTICLE_BODY_TEXT_MAX, LONG_POST_TEXT_MAX, POST_TEXT_MAX, normalizeArticleInput, type NormalizedArticleInput} from './article-content.js'
import {assertEmbedsReadable, persistArticle} from './articles.js'
import {normalizeDisclosures} from './disclosures.js'
import {postReplayMatches, type StoredArticleReplayRow, type StoredPostReplayRow} from './replay-identity.js'
import {PostRepository} from './repository.js'

/** P13: a post can be edited within 1 hour of posting, at most 5 times. Modula's edit is free (unlike X Premium). */
export const POST_EDIT_WINDOW_MS = 60 * 60 * 1000
export const POST_EDIT_MAX_COUNT = 5

export type PostWriteContext = {
  requestId?: string | null
  correlationId?: string | null
  /** Trusted server-side association. Never populated from the generic post body. */
  communityId?: string | null
  /** Trusted reservation identity used only by the draft publication service. */
  draftId?: string | null
  /** Trusted same-transaction finalizer for server-owned workflows such as draft publication. */
  transactionalFinalize?: (trx: Transaction<Database>, postId: string, now: Date) => Promise<void>
}

/**
 * The stored article a replay must be compared against, fetched only
 * when both sides are articles: a kind mismatch already conflicts in
 * postReplayMatches, and a missing article row for an article post
 * conflicts there too rather than replaying blind.
 */
async function storedArticleForReplay(
  exec: Kysely<Database> | Transaction<Database>,
  existing: StoredPostReplayRow & {id: string},
  articleInput: NormalizedArticleInput | null,
): Promise<StoredArticleReplayRow | undefined> {
  if (!articleInput || existing.kind !== 'article') return undefined
  return exec
    .selectFrom('greenfield_post_articles')
    .select(['title', 'header_image_attachment_id', 'body'])
    .where('post_id', '=', existing.id)
    .executeTakeFirst()
}

export class PostWriteService {
  private readonly posts: PostRepository
  private readonly audit: AuditRepository
  private readonly outbox: OutboxRepository
  private readonly mediaStorage: PostMediaStorage
  private readonly policies: GreenfieldPolicyEngine

  constructor(private readonly db: ModulaDb, config: AppConfig) {
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.audit = new AuditRepository(db)
    this.outbox = new OutboxRepository(db)
    this.mediaStorage = new PostMediaStorage(config)
    this.policies = new GreenfieldPolicyEngine(db)
  }

  async create(actorId: string, input: CreatePostInput, context: PostWriteContext = {}): Promise<SocialPostDto> {
    const text = typeof input?.text === 'string' ? input.text.trim() : ''
    const mediaInput = Array.isArray(input?.media) ? input.media : []
    const contentInput = normalizeContentInput(input?.content)
    // P12 long-form: a 10,000-character 'long' post, or a full article.
    // The article body is the content, so post text must be empty with
    // one; posts.text stores the derived plain-text body (search /
    // hashtags / trending read it unchanged). AT Protocol publishing is
    // short-form text only: long-form posts are not published out.
    const articleInput = normalizeArticleInput(input?.article)
    const requestedKind = input?.kind
    if (requestedKind !== undefined && requestedKind !== 'long') {
      throw Object.assign(new Error('Invalid post kind'), {code: 'VALIDATION_FAILED'})
    }
    const isLong = requestedKind === 'long'
    if (articleInput && isLong) {
      throw Object.assign(new Error('An article post cannot also be a long post'), {code: 'VALIDATION_FAILED'})
    }
    if (articleInput && text) {
      throw Object.assign(new Error('Post text must be empty when creating an article'), {code: 'VALIDATION_FAILED'})
    }
    if (articleInput && (mediaInput.length > 0 || contentInput.length > 0)) {
      throw Object.assign(new Error('An article carries its media in blocks, not as post media'), {code: 'VALIDATION_FAILED'})
    }
    if (input.publishToAtproto && (articleInput || isLong)) {
      throw Object.assign(new Error('AT Protocol publishing is not supported for long-form posts'), {code: 'VALIDATION_FAILED'})
    }
    const effectiveText = articleInput ? articleInput.bodyText : text
    const maxText = articleInput ? ARTICLE_BODY_TEXT_MAX : isLong ? LONG_POST_TEXT_MAX : POST_TEXT_MAX
    if ((!effectiveText && mediaInput.length === 0 && contentInput.length === 0) || effectiveText.length > maxText) {
      throw Object.assign(new Error('Invalid post text'), {code: 'VALIDATION_FAILED'})
    }
    if (mediaInput.length > 0 && contentInput.length > 0) {
      throw Object.assign(new Error('Use attachment content or legacy media, not both'), {code: 'VALIDATION_FAILED'})
    }
    if (contentInput.length > 10) {
      throw Object.assign(new Error('A post supports at most 10 attachments'), {code: 'VALIDATION_FAILED'})
    }
    if (input.publishToAtproto && (mediaInput.length > 0 || contentInput.length > 0)) {
      throw Object.assign(new Error('AT Protocol media publishing is not supported'), {
        code: 'VALIDATION_FAILED',
      })
    }
    const requestedAudience = input.audience ?? 'public'
    if (input.replyPermission !== undefined && !['everyone', 'followers', 'mentioned', 'none'].includes(input.replyPermission)) {
      throw Object.assign(new Error('Invalid reply permission'), {code: 'VALIDATION_FAILED'})
    }
    const disclosures = normalizeDisclosures(input.disclosures)
    // Find 414: the author must be able to read every post they embed,
    // checked through the same visibility/block policy as a read. This
    // stops a known private post id being planted in a public article;
    // readers are still rechecked individually at read time.
    if (articleInput) await assertEmbedsReadable(this.posts, articleInput.body, actorId)
    const feed = input.feed ?? 'following'
    const idempotencyKey = input.idempotencyKey ?? null
    if (idempotencyKey) {
      const existing = await this.db
        .selectFrom('posts')
        .select(['id', 'community_id', 'text', 'kind', 'disclosure_ai_made', 'disclosure_paid_partnership'])
        .where('author_actor_id', '=', actorId)
        .where('idempotency_key', '=', idempotencyKey)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (existing) {
        if ((existing.community_id ?? null) !== (context.communityId ?? null)) {
          throw Object.assign(new Error('Idempotency key is already bound to another post context'), {code: 'CONFLICT'})
        }
        if (!postReplayMatches(existing, await storedArticleForReplay(this.db, existing, articleInput), {
          communityId: context.communityId ?? null, effectiveText, disclosures, article: articleInput,
        })) {
          throw Object.assign(new Error('Idempotency key was reused with a different post payload'), {code: 'CONFLICT'})
        }
        const post = await this.posts.getById(existing.id, actorId)
        if (post) return post
      }
    }

    const id = randomUUID()
    const now = new Date()
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).executeTakeFirst()
    const persistedMedia = await this.mediaStorage.persistPostMedia({postId: id, media: mediaInput})
    const kind = articleInput ? 'article' : persistedMedia.length > 0 || contentInput.length > 0 ? 'media' : isLong ? 'long' : 'text'
    let replayedPostId: string | null = null
    try {
      await this.db.transaction().execute(async trx => {
        if (idempotencyKey) {
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`post-create:${actorId}:${idempotencyKey}`}, 0))`.execute(trx)
          const existing = await trx.selectFrom('posts').select(['id', 'community_id', 'text', 'kind', 'disclosure_ai_made', 'disclosure_paid_partnership'])
            .where('author_actor_id', '=', actorId).where('idempotency_key', '=', idempotencyKey)
            .where('deleted_at', 'is', null).executeTakeFirst()
          if (existing) {
            if (!postReplayMatches(existing, await storedArticleForReplay(trx, existing, articleInput), {
              communityId: context.communityId ?? null, effectiveText, disclosures, article: articleInput,
            })) {
              throw Object.assign(new Error('Idempotency key was reused with a different post payload or context'), {code: 'CONFLICT'})
            }
            replayedPostId = existing.id
            return
          }
        }
        let audience = requestedAudience
        let communityId: string | null = null
        if (context.communityId) {
          const association = await trx
            .selectFrom('greenfield_communities as community')
            .innerJoin('greenfield_community_settings as settings', 'settings.community_id', 'community.community_id')
            .innerJoin('greenfield_community_memberships as membership', join => join
              .onRef('membership.community_id', '=', 'community.community_id')
              .on('membership.actor_id', '=', actorId))
            .select([
              'community.community_id', 'community.visibility', 'community.posting_policy',
              'settings.allow_attachments', 'settings.blocked_words',
              'membership.role', 'membership.status',
            ])
            .where('community.community_id', '=', context.communityId)
            .where('community.deleted_at', 'is', null)
            .forUpdate('community')
            .executeTakeFirst()
          if (!association) throw Object.assign(new Error('Community not found'), {code: 'NOT_FOUND'})
          if (association.status !== 'active' || association.role === 'restricted') {
            throw Object.assign(new Error('Active community membership is required'), {code: 'FORBIDDEN'})
          }
          if (association.posting_policy === 'moderators' && !['owner', 'admin', 'moderator'].includes(association.role)) {
            throw Object.assign(new Error('Community posting is restricted to moderators'), {code: 'FORBIDDEN'})
          }
          if (!association.allow_attachments && (mediaInput.length > 0 || contentInput.length > 0)) {
            throw Object.assign(new Error('Attachments are disabled for this community'), {code: 'VALIDATION_FAILED'})
          }
          if (containsBlockedCommunityWord(effectiveText, association.blocked_words)) {
            throw Object.assign(new Error('Post text violates community content settings'), {code: 'VALIDATION_FAILED'})
          }
          audience = association.visibility === 'public' ? 'public' : 'private'
          communityId = association.community_id
        }
        const attachments = contentInput.length === 0 ? [] : await trx
          .selectFrom('attachments')
          .selectAll()
          .where('attachment_id', 'in', contentInput.map(item => item.attachmentId))
          .forUpdate()
          .execute()
        if (!actor?.account_id || attachments.length !== contentInput.length) {
          throw Object.assign(new Error('One or more attachments are unavailable'), {code: 'VALIDATION_FAILED'})
        }
        const byId = new Map(attachments.map(item => [item.attachment_id, item]))
        const draftReservations = contentInput.length === 0 ? [] : await trx
          .selectFrom('greenfield_post_draft_content')
          .select(['attachment_id', 'draft_id'])
          .where('attachment_id', 'in', contentInput.map(item => item.attachmentId))
          .execute()
        const reservationsByAttachment = new Map(draftReservations.map(item => [item.attachment_id, item.draft_id]))
        // P13: an attachment reserved by a pending scheduled post is just as
        // unavailable as one reserved by a draft — otherwise the direct post
        // would steal media the scheduled publish still needs.
        const scheduledReservations = contentInput.length === 0 ? [] : await trx
          .selectFrom('greenfield_scheduled_post_content as content')
          .innerJoin('greenfield_scheduled_posts as scheduled', 'scheduled.scheduled_post_id', 'content.scheduled_post_id')
          .select(['content.attachment_id'])
          .where('content.attachment_id', 'in', contentInput.map(item => item.attachmentId))
          .where('scheduled.state', '=', 'pending')
          .execute()
        const scheduledReserved = new Set(scheduledReservations.map(item => item.attachment_id))
        for (const item of contentInput) {
          const attachment = byId.get(item.attachmentId)
          if (!attachment || attachment.owner_account_id !== actor.account_id) {
            throw Object.assign(new Error('Cross-account attachment binding denied'), {code: 'FORBIDDEN'})
          }
          if (attachment.status !== 'ready' || attachment.attached_at) {
            throw Object.assign(new Error('Attachment is not ready for publication'), {code: 'CONFLICT'})
          }
          if (attachment.kind !== item.type) {
            throw Object.assign(new Error('Attachment content type mismatch'), {code: 'VALIDATION_FAILED'})
          }
          const reservedByDraft = reservationsByAttachment.get(item.attachmentId)
          if (reservedByDraft && reservedByDraft !== context.draftId) {
            throw Object.assign(new Error('Attachment is reserved by a draft'), {code: 'CONFLICT'})
          }
          if (scheduledReserved.has(item.attachmentId)) {
            throw Object.assign(new Error('Attachment is reserved by a scheduled post'), {code: 'CONFLICT'})
          }
        }
        await trx
          .insertInto('posts')
          .values({
            id,
            author_actor_id: actorId,
            kind,
            text: effectiveText,
            feed,
            audience,
            reply_permission: input.replyPermission ?? 'everyone',
            disclosure_ai_made: disclosures.aiMade,
            disclosure_paid_partnership: disclosures.paidPartnership,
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
            community_id: communityId,
            community_moderation_state: communityId ? 'visible' : null,
            community_featured_at: null,
            edited_at: null,
            edit_count: 0,
            created_at: now,
            updated_at: now,
            deleted_at: null,
            version: 1,
          })
          .execute()
        for (const [index, media] of persistedMedia.entries()) {
          await trx
            .insertInto('post_media')
            .values({
              id: media.id,
              post_id: id,
              kind: 'image',
              url: media.url,
              title: media.title,
              colour: media.colour,
              aspect_ratio: media.aspectRatio,
              alt_text: media.altText,
              sort_order: index,
              created_at: now,
              updated_at: now,
              deleted_at: null,
              version: 1,
            })
            .execute()
        }
        for (const [index, item] of contentInput.entries()) {
          await trx.insertInto('post_content').values({
            content_id: randomUUID(), post_id: id, content_type: item.type,
            attachment_id: item.attachmentId, sort_order: index,
            caption: boundedCaption(item.caption), created_at: now,
          }).execute()
          await trx.updateTable('attachments').set({attached_at: now, updated_at: now})
            .where('attachment_id', '=', item.attachmentId)
            .where('owner_account_id', '=', actor.account_id)
            .where('status', '=', 'ready')
            .execute()
        }
        if (articleInput) {
          const actorAccountId = actor?.account_id
          if (!actorAccountId) throw Object.assign(new Error('Active actor account is required'), {code: 'UNAUTHENTICATED'})
          await persistArticle(trx, {postId: id, accountId: actorAccountId, article: articleInput, now})
        }
        const outbox = new OutboxRepository(this.db)
        await outbox.enqueue(trx, {
          eventType: 'search.index.post',
          aggregateType: 'post',
          aggregateId: id,
          payload: {postId: id},
        })
        if (!communityId && audience === 'public' && input.publishToAtproto) {
          await outbox.enqueue(trx, {
            eventType: 'atproto.publish.create',
            aggregateType: 'post',
            aggregateId: id,
            payload: {
              actorId,
              localRecordType: 'post',
              localRecordId: id,
              collection: 'app.bsky.feed.post',
              record: {
                text: effectiveText,
                createdAt: now.toISOString(),
              },
            },
          })
        }
        await new AuditRepository(trx).append('post.created', {audience, feed, communityId, mediaCount: persistedMedia.length + contentInput.length}, {
          type: 'post',
          id,
          actorId,
        })
        await new GreenfieldEventBus(trx).publish({
          eventType: 'post.created',
          aggregateType: 'post',
          aggregateId: id,
          aggregateVersion: 1,
          accountId: actor?.account_id ?? null,
          actorId,
          requestId: context.requestId ?? null,
          correlationId: context.correlationId ?? context.requestId ?? null,
          idempotencyKey: idempotencyKey ? `post.create:${actorId}:${idempotencyKey}` : null,
          visibility: audience === 'public' ? 'public' : 'actor',
          classification: 'internal',
          payload: {
            postId: id,
            actorId,
            audience,
            feed,
            kind,
            mediaCount: persistedMedia.length + contentInput.length,
          },
          metadata: {
            source: 'greenfield.posts',
            activeSideEffects: ['search.index.post', input.publishToAtproto ? 'atproto.publish.create' : null].filter(Boolean),
          },
          occurredAt: now,
        })
        if (communityId) {
          await new GreenfieldEventBus(trx).publish({
            eventType: 'community.post-created',
            aggregateType: 'communityPost',
            aggregateId: id,
            aggregateVersion: 1,
            accountId: actor?.account_id ?? null,
            actorId,
            requestId: context.requestId ?? null,
            correlationId: context.correlationId ?? context.requestId ?? null,
            idempotencyKey: idempotencyKey ? `community.post.create:${communityId}:${actorId}:${idempotencyKey}` : null,
            visibility: audience === 'public' ? 'public' : 'internal',
            classification: 'internal',
            payload: {communityId, postId: id, actorId},
            metadata: {source: 'greenfield.communities'},
            occurredAt: now,
          })
        }
        await context.transactionalFinalize?.(trx, id, now)
      })
      if (replayedPostId) {
        await this.mediaStorage.removePersistedMedia(persistedMedia)
        const replayed = await this.posts.getById(replayedPostId, actorId)
        if (replayed) return replayed
        throw new Error('Failed to load idempotent post replay')
      }
    } catch (error) {
      await this.mediaStorage.removePersistedMedia(persistedMedia)
      if (idempotencyKey && (error as {code?: string})?.code === '23505') {
        const existing = await this.db.selectFrom('posts').select(['id', 'community_id', 'text', 'kind', 'disclosure_ai_made', 'disclosure_paid_partnership'])
          .where('author_actor_id', '=', actorId).where('idempotency_key', '=', idempotencyKey)
          .where('deleted_at', 'is', null).executeTakeFirst()
        if (existing) {
          if (!postReplayMatches(existing, await storedArticleForReplay(this.db, existing, articleInput), {
            communityId: context.communityId ?? null, effectiveText, disclosures, article: articleInput,
          })) {
            throw Object.assign(new Error('Idempotency key was reused with a different post payload or context'), {code: 'CONFLICT'})
          }
          const post = await this.posts.getById(existing.id, actorId)
          if (post) return post
        }
      }
      throw error
    }
    const created = await this.posts.getByIdForAuthor(id, actorId)
    if (!created) throw new Error('Failed to load created post')
    return created
  }

  async update(actorId: string, postId: string, input: UpdatePostInput, context: PostWriteContext = {}): Promise<SocialPostDto> {
    const text = (input.text ?? '').trim()
    const row = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    if (row.author_actor_id !== actorId) {
      throw Object.assign(new Error('Cannot edit another actor post'), {code: 'FORBIDDEN'})
    }
    // P12: article posts are edited through PATCH /v1/posts/:postId/article
    // (the article body is the content); long posts keep their
    // 10,000-character cap here.
    if (row.kind === 'article') {
      throw Object.assign(new Error('Edit an article with PATCH /v1/posts/:postId/article'), {code: 'VALIDATION_FAILED'})
    }
    const maxText = row.kind === 'long' ? LONG_POST_TEXT_MAX : POST_TEXT_MAX
    if (!text || text.length > maxText) {
      throw Object.assign(new Error('Invalid post text'), {code: 'VALIDATION_FAILED'})
    }
    if (row.version !== input.expectedVersion) {
      throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
    }
    // P13: edit within 1 hour of posting, at most 5 edits. The window is
    // measured from the post's creation, not from the previous edit.
    if (Date.now() - row.created_at.getTime() > POST_EDIT_WINDOW_MS) {
      throw Object.assign(new Error('Posts can only be edited within 1 hour of posting'), {code: 'CONFLICT'})
    }
    if (row.edit_count >= POST_EDIT_MAX_COUNT) {
      throw Object.assign(new Error('A post can be edited at most 5 times'), {code: 'CONFLICT'})
    }
    if (row.community_id) {
      const community = await this.db
        .selectFrom('greenfield_community_memberships as membership')
        .innerJoin('greenfield_community_settings as settings', 'settings.community_id', 'membership.community_id')
        .select(['membership.role', 'membership.status', 'settings.blocked_words'])
        .where('membership.community_id', '=', row.community_id)
        .where('membership.actor_id', '=', actorId)
        .executeTakeFirst()
      if (!community || community.status !== 'active' || community.role === 'restricted') {
        throw Object.assign(new Error('Active community membership is required'), {code: 'FORBIDDEN'})
      }
      if (containsBlockedCommunityWord(text, community.blocked_words)) {
        throw Object.assign(new Error('Post text violates community content settings'), {code: 'VALIDATION_FAILED'})
      }
    }
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).executeTakeFirst()
    const nextVersion = row.version + 1
    const editNumber = row.edit_count + 1
    // A concurrent edit that slips past the pre-checks collides on the
    // (post_id, edit_number) unique key; map that back to a version
    // conflict instead of leaking a raw Postgres error.
    try {
      await this.db.transaction().execute(async trx => {
      const now = new Date()
      // P13: every edit keeps its previous text, so the history endpoint can
      // show what changed. edited_at/edit_count on the post row render the
      // 'Edited' label without an extra query on feed hydration.
      await trx.insertInto('greenfield_post_edits').values({
        edit_id: randomUUID(), post_id: postId, editor_actor_id: actorId,
        previous_text: row.text ?? '', new_text: text, edit_number: editNumber, created_at: now,
      }).execute()
      const updated = await trx
        .updateTable('posts')
        .set({text, updated_at: now, version: nextVersion, edited_at: now, edit_count: editNumber})
        .where('id', '=', postId)
        .where('version', '=', input.expectedVersion)
        .executeTakeFirst()
      if (Number(updated.numUpdatedRows ?? 0) === 0) {
        throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
      }
      // The text changed, so the search index must be rebuilt for this post;
      // without this an edited post keeps ranking under its old text.
      await new OutboxRepository(this.db).enqueue(trx, {
        eventType: 'search.index.post',
        aggregateType: 'post',
        aggregateId: postId,
        payload: {postId},
      })
      // Long-form posts were never published to AT Protocol at create
      // time, so no update is emitted for them either.
      if (!row.community_id && row.audience === 'public' && row.kind !== 'long' && row.kind !== 'article') {
        await new OutboxRepository(this.db).enqueue(trx, {
          eventType: 'atproto.publish.update',
          aggregateType: 'post',
          aggregateId: postId,
          payload: {
            actorId,
            localRecordType: 'post',
            localRecordId: postId,
            collection: 'app.bsky.feed.post',
            record: {
              text,
              createdAt: row.created_at.toISOString(),
            },
          },
        })
      }
      await new AuditRepository(trx).append(
        'post.updated',
        {expectedVersion: input.expectedVersion, editNumber},
        {type: 'post', id: postId, actorId},
      )
      await new GreenfieldEventBus(trx).publish({
        eventType: 'post.updated',
        aggregateType: 'post',
        aggregateId: postId,
        aggregateVersion: nextVersion,
        accountId: actor?.account_id ?? null,
        actorId,
        requestId: context.requestId ?? null,
        correlationId: context.correlationId ?? context.requestId ?? null,
        visibility: row.audience === 'public' ? 'public' : 'actor',
        classification: 'internal',
        payload: {
          postId,
          actorId,
          audience: row.audience,
          sourceVersion: nextVersion,
        },
        metadata: {source: 'greenfield.posts'},
        occurredAt: now,
      })
      })
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') {
        throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
      }
      // A CHECK violation inside the edit transaction means a database
      // length guard disagreed with the per-kind validation above (the
      // greenfield_post_edits.new_text cap did exactly this to long
      // posts before migration 171 raised it). Surface it as an honest
      // validation error instead of leaking a raw Postgres 500.
      if ((error as {code?: string})?.code === '23514') {
        throw Object.assign(new Error('Invalid post text'), {code: 'VALIDATION_FAILED'})
      }
      throw error
    }
    const post = await this.posts.getByIdForAuthor(postId, actorId)
    if (!post) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    return post
  }

  /**
   * Find 150a: the author may tighten who can reply, at any time (this is
   * not a text edit, so the 1-hour/5-edit window does not apply).
   * Tightening only, as a partial order: everyone -> followers|mentioned|none
   * and followers|mentioned -> none. Loosening, and the lateral
   * followers <-> mentioned move (neither set contains the other, so it
   * would admit new people), are refused until that product decision is
   * made. Existing replies stay visible; only new comments/replies are
   * gated. Version-checked under the post row lock (the comment gate takes
   * the same lock, so the two serialise) and audited. Community posts stay
   * 'everyone' here: their comment gate is find 138, not this endpoint.
   */
  async tightenReplyPermission(actorId: string, postId: string, input: TightenReplyPermissionInput): Promise<SocialPostDto> {
    const next = input?.replyPermission
    if (!['everyone', 'followers', 'mentioned', 'none'].includes(next) || !Number.isInteger(input?.expectedVersion)) {
      throw Object.assign(new Error('Invalid reply permission'), {code: 'VALIDATION_FAILED'})
    }
    const allowed: Record<string, string[]> = {
      everyone: ['followers', 'mentioned', 'none'],
      followers: ['none'],
      mentioned: ['none'],
      none: [],
    }
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('posts').selectAll().where('id', '=', postId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!row) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
      if (row.author_actor_id !== actorId) throw Object.assign(new Error('Only the author can change who can reply'), {code: 'FORBIDDEN'})
      if (row.community_id) throw Object.assign(new Error('Community posts do not carry a reply permission yet'), {code: 'VALIDATION_FAILED'})
      if (row.version !== input.expectedVersion) throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
      if (next === row.reply_permission) return
      if (!allowed[row.reply_permission]?.includes(next)) {
        throw Object.assign(new Error('Reply permission can only be tightened'), {code: 'VALIDATION_FAILED'})
      }
      const now = new Date()
      const updated = await trx.updateTable('posts')
        .set({reply_permission: next, version: row.version + 1, updated_at: now})
        .where('id', '=', postId).where('version', '=', input.expectedVersion)
        .executeTakeFirst()
      if (Number(updated.numUpdatedRows ?? 0) === 0) throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
      await new AuditRepository(trx).append(
        'post.reply_permission_tightened',
        {from: row.reply_permission, to: next},
        {type: 'post', id: postId, actorId},
      )
    })
    const post = await this.posts.getByIdForAuthor(postId, actorId)
    if (!post) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    return post
  }

  /**
   * Edit history for anyone who can read the post (GET /v1/posts/:postId/edits,
   * finds 105/288). Reading the post is decided by the same policy as the
   * post itself, rechecked on every request, so an audience the viewer has
   * left takes the history with it. One exception on top: a community post
   * a moderator has hidden or removed does not hand its earlier texts to
   * anyone but its author, even where the post row itself is still
   * reachable - suppression must not be undone by the history route.
   * Deleted posts are already unreachable through getById.
   *
   * Each entry carries who edited it (author, or 'other' for any row that
   * is not the author), when, and the exact word-level changes. The
   * correction block states the window and cap the write path enforces
   * (1 hour from creation, 5 edits) so a client can show the remaining
   * limit instead of discovering it from a refusal; it is not a promise
   * a write will be accepted. Only text revisions are recorded, and the
   * response says so.
   */
  async editHistory(viewerActorId: string, postId: string): Promise<PostEditHistoryDto> {
    const post = await this.posts.getById(postId, viewerActorId)
    if (!post) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    const row = await this.db.selectFrom('posts')
      .select(['author_actor_id', 'created_at', 'edit_count', 'community_moderation_state', 'kind'])
      .where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    const viewerIsAuthor = row.author_actor_id === viewerActorId
    if (!viewerIsAuthor && row.community_moderation_state !== null && row.community_moderation_state !== 'visible') {
      throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    }
    if (row.kind === 'article') {
      // Articles are edited through PATCH /v1/posts/:postId/article, which
      // records no greenfield_post_edits revision, does not increment
      // edit_count, and enforces neither the 1-hour window nor the 5-edit
      // cap below. The ordinary block would present that unrecorded
      // history as complete, with zero edits used and (after an hour) a
      // closed window the write path never applies. Say unavailable with
      // no window and no cap instead: the nulls are "none enforced" for
      // the window and cap, and "not recorded, not zero" for the count.
      return {
        edits: [],
        correction: {
          viewerIsAuthor,
          windowEndsAt: null,
          windowOpen: null,
          maxEdits: null,
          editsUsed: null,
          editsRemaining: null,
        },
        included: {text: false, audience: false, media: false, replyPermission: false},
        unavailableReason: 'article-revisions-not-recorded',
      }
    }
    const rows = await this.db.selectFrom('greenfield_post_edits').selectAll()
      .where('post_id', '=', postId).orderBy('edit_number', 'asc').execute()
    const windowEndsAt = new Date(row.created_at.getTime() + POST_EDIT_WINDOW_MS)
    return {
      edits: rows.map(edit => ({
        id: edit.edit_id, postId: edit.post_id, editorActorId: edit.editor_actor_id,
        editorRole: edit.editor_actor_id === row.author_actor_id ? 'author' as const : 'other' as const,
        previousText: edit.previous_text, newText: edit.new_text,
        changes: wordChanges(edit.previous_text, edit.new_text),
        editNumber: edit.edit_number, createdAt: edit.created_at.toISOString(),
      })),
      correction: {
        viewerIsAuthor,
        windowEndsAt: windowEndsAt.toISOString(),
        // The write path refuses only past the end, so the end instant
        // itself is still open here too.
        windowOpen: Date.now() <= windowEndsAt.getTime(),
        maxEdits: POST_EDIT_MAX_COUNT,
        editsUsed: row.edit_count,
        editsRemaining: Math.max(0, POST_EDIT_MAX_COUNT - row.edit_count),
      },
      included: {text: true, audience: false, media: false, replyPermission: false},
    }
  }

  async delete(actorId: string, postId: string, context: PostWriteContext = {}): Promise<void> {
    const row = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    if (row.author_actor_id !== actorId) {
      throw Object.assign(new Error('Cannot delete another actor post'), {code: 'FORBIDDEN'})
    }
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).executeTakeFirst()
    const nextVersion = row.version + 1
    await this.db.transaction().execute(async trx => {
      const now = new Date()
      await trx
        .updateTable('posts')
        .set({deleted_at: now, updated_at: now, version: nextVersion})
        .where('id', '=', postId)
        .execute()
      if (!row.community_id && row.audience === 'public') {
        await new OutboxRepository(this.db).enqueue(trx, {
          eventType: 'atproto.publish.delete',
          aggregateType: 'post',
          aggregateId: postId,
          payload: {
            actorId,
            localRecordType: 'post',
            localRecordId: postId,
            collection: 'app.bsky.feed.post',
          },
        })
      }
      await new AuditRepository(trx).append('post.deleted', {}, {type: 'post', id: postId, actorId})
      await new GreenfieldEventBus(trx).publish({
        eventType: 'post.deleted',
        aggregateType: 'post',
        aggregateId: postId,
        aggregateVersion: nextVersion,
        accountId: actor?.account_id ?? null,
        actorId,
        requestId: context.requestId ?? null,
        correlationId: context.correlationId ?? context.requestId ?? null,
        visibility: row.audience === 'public' ? 'public' : 'actor',
        classification: 'internal',
        payload: {
          postId,
          actorId,
          audience: row.audience,
          sourceVersion: nextVersion,
        },
        metadata: {source: 'greenfield.posts', tombstone: true},
        occurredAt: now,
      })
    })
  }

  async setEngagement(
    actorId: string,
    postId: string,
    kind: 'like' | 'save' | 'repost',
    enabled: boolean,
  ): Promise<void> {
    const post = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!post) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    await this.policies.assertAllowed({
      actorId,
      action: `post.${kind}`,
      resource: {type: 'post', id: postId, ownerActorId: post.author_actor_id, visibility: post.audience},
    })

    const table = kind === 'like' ? 'post_likes' : kind === 'save' ? 'post_saves' : 'post_reposts'
    const countColumn = kind === 'like' ? 'like_count' : kind === 'repost' ? 'repost_count' : null

    await this.db.transaction().execute(async trx => {
      const existing = await trx
        .selectFrom(table)
        .selectAll()
        .where('actor_id', '=', actorId)
        .where('post_id', '=', postId)
        .executeTakeFirst()

      if (enabled) {
        if (!existing) {
          await trx
            .insertInto(table)
            .values({
              id: randomUUID(),
              actor_id: actorId,
              post_id: postId,
              created_at: new Date(),
              updated_at: new Date(),
              deleted_at: null,
              version: 1,
            } as any)
            .execute()
          if (countColumn) {
            await trx
              .updateTable('posts')
              .set({[countColumn]: post[countColumn] + 1, updated_at: new Date()} as any)
              .where('id', '=', postId)
              .execute()
          }
        } else if (existing.deleted_at) {
          await trx
            .updateTable(table)
            .set({deleted_at: null, updated_at: new Date(), version: existing.version + 1})
            .where('id', '=', existing.id)
            .execute()
          if (countColumn) {
            await trx
              .updateTable('posts')
              .set({[countColumn]: post[countColumn] + 1, updated_at: new Date()} as any)
              .where('id', '=', postId)
              .execute()
          }
        }
        if (kind === 'like' || kind === 'repost') {
          await new OutboxRepository(this.db).enqueue(trx, {
            eventType: kind === 'repost' ? 'notification.repost' : 'notification.create',
            aggregateType: 'post',
            aggregateId: postId,
            payload: {
              type: kind,
              actorId,
              recipientActorId: post.author_actor_id,
              resourceType: 'post',
              resourceId: postId,
            },
          })
        }
      } else if (existing && !existing.deleted_at) {
        await trx
          .updateTable(table)
          .set({deleted_at: new Date(), updated_at: new Date(), version: existing.version + 1})
          .where('id', '=', existing.id)
          .execute()
        if (countColumn && post[countColumn] > 0) {
          await trx
            .updateTable('posts')
            .set({[countColumn]: post[countColumn] - 1, updated_at: new Date()} as any)
            .where('id', '=', postId)
            .execute()
        }
      }
    })
  }
}

/** The one blocked-word rule, shared by post creation and find 839 preflight. */
export function containsBlockedCommunityWord(text: string, blockedWords: string[]): boolean {
  const normalized = text.normalize('NFKC').toLocaleLowerCase()
  return blockedWords.some(value => {
    const word = value.normalize('NFKC').trim().toLocaleLowerCase()
    return word.length > 0 && normalized.includes(word)
  })
}

function boundedCaption(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const caption = value.trim()
  if (!caption) return null
  if (caption.length > 500) throw Object.assign(new Error('Attachment caption is too long'), {code: 'VALIDATION_FAILED'})
  return caption
}

function normalizeContentInput(value: unknown): NonNullable<CreatePostInput['content']> {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw Object.assign(new Error('Post content must be an array'), {code: 'VALIDATION_FAILED'})
  const allowed = new Set(['image', 'video', 'audio', 'pdf', 'document'])
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Invalid post content item'), {code: 'VALIDATION_FAILED'})
    }
    const source = item as Record<string, unknown>
    if (typeof source.type !== 'string' || !allowed.has(source.type)) {
      throw Object.assign(new Error('Unsupported post content type'), {code: 'VALIDATION_FAILED'})
    }
    if (typeof source.attachmentId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source.attachmentId)) {
      throw Object.assign(new Error('Invalid attachment ID'), {code: 'VALIDATION_FAILED'})
    }
    if (source.caption !== undefined && typeof source.caption !== 'string') {
      throw Object.assign(new Error('Invalid attachment caption'), {code: 'VALIDATION_FAILED'})
    }
    return {
      type: source.type as NonNullable<CreatePostInput['content']>[number]['type'],
      attachmentId: source.attachmentId,
      caption: source.caption as string | undefined,
    }
  })
}
