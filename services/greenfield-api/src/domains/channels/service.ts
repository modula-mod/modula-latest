import {randomUUID} from 'node:crypto'
import {GREENFIELD_REACTION_TYPES} from '@modula/greenfield-contracts'
import type {
  BroadcastChannelDto,
  BroadcastChannelFollowState,
  BroadcastChannelMessageDto,
  BroadcastChannelNotificationLevel,
  BroadcastChannelNotificationPreference,
  BroadcastChannelMessageViewState,
  BroadcastChannelPollDto,
  BroadcastChannelReactionType,
  BroadcastChannelReactionSummary,
  CursorPage,
} from '@modula/api-contracts'
import {sql, type Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {
  normalizePostPollOptions,
  parsePollClosesAt,
  type PostPollCreateInput,
  type PostPollPatchInput,
} from '../posts/polls.js'
import {channelExcludedActorIds} from './visibility.js'

type DbTransaction = Transaction<Database>
type ChannelRow = Database['greenfield_broadcast_channels']
type MessageRow = Database['greenfield_broadcast_channel_messages']
type ChannelPollRow = Database['greenfield_broadcast_channel_polls']

/**
 * Broadcast channels (P4, migration 143). IG Broadcast Channels model:
 * a one-to-many creator channel. The owner posts announcements (text /
 * photo / video / voice-note messages, plus polls); followers react and
 * vote but cannot reply — there is no reply endpoint by design, and only
 * the owner can post to a channel.
 *
 * Channel polls reuse the P6 post-poll machinery (domains/posts/polls.ts):
 * the option/close validators are imported from polls.ts so the X-model
 * boundaries (2-4 options, 1-25 chars, 5 minutes to 7 days) cannot drift
 * apart; voting is the same advisory-locked one-vote-per-actor flow with
 * the same results-visibility rules.
 *
 * Reads are public (anyone can view a channel and its messages, like IG);
 * reacting and voting require following the channel. Blocks and mutes
 * are enforced the way PostRepository enforces them: an owner the viewer
 * blocked or muted, or who blocked the viewer, makes the channel read
 * as missing. Counts (followers, messages, reactions) are computed by
 * query, not denormalized — the feeds (136) and post-poll (137)
 * precedent. Announcement views (migration 192) follow the story-views
 * pattern (migration 028): one row per (message, viewer), first view
 * counts, repeats never double-count, count computed by query like the
 * rest; only authenticated viewers are recorded, and the count is
 * exposed only to the message author (the channel owner). Media is a
 * stored HTTPS URL the client uploads through the
 * existing media pipeline; the server never fetches it, so the URL is
 * validated syntactically only (no SSRF surface).
 *
 * Acting identity needs no migration: migration 143 keys every owner,
 * author and poll creator on actors(id), and a Company/Page identity is
 * a real actor row (greenfield_pages is a 1:1 extension on it) with its
 * own profile handle, so bylines, blocks/mutes and the owned flag all
 * key on the acting actor unchanged. The routes resolve X-Acting-Actor
 * through the shared resolveActingActor and apply the page role lines
 * there; this service receives the already-authorised acting actor and
 * the CALLER's account (for audit/outbox traceability). Ownership facts
 * are always derived from the acting actor, never from the caller, so
 * an Admin creating a page channel cannot become its owner_account_id.
 */

export type ChannelCreateInput = {
  title: string
  description?: string
  icon?: string | null
}

export type ChannelPatchInput = {
  title?: string
  description?: string
  icon?: string | null
  expectedVersion: number
}

export type ChannelMessageMediaInput = {
  kind: 'photo' | 'video' | 'voice'
  url: string
  mimeType?: string
  durationSeconds?: number
}

export type ChannelMessageCreateInput = {
  kind: 'text' | 'photo' | 'video' | 'voice'
  text?: string | null
  media?: ChannelMessageMediaInput
}

export type ChannelPollCreateInput = PostPollCreateInput

/** Partial update: an omitted field keeps its current value. */
export type ChannelNotificationPreferenceInput = {
  level?: BroadcastChannelNotificationLevel
  muted?: boolean
}

export const CHANNEL_NOTIFICATION_LEVELS = ['all', 'highlights', 'none'] as const
export type ChannelPollPatchInput = PostPollPatchInput

export type ChannelRequestContext = {
  accountId?: string | null
  requestId?: string | null
  correlationId?: string | null
}

export type ChannelListFilter = 'all' | 'owned' | 'followed'

export const MAX_CHANNELS_PER_ACCOUNT = 20
export const MAX_CHANNEL_TITLE_LENGTH = 80
export const MAX_CHANNEL_DESCRIPTION_LENGTH = 280
export const MAX_CHANNEL_MESSAGE_TEXT_LENGTH = 5000

const REACTION_TYPES: ReadonlySet<string> = new Set(GREENFIELD_REACTION_TYPES)

const MIME_PREFIX: Record<'photo' | 'video' | 'voice', string> = {
  photo: 'image/',
  video: 'video/',
  voice: 'audio/',
}

type ChannelCursor = {f: number; c: string; id: string}
type MessageCursor = {p: number; c: string; id: string}

function encodeCursor(value: ChannelCursor | MessageCursor): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeChannelCursor(raw: string | null): ChannelCursor | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<ChannelCursor>
    if (typeof parsed.f !== 'number' || typeof parsed.c !== 'string' || typeof parsed.id !== 'string') {
      throw domainError('VALIDATION_FAILED', 'Invalid cursor')
    }
    return {f: parsed.f, c: parsed.c, id: parsed.id}
  } catch (error) {
    if (error instanceof Error && (error as Error & {code?: string}).code === 'VALIDATION_FAILED') throw error
    throw domainError('VALIDATION_FAILED', 'Invalid cursor')
  }
}

function decodeMessageCursor(raw: string | null): MessageCursor | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<MessageCursor>
    if (typeof parsed.c !== 'string' || typeof parsed.id !== 'string') {
      throw domainError('VALIDATION_FAILED', 'Invalid cursor')
    }
    // Cursors issued before migration 191 carry no pin rank; they were
    // paging the unpinned stream, so they resume at rank 1.
    const p = parsed.p === undefined ? 1 : parsed.p
    if (p !== 0 && p !== 1) {
      throw domainError('VALIDATION_FAILED', 'Invalid cursor')
    }
    return {p, c: parsed.c, id: parsed.id}
  } catch (error) {
    if (error instanceof Error && (error as Error & {code?: string}).code === 'VALIDATION_FAILED') throw error
    throw domainError('VALIDATION_FAILED', 'Invalid cursor')
  }
}

export class BroadcastChannelService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
  ) {}

  // -- Channels -----------------------------------------------------------

  async createChannel(
    accountId: string,
    actorId: string,
    input: ChannelCreateInput,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelDto> {
    const meta = validateChannelMeta(input)
    // `accountId` is the caller (audit/outbox); the channel belongs to
    // the acting actor's account. The two differ exactly when a page
    // Admin acts as the page, and the per-account cap must count the
    // owner's channels, not the Admin's.
    const ownerAccountId = await this.accountIdForActor(actorId)
    const owned = await this.db.selectFrom('greenfield_broadcast_channels').select(({fn}) => fn.countAll<number>().as('count'))
      .where('owner_account_id', '=', ownerAccountId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    if (Number(owned.count) >= MAX_CHANNELS_PER_ACCOUNT) {
      throw domainError('VALIDATION_FAILED', `Accounts can own at most ${MAX_CHANNELS_PER_ACCOUNT} channels`)
    }
    const channelId = randomUUID()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_broadcast_channels').values({
        channel_id: channelId, owner_actor_id: actorId, owner_account_id: ownerAccountId,
        title: meta.title, description: meta.description, icon: meta.icon,
        created_at: now, updated_at: now, deleted_at: null, version: 1,
      }).execute()
      await new AuditRepository(trx).append('channel.created', {title: meta.title}, {
        type: 'broadcastChannel', id: channelId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.created', aggregateType: 'broadcastChannel', aggregateId: channelId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {channelId, ownerActorId: actorId, title: meta.title}, context,
      })
    })
    return (await this.channelDtoFor(channelId, actorId))!
  }

  async getChannel(channelId: string, viewerActorId: string | null): Promise<BroadcastChannelDto> {
    const row = await this.loadVisibleChannel(channelId, viewerActorId)
    return (await this.channelDtos([row], viewerActorId))[0]!
  }

  async listChannels(
    viewerActorId: string | null,
    filter: ChannelListFilter,
    limit: number,
    cursor: string | null,
  ): Promise<CursorPage<BroadcastChannelDto>> {
    const decoded = decodeChannelCursor(cursor)
    const excluded = viewerActorId ? await channelExcludedActorIds(this.db, viewerActorId) : new Set<string>()
    const followerCount = sql<number>`(SELECT count(*)::int FROM greenfield_broadcast_channel_follows AS follow WHERE follow.channel_id = channel.channel_id)`
    let query = this.db.selectFrom('greenfield_broadcast_channels as channel')
      .selectAll('channel')
      .where('channel.deleted_at', 'is', null)
    if (filter === 'owned') {
      if (!viewerActorId) return {items: [], nextCursor: null, hasMore: false}
      query = query.where('channel.owner_actor_id', '=', viewerActorId)
    } else if (filter === 'followed') {
      if (!viewerActorId) return {items: [], nextCursor: null, hasMore: false}
      query = query.where(({exists, selectFrom}) => exists(selectFrom('greenfield_broadcast_channel_follows as follow')
        .select('follow.channel_id').whereRef('follow.channel_id', '=', 'channel.channel_id').where('follow.actor_id', '=', viewerActorId)))
    }
    if (excluded.size > 0) query = query.where('channel.owner_actor_id', 'not in', [...excluded])
    if (decoded) {
      query = query.where(sql<boolean>`(${followerCount} < ${decoded.f} OR (${followerCount} = ${decoded.f} AND (channel.created_at < ${new Date(decoded.c)} OR (channel.created_at = ${new Date(decoded.c)} AND channel.channel_id < ${decoded.id}))))`)
    }
    const rows = await query
      .orderBy(followerCount, 'desc')
      .orderBy('channel.created_at', 'desc')
      .orderBy('channel.channel_id', 'desc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const dtos = await this.channelDtos(page, viewerActorId)
    const last = page[page.length - 1]
    const counts = last ? await this.channelCounts([last.channel_id]) : new Map()
    return {
      items: dtos,
      nextCursor: hasMore && last
        ? encodeCursor({f: counts.get(last.channel_id)?.followers ?? 0, c: last.created_at.toISOString(), id: last.channel_id})
        : null,
      hasMore,
    }
  }

  async updateChannel(
    actorId: string,
    channelId: string,
    input: ChannelPatchInput,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelDto> {
    const row = await this.loadOwnedChannel(channelId, actorId)
    const meta = validateChannelMeta({
      title: input.title ?? row.title,
      description: input.description ?? row.description,
      icon: input.icon === undefined ? row.icon : input.icon,
    })
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const result = await trx.updateTable('greenfield_broadcast_channels').set({
        title: meta.title, description: meta.description, icon: meta.icon,
        updated_at: now, version: input.expectedVersion + 1,
      }).where('channel_id', '=', channelId).where('version', '=', input.expectedVersion).executeTakeFirst()
      if (Number(result.numUpdatedRows ?? 0) !== 1) throw domainError('CONFLICT', 'Channel version conflict')
      await new AuditRepository(trx).append('channel.updated', {title: meta.title}, {
        type: 'broadcastChannel', id: channelId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.updated', aggregateType: 'broadcastChannel', aggregateId: channelId,
        actorId, accountId, version: input.expectedVersion + 1, visibility: 'public',
        payload: {channelId, title: meta.title}, context,
      })
    })
    return this.getChannel(channelId, actorId)
  }

  async deleteChannel(
    actorId: string,
    channelId: string,
    context: ChannelRequestContext = {},
  ): Promise<{channelId: string; deleted: boolean}> {
    const row = await this.loadOwnedChannel(channelId, actorId)
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const result = await trx.updateTable('greenfield_broadcast_channels').set({
        deleted_at: now, updated_at: now, version: row.version + 1,
      }).where('channel_id', '=', channelId).where('deleted_at', 'is', null)
        .where('version', '=', row.version).executeTakeFirst()
      if (Number(result.numUpdatedRows ?? 0) !== 1) throw domainError('CONFLICT', 'Channel version conflict')
      await new AuditRepository(trx).append('channel.deleted', {}, {
        type: 'broadcastChannel', id: channelId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.deleted', aggregateType: 'broadcastChannel', aggregateId: channelId,
        actorId, accountId, version: row.version + 1, visibility: 'public',
        payload: {channelId}, context,
      })
    })
    return {channelId, deleted: true}
  }

  // -- Follows ------------------------------------------------------------

  async followChannel(
    accountId: string,
    actorId: string,
    channelId: string,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelFollowState> {
    const row = await this.loadVisibleChannel(channelId, actorId)
    if (row.owner_actor_id === actorId) throw domainError('VALIDATION_FAILED', 'Channel owners already receive their own announcements')
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `channel-follow:${channelId}:${actorId}`)
      const existing = await trx.selectFrom('greenfield_broadcast_channel_follows').select('channel_id')
        .where('channel_id', '=', channelId).where('actor_id', '=', actorId).executeTakeFirst()
      if (!existing) {
        await trx.insertInto('greenfield_broadcast_channel_follows').values({
          channel_id: channelId, actor_id: actorId, account_id: accountId, created_at: new Date(),
        }).execute()
        await new AuditRepository(trx).append('channel.followed', {}, {
          type: 'broadcastChannelFollow', id: `${channelId}:${actorId}`, actorId,
        }, auditContext(context, accountId))
        await this.publish(trx, {
          eventType: 'channel.followed', aggregateType: 'broadcastChannelFollow', aggregateId: `${channelId}:${actorId}`,
          actorId, accountId, visibility: 'public',
          payload: {channelId, actorId}, context,
        })
      }
    })
    return this.followState(channelId, actorId)
  }

  async unfollowChannel(
    accountId: string,
    actorId: string,
    channelId: string,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelFollowState> {
    await this.loadVisibleChannel(channelId, actorId)
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `channel-follow:${channelId}:${actorId}`)
      const result = await trx.deleteFrom('greenfield_broadcast_channel_follows')
        .where('channel_id', '=', channelId).where('actor_id', '=', actorId).executeTakeFirst()
      if (Number(result.numDeletedRows ?? 0) > 0) {
        await new AuditRepository(trx).append('channel.unfollowed', {}, {
          type: 'broadcastChannelFollow', id: `${channelId}:${actorId}`, actorId,
        }, auditContext(context, accountId))
        await this.publish(trx, {
          eventType: 'channel.unfollowed', aggregateType: 'broadcastChannelFollow', aggregateId: `${channelId}:${actorId}`,
          actorId, accountId, visibility: 'public',
          payload: {channelId, actorId}, context,
        })
      }
    })
    return this.followState(channelId, actorId)
  }

  async followState(channelId: string, actorId: string): Promise<BroadcastChannelFollowState> {
    const counts = await this.channelCounts([channelId])
    const followed = await this.db.selectFrom('greenfield_broadcast_channel_follows')
      .select(['channel_id', 'notification_level', 'muted'])
      .where('channel_id', '=', channelId).where('actor_id', '=', actorId).executeTakeFirst()
    return {
      channelId,
      followed: Boolean(followed),
      followerCount: counts.get(channelId)?.followers ?? 0,
      notificationPreference: followed ? toNotificationPreference(channelId, followed) : null,
    }
  }

  // -- Notification preferences (migration 193) ---------------------------
  //
  // The preference lives on the follows row, so it exists only for
  // followers: a non-follower (including the owner, who cannot follow
  // their own channel) gets FORBIDDEN, the same line react/vote draw.
  // An invisible channel (blocked/muted owner) still reads NOT_FOUND via
  // loadVisibleChannel, exactly like follow/unfollow.

  async getNotificationPreference(
    channelId: string,
    actorId: string,
  ): Promise<BroadcastChannelNotificationPreference> {
    await this.loadVisibleChannel(channelId, actorId)
    const follow = await this.db.selectFrom('greenfield_broadcast_channel_follows')
      .select(['notification_level', 'muted'])
      .where('channel_id', '=', channelId).where('actor_id', '=', actorId).executeTakeFirst()
    if (!follow) throw domainError('FORBIDDEN', 'Only channel followers have a notification preference')
    return toNotificationPreference(channelId, follow)
  }

  async setNotificationPreference(
    accountId: string,
    actorId: string,
    channelId: string,
    input: ChannelNotificationPreferenceInput,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelNotificationPreference> {
    await this.loadVisibleChannel(channelId, actorId)
    if (input.level !== undefined) assertEnum(input.level, CHANNEL_NOTIFICATION_LEVELS, 'level')
    if (input.muted !== undefined && typeof input.muted !== 'boolean') {
      throw domainError('VALIDATION_FAILED', 'muted must be a boolean')
    }
    let updated: BroadcastChannelNotificationPreference | undefined
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `channel-follow:${channelId}:${actorId}`)
      const existing = await trx.selectFrom('greenfield_broadcast_channel_follows')
        .select(['notification_level', 'muted'])
        .where('channel_id', '=', channelId).where('actor_id', '=', actorId).executeTakeFirst()
      if (!existing) throw domainError('FORBIDDEN', 'Only channel followers can set a notification preference')
      const level = input.level ?? existing.notification_level
      const muted = input.muted ?? existing.muted
      await trx.updateTable('greenfield_broadcast_channel_follows').set({notification_level: level, muted})
        .where('channel_id', '=', channelId).where('actor_id', '=', actorId).execute()
      await new AuditRepository(trx).append('channel.notification-preference-updated', {level, muted}, {
        type: 'broadcastChannelFollow', id: `${channelId}:${actorId}`, actorId,
      }, auditContext(context, accountId))
      updated = {channelId, level, muted}
    })
    return updated!
  }

  // -- Messages -----------------------------------------------------------

  async postMessage(
    actorId: string,
    channelId: string,
    input: ChannelMessageCreateInput,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelMessageDto> {
    await this.loadOwnedChannel(channelId, actorId)
    const normalized = normalizeMessageInput(input)
    const messageId = randomUUID()
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_broadcast_channel_messages').values({
        message_id: messageId, channel_id: channelId, author_actor_id: actorId,
        kind: normalized.kind, text: normalized.text,
        media_url: normalized.media?.url ?? null,
        media_kind: normalized.media?.kind ?? null,
        media_mime_type: normalized.media?.mimeType ?? null,
        media_duration_seconds: normalized.media?.durationSeconds ?? null,
        pinned_at: null,
        created_at: now, updated_at: now, deleted_at: null, version: 1,
      }).execute()
      await new AuditRepository(trx).append('channel.message-created', {kind: normalized.kind}, {
        type: 'broadcastChannelMessage', id: messageId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.message-created', aggregateType: 'broadcastChannelMessage', aggregateId: messageId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {channelId, messageId, kind: normalized.kind}, context,
      })
    })
    return (await this.messageDtoFor(messageId, actorId))!
  }

  async listMessages(
    channelId: string,
    viewerActorId: string | null,
    limit: number,
    cursor: string | null,
  ): Promise<CursorPage<BroadcastChannelMessageDto>> {
    await this.loadVisibleChannel(channelId, viewerActorId)
    const decoded = decodeMessageCursor(cursor)
    // Ordering (migration 191): the channel's single pinned announcement
    // first, then the rest newest-first. The cursor carries the pin rank
    // (0 = pinned, 1 = unpinned) alongside the (created_at, message_id)
    // position, so paging stays stable across the pin boundary.
    const pinRank = sql<number>`CASE WHEN pinned_at IS NOT NULL THEN 0 ELSE 1 END`
    let query = this.db.selectFrom('greenfield_broadcast_channel_messages')
      .selectAll()
      .where('channel_id', '=', channelId)
      .where('deleted_at', 'is', null)
    if (decoded) {
      const cursorDate = new Date(decoded.c)
      query = query.where(({eb, or, and}) => or([
        eb(pinRank, '>', decoded.p),
        and([
          eb(pinRank, '=', decoded.p),
          or([
            eb('created_at', '<', cursorDate),
            and([eb('created_at', '=', cursorDate), eb('message_id', '<', decoded.id)]),
          ]),
        ]),
      ]))
    }
    const rows = await query
      .orderBy(pinRank, 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('message_id', 'desc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const dtos = await this.messageDtos(page, viewerActorId)
    const last = page[page.length - 1]
    return {
      items: dtos,
      nextCursor: hasMore && last ? encodeCursor({p: last.pinned_at ? 0 : 1, c: last.created_at.toISOString(), id: last.message_id}) : null,
      hasMore,
    }
  }
  async deleteMessage(
    actorId: string,
    channelId: string,
    messageId: string,
    context: ChannelRequestContext = {},
  ): Promise<{messageId: string; deleted: boolean}> {
    const message = await this.loadOwnedMessage(channelId, messageId, actorId)
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_broadcast_channel_messages').set({
        deleted_at: now, pinned_at: null, updated_at: now, version: message.version + 1,
      }).where('message_id', '=', messageId).where('deleted_at', 'is', null).execute()
      await new AuditRepository(trx).append('channel.message-deleted', {}, {
        type: 'broadcastChannelMessage', id: messageId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.message-deleted', aggregateType: 'broadcastChannelMessage', aggregateId: messageId,
        actorId, accountId, version: message.version + 1, visibility: 'public',
        payload: {channelId, messageId}, context,
      })
    })
    return {messageId, deleted: true}
  }

  // Pinning (migration 191): single-pin semantics — a channel has at
  // most one pinned announcement; pinning another replaces the pin in
  // the same transaction (the partial unique index on pinned_at is the
  // backstop). Owner-only: loadOwnedMessage derives ownership from the
  // acting actor, exactly like deleteMessage, and the routes resolve the
  // acting actor at the stricter manage line. Unpinning a message that
  // is not pinned is an idempotent no-op.
  async pinMessage(
    actorId: string,
    channelId: string,
    messageId: string,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelMessageDto> {
    const message = await this.loadOwnedMessage(channelId, messageId, actorId)
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `channel-pin:${channelId}`)
      await trx.updateTable('greenfield_broadcast_channel_messages').set({
        pinned_at: null, updated_at: now,
      }).where('channel_id', '=', channelId).where('pinned_at', 'is not', null)
        .where('message_id', '<>', messageId).where('deleted_at', 'is', null).execute()
      await trx.updateTable('greenfield_broadcast_channel_messages').set({
        pinned_at: now, updated_at: now, version: message.version + 1,
      }).where('message_id', '=', messageId).where('deleted_at', 'is', null).execute()
      await new AuditRepository(trx).append('channel.message-pinned', {}, {
        type: 'broadcastChannelMessage', id: messageId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.message-pinned', aggregateType: 'broadcastChannelMessage', aggregateId: messageId,
        actorId, accountId, version: message.version + 1, visibility: 'public',
        payload: {channelId, messageId}, context,
      })
    })
    return (await this.messageDtoFor(messageId, actorId))!
  }

  async unpinMessage(
    actorId: string,
    channelId: string,
    messageId: string,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelMessageDto> {
    const message = await this.loadOwnedMessage(channelId, messageId, actorId)
    if (message.pinned_at) {
      const accountId = context.accountId ?? await this.accountIdForActor(actorId)
      const now = new Date()
      await this.db.transaction().execute(async trx => {
        await trx.updateTable('greenfield_broadcast_channel_messages').set({
          pinned_at: null, updated_at: now, version: message.version + 1,
        }).where('message_id', '=', messageId).where('deleted_at', 'is', null).execute()
        await new AuditRepository(trx).append('channel.message-unpinned', {}, {
          type: 'broadcastChannelMessage', id: messageId, actorId,
        }, auditContext(context, accountId))
        await this.publish(trx, {
          eventType: 'channel.message-unpinned', aggregateType: 'broadcastChannelMessage', aggregateId: messageId,
          actorId, accountId, version: message.version + 1, visibility: 'public',
          payload: {channelId, messageId}, context,
        })
      })
    }
    return (await this.messageDtoFor(messageId, actorId))!
  }

  // -- Reactions ----------------------------------------------------------

  async setReaction(
    actorId: string,
    channelId: string,
    messageId: string,
    type: BroadcastChannelReactionType | null,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelMessageDto> {
    if (type !== null && !REACTION_TYPES.has(type)) throw domainError('VALIDATION_FAILED', 'Invalid reaction')
    const message = await this.loadVisibleMessage(channelId, messageId, actorId)
    if (!(await this.isFollowing(channelId, actorId))) {
      throw domainError('FORBIDDEN', 'Only channel followers can react')
    }
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `channel-reaction:${messageId}:${actorId}`)
      const existing = await trx.selectFrom('greenfield_broadcast_channel_message_reactions').selectAll()
        .where('message_id', '=', messageId).where('actor_id', '=', actorId).executeTakeFirst()
      const now = new Date()
      if (type === null || (type && existing && existing.reaction_type === type)) {
        if (existing) {
          await trx.deleteFrom('greenfield_broadcast_channel_message_reactions')
            .where('message_id', '=', messageId).where('actor_id', '=', actorId).execute()
        }
      } else if (type && !existing) {
        await trx.insertInto('greenfield_broadcast_channel_message_reactions').values({
          message_id: messageId, actor_id: actorId, reaction_type: type, created_at: now, updated_at: now,
        }).execute()
      } else if (type && existing) {
        await trx.updateTable('greenfield_broadcast_channel_message_reactions').set({
          reaction_type: type, updated_at: now,
        }).where('message_id', '=', messageId).where('actor_id', '=', actorId).execute()
      }
      await new AuditRepository(trx).append('channel.message-reacted', {reactionType: type}, {
        type: 'broadcastChannelMessageReaction', id: `${messageId}:${actorId}`, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.message-reacted', aggregateType: 'broadcastChannelMessageReaction', aggregateId: `${messageId}:${actorId}`,
        actorId, accountId, visibility: 'public',
        payload: {channelId, messageId, actorId, reactionType: type}, context,
      })
    })
    return (await this.messageDtoFor(message.message_id, actorId))!
  }

  async getReactions(
    channelId: string,
    messageId: string,
    viewerActorId: string | null,
  ): Promise<BroadcastChannelReactionSummary> {
    await this.loadVisibleMessage(channelId, messageId, viewerActorId)
    const summaries = await this.reactionSummaries([messageId], viewerActorId)
    return summaries.get(messageId) ?? {total: 0, viewerReaction: null, byType: {}}
  }

  // -- Views (migration 192) ----------------------------------------------

  /**
   * Record an authenticated viewer's view of an announcement, following
   * the story-views pattern (migration 028): the (message, viewer) pair
   * is the key, the insert is on-conflict-do-nothing, so the first view
   * counts and repeats are idempotent. Any viewer who can see the
   * message can record a view — viewing is not gated on following,
   * unlike reacting or voting — and blocks/mutes apply through
   * loadVisibleMessage. No audit row or outbox event per view: views
   * are private analytics data (the stories / reels recordView
   * precedent). The returned count follows the DTO rule: only the
   * message author (the channel owner) sees it.
   */
  async recordMessageView(
    actorId: string,
    channelId: string,
    messageId: string,
  ): Promise<BroadcastChannelMessageViewState> {
    const message = await this.loadVisibleMessage(channelId, messageId, actorId)
    const inserted = await this.db.insertInto('greenfield_broadcast_channel_message_views').values({
      message_id: message.message_id, actor_id: actorId, viewed_at: new Date(),
    }).onConflict(conflict => conflict.columns(['message_id', 'actor_id']).doNothing())
      .executeTakeFirst()
    const counted = Number(inserted.numInsertedOrUpdatedRows ?? 0) > 0
    const viewCount = actorId === message.author_actor_id
      ? (await this.viewCounts([message.message_id])).get(message.message_id) ?? 0
      : null
    return {channelId: message.channel_id, messageId: message.message_id, viewed: true, counted, viewCount}
  }

  // -- Polls (P6 machinery, attached to a message) ------------------------

  async createPoll(
    actorId: string,
    channelId: string,
    messageId: string,
    input: ChannelPollCreateInput,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelPollDto> {
    await this.loadOwnedMessage(channelId, messageId, actorId)
    const existing = await this.db.selectFrom('greenfield_broadcast_channel_polls').select('poll_id')
      .where('message_id', '=', messageId).where('deleted_at', 'is', null).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'This message already has a poll')
    const question = normalizePollQuestion(input.question)
    const options = normalizePostPollOptions(input.options)
    const closesAt = parsePollClosesAt(input.closesAt)
    const resultsVisibility = input.resultsVisibility ?? 'afterVote'
    assertEnum(resultsVisibility, ['always', 'afterVote', 'afterClose'], 'resultsVisibility')
    const pollId = randomUUID()
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_broadcast_channel_polls').values({
        poll_id: pollId, message_id: messageId, creator_actor_id: actorId, question,
        closes_at: closesAt, allow_vote_changes: input.allowVoteChanges ?? true,
        results_visibility: resultsVisibility, status: 'open', created_at: now, updated_at: now,
        deleted_at: null, version: 1,
      }).execute()
      await trx.insertInto('greenfield_broadcast_channel_poll_options').values(options.map((text, position) => ({
        poll_id: pollId, option_id: randomUUID(), position, text,
      }))).execute()
      await new AuditRepository(trx).append('channel.poll-created', {optionCount: options.length}, {
        type: 'broadcastChannelPoll', id: pollId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.poll-created', aggregateType: 'broadcastChannelPoll', aggregateId: pollId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {channelId, messageId, pollId, optionCount: options.length}, context,
      })
    })
    return this.getPoll(channelId, messageId, actorId)
  }

  async getPoll(channelId: string, messageId: string, viewerActorId: string | null): Promise<BroadcastChannelPollDto> {
    const message = await this.loadVisibleMessage(channelId, messageId, viewerActorId)
    const row = await this.db.selectFrom('greenfield_broadcast_channel_polls').selectAll()
      .where('message_id', '=', message.message_id).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Channel poll not found')
    return (await this.pollDtos([row], new Map([[row.message_id, channelId]]), viewerActorId))[0]!
  }

  async votePoll(
    actorId: string,
    channelId: string,
    messageId: string,
    optionId: string,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelPollDto> {
    const message = await this.loadVisibleMessage(channelId, messageId, actorId)
    if (!(await this.isFollowing(channelId, actorId))) {
      throw domainError('FORBIDDEN', 'Only channel followers can vote')
    }
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `channel-poll-vote:${messageId}:${actorId}`)
      const poll = await trx.selectFrom('greenfield_broadcast_channel_polls').selectAll()
        .where('message_id', '=', message.message_id).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!poll) throw domainError('NOT_FOUND', 'Channel poll not found')
      if (poll.status !== 'open' || poll.closes_at <= new Date()) throw domainError('CONFLICT', 'Channel poll is closed')
      const option = await trx.selectFrom('greenfield_broadcast_channel_poll_options').select('option_id')
        .where('poll_id', '=', poll.poll_id).where('option_id', '=', optionId).executeTakeFirst()
      if (!option) throw domainError('VALIDATION_FAILED', 'Poll option is invalid')
      const existing = await trx.selectFrom('greenfield_broadcast_channel_poll_votes').selectAll()
        .where('poll_id', '=', poll.poll_id).where('actor_id', '=', actorId).executeTakeFirst()
      if (existing?.option_id === optionId) return
      if (existing && !poll.allow_vote_changes) throw domainError('CONFLICT', 'This poll does not allow vote changes')
      const now = new Date()
      await trx.insertInto('greenfield_broadcast_channel_poll_votes').values({
        poll_id: poll.poll_id, option_id: optionId, actor_id: actorId,
        created_at: existing?.created_at ?? now, updated_at: now,
      }).onConflict(conflict => conflict.columns(['poll_id', 'actor_id']).doUpdateSet({option_id: optionId, updated_at: now})).execute()
      await new AuditRepository(trx).append('channel.poll-voted', {optionChanged: Boolean(existing)}, {
        type: 'broadcastChannelPollVote', id: `${poll.poll_id}:${actorId}`, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.poll-voted', aggregateType: 'broadcastChannelPollVote', aggregateId: `${poll.poll_id}:${actorId}`,
        actorId, accountId, visibility: 'private',
        payload: {channelId, messageId, pollId: poll.poll_id, actorId, optionId}, context,
      })
    })
    return this.getPoll(channelId, messageId, actorId)
  }

  async cancelPoll(
    actorId: string,
    channelId: string,
    messageId: string,
    input: ChannelPollPatchInput,
    context: ChannelRequestContext = {},
  ): Promise<BroadcastChannelPollDto> {
    const message = await this.loadOwnedMessage(channelId, messageId, actorId)
    const row = await this.db.selectFrom('greenfield_broadcast_channel_polls').selectAll()
      .where('message_id', '=', message.message_id).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Channel poll not found')
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      const result = await trx.updateTable('greenfield_broadcast_channel_polls').set({
        status: 'cancelled', updated_at: now, version: input.expectedVersion + 1,
      }).where('poll_id', '=', row.poll_id).where('message_id', '=', message.message_id)
        .where('version', '=', input.expectedVersion).executeTakeFirst()
      if (Number(result.numUpdatedRows ?? 0) !== 1) throw domainError('CONFLICT', 'Channel poll version conflict')
      await new AuditRepository(trx).append('channel.poll-updated', {status: 'cancelled'}, {
        type: 'broadcastChannelPoll', id: row.poll_id, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'channel.poll-updated', aggregateType: 'broadcastChannelPoll', aggregateId: row.poll_id,
        actorId, accountId, version: input.expectedVersion + 1, visibility: 'private',
        payload: {channelId, messageId, pollId: row.poll_id, status: 'cancelled'}, context,
      })
    })
    return this.getPoll(channelId, messageId, actorId)
  }

  // -- Loaders ------------------------------------------------------------

  private async loadVisibleChannel(channelId: string, viewerActorId: string | null): Promise<ChannelRow> {
    const row = await this.db.selectFrom('greenfield_broadcast_channels').selectAll()
      .where('channel_id', '=', channelId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Channel not found')
    if (viewerActorId && viewerActorId !== row.owner_actor_id) {
      const excluded = await channelExcludedActorIds(this.db, viewerActorId)
      if (excluded.has(row.owner_actor_id)) throw domainError('NOT_FOUND', 'Channel not found')
    }
    return row
  }

  private async loadOwnedChannel(channelId: string, actorId: string): Promise<ChannelRow> {
    const row = await this.db.selectFrom('greenfield_broadcast_channels').selectAll()
      .where('channel_id', '=', channelId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Channel not found')
    if (row.owner_actor_id !== actorId) throw domainError('FORBIDDEN', 'Only the channel owner can do this')
    return row
  }

  private async loadVisibleMessage(channelId: string, messageId: string, viewerActorId: string | null): Promise<MessageRow> {
    const channel = await this.loadVisibleChannel(channelId, viewerActorId)
    const message = await this.db.selectFrom('greenfield_broadcast_channel_messages').selectAll()
      .where('message_id', '=', messageId).where('channel_id', '=', channel.channel_id)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!message) throw domainError('NOT_FOUND', 'Channel message not found')
    return message
  }

  private async loadOwnedMessage(channelId: string, messageId: string, actorId: string): Promise<MessageRow> {
    const channel = await this.loadOwnedChannel(channelId, actorId)
    const message = await this.db.selectFrom('greenfield_broadcast_channel_messages').selectAll()
      .where('message_id', '=', messageId).where('channel_id', '=', channel.channel_id)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!message) throw domainError('NOT_FOUND', 'Channel message not found')
    return message
  }

  private async isFollowing(channelId: string, actorId: string): Promise<boolean> {
    const channel = await this.db.selectFrom('greenfield_broadcast_channels').select('owner_actor_id')
      .where('channel_id', '=', channelId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!channel) return false
    if (channel.owner_actor_id === actorId) return true
    const follow = await this.db.selectFrom('greenfield_broadcast_channel_follows').select('channel_id')
      .where('channel_id', '=', channelId).where('actor_id', '=', actorId).executeTakeFirst()
    return Boolean(follow)
  }

  private async accountIdForActor(actorId: string): Promise<string> {
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor?.account_id) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return actor.account_id
  }

  // -- DTO assembly -------------------------------------------------------

  private async channelDtoFor(channelId: string, viewerActorId: string | null): Promise<BroadcastChannelDto | undefined> {
    const row = await this.db.selectFrom('greenfield_broadcast_channels').selectAll()
      .where('channel_id', '=', channelId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) return undefined
    return (await this.channelDtos([row], viewerActorId))[0]
  }

  private async channelDtos(rows: ChannelRow[], viewerActorId: string | null): Promise<BroadcastChannelDto[]> {
    if (rows.length === 0) return []
    const ids = rows.map(row => row.channel_id)
    const counts = await this.channelCounts(ids)
    const viewerFollows = viewerActorId
      ? await this.db.selectFrom('greenfield_broadcast_channel_follows')
          .select(['channel_id', 'notification_level', 'muted'])
          .where('channel_id', 'in', ids).where('actor_id', '=', viewerActorId).execute()
      : []
    const followed = new Set(viewerFollows.map(row => row.channel_id))
    const viewerPreferences = new Map(viewerFollows.map(row => [row.channel_id, toNotificationPreference(row.channel_id, row)]))
    const ownerIds = [...new Set(rows.map(row => row.owner_actor_id))]
    const handles = new Map((await this.db.selectFrom('profiles').select(['actor_id', 'handle'])
      .where('actor_id', 'in', ownerIds).where('deleted_at', 'is', null).execute()).map(row => [row.actor_id, row.handle]))
    return rows.map(row => {
      const count = counts.get(row.channel_id) ?? {followers: 0, messages: 0}
      return {
        id: row.channel_id,
        title: row.title,
        description: row.description,
        icon: row.icon,
        ownerActorId: row.owner_actor_id,
        ownerHandle: handles.get(row.owner_actor_id) ?? null,
        followerCount: count.followers,
        messageCount: count.messages,
        followed: followed.has(row.channel_id),
        owned: viewerActorId !== null && viewerActorId === row.owner_actor_id,
        notificationPreference: viewerPreferences.get(row.channel_id) ?? null,
        version: row.version,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      }
    })
  }

  private async channelCounts(ids: string[]): Promise<Map<string, {followers: number; messages: number}>> {
    if (ids.length === 0) return new Map()
    const [followers, messages] = await Promise.all([
      this.db.selectFrom('greenfield_broadcast_channel_follows').select(['channel_id', sql<number>`count(*)::int`.as('count')])
        .where('channel_id', 'in', ids).groupBy('channel_id').execute(),
      this.db.selectFrom('greenfield_broadcast_channel_messages').select(['channel_id', sql<number>`count(*)::int`.as('count')])
        .where('channel_id', 'in', ids).where('deleted_at', 'is', null).groupBy('channel_id').execute(),
    ])
    const counts = new Map<string, {followers: number; messages: number}>()
    for (const row of followers) counts.set(row.channel_id, {followers: row.count, messages: 0})
    for (const row of messages) {
      const entry = counts.get(row.channel_id) ?? {followers: 0, messages: 0}
      entry.messages = row.count
      counts.set(row.channel_id, entry)
    }
    return counts
  }

  private async messageDtoFor(messageId: string, viewerActorId: string | null): Promise<BroadcastChannelMessageDto | undefined> {
    const row = await this.db.selectFrom('greenfield_broadcast_channel_messages').selectAll()
      .where('message_id', '=', messageId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) return undefined
    return (await this.messageDtos([row], viewerActorId))[0]
  }

  private async messageDtos(rows: MessageRow[], viewerActorId: string | null): Promise<BroadcastChannelMessageDto[]> {
    if (rows.length === 0) return []
    const messageIds = rows.map(row => row.message_id)
    const [pollRows, summaries, views] = await Promise.all([
      this.db.selectFrom('greenfield_broadcast_channel_polls').selectAll()
        .where('message_id', 'in', messageIds).where('deleted_at', 'is', null).execute(),
      this.reactionSummaries(messageIds, viewerActorId),
      this.viewCounts(messageIds),
    ])
    const channelIds = new Map(rows.map(row => [row.message_id, row.channel_id]))
    const polls = await this.pollDtos(pollRows, channelIds, viewerActorId)
    const pollByMessage = new Map(polls.map(poll => [poll.messageId, poll]))
    return rows.map(row => {
      const poll = pollByMessage.get(row.message_id) ?? null
      return {
        id: row.message_id,
        channelId: row.channel_id,
        authorActorId: row.author_actor_id,
        kind: poll ? 'poll' : row.kind,
        text: row.text,
        media: row.media_url && row.media_kind ? {
          kind: row.media_kind,
          url: row.media_url,
          mimeType: row.media_mime_type,
          durationSeconds: row.media_duration_seconds,
        } : null,
        poll,
        reactions: summaries.get(row.message_id) ?? {total: 0, viewerReaction: null, byType: {}},
        // Owner-only: the count is populated only for the message
        // author (the channel owner); every other reader gets null.
        viewCount: viewerActorId !== null && viewerActorId === row.author_actor_id
          ? views.get(row.message_id) ?? 0
          : null,
        pinnedAt: row.pinned_at ? row.pinned_at.toISOString() : null,
        version: row.version,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      }
    })
  }

  /** Distinct-viewer counts per message (migration 192), computed by query like every other channel count. */
  private async viewCounts(messageIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    if (messageIds.length === 0) return counts
    const rows = await this.db.selectFrom('greenfield_broadcast_channel_message_views').select([
      'message_id', sql<number>`count(*)::int`.as('count'),
    ]).where('message_id', 'in', messageIds).groupBy('message_id').execute()
    for (const row of rows) counts.set(row.message_id, row.count)
    return counts
  }

  private async reactionSummaries(messageIds: string[], viewerActorId: string | null): Promise<Map<string, BroadcastChannelReactionSummary>> {
    const summaries = new Map<string, BroadcastChannelReactionSummary>()
    if (messageIds.length === 0) return summaries
    const [byType, viewerRows, totals] = await Promise.all([
      this.db.selectFrom('greenfield_broadcast_channel_message_reactions').select([
        'message_id', 'reaction_type', sql<number>`count(*)::int`.as('count'),
      ]).where('message_id', 'in', messageIds).groupBy(['message_id', 'reaction_type']).execute(),
      viewerActorId
        ? this.db.selectFrom('greenfield_broadcast_channel_message_reactions').select(['message_id', 'reaction_type'])
            .where('message_id', 'in', messageIds).where('actor_id', '=', viewerActorId).execute()
        : Promise.resolve([]),
      this.db.selectFrom('greenfield_broadcast_channel_message_reactions').select([
        'message_id', sql<number>`count(*)::int`.as('count'),
      ]).where('message_id', 'in', messageIds).groupBy('message_id').execute(),
    ])
    for (const row of totals) {
      summaries.set(row.message_id, {total: row.count, viewerReaction: null, byType: {}})
    }
    for (const row of byType) {
      const entry = summaries.get(row.message_id) ?? {total: 0, viewerReaction: null, byType: {}}
      entry.byType[row.reaction_type as BroadcastChannelReactionType] = row.count
      summaries.set(row.message_id, entry)
    }
    for (const row of viewerRows) {
      const entry = summaries.get(row.message_id) ?? {total: 0, viewerReaction: null, byType: {}}
      entry.viewerReaction = row.reaction_type as BroadcastChannelReactionType
      summaries.set(row.message_id, entry)
    }
    return summaries
  }

  private async pollDtos(
    rows: ChannelPollRow[],
    messageChannel: Map<string, string>,
    viewerActorId: string | null,
  ): Promise<BroadcastChannelPollDto[]> {
    if (rows.length === 0) return []
    const pollIds = rows.map(row => row.poll_id)
    const [optionRows, viewerRows, totalRows] = await Promise.all([
      this.db.selectFrom('greenfield_broadcast_channel_poll_options as option').selectAll('option').select(
        sql<number>`(SELECT count(*)::int FROM greenfield_broadcast_channel_poll_votes vote WHERE vote.poll_id = option.poll_id AND vote.option_id = option.option_id)`.as('vote_count'),
      ).where('option.poll_id', 'in', pollIds).orderBy('option.poll_id', 'asc').orderBy('option.position', 'asc').execute(),
      viewerActorId
        ? this.db.selectFrom('greenfield_broadcast_channel_poll_votes').select(['poll_id', 'option_id'])
            .where('poll_id', 'in', pollIds).where('actor_id', '=', viewerActorId).execute()
        : Promise.resolve([]),
      this.db.selectFrom('greenfield_broadcast_channel_poll_votes').select([
        'poll_id', sql<number>`count(*)::int`.as('count'),
      ]).where('poll_id', 'in', pollIds).groupBy('poll_id').execute(),
    ])
    const options = new Map<string, typeof optionRows>()
    for (const option of optionRows) options.set(option.poll_id, [...(options.get(option.poll_id) ?? []), option])
    const viewer = new Map(viewerRows.map(row => [row.poll_id, row.option_id]))
    const totals = new Map(totalRows.map(row => [row.poll_id, row.count]))
    const now = new Date()
    const messageIds = new Map(rows.map(row => [row.poll_id, row.message_id]))
    return rows.map(row => {
      const viewerOptionId = viewer.get(row.poll_id) ?? null
      const closed = row.status !== 'open' || row.closes_at <= now
      const resultsVisible = row.results_visibility === 'always'
        || (row.results_visibility === 'afterVote' && viewerOptionId !== null)
        || (row.results_visibility === 'afterClose' && closed)
      return {
        id: row.poll_id,
        channelId: messageChannel.get(row.message_id) ?? '',
        messageId: messageIds.get(row.poll_id)!,
        creatorActorId: row.creator_actor_id,
        question: row.question,
        options: (options.get(row.poll_id) ?? []).map(option => ({
          id: option.option_id, position: option.position, text: option.text,
          voteCount: resultsVisible ? option.vote_count : null,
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
    context: ChannelRequestContext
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
      metadata: {source: 'greenfield.channels'},
    })
  }
}

/** Channel title/description/icon validation (same limits as custom feeds). */
function validateChannelMeta(raw: unknown): {title: string; description: string; icon: string | null} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw domainError('VALIDATION_FAILED', 'Channel fields must be an object')
  const value = raw as Record<string, unknown>
  const title = value.title
  if (typeof title !== 'string' || title.trim().length < 1 || title.trim().length > MAX_CHANNEL_TITLE_LENGTH) {
    throw domainError('VALIDATION_FAILED', `title must be 1..${MAX_CHANNEL_TITLE_LENGTH} characters`)
  }
  let description = ''
  if (value.description !== undefined) {
    if (typeof value.description !== 'string' || value.description.trim().length > MAX_CHANNEL_DESCRIPTION_LENGTH) {
      throw domainError('VALIDATION_FAILED', `description must be at most ${MAX_CHANNEL_DESCRIPTION_LENGTH} characters`)
    }
    description = value.description.trim()
  }
  let icon: string | null = null
  if (value.icon !== undefined && value.icon !== null) {
    if (typeof value.icon !== 'string' || value.icon.trim().length < 1 || value.icon.trim().length > 200) {
      throw domainError('VALIDATION_FAILED', 'icon must be a non-empty string of at most 200 characters')
    }
    icon = value.icon.trim()
  }
  return {title: title.trim(), description, icon}
}

/** Message validation. Text messages carry text only; media messages carry media of their own kind. */
function normalizeMessageInput(input: ChannelMessageCreateInput): {
  kind: 'text' | 'photo' | 'video' | 'voice'
  text: string | null
  media: {kind: 'photo' | 'video' | 'voice'; url: string; mimeType: string | null; durationSeconds: number | null} | null
} {
  if (!input || typeof input !== 'object') throw domainError('VALIDATION_FAILED', 'Message must be an object')
  const kind = input.kind
  if (kind !== 'text' && kind !== 'photo' && kind !== 'video' && kind !== 'voice') {
    throw domainError('VALIDATION_FAILED', 'kind must be text, photo, video or voice')
  }
  const text = input.text == null || input.text === '' ? null : normalizeMessageText(input.text)
  if (kind === 'text') {
    if (input.media !== undefined && input.media !== null) throw domainError('VALIDATION_FAILED', 'Text messages cannot carry media')
    if (text === null) throw domainError('VALIDATION_FAILED', 'Text messages require text')
    return {kind, text, media: null}
  }
  if (!input.media || typeof input.media !== 'object') throw domainError('VALIDATION_FAILED', `${kind} messages require media`)
  const media = normalizeMessageMedia(input.media, kind)
  return {kind, text, media}
}

function normalizeMessageText(value: unknown): string {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'text must be a string')
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > MAX_CHANNEL_MESSAGE_TEXT_LENGTH) {
    throw domainError('VALIDATION_FAILED', `text must contain 1..${MAX_CHANNEL_MESSAGE_TEXT_LENGTH} characters`)
  }
  return text
}

function normalizeMessageMedia(
  raw: ChannelMessageMediaInput,
  kind: 'photo' | 'video' | 'voice',
): {kind: 'photo' | 'video' | 'voice'; url: string; mimeType: string | null; durationSeconds: number | null} {
  if (raw.kind !== kind) throw domainError('VALIDATION_FAILED', `media.kind must be ${kind}`)
  const url = validateMediaUrl(raw.url)
  let mimeType: string | null = null
  if (raw.mimeType !== undefined && raw.mimeType !== null) {
    if (typeof raw.mimeType !== 'string' || !raw.mimeType.startsWith(MIME_PREFIX[kind]) || raw.mimeType.length > 100) {
      throw domainError('VALIDATION_FAILED', `media.mimeType must be a ${MIME_PREFIX[kind]} type`)
    }
    mimeType = raw.mimeType
  }
  let durationSeconds: number | null = null
  if (raw.durationSeconds !== undefined && raw.durationSeconds !== null) {
    if (kind === 'photo') throw domainError('VALIDATION_FAILED', 'Photo media cannot carry a duration')
    if (!Number.isInteger(raw.durationSeconds) || raw.durationSeconds < 1 || raw.durationSeconds > 3600) {
      throw domainError('VALIDATION_FAILED', 'media.durationSeconds must be an integer between 1 and 3600')
    }
    durationSeconds = raw.durationSeconds
  }
  if (kind === 'voice' && durationSeconds === null) {
    throw domainError('VALIDATION_FAILED', 'Voice notes require media.durationSeconds')
  }
  return {kind, url, mimeType, durationSeconds}
}

function toNotificationPreference(
  channelId: string,
  row: {notification_level: BroadcastChannelNotificationLevel; muted: boolean},
): BroadcastChannelNotificationPreference {
  return {channelId, level: row.notification_level, muted: row.muted}
}

/**
 * Syntactic HTTPS validation only. The server never fetches a channel
 * media URL — clients render it — so there is no SSRF surface and no
 * DNS lookup belongs here.
 */
function validateMediaUrl(value: unknown): string {
  if (typeof value !== 'string' || !value) throw domainError('VALIDATION_FAILED', 'media.url is required')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw domainError('VALIDATION_FAILED', 'media.url must be a valid URL')
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) {
    throw domainError('VALIDATION_FAILED', 'media.url must be an https URL without credentials')
  }
  if (value.length > 2048) throw domainError('VALIDATION_FAILED', 'media.url must be at most 2048 characters')
  return value
}

/** P6 parity: a poll question is optional, at most 200 characters. */
function normalizePollQuestion(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'question must be text')
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > 200) throw domainError('VALIDATION_FAILED', 'question must contain 1-200 characters')
  return text
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): asserts value is T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw domainError('VALIDATION_FAILED', `Invalid ${field}`)
}

function auditContext(context: ChannelRequestContext, accountId: string) {
  return {accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null}
}

async function advisoryLock(trx: DbTransaction, key: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx)
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}
