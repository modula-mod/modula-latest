import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {IdentityMediaCommentDto, IdentityMediaItemDto, IdentityMediaReactionType} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {OutboxRepository} from '../outbox/repository.js'
import {SavedItemsService} from '../saved-items/service.js'
import {ProfileRepository} from './repository.js'

/**
 * Identity media (188): the picture/cover history behind the Pictures
 * tab, dedicated tables rather than post reuse (reactions and comments
 * on posts have a NOT NULL post FK, and an avatar is not a post).
 *
 * profile_media stays the current pointer and profiles.avatar_url /
 * cover_url always carry a STILL url -- the preview derivative for a GIF
 * or a video -- so a client that knows nothing about this feature still
 * renders a picture. The item DTO's `url` is the original bytes.
 *
 * Visibility is never stored per item: every read and every engagement
 * goes through ProfileRepository.getById, so an item inherits its
 * profile's viewer rule and blocks in both directions, and an item the
 * viewer may not see answers exactly like one that does not exist.
 * Comment notifications are out of v1, plainly: a comment here notifies
 * nobody yet.
 */

export type ProfileMediaKind = 'avatar' | 'cover'

export const IDENTITY_MEDIA_MAX_VIDEO_SECONDS = 15
export const IDENTITY_MEDIA_MAX_GIF_BYTES = 10 * 1024 * 1024
export const IDENTITY_MEDIA_MAX_VIDEO_BYTES = 25 * 1024 * 1024
export const IDENTITY_MEDIA_REACTION_TYPES: readonly IdentityMediaReactionType[] =
  ['like', 'love', 'celebrate', 'insightful', 'support', 'funny']

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type IdentityMediaViewer = {actorId: string | null; accountId: string | null}
export type IdentityMediaContext = {requestId?: string | null; correlationId?: string | null}

function fail(message: string, code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT'): never {
  throw Object.assign(new Error(message), {code})
}

export function attachmentUrl(publicApiUrl: string, attachmentId: string, suffix: 'content' | 'thumbnail' | 'preview'): string {
  return `${publicApiUrl.replace(/\/+$/, '')}/v1/attachments/${attachmentId}/${suffix}`
}

type AttachmentRow = Database['attachments']

/**
 * The binding gate shared by POST /v1/profiles/me/{avatar,cover} and
 * making a history item current again. Limits answer VALIDATION_FAILED;
 * a picture the server cannot yet show as a still (unready, no preview
 * derivative, an unprobed video duration) answers CONFLICT, because the
 * still url old clients read could not be written honestly.
 */
export function assertIdentityMediaAttachment(attachment: AttachmentRow): void {
  if (attachment.status !== 'ready') fail('Profile media must be a ready attachment', 'CONFLICT')
  if (attachment.kind === 'image') {
    if (attachment.mime_type === 'image/gif') {
      if (Number(attachment.byte_size) > IDENTITY_MEDIA_MAX_GIF_BYTES) {
        fail('An animated identity picture may be at most 10 MiB', 'VALIDATION_FAILED')
      }
      if (!attachment.preview_key) fail('Animated profile media has no still preview yet', 'CONFLICT')
    }
    return
  }
  if (attachment.kind === 'video') {
    if (attachment.mime_type !== 'video/mp4' && attachment.mime_type !== 'video/quicktime') {
      fail('Profile media video must be MP4 or MOV', 'VALIDATION_FAILED')
    }
    if (Number(attachment.byte_size) > IDENTITY_MEDIA_MAX_VIDEO_BYTES) {
      fail('An identity video may be at most 25 MiB', 'VALIDATION_FAILED')
    }
    // Canonical probed duration only, never a client hint: an unprobed
    // clip cannot be shown to be inside the cap, so it is refused.
    if (attachment.duration_seconds === null || !(attachment.duration_seconds > 0)) {
      fail('Profile media video duration is not probed yet', 'CONFLICT')
    }
    if (attachment.duration_seconds > IDENTITY_MEDIA_MAX_VIDEO_SECONDS) {
      fail(`An identity video may be at most ${IDENTITY_MEDIA_MAX_VIDEO_SECONDS} seconds`, 'VALIDATION_FAILED')
    }
    if (!attachment.preview_key) fail('Profile media video has no still preview yet', 'CONFLICT')
    return
  }
  fail('Profile media must be a ready image or short video attachment', 'CONFLICT')
}

/** What profiles.avatar_url / cover_url carry: always a still. */
export function identityMediaStillUrl(publicApiUrl: string, attachment: AttachmentRow): string {
  return attachment.kind === 'video' || attachment.mime_type === 'image/gif'
    ? attachmentUrl(publicApiUrl, attachment.attachment_id, 'preview')
    : attachmentUrl(publicApiUrl, attachment.attachment_id, 'content')
}

/** undefined = not supplied, null = cleared, string = trimmed alt text. */
export function cleanIdentityMediaAltText(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') fail('altText must be a string', 'VALIDATION_FAILED')
  const text = value.trim()
  if (!text) return null
  if ([...text].length > 1000) fail('altText may be at most 1000 characters', 'VALIDATION_FAILED')
  return text
}

function cleanCommentText(value: unknown): string {
  if (typeof value !== 'string') fail('Comment text is required', 'VALIDATION_FAILED')
  const text = value.trim()
  if (!text) fail('Comment text is required', 'VALIDATION_FAILED')
  if ([...text].length > 1000) fail('Comment text may be at most 1000 characters', 'VALIDATION_FAILED')
  return text
}

function requireItemId(value: string): string {
  if (!UUID.test(value)) fail('Invalid identity media id', 'VALIDATION_FAILED')
  return value
}

/** `createdAt|id` cursor, the shape the other cursor pages already use. */
function decodePageCursor(cursor: string | null): {createdAt: Date; id: string} | null {
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  const createdAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || Number.isNaN(createdAt.valueOf()) || !UUID.test(id)) {
    fail('Invalid cursor', 'VALIDATION_FAILED')
  }
  return {createdAt, id}
}

/**
 * Search reindex, audit and the profile.updated event for a current
 * picture change, in the caller's transaction. One copy, used by the
 * avatar/cover writes and by make-current / delete-current here.
 */
export async function publishProfileMediaChange(input: {
  db: ModulaDb
  trx: Transaction<Database>
  profile: {id: string; visibility: string}
  kind: ProfileMediaKind
  actorId: string
  accountId: string
  nextVersion: number
  now: Date
  auditAction: string
  context?: IdentityMediaContext
}): Promise<void> {
  const {trx, profile, kind, actorId, accountId, nextVersion, now, context = {}} = input
  await new OutboxRepository(input.db).enqueue(trx, {
    eventType: 'search.index.profile', aggregateType: 'profile', aggregateId: profile.id,
    payload: {profileId: profile.id, actorId},
  })
  await new AuditRepository(trx).append(input.auditAction, {}, {type: 'profile', id: profile.id, actorId})
  await new GreenfieldEventBus(trx).publish({
    eventType: 'profile.updated', aggregateType: 'profile', aggregateId: profile.id,
    aggregateVersion: nextVersion, accountId, actorId,
    requestId: context.requestId ?? null,
    correlationId: context.correlationId ?? context.requestId ?? null,
    visibility: profile.visibility === 'public' ? 'public' : 'actor', classification: 'internal',
    payload: {profileId: profile.id, actorId, mediaKind: kind, sourceVersion: nextVersion},
    metadata: {source: 'greenfield.profiles'}, occurredAt: now,
  })
}

type ItemRow = {
  item_id: string
  profile_id: string
  kind: ProfileMediaKind
  attachment_id: string
  alt_text: string | null
  created_at: Date
  attachment_kind: string
  mime_type: string
  width: number | null
  height: number | null
  duration_seconds: number | null
  thumbnail_key: string | null
  preview_key: string | null
}

export class IdentityMediaService {
  private readonly profiles: ProfileRepository

  constructor(private readonly db: ModulaDb, private readonly publicApiUrl: string) {
    this.profiles = new ProfileRepository(db)
  }

  async list(
    profileId: string,
    viewer: IdentityMediaViewer,
    options: {kind?: string | null; limit: number; cursor: string | null},
  ): Promise<{items: IdentityMediaItemDto[]; nextCursor: string | null}> {
    if (options.kind !== undefined && options.kind !== null && options.kind !== 'avatar' && options.kind !== 'cover') {
      fail('kind must be avatar or cover', 'VALIDATION_FAILED')
    }
    const cursor = decodePageCursor(options.cursor)
    // Missing and not-visible answer alike, as the profile reads do.
    if (!(await this.profiles.getById(profileId, viewer.actorId))) fail('Profile not found', 'NOT_FOUND')
    let query = this.itemQuery()
      .where('item.profile_id', '=', profileId)
      .orderBy('item.created_at', 'desc').orderBy('item.item_id', 'desc')
      .limit(options.limit + 1)
    if (options.kind) query = query.where('item.kind', '=', options.kind as ProfileMediaKind)
    if (cursor) {
      query = query.where(({eb, or, and}) => or([
        eb('item.created_at', '<', cursor.createdAt),
        and([eb('item.created_at', '=', cursor.createdAt), eb('item.item_id', '<', cursor.id)]),
      ]))
    }
    const rows = await query.execute() as ItemRow[]
    const page = rows.slice(0, options.limit)
    const last = page[page.length - 1]
    return {
      items: await this.dtos(page, viewer),
      nextCursor: rows.length > options.limit && last ? `${last.created_at.toISOString()}|${last.item_id}` : null,
    }
  }

  /** Make one of the owner's own history items the current picture again. */
  async setCurrent(
    actorId: string,
    accountId: string,
    rawItemId: string,
    context: IdentityMediaContext = {},
  ): Promise<IdentityMediaItemDto> {
    const itemId = requireItemId(rawItemId)
    await this.db.transaction().execute(async trx => {
      const profile = await trx.selectFrom('profiles').selectAll()
        .where('actor_id', '=', actorId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!profile) fail('Profile not found', 'NOT_FOUND')
      const item = await trx.selectFrom('greenfield_profile_media_items').selectAll()
        .where('item_id', '=', itemId).where('profile_id', '=', profile.id)
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!item) fail('Identity media not found', 'NOT_FOUND')
      const attachment = await trx.selectFrom('attachments').selectAll()
        .where('attachment_id', '=', item.attachment_id).forUpdate().executeTakeFirst()
      if (!attachment) fail('Identity media not found', 'NOT_FOUND')
      assertIdentityMediaAttachment(attachment)
      const now = new Date()
      await trx.insertInto('profile_media').values({
        profile_id: profile.id, kind: item.kind, attachment_id: item.attachment_id, created_at: now, updated_at: now,
      }).onConflict(conflict => conflict.columns(['profile_id', 'kind'])
        .doUpdateSet({attachment_id: item.attachment_id, updated_at: now})).execute()
      // History keeps attached_at, current or not, so orphan cleanup can
      // never take these bytes; this only re-asserts it.
      await trx.updateTable('attachments').set({attached_at: attachment.attached_at ?? now, updated_at: now})
        .where('attachment_id', '=', item.attachment_id).execute()
      const nextVersion = profile.version + 1
      const changes = item.kind === 'avatar'
        ? {avatar_url: identityMediaStillUrl(this.publicApiUrl, attachment)}
        : {cover_url: identityMediaStillUrl(this.publicApiUrl, attachment)}
      await trx.updateTable('profiles').set({...changes, updated_at: now, version: nextVersion})
        .where('id', '=', profile.id).execute()
      await publishProfileMediaChange({
        db: this.db, trx, profile, kind: item.kind, actorId, accountId, nextVersion, now,
        auditAction: `profile.${item.kind}.updated`, context,
      })
    })
    const row = await this.itemQuery().where('item.item_id', '=', itemId).executeTakeFirst() as ItemRow | undefined
    if (!row) fail('Identity media not found', 'NOT_FOUND')
    return (await this.dtos([row], {actorId, accountId}))[0]!
  }

  /**
   * Delete one history item, separately from unsetting the current
   * picture. Soft delete plus an expired attachment, so the bytes answer
   * nobody, the owner included; attached_at is kept, so the orphan
   * cleanup never tries to delete a row the item still references.
   * Saved pointers to it go; reactions and comments stay with the
   * soft-deleted item and are unreachable.
   */
  async deleteItem(
    actorId: string,
    accountId: string,
    rawItemId: string,
    context: IdentityMediaContext = {},
  ): Promise<{deleted: true; wasCurrent: boolean}> {
    const itemId = requireItemId(rawItemId)
    let wasCurrent = false
    await this.db.transaction().execute(async trx => {
      const profile = await trx.selectFrom('profiles').selectAll()
        .where('actor_id', '=', actorId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!profile) fail('Profile not found', 'NOT_FOUND')
      const item = await trx.selectFrom('greenfield_profile_media_items').selectAll()
        .where('item_id', '=', itemId).where('profile_id', '=', profile.id)
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!item) fail('Identity media not found', 'NOT_FOUND')
      const now = new Date()
      const pointer = await trx.selectFrom('profile_media').select('attachment_id')
        .where('profile_id', '=', profile.id).where('kind', '=', item.kind).executeTakeFirst()
      wasCurrent = pointer?.attachment_id === item.attachment_id
      await trx.updateTable('greenfield_profile_media_items').set({deleted_at: now})
        .where('item_id', '=', itemId).execute()
      await trx.updateTable('attachments').set({status: 'expired', updated_at: now})
        .where('attachment_id', '=', item.attachment_id).execute()
      await trx.deleteFrom('greenfield_saved_items')
        .where('item_type', '=', 'profile_media').where('item_id', '=', itemId).execute()
      if (wasCurrent) {
        await trx.deleteFrom('profile_media')
          .where('profile_id', '=', profile.id).where('kind', '=', item.kind).execute()
        const nextVersion = profile.version + 1
        const changes = item.kind === 'avatar' ? {avatar_url: null} : {cover_url: null}
        await trx.updateTable('profiles').set({...changes, updated_at: now, version: nextVersion})
          .where('id', '=', profile.id).execute()
        await publishProfileMediaChange({
          db: this.db, trx, profile, kind: item.kind, actorId, accountId, nextVersion, now,
          auditAction: 'profile.identity_media.deleted', context,
        })
      } else {
        await new AuditRepository(trx).append('profile.identity_media.deleted', {itemId, mediaKind: item.kind},
          {type: 'profile', id: profile.id, actorId})
      }
    })
    return {deleted: true, wasCurrent}
  }

  /** PUT sets, idempotently; DELETE removes. No toggle is hidden in PUT. */
  async setReaction(
    viewer: {actorId: string; accountId: string},
    rawItemId: string,
    type: unknown,
  ): Promise<{viewerReaction: IdentityMediaReactionType; reactionCount: number}> {
    if (typeof type !== 'string' || !(IDENTITY_MEDIA_REACTION_TYPES as readonly string[]).includes(type)) {
      fail('Invalid reaction', 'VALIDATION_FAILED')
    }
    const reactionType = type as IdentityMediaReactionType
    const item = await this.visibleItem(rawItemId, viewer)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await this.lockLiveItem(trx, item.item_id)
      await trx.insertInto('greenfield_profile_media_reactions').values({
        item_id: item.item_id, actor_id: viewer.actorId, reaction_type: reactionType,
        created_at: now, updated_at: now,
      }).onConflict(conflict => conflict.columns(['item_id', 'actor_id'])
        .doUpdateSet({reaction_type: reactionType, updated_at: now})).execute()
      await new AuditRepository(trx).append('profile.identity_media.reaction.set', {type: reactionType},
        {type: 'profile_media', id: item.item_id, actorId: viewer.actorId})
    })
    return {viewerReaction: reactionType, reactionCount: await this.reactionCount(item.item_id)}
  }

  async removeReaction(
    viewer: {actorId: string; accountId: string},
    rawItemId: string,
  ): Promise<{viewerReaction: null; reactionCount: number}> {
    const item = await this.visibleItem(rawItemId, viewer)
    await this.db.deleteFrom('greenfield_profile_media_reactions')
      .where('item_id', '=', item.item_id).where('actor_id', '=', viewer.actorId).execute()
    return {viewerReaction: null, reactionCount: await this.reactionCount(item.item_id)}
  }

  async save(viewer: {actorId: string; accountId: string}, rawItemId: string): Promise<{saved: true}> {
    const item = await this.visibleItem(rawItemId, viewer)
    await new SavedItemsService(this.db).save(viewer.accountId, viewer.actorId,
      {itemType: 'profile_media', itemId: item.item_id})
    return {saved: true}
  }

  /** Own pointer only, so a picture that turned private can still be unsaved. */
  async unsave(viewer: {actorId: string; accountId: string}, rawItemId: string): Promise<{saved: false}> {
    const itemId = requireItemId(rawItemId)
    await this.db.deleteFrom('greenfield_saved_items')
      .where('account_id', '=', viewer.accountId)
      .where('item_type', '=', 'profile_media').where('item_id', '=', itemId).execute()
    return {saved: false}
  }

  async listComments(
    rawItemId: string,
    viewer: IdentityMediaViewer,
    options: {limit: number; cursor: string | null},
  ): Promise<{items: IdentityMediaCommentDto[]; nextCursor: string | null}> {
    const cursor = decodePageCursor(options.cursor)
    const item = await this.visibleItem(rawItemId, viewer)
    const excluded = viewer.actorId ? await this.profiles.blockedActorIds(viewer.actorId) : []
    let query = this.commentQuery()
      .where('comment.item_id', '=', item.item_id)
      .orderBy('comment.created_at', 'asc').orderBy('comment.comment_id', 'asc')
      .limit(options.limit + 1)
    if (excluded.length) query = query.where('comment.author_actor_id', 'not in', excluded)
    if (cursor) {
      query = query.where(({eb, or, and}) => or([
        eb('comment.created_at', '>', cursor.createdAt),
        and([eb('comment.created_at', '=', cursor.createdAt), eb('comment.comment_id', '>', cursor.id)]),
      ]))
    }
    const rows = await query.execute()
    const page = rows.slice(0, options.limit)
    const last = page[page.length - 1]
    return {
      items: page.map(row => this.commentDto(row, viewer.actorId, item.ownerActorId)),
      nextCursor: rows.length > options.limit && last ? `${last.created_at.toISOString()}|${last.comment_id}` : null,
    }
  }

  async createComment(
    viewer: {actorId: string; accountId: string},
    rawItemId: string,
    rawText: unknown,
  ): Promise<IdentityMediaCommentDto> {
    const text = cleanCommentText(rawText)
    const item = await this.visibleItem(rawItemId, viewer)
    const commentId = randomUUID()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await this.lockLiveItem(trx, item.item_id)
      await trx.insertInto('greenfield_profile_media_comments').values({
        comment_id: commentId, item_id: item.item_id, author_actor_id: viewer.actorId,
        text, created_at: now, deleted_at: null,
      }).execute()
      await new AuditRepository(trx).append('profile.identity_media.comment.created', {itemId: item.item_id},
        {type: 'profile_media_comment', id: commentId, actorId: viewer.actorId})
    })
    const row = await this.commentQuery().where('comment.comment_id', '=', commentId).executeTakeFirst()
    if (!row) fail('Comment not found', 'NOT_FOUND')
    return this.commentDto(row, viewer.actorId, item.ownerActorId)
  }

  /** The comment's author, or the identity whose picture it is on. */
  async deleteComment(actorId: string, rawCommentId: string): Promise<{deleted: true}> {
    const commentId = requireItemId(rawCommentId)
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_profile_media_comments as comment')
        .innerJoin('greenfield_profile_media_items as item', 'item.item_id', 'comment.item_id')
        .innerJoin('profiles as profile', 'profile.id', 'item.profile_id')
        .select(['comment.author_actor_id as author_actor_id', 'comment.deleted_at as deleted_at',
          'profile.actor_id as owner_actor_id'])
        .where('comment.comment_id', '=', commentId)
        .forUpdate('comment').executeTakeFirst()
      if (!row || row.deleted_at) fail('Comment not found', 'NOT_FOUND')
      if (row.author_actor_id !== actorId && row.owner_actor_id !== actorId) {
        fail('Cannot delete comment', 'FORBIDDEN')
      }
      await trx.updateTable('greenfield_profile_media_comments').set({deleted_at: new Date(), text: ''})
        .where('comment_id', '=', commentId).execute()
      await new AuditRepository(trx).append('profile.identity_media.comment.deleted', {},
        {type: 'profile_media_comment', id: commentId, actorId})
    })
    return {deleted: true}
  }

  // -- internals -----------------------------------------------------------

  private itemQuery() {
    return this.db.selectFrom('greenfield_profile_media_items as item')
      .innerJoin('attachments as attachment', 'attachment.attachment_id', 'item.attachment_id')
      .select([
        'item.item_id as item_id', 'item.profile_id as profile_id', 'item.kind as kind',
        'item.attachment_id as attachment_id', 'item.alt_text as alt_text', 'item.created_at as created_at',
        'attachment.kind as attachment_kind', 'attachment.mime_type as mime_type',
        'attachment.width as width', 'attachment.height as height',
        'attachment.duration_seconds as duration_seconds',
        'attachment.thumbnail_key as thumbnail_key', 'attachment.preview_key as preview_key',
      ])
      .where('item.deleted_at', 'is', null)
      .where('attachment.status', '=', 'ready')
  }

  private commentQuery() {
    return this.db.selectFrom('greenfield_profile_media_comments as comment')
      .innerJoin('profiles as author', 'author.actor_id', 'comment.author_actor_id')
      .select([
        'comment.comment_id as comment_id', 'comment.item_id as item_id',
        'comment.author_actor_id as author_actor_id', 'comment.text as text',
        'comment.created_at as created_at', 'author.id as author_profile_id',
        'author.handle as handle', 'author.display_name as display_name',
        'author.avatar_url as avatar_url',
      ])
      .where('comment.deleted_at', 'is', null)
      .where('author.deleted_at', 'is', null)
  }

  private commentDto(
    row: Awaited<ReturnType<ReturnType<IdentityMediaService['commentQuery']>['execute']>>[number],
    viewerActorId: string | null,
    ownerActorId: string,
  ): IdentityMediaCommentDto {
    return {
      id: row.comment_id,
      itemId: row.item_id,
      author: {
        id: row.author_profile_id, handle: row.handle, displayName: row.display_name,
        ...(row.avatar_url ? {avatarUri: row.avatar_url} : {}),
      },
      text: row.text,
      createdAt: row.created_at.toISOString(),
      canDelete: viewerActorId !== null && (viewerActorId === row.author_actor_id || viewerActorId === ownerActorId),
    }
  }

  private async visibleItem(rawItemId: string, viewer: IdentityMediaViewer): Promise<ItemRow & {ownerActorId: string}> {
    const itemId = requireItemId(rawItemId)
    const row = await this.itemQuery().where('item.item_id', '=', itemId).executeTakeFirst() as ItemRow | undefined
    if (!row) fail('Identity media not found', 'NOT_FOUND')
    const profile = await this.profiles.getById(row.profile_id, viewer.actorId)
    if (!profile) fail('Identity media not found', 'NOT_FOUND')
    return {...row, ownerActorId: profile.actorId}
  }

  private async lockLiveItem(trx: Transaction<Database>, itemId: string): Promise<void> {
    const row = await trx.selectFrom('greenfield_profile_media_items').select('item_id')
      .where('item_id', '=', itemId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
    if (!row) fail('Identity media not found', 'NOT_FOUND')
  }

  private async reactionCount(itemId: string): Promise<number> {
    const row = await this.db.selectFrom('greenfield_profile_media_reactions')
      .select(sql<number>`count(*)::int`.as('count')).where('item_id', '=', itemId).executeTakeFirstOrThrow()
    return Number(row.count)
  }

  /** One page, a fixed set of IN queries however many items it holds. */
  private async dtos(rows: ItemRow[], viewer: IdentityMediaViewer): Promise<IdentityMediaItemDto[]> {
    if (rows.length === 0) return []
    const itemIds = rows.map(row => row.item_id)
    const profileIds = [...new Set(rows.map(row => row.profile_id))]
    const [reactionRows, commentRows, viewerReactions, savedRows, pointers] = await Promise.all([
      this.db.selectFrom('greenfield_profile_media_reactions')
        .select(['item_id', sql<number>`count(*)::int`.as('count')])
        .where('item_id', 'in', itemIds).groupBy('item_id').execute(),
      this.db.selectFrom('greenfield_profile_media_comments')
        .select(['item_id', sql<number>`count(*)::int`.as('count')])
        .where('item_id', 'in', itemIds).where('deleted_at', 'is', null).groupBy('item_id').execute(),
      viewer.actorId
        ? this.db.selectFrom('greenfield_profile_media_reactions').select(['item_id', 'reaction_type'])
            .where('item_id', 'in', itemIds).where('actor_id', '=', viewer.actorId).execute()
        : Promise.resolve([]),
      viewer.accountId
        ? this.db.selectFrom('greenfield_saved_items').select('item_id')
            .where('account_id', '=', viewer.accountId).where('item_type', '=', 'profile_media')
            .where('item_id', 'in', itemIds).execute()
        : Promise.resolve([]),
      this.db.selectFrom('profile_media').select(['profile_id', 'kind', 'attachment_id'])
        .where('profile_id', 'in', profileIds).execute(),
    ])
    const reactionCounts = new Map(reactionRows.map(row => [row.item_id, Number(row.count)]))
    const commentCounts = new Map(commentRows.map(row => [row.item_id, Number(row.count)]))
    const ownReactions = new Map(viewerReactions.map(row => [row.item_id, row.reaction_type]))
    const saved = new Set(savedRows.map(row => row.item_id))
    const current = new Set(pointers.map(row => `${row.profile_id}|${row.kind}|${row.attachment_id}`))
    return rows.map(row => ({
      id: row.item_id,
      profileId: row.profile_id,
      kind: row.kind,
      attachmentId: row.attachment_id,
      mediaKind: row.attachment_kind === 'video' ? 'video' as const : 'image' as const,
      mimeType: row.mime_type,
      url: attachmentUrl(this.publicApiUrl, row.attachment_id, 'content'),
      ...(row.thumbnail_key ? {thumbnailUrl: attachmentUrl(this.publicApiUrl, row.attachment_id, 'thumbnail')} : {}),
      ...(row.preview_key ? {previewUrl: attachmentUrl(this.publicApiUrl, row.attachment_id, 'preview')} : {}),
      ...(row.width !== null ? {width: row.width} : {}),
      ...(row.height !== null ? {height: row.height} : {}),
      ...(row.duration_seconds !== null ? {durationSeconds: row.duration_seconds} : {}),
      ...(row.alt_text ? {altText: row.alt_text} : {}),
      isCurrent: current.has(`${row.profile_id}|${row.kind}|${row.attachment_id}`),
      createdAt: row.created_at.toISOString(),
      reactionCount: reactionCounts.get(row.item_id) ?? 0,
      commentCount: commentCounts.get(row.item_id) ?? 0,
      viewerReaction: ownReactions.get(row.item_id) ?? null,
      viewerSaved: saved.has(row.item_id),
      canComment: viewer.actorId !== null,
    }))
  }
}
