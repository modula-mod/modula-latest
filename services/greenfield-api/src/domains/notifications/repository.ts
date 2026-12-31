import {sql} from 'kysely'
import type {NotificationChannel, NotificationDto, NotificationGroupActorDto, NotificationGroupDto, NotificationTrayDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {mutedPostIdsForActor} from './conversation-mute.js'

/**
 * Find 450 — viral attention grouped into one summary.
 *
 * Reactions on one post already collapse at write time into a single
 * notification row (dedupe key `social:reaction:post:<postId>`, worker
 * social.ts), so read state is per group by construction: marking the row
 * read marks the group read, and a new reaction reopens it. This repository
 * adds the read side that was missing — a group summary on the list, an
 * expandable actor list with cursor pagination, and count integrity:
 * counts are recomputed from the canonical reactions table (minus the
 * recipient, blocks, mutes and deleted identities) rather than trusted
 * from the stored aggregate, which drifts when a reaction is removed.
 * Replies, mentions, quotes and every other type are never grouped here,
 * so a reply that mattered can never hide inside a reaction group.
 */
const REACTION_GROUP_PREFIX = 'social:reaction:post:'

function reactionGroupPostId(row: {type: string; dedupe_key: string | null; resource_type: string | null; resource_id: string | null}): string | null {
  if (row.type !== 'like' || row.resource_type !== 'post' || !row.resource_id) return null
  return row.dedupe_key === `${REACTION_GROUP_PREFIX}${row.resource_id}` ? row.resource_id : null
}

function groupDto(notificationId: string, postId: string, actorCount: number): NotificationGroupDto {
  return {
    key: `${REACTION_GROUP_PREFIX}${postId}`,
    kind: 'reactions',
    subject: {type: 'post', id: postId},
    actorCount,
    expandable: true,
    actorsPath: `/v1/notifications/${notificationId}/actors`,
  }
}

function reactionGroupBody(count: number): string {
  if (count === 0) return 'No reactions remain on your post'
  return count === 1 ? 'reacted to your post' : `${count} people reacted to your post`
}

/** Find 488: cleared rows live this long, then are deleted, not archived. */
export const NOTIFICATION_HISTORY_RETENTION_HOURS = 24
const TRAY_LIMIT = 50

export class NotificationRepository {
  constructor(private readonly db: ModulaDb) {}

  async listForActor(actorId: string, limit: number, cursor: string | null): Promise<NotificationDto[]> {
    await this.purgeExpiredHistory(actorId)
    return this.visibleRows(actorId, 'inbox', limit + 1, cursor)
  }

  // Grouped actor counts, fallback redaction and muted conversations
  // have to agree between the inbox and both tray sections.
  private async visibleRows(actorId: string, view: 'inbox' | 'cleared' | 'snoozed', limit: number, cursor: string | null): Promise<NotificationDto[]> {
    const [excludedActorIds, mutedPostIds] = await Promise.all([
      this.excludedActorIds(actorId),
      mutedPostIdsForActor(this.db, actorId),
    ])
    let query = this.db
      .selectFrom('notifications')
      .leftJoin('profiles', join =>
        join
          .onRef('profiles.actor_id', '=', 'notifications.actor_id')
          .on('profiles.deleted_at', 'is', null),
      )
      .selectAll('notifications')
      .select([
        'profiles.id as profile_id',
        'profiles.handle as profile_handle',
        'profiles.display_name as profile_display_name',
        'profiles.avatar_url as profile_avatar_url',
      ])
      .where('notifications.recipient_actor_id', '=', actorId)
      .where('notifications.deleted_at', 'is', null)
    if (view === 'cleared') {
      query = query.where('notifications.dismissed_at', 'is not', null).orderBy('notifications.dismissed_at', 'desc')
    } else if (view === 'snoozed') {
      query = query.where('notifications.dismissed_at', 'is', null).where('notifications.snoozed_until', '>', new Date()).orderBy('notifications.snoozed_until', 'asc')
    } else {
      query = query.where('notifications.dismissed_at', 'is', null)
        .where(({eb, or}) => or([
          eb('notifications.snoozed_until', 'is', null),
          eb('notifications.snoozed_until', '<=', new Date()),
        ]))
        .orderBy('notifications.created_at', 'desc')
    }
    query = query.orderBy('notifications.id', 'desc').limit(limit)
    if (excludedActorIds.length > 0) {
      // A reaction group survives its latest actor being blocked or muted:
      // the group is the subject's, not that actor's. The excluded actor is
      // stripped from the DTO below and never counted.
      query = query.where(({eb, or}) => or([
        eb('notifications.actor_id', 'is', null),
        eb('notifications.actor_id', 'not in', excludedActorIds),
        eb('notifications.dedupe_key', 'like', `${REACTION_GROUP_PREFIX}%`),
      ]))
    }
    if (mutedPostIds.length > 0) {
      // Find 416: a muted conversation leaves the list in SQL, so a page
      // never shortens and a cursor never fakes an end. Social only — a
      // security or system notification about the same post always shows.
      // Comment resources (a mention inside a comment) resolve to their
      // post; a deleted comment resolves to nothing and stays.
      const muted = sql.join(mutedPostIds)
      query = query.where(sql<boolean>`NOT (
        notifications.category = 'social' AND (
          (notifications.resource_type = 'post' AND notifications.resource_id IN (${muted}))
          OR (notifications.resource_type = 'comment' AND EXISTS (
            SELECT 1 FROM greenfield_comments muted_comment
            WHERE muted_comment.comment_id = notifications.resource_id
              AND muted_comment.post_id IN (${muted})
          ))
        )
      )`)
    }
    if (cursor) {
      const [createdAt, id] = cursor.split('|')
      if (!createdAt || !id) throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      query = query.where(({eb, or, and}) =>
        or([
          eb('notifications.created_at', '<', new Date(createdAt)),
          and([eb('notifications.created_at', '=', new Date(createdAt)), eb('notifications.id', '<', id)]),
        ]),
      )
    }
    const rows = await query.execute()
    const groupPostIds = [...new Set(rows.map(reactionGroupPostId).filter((id): id is string => Boolean(id)))]
    const canonicalCounts = await this.reactionCounts(actorId, excludedActorIds, groupPostIds)
    const excluded = new Set(excludedActorIds)
    return rows.map(row => {
      const groupPostId = reactionGroupPostId(row)
      const actorCount = groupPostId ? canonicalCounts.get(groupPostId) ?? 0 : null
      const actorVisible = Boolean(row.actor_id) && !excluded.has(row.actor_id!)
      return {
        id: row.id,
        type: row.type as NotificationDto['type'],
        category: row.category,
        channels: channels(row.channels),
        dedupeKey: row.dedupe_key ?? undefined,
        aggregateCount: actorCount ?? row.aggregate_count,
        body: actorCount === null ? row.body : reactionGroupBody(actorCount),
        actorId: actorVisible ? row.actor_id ?? undefined : undefined,
        actor: actorVisible && row.profile_id && row.actor_id && row.profile_handle && row.profile_display_name
          ? {
              id: row.profile_id,
              actorId: row.actor_id,
              handle: row.profile_handle,
              displayName: row.profile_display_name,
              ...(row.profile_avatar_url ? {avatarUrl: row.profile_avatar_url} : {}),
            }
          : undefined,
        resourceType: row.resource_type ?? undefined,
        resourceId: row.resource_id ?? undefined,
        title: row.title ?? undefined,
        deepLink: row.deep_link ?? undefined,
        readAt: row.read_at?.toISOString() ?? null,
        priorityTier: row.priority_tier ?? undefined,
        priorityReason: row.priority_reason ?? undefined,
        digestDueAt: row.digest_due_at?.toISOString() ?? undefined,
        dismissedAt: row.dismissed_at?.toISOString() ?? undefined,
        snoozedUntil: row.snoozed_until?.toISOString() ?? undefined,
        ...(groupPostId && actorCount !== null ? {group: groupDto(row.id, groupPostId, actorCount)} : {}),
        createdAt: row.created_at.toISOString(),
      }
    })
  }

  /**
   * The expandable actor list for one group. Null when the notification is
   * not the caller's (or its post is gone or not theirs — fail closed, no
   * existence leak); `grouped: false` when the caller's notification is a
   * kind that never groups.
   */
  async groupActors(
    actorId: string,
    notificationId: string,
    limit: number,
    cursor: string | null,
  ): Promise<
    | {grouped: false}
    | {grouped: true; group: NotificationGroupDto & {readAt: string | null}; actors: NotificationGroupActorDto[]}
    | null
  > {
    const notification = await this.db
      .selectFrom('notifications')
      .selectAll()
      .where('id', '=', notificationId)
      .where('recipient_actor_id', '=', actorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!notification) return null
    const postId = reactionGroupPostId(notification)
    if (!postId) return {grouped: false}
    const post = await this.db
      .selectFrom('posts')
      .select(['id', 'author_actor_id'])
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!post || post.author_actor_id !== actorId) return null

    const excludedActorIds = await this.excludedActorIds(actorId)
    const total = (await this.reactionCounts(actorId, excludedActorIds, [postId])).get(postId) ?? 0
    let query = this.db
      .selectFrom('greenfield_reactions')
      .innerJoin('profiles', join =>
        join
          .onRef('profiles.actor_id', '=', 'greenfield_reactions.actor_id')
          .on('profiles.deleted_at', 'is', null),
      )
      .select([
        'greenfield_reactions.reaction_id as reaction_id',
        'greenfield_reactions.reaction_type as reaction_type',
        'greenfield_reactions.updated_at as reacted_at',
        'greenfield_reactions.actor_id as actor_id',
        'profiles.id as profile_id',
        'profiles.handle as handle',
        'profiles.display_name as display_name',
        'profiles.avatar_url as avatar_url',
      ])
      .where('greenfield_reactions.post_id', '=', postId)
      .where('greenfield_reactions.actor_id', '<>', actorId)
      .orderBy('greenfield_reactions.updated_at', 'desc')
      .orderBy('greenfield_reactions.reaction_id', 'desc')
      .limit(limit + 1)
    if (excludedActorIds.length > 0) {
      query = query.where('greenfield_reactions.actor_id', 'not in', excludedActorIds)
    }
    if (cursor) {
      const [reactedAt, reactionId] = cursor.split('|')
      const at = reactedAt ? new Date(reactedAt) : null
      if (!at || Number.isNaN(at.getTime()) || !reactionId) {
        throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      }
      query = query.where(({eb, or, and}) =>
        or([
          eb('greenfield_reactions.updated_at', '<', at),
          and([eb('greenfield_reactions.updated_at', '=', at), eb('greenfield_reactions.reaction_id', '<', reactionId)]),
        ]),
      )
    }
    const rows = await query.execute()
    return {
      grouped: true,
      group: {...groupDto(notification.id, postId, total), readAt: notification.read_at?.toISOString() ?? null},
      actors: rows.map(row => ({
        reactionId: row.reaction_id,
        reactionType: row.reaction_type,
        reactedAt: row.reacted_at.toISOString(),
        actor: {
          id: row.profile_id,
          actorId: row.actor_id,
          handle: row.handle,
          displayName: row.display_name,
          ...(row.avatar_url ? {avatarUrl: row.avatar_url} : {}),
        },
      })),
    }
  }

  /** Canonical visible reaction counts, one query for a whole page. */
  private async reactionCounts(actorId: string, excludedActorIds: string[], postIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    if (postIds.length === 0) return counts
    let query = this.db
      .selectFrom('greenfield_reactions')
      .innerJoin('profiles', join =>
        join
          .onRef('profiles.actor_id', '=', 'greenfield_reactions.actor_id')
          .on('profiles.deleted_at', 'is', null),
      )
      .select('greenfield_reactions.post_id as post_id')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('greenfield_reactions.post_id', 'in', postIds)
      .where('greenfield_reactions.actor_id', '<>', actorId)
      .groupBy('greenfield_reactions.post_id')
    if (excludedActorIds.length > 0) {
      query = query.where('greenfield_reactions.actor_id', 'not in', excludedActorIds)
    }
    for (const row of await query.execute()) counts.set(row.post_id, Number(row.count))
    return counts
  }

  private async excludedActorIds(actorId: string): Promise<string[]> {
    const [blocks, mutes] = await Promise.all([
      this.db.selectFrom('blocks').select(['blocker_actor_id', 'blocked_actor_id'])
        .where('deleted_at', 'is', null)
        .where(({eb, or}) => or([eb('blocker_actor_id', '=', actorId), eb('blocked_actor_id', '=', actorId)]))
        .execute(),
      this.db.selectFrom('mutes').select('muted_actor_id')
        .where('muter_actor_id', '=', actorId).where('deleted_at', 'is', null).execute(),
    ])
    const excluded = new Set(mutes.map(row => row.muted_actor_id))
    for (const row of blocks) excluded.add(row.blocker_actor_id === actorId ? row.blocked_actor_id : row.blocker_actor_id)
    return [...excluded]
  }

  async markRead(actorId: string, notificationId: string): Promise<boolean> {
    const result = await this.db
      .updateTable('notifications')
      .set({read_at: new Date(), updated_at: new Date()})
      .where('id', '=', notificationId)
      .where('recipient_actor_id', '=', actorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return Number(result.numUpdatedRows ?? 0) > 0
  }

  async markAllRead(actorId: string): Promise<number> {
    const result = await this.db
      .updateTable('notifications')
      .set({read_at: new Date(), updated_at: new Date()})
      .where('recipient_actor_id', '=', actorId)
      .where('read_at', 'is', null)
      .where('deleted_at', 'is', null)
      .where('dismissed_at', 'is', null)
      .where(({eb, or}) => or([eb('snoozed_until', 'is', null), eb('snoozed_until', '<=', new Date())]))
      .executeTakeFirst()
    return Number(result.numUpdatedRows ?? 0)
  }
  // Find 488: recently cleared + snoozed tray. Every read and write is
  // scoped to the recipient actor, blocked/muted actors are re-checked
  // at read time (the same exclusion as the main list), and cleared
  // rows are deleted after the retention window rather than kept as a
  // quiet archive. This is Modula's own notification centre only; no
  // claim is made over notifications outside it.

  async tray(actorId: string): Promise<NotificationTrayDto> {
    await this.purgeExpiredHistory(actorId)
    const historyEnabled = await this.historyEnabled(actorId)
    const [recentlyCleared, snoozed] = await Promise.all([
      historyEnabled ? this.visibleRows(actorId, 'cleared', TRAY_LIMIT, null) : Promise.resolve([]),
      this.visibleRows(actorId, 'snoozed', TRAY_LIMIT, null),
    ])
    return {historyEnabled, retentionHours: NOTIFICATION_HISTORY_RETENTION_HOURS, recentlyCleared, snoozed}
  }

  /** Clear one row. With history on it moves to Recently cleared for
   *  the retention window; with history off it is deleted at once.
   *  Clearing an already cleared row keeps its original time. */
  async dismiss(actorId: string, notificationId: string): Promise<{retained: boolean} | null> {
    await this.purgeExpiredHistory(actorId)
    return this.db.transaction().execute(async trx => {
      // Serialize against history changes even before a preference exists.
      await trx.insertInto('notification_tray_preferences')
        .values({recipient_actor_id: actorId, history_enabled: true, updated_at: new Date()})
        .onConflict(oc => oc.column('recipient_actor_id').doNothing()).execute()
      const {history_enabled: retained} = await trx.selectFrom('notification_tray_preferences')
        .select('history_enabled').where('recipient_actor_id', '=', actorId).forUpdate().executeTakeFirstOrThrow()
      const now = new Date()
      const row = await trx.updateTable('notifications')
        .set({dismissed_at: sql`COALESCE(dismissed_at, NOW())`, snoozed_until: null, updated_at: now})
        .where('id', '=', notificationId).where('recipient_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).returning('id').executeTakeFirst()
      if (!row) return null
      if (!retained) await this.purgeExpiredHistory(actorId, trx)
      return {retained}
    })
  }

  async restore(actorId: string, notificationId: string): Promise<boolean> {
    await this.purgeExpiredHistory(actorId)
    const result = await this.db.updateTable('notifications')
      .set({dismissed_at: null, updated_at: new Date()})
      .where('id', '=', notificationId).where('recipient_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).where('dismissed_at', 'is not', null)
      .executeTakeFirst()
    return Number(result.numUpdatedRows ?? 0) > 0
  }

  /** Snooze this one row, distinct from the find-30 source rule that
   *  holds future notifications like it. */
  async snooze(actorId: string, notificationId: string, hours: number): Promise<string | null> {
    const until = new Date(Date.now() + hours * 3_600_000)
    const result = await this.db.updateTable('notifications')
      .set({snoozed_until: until, updated_at: new Date()})
      .where('id', '=', notificationId).where('recipient_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).where('dismissed_at', 'is', null)
      .executeTakeFirst()
    return Number(result.numUpdatedRows ?? 0) > 0 ? until.toISOString() : null
  }

  async unsnooze(actorId: string, notificationId: string): Promise<boolean> {
    const result = await this.db.updateTable('notifications')
      .set({snoozed_until: null, updated_at: new Date()})
      .where('id', '=', notificationId).where('recipient_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).where('snoozed_until', 'is not', null)
      .executeTakeFirst()
    return Number(result.numUpdatedRows ?? 0) > 0
  }

  async setHistoryEnabled(actorId: string, enabled: boolean): Promise<boolean> {
    return this.db.transaction().execute(async trx => {
      await trx.insertInto('notification_tray_preferences')
        .values({recipient_actor_id: actorId, history_enabled: enabled, updated_at: new Date()})
        .onConflict(oc => oc.column('recipient_actor_id')
          .doUpdateSet({history_enabled: enabled, updated_at: new Date()}))
        .execute()
      if (!enabled) await this.purgeExpiredHistory(actorId, trx)
      return enabled
    })
  }

  private async historyEnabled(actorId: string): Promise<boolean> {
    const row = await this.db.selectFrom('notification_tray_preferences').select('history_enabled')
      .where('recipient_actor_id', '=', actorId).executeTakeFirst()
    return row?.history_enabled ?? true
  }

  private async purgeExpiredHistory(actorId: string, db: ModulaDb = this.db): Promise<void> {
    await sql`SELECT public.greenfield_purge_notification_tray(${actorId})`.execute(db)
  }
}

function channels(value: unknown): NotificationChannel[] {
  if (!Array.isArray(value)) return ['in-app']
  return value.filter((item): item is NotificationChannel =>
    item === 'in-app' || item === 'email' || item === 'web-push',
  )
}
