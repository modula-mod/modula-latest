import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {AuditRepository} from '../audit/repository.js'

export interface AdminContentActor {
  accountId: string
  actorId: string
  handle: string
}

export interface AdminListQuery {
  authorActorId?: string
  ownerActorId?: string
  postId?: string
  search?: string
  includeDeleted?: boolean
  deletedOnly?: boolean
  featuredOnly?: boolean
  limit?: number
  offset?: number
}

export interface AdminListResult<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

export interface AdminMutationResult<T> {
  item: T
  changed: boolean
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), {code: 'NOT_FOUND'})
}

function paging(query: AdminListQuery): {limit: number; offset: number} {
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 20) || 20, 1), 100)
  const offset = Math.max(Math.trunc(query.offset ?? 0) || 0, 0)
  return {limit, offset}
}

function deletedFilter(query: AdminListQuery): 'live' | 'deleted' | 'all' {
  if (query.deletedOnly) return 'deleted'
  if (query.includeDeleted) return 'all'
  return 'live'
}

const iso = (value: Date | string | null | undefined): string | null =>
  value == null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString()

export interface AdminPostDto {
  id: string
  authorActorId: string
  kind: string
  text: string | null
  feed: string
  audience: string
  communityId: string | null
  likeCount: number
  reactionCount: number
  quoteCount: number
  replyCount: number
  repostCount: number
  createdAt: string | null
  updatedAt: string | null
  deletedAt: string | null
  deleted: boolean
}

export interface AdminCommentDto {
  commentId: string
  postId: string
  authorActorId: string
  parentCommentId: string | null
  rootCommentId: string | null
  text: string
  depth: number
  replyCount: number
  createdAt: string | null
  updatedAt: string | null
  deletedAt: string | null
  deleted: boolean
  deletionKind: 'user' | 'moderation' | null
}

export interface AdminStoryItemDto {
  itemId: string
  ownerActorId: string
  groupId: string
  mediaKind: string
  mediaUrl: string | null
  caption: string | null
  status: string
  createdAt: string | null
  deletedAt: string | null
  deleted: boolean
}

export interface AdminChannelDto {
  channelId: string
  ownerActorId: string
  ownerAccountId: string
  title: string
  description: string
  icon: string | null
  createdAt: string | null
  updatedAt: string | null
  deletedAt: string | null
  deleted: boolean
}

export interface AdminCommunityDto {
  communityId: string
  slug: string
  ownerActorId: string
  name: string
  description: string
  category: string
  visibility: string
  discoverable: boolean
  featured: boolean
  createdAt: string | null
  updatedAt: string | null
  deletedAt: string | null
  deleted: boolean
}

function postDto(row: any): AdminPostDto {
  return {
    id: row.id,
    authorActorId: row.author_actor_id,
    kind: row.kind,
    text: row.text,
    feed: row.feed,
    audience: row.audience,
    communityId: row.community_id,
    likeCount: row.like_count,
    reactionCount: row.reaction_count,
    quoteCount: row.quote_count,
    replyCount: row.reply_count,
    repostCount: row.repost_count,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: iso(row.deleted_at),
    deleted: row.deleted_at != null,
  }
}

function commentDto(row: any): AdminCommentDto {
  return {
    commentId: row.comment_id,
    postId: row.post_id,
    authorActorId: row.author_actor_id,
    parentCommentId: row.parent_comment_id,
    rootCommentId: row.root_comment_id,
    text: row.text,
    depth: row.depth,
    replyCount: row.reply_count,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: iso(row.deleted_at),
    deleted: row.deleted_at != null,
    deletionKind: row.deletion_kind,
  }
}

function storyItemDto(row: any): AdminStoryItemDto {
  return {
    itemId: row.item_id,
    ownerActorId: row.owner_actor_id,
    groupId: row.group_id,
    mediaKind: row.media_kind,
    mediaUrl: row.media_url,
    caption: row.caption,
    status: row.status,
    createdAt: iso(row.created_at),
    deletedAt: iso(row.deleted_at),
    deleted: row.deleted_at != null,
  }
}

function channelDto(row: any): AdminChannelDto {
  return {
    channelId: row.channel_id,
    ownerActorId: row.owner_actor_id,
    ownerAccountId: row.owner_account_id,
    title: row.title,
    description: row.description,
    icon: row.icon,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: iso(row.deleted_at),
    deleted: row.deleted_at != null,
  }
}

function communityDto(row: any): AdminCommunityDto {
  return {
    communityId: row.community_id,
    slug: row.slug,
    ownerActorId: row.owner_actor_id,
    name: row.name,
    description: row.description,
    category: row.category,
    visibility: row.visibility,
    discoverable: row.discoverable,
    featured: row.featured,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: iso(row.deleted_at),
    deleted: row.deleted_at != null,
  }
}

/**
 * Admin content moderation over posts, comments, story items, broadcast
 * channels and communities.
 *
 * Removal/restore semantics match the rest of the codebase: visibility is
 * driven by `deleted_at` (feeds, post reads, channel and community reads
 * all filter `deleted_at is null`), so remove sets it and restore clears
 * it. Comment removal follows the existing moderation path in
 * ModerationRepository.removeReportedContent exactly: the text is replaced
 * with a tombstone ('Comment removed' when the comment has replies, ''
 * otherwise) because comment thread lists include deleted rows and spread
 * the stored text, `deletion_kind` becomes 'moderation', the pin is
 * cleared, and the post/parent reply counters are decremented. Comment
 * restore clears `deleted_at` + `deletion_kind` and re-increments those
 * counters; the original comment text is NOT recoverable after removal
 * (the same trade-off the existing moderation removal makes — it has no
 * restore at all).
 *
 * Remove/restore/feature are idempotent-honest: acting on an item already
 * in the target state returns 200 with the current state and
 * `changed: false`, writes no audit row, and never errors. An audit row
 * (admin.content.*) is written in the same transaction only when the
 * state actually changes.
 */
export class AdminContentService {
  constructor(private readonly db: ModulaDb) {}

  // ----- posts -----------------------------------------------------------

  async listPosts(query: AdminListQuery): Promise<AdminListResult<AdminPostDto>> {
    const {limit, offset} = paging(query)
    const mode = deletedFilter(query)
    let base = this.db.selectFrom('posts')
    if (query.authorActorId) base = base.where('author_actor_id', '=', query.authorActorId)
    if (mode === 'live') base = base.where('deleted_at', 'is', null)
    if (mode === 'deleted') base = base.where('deleted_at', 'is not', null)
    if (query.search) base = base.where(sql<boolean>`text ilike ${'%' + query.search + '%'}`)
    const totalRow = await base.select(sql<number>`count(*)::int`.as('count')).executeTakeFirstOrThrow()
    const rows = await base
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()
    return {items: rows.map(postDto), total: Number(totalRow.count), limit, offset}
  }

  async getPost(postId: string): Promise<AdminPostDto> {
    const row = await this.db.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirst()
    if (!row) throw notFound('Post not found')
    return postDto(row)
  }

  async removePost(admin: AdminContentActor, postId: string, requestId?: string): Promise<AdminMutationResult<AdminPostDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirst()
      if (!row) throw notFound('Post not found')
      if (row.deleted_at) return {item: postDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('posts')
        .set({deleted_at: now, updated_at: now, version: row.version + 1})
        .where('id', '=', postId)
        .execute()
      await new AuditRepository(trx).append(
        'admin.content.post.remove',
        {authorActorId: row.author_actor_id},
        {type: 'post', id: postId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirstOrThrow()
      return {item: postDto(updated), changed: true}
    })
  }

  async restorePost(admin: AdminContentActor, postId: string, requestId?: string): Promise<AdminMutationResult<AdminPostDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirst()
      if (!row) throw notFound('Post not found')
      if (!row.deleted_at) return {item: postDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('posts')
        .set({deleted_at: null, updated_at: now, version: row.version + 1})
        .where('id', '=', postId)
        .execute()
      await new AuditRepository(trx).append(
        'admin.content.post.restore',
        {authorActorId: row.author_actor_id},
        {type: 'post', id: postId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirstOrThrow()
      return {item: postDto(updated), changed: true}
    })
  }

  // ----- comments --------------------------------------------------------

  async listComments(query: AdminListQuery): Promise<AdminListResult<AdminCommentDto>> {
    const {limit, offset} = paging(query)
    const mode = deletedFilter(query)
    let base = this.db.selectFrom('greenfield_comments')
    if (query.authorActorId) base = base.where('author_actor_id', '=', query.authorActorId)
    if (query.postId) base = base.where('post_id', '=', query.postId)
    if (mode === 'live') base = base.where('deleted_at', 'is', null)
    if (mode === 'deleted') base = base.where('deleted_at', 'is not', null)
    if (query.search) base = base.where(sql<boolean>`text ilike ${'%' + query.search + '%'}`)
    const totalRow = await base.select(sql<number>`count(*)::int`.as('count')).executeTakeFirstOrThrow()
    const rows = await base
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('comment_id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()
    return {items: rows.map(commentDto), total: Number(totalRow.count), limit, offset}
  }

  async getComment(commentId: string): Promise<AdminCommentDto> {
    const row = await this.db.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', commentId).executeTakeFirst()
    if (!row) throw notFound('Comment not found')
    return commentDto(row)
  }

  async removeComment(admin: AdminContentActor, commentId: string, requestId?: string): Promise<AdminMutationResult<AdminCommentDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', commentId).executeTakeFirst()
      if (!row) throw notFound('Comment not found')
      if (row.deleted_at) return {item: commentDto(row), changed: false}
      const now = new Date()
      // Same tombstone + counter semantics as ModerationRepository's
      // moderation removal of a reported comment.
      await trx
        .updateTable('greenfield_comments')
        .set({
          text: row.reply_count ? 'Comment removed' : '',
          deleted_at: now,
          deletion_kind: 'moderation',
          pinned_at: null,
          updated_at: now,
          version: row.version + 1,
        })
        .where('comment_id', '=', commentId)
        .execute()
      await trx
        .updateTable('posts')
        .set({reply_count: sql<number>`greatest(reply_count - 1, 0)`, updated_at: now})
        .where('id', '=', row.post_id)
        .execute()
      if (row.parent_comment_id) {
        await trx
          .updateTable('greenfield_comments')
          .set({reply_count: sql<number>`greatest(reply_count - 1, 0)`, updated_at: now})
          .where('comment_id', '=', row.parent_comment_id)
          .execute()
      }
      await new AuditRepository(trx).append(
        'admin.content.comment.remove',
        {authorActorId: row.author_actor_id, postId: row.post_id, deletionKind: 'moderation'},
        {type: 'comment', id: commentId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', commentId).executeTakeFirstOrThrow()
      return {item: commentDto(updated), changed: true}
    })
  }

  async restoreComment(admin: AdminContentActor, commentId: string, requestId?: string): Promise<AdminMutationResult<AdminCommentDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', commentId).executeTakeFirst()
      if (!row) throw notFound('Comment not found')
      if (!row.deleted_at) return {item: commentDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('greenfield_comments')
        .set({deleted_at: null, deletion_kind: null, updated_at: now, version: row.version + 1})
        .where('comment_id', '=', commentId)
        .execute()
      await trx
        .updateTable('posts')
        .set({reply_count: sql<number>`reply_count + 1`, updated_at: now})
        .where('id', '=', row.post_id)
        .execute()
      if (row.parent_comment_id) {
        await trx
          .updateTable('greenfield_comments')
          .set({reply_count: sql<number>`reply_count + 1`, updated_at: now})
          .where('comment_id', '=', row.parent_comment_id)
          .execute()
      }
      await new AuditRepository(trx).append(
        'admin.content.comment.restore',
        {authorActorId: row.author_actor_id, postId: row.post_id},
        {type: 'comment', id: commentId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', commentId).executeTakeFirstOrThrow()
      return {item: commentDto(updated), changed: true}
    })
  }

  // ----- story items -------------------------------------------------------
  // greenfield_story_items HAS deleted_at, so remove/restore are supported
  // with the same set/clear semantics as the moderation story removal.

  async listStoryItems(query: AdminListQuery): Promise<AdminListResult<AdminStoryItemDto>> {
    const {limit, offset} = paging(query)
    const mode = deletedFilter(query)
    let base = this.db.selectFrom('greenfield_story_items')
    if (query.ownerActorId) base = base.where('owner_actor_id', '=', query.ownerActorId)
    if (mode === 'live') base = base.where('deleted_at', 'is', null)
    if (mode === 'deleted') base = base.where('deleted_at', 'is not', null)
    const totalRow = await base.select(sql<number>`count(*)::int`.as('count')).executeTakeFirstOrThrow()
    const rows = await base
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('item_id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()
    return {items: rows.map(storyItemDto), total: Number(totalRow.count), limit, offset}
  }

  async getStoryItem(itemId: string): Promise<AdminStoryItemDto> {
    const row = await this.db.selectFrom('greenfield_story_items').selectAll().where('item_id', '=', itemId).executeTakeFirst()
    if (!row) throw notFound('Story item not found')
    return storyItemDto(row)
  }

  async removeStoryItem(admin: AdminContentActor, itemId: string, requestId?: string): Promise<AdminMutationResult<AdminStoryItemDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_story_items').selectAll().where('item_id', '=', itemId).executeTakeFirst()
      if (!row) throw notFound('Story item not found')
      if (row.deleted_at) return {item: storyItemDto(row), changed: false}
      await trx.updateTable('greenfield_story_items').set({deleted_at: new Date()}).where('item_id', '=', itemId).execute()
      await new AuditRepository(trx).append(
        'admin.content.story.remove',
        {ownerActorId: row.owner_actor_id, groupId: row.group_id},
        {type: 'story_item', id: itemId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_story_items').selectAll().where('item_id', '=', itemId).executeTakeFirstOrThrow()
      return {item: storyItemDto(updated), changed: true}
    })
  }

  async restoreStoryItem(admin: AdminContentActor, itemId: string, requestId?: string): Promise<AdminMutationResult<AdminStoryItemDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_story_items').selectAll().where('item_id', '=', itemId).executeTakeFirst()
      if (!row) throw notFound('Story item not found')
      if (!row.deleted_at) return {item: storyItemDto(row), changed: false}
      await trx.updateTable('greenfield_story_items').set({deleted_at: null}).where('item_id', '=', itemId).execute()
      await new AuditRepository(trx).append(
        'admin.content.story.restore',
        {ownerActorId: row.owner_actor_id, groupId: row.group_id},
        {type: 'story_item', id: itemId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_story_items').selectAll().where('item_id', '=', itemId).executeTakeFirstOrThrow()
      return {item: storyItemDto(updated), changed: true}
    })
  }

  // ----- broadcast channels ------------------------------------------------

  async listChannels(query: AdminListQuery): Promise<AdminListResult<AdminChannelDto>> {
    const {limit, offset} = paging(query)
    const mode = deletedFilter(query)
    let base = this.db.selectFrom('greenfield_broadcast_channels')
    if (query.ownerActorId) base = base.where('owner_actor_id', '=', query.ownerActorId)
    if (mode === 'live') base = base.where('deleted_at', 'is', null)
    if (mode === 'deleted') base = base.where('deleted_at', 'is not', null)
    if (query.search) base = base.where(sql<boolean>`title ilike ${'%' + query.search + '%'}`)
    const totalRow = await base.select(sql<number>`count(*)::int`.as('count')).executeTakeFirstOrThrow()
    const rows = await base
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('channel_id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()
    return {items: rows.map(channelDto), total: Number(totalRow.count), limit, offset}
  }

  async getChannel(channelId: string): Promise<AdminChannelDto> {
    const row = await this.db.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', channelId).executeTakeFirst()
    if (!row) throw notFound('Channel not found')
    return channelDto(row)
  }

  async removeChannel(admin: AdminContentActor, channelId: string, requestId?: string): Promise<AdminMutationResult<AdminChannelDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', channelId).executeTakeFirst()
      if (!row) throw notFound('Channel not found')
      if (row.deleted_at) return {item: channelDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('greenfield_broadcast_channels')
        .set({deleted_at: now, updated_at: now, version: row.version + 1})
        .where('channel_id', '=', channelId)
        .execute()
      await new AuditRepository(trx).append(
        'admin.content.channel.remove',
        {ownerActorId: row.owner_actor_id},
        {type: 'channel', id: channelId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', channelId).executeTakeFirstOrThrow()
      return {item: channelDto(updated), changed: true}
    })
  }

  async restoreChannel(admin: AdminContentActor, channelId: string, requestId?: string): Promise<AdminMutationResult<AdminChannelDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', channelId).executeTakeFirst()
      if (!row) throw notFound('Channel not found')
      if (!row.deleted_at) return {item: channelDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('greenfield_broadcast_channels')
        .set({deleted_at: null, updated_at: now, version: row.version + 1})
        .where('channel_id', '=', channelId)
        .execute()
      await new AuditRepository(trx).append(
        'admin.content.channel.restore',
        {ownerActorId: row.owner_actor_id},
        {type: 'channel', id: channelId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', channelId).executeTakeFirstOrThrow()
      return {item: channelDto(updated), changed: true}
    })
  }

  // ----- communities ---------------------------------------------------------

  async listCommunities(query: AdminListQuery): Promise<AdminListResult<AdminCommunityDto>> {
    const {limit, offset} = paging(query)
    const mode = deletedFilter(query)
    let base = this.db.selectFrom('greenfield_communities')
    if (query.ownerActorId) base = base.where('owner_actor_id', '=', query.ownerActorId)
    if (query.featuredOnly) base = base.where('featured', '=', true)
    if (mode === 'live') base = base.where('deleted_at', 'is', null)
    if (mode === 'deleted') base = base.where('deleted_at', 'is not', null)
    if (query.search) base = base.where(sql<boolean>`(name ilike ${'%' + query.search + '%'} or slug ilike ${'%' + query.search + '%'})`)
    const totalRow = await base.select(sql<number>`count(*)::int`.as('count')).executeTakeFirstOrThrow()
    const rows = await base
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('community_id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()
    return {items: rows.map(communityDto), total: Number(totalRow.count), limit, offset}
  }

  async getCommunity(communityId: string): Promise<AdminCommunityDto> {
    const row = await this.db.selectFrom('greenfield_communities').selectAll().where('community_id', '=', communityId).executeTakeFirst()
    if (!row) throw notFound('Community not found')
    return communityDto(row)
  }

  async setCommunityFeatured(
    admin: AdminContentActor,
    communityId: string,
    featured: boolean,
    requestId?: string,
  ): Promise<AdminMutationResult<AdminCommunityDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_communities').selectAll().where('community_id', '=', communityId).executeTakeFirst()
      if (!row) throw notFound('Community not found')
      if (row.featured === featured) return {item: communityDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('greenfield_communities')
        .set({featured, updated_at: now, version: row.version + 1})
        .where('community_id', '=', communityId)
        .execute()
      await new AuditRepository(trx).append(
        featured ? 'admin.content.community.feature' : 'admin.content.community.unfeature',
        {ownerActorId: row.owner_actor_id, featured},
        {type: 'community', id: communityId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_communities').selectAll().where('community_id', '=', communityId).executeTakeFirstOrThrow()
      return {item: communityDto(updated), changed: true}
    })
  }

  async removeCommunity(admin: AdminContentActor, communityId: string, requestId?: string): Promise<AdminMutationResult<AdminCommunityDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_communities').selectAll().where('community_id', '=', communityId).executeTakeFirst()
      if (!row) throw notFound('Community not found')
      if (row.deleted_at) return {item: communityDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('greenfield_communities')
        .set({deleted_at: now, updated_at: now, version: row.version + 1})
        .where('community_id', '=', communityId)
        .execute()
      await new AuditRepository(trx).append(
        'admin.content.community.remove',
        {ownerActorId: row.owner_actor_id},
        {type: 'community', id: communityId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_communities').selectAll().where('community_id', '=', communityId).executeTakeFirstOrThrow()
      return {item: communityDto(updated), changed: true}
    })
  }

  async restoreCommunity(admin: AdminContentActor, communityId: string, requestId?: string): Promise<AdminMutationResult<AdminCommunityDto>> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_communities').selectAll().where('community_id', '=', communityId).executeTakeFirst()
      if (!row) throw notFound('Community not found')
      if (!row.deleted_at) return {item: communityDto(row), changed: false}
      const now = new Date()
      await trx
        .updateTable('greenfield_communities')
        .set({deleted_at: null, updated_at: now, version: row.version + 1})
        .where('community_id', '=', communityId)
        .execute()
      await new AuditRepository(trx).append(
        'admin.content.community.restore',
        {ownerActorId: row.owner_actor_id},
        {type: 'community', id: communityId, actorId: admin.actorId},
        {accountId: admin.accountId, requestId: requestId ?? null},
      )
      const updated = await trx.selectFrom('greenfield_communities').selectAll().where('community_id', '=', communityId).executeTakeFirstOrThrow()
      return {item: communityDto(updated), changed: true}
    })
  }
}
