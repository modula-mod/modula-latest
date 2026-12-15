import type {NotificationDto, NotificationTrayDto} from '@modula/api-contracts'
import type {NotificationChannel} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'

/** Find 488: cleared rows live this long, then are deleted, not archived. */
export const NOTIFICATION_HISTORY_RETENTION_HOURS = 24
const TRAY_LIMIT = 50

export class NotificationRepository {
  constructor(private readonly db: ModulaDb) {}

  async listForActor(actorId: string, limit: number, cursor: string | null): Promise<NotificationDto[]> {
    await this.purgeExpiredHistory(actorId)
    const excludedActorIds = await this.excludedActorIds(actorId)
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
      .where('notifications.dismissed_at', 'is', null)
      .where(({eb, or}) => or([
        eb('notifications.snoozed_until', 'is', null),
        eb('notifications.snoozed_until', '<=', new Date()),
      ]))
      .orderBy('notifications.created_at', 'desc')
      .orderBy('notifications.id', 'desc')
      .limit(limit + 1)
    if (excludedActorIds.length > 0) {
      query = query.where(({eb, or}) => or([
        eb('notifications.actor_id', 'is', null),
        eb('notifications.actor_id', 'not in', excludedActorIds),
      ]))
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
    return rows.map(row => this.toDto(row))
  }

  private toDto(row: any): NotificationDto {
    return {
      id: row.id,
      type: row.type as NotificationDto['type'],
      category: row.category,
      channels: channels(row.channels),
      dedupeKey: row.dedupe_key ?? undefined,
      aggregateCount: row.aggregate_count,
      body: row.body,
      actorId: row.actor_id ?? undefined,
      actor: row.profile_id && row.actor_id && row.profile_handle && row.profile_display_name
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
      createdAt: row.created_at.toISOString(),
    }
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
    const now = new Date()
    const [recentlyCleared, snoozed] = await Promise.all([
      historyEnabled
        ? this.trayRows(actorId, q => q.where('notifications.dismissed_at', 'is not', null).orderBy('notifications.dismissed_at', 'desc'))
        : Promise.resolve([] as NotificationDto[]),
      this.trayRows(actorId, q => q.where('notifications.dismissed_at', 'is', null).where('notifications.snoozed_until', '>', now).orderBy('notifications.snoozed_until', 'asc')),
    ])
    return {historyEnabled, retentionHours: NOTIFICATION_HISTORY_RETENTION_HOURS, recentlyCleared, snoozed}
  }

  private async trayRows(actorId: string, narrow: (q: any) => any): Promise<NotificationDto[]> {
    const excludedActorIds = await this.excludedActorIds(actorId)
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
    if (excludedActorIds.length > 0) {
      query = query.where(({eb, or}) => or([
        eb('notifications.actor_id', 'is', null),
        eb('notifications.actor_id', 'not in', excludedActorIds),
      ]))
    }
    const rows = await narrow(query).orderBy('notifications.id', 'desc').limit(TRAY_LIMIT).execute()
    return rows.map((row: any) => this.toDto(row))
  }

  /** Clear one row. With history on it moves to Recently cleared for
   *  the retention window; with history off it is deleted at once.
   *  Clearing an already cleared row keeps its original time. */
  async dismiss(actorId: string, notificationId: string): Promise<{retained: boolean} | null> {
    await this.purgeExpiredHistory(actorId)
    const row = await this.db.selectFrom('notifications').select(['dismissed_at'])
      .where('id', '=', notificationId).where('recipient_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) return null
    const retained = await this.historyEnabled(actorId)
    if (row.dismissed_at && retained) return {retained: true}
    if (!retained) {
      await this.hardDelete(actorId, q => q.where('id', '=', notificationId))
      return {retained}
    }
    const now = new Date()
    await this.db.updateTable('notifications')
      .set({dismissed_at: now, snoozed_until: null, updated_at: now})
      .where('id', '=', notificationId).where('recipient_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).execute()
    return {retained}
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
    await this.db.insertInto('notification_tray_preferences')
      .values({recipient_actor_id: actorId, history_enabled: enabled, updated_at: new Date()})
      .onConflict(oc => oc.column('recipient_actor_id')
        .doUpdateSet({history_enabled: enabled, updated_at: new Date()}))
      .execute()
    if (!enabled) {
      // Off means off now: the stored cleared rows are deleted in the
      // same request, not hidden until they age out. Snoozed rows are
      // active rows waiting for their time and are not history.
      await this.hardDelete(actorId, q => q.where('dismissed_at', 'is not', null))
    }
    return enabled
  }

  private async historyEnabled(actorId: string): Promise<boolean> {
    const row = await this.db.selectFrom('notification_tray_preferences').select('history_enabled')
      .where('recipient_actor_id', '=', actorId).executeTakeFirst()
    return row?.history_enabled ?? true
  }

  private async purgeExpiredHistory(actorId: string): Promise<void> {
    const cutoff = new Date(Date.now() - NOTIFICATION_HISTORY_RETENTION_HOURS * 3_600_000)
    await this.hardDelete(actorId, q => q.where('dismissed_at', '<=', cutoff))
  }

  /**
   * Deleted means gone, not soft-deleted: the notification row with its
   * body and deep link, and the push delivery that copies them
   * (push_deliveries has no FK, so it is removed explicitly; a queued
   * push for a cleared row therefore never sends).
   * greenfield_notification_delivery cascades from notifications. One
   * transaction, recipient-scoped throughout.
   */
  private async hardDelete(actorId: string, narrow: (q: any) => any): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const rows = await narrow(trx.selectFrom('notifications').select('id')
        .where('recipient_actor_id', '=', actorId).where('deleted_at', 'is', null)).execute()
      const ids = rows.map((row: any) => row.id as string)
      if (!ids.length) return
      await trx.deleteFrom('push_deliveries').where('notification_id', 'in', ids).execute()
      await trx.deleteFrom('notifications').where('id', 'in', ids)
        .where('recipient_actor_id', '=', actorId).execute()
    })
  }
}

function channels(value: unknown): NotificationChannel[] {
  if (!Array.isArray(value)) return ['in-app']
  return value.filter((item): item is NotificationChannel =>
    item === 'in-app' || item === 'email' || item === 'web-push',
  )
}
