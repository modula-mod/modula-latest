import type {NotificationDto} from '@modula/api-contracts'
import type {NotificationChannel} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'

export class NotificationRepository {
  constructor(private readonly db: ModulaDb) {}

  async listForActor(actorId: string, limit: number, cursor: string | null): Promise<NotificationDto[]> {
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
    return rows.map(row => ({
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
      createdAt: row.created_at.toISOString(),
    }))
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
      .executeTakeFirst()
    return Number(result.numUpdatedRows ?? 0)
  }
}

function channels(value: unknown): NotificationChannel[] {
  if (!Array.isArray(value)) return ['in-app']
  return value.filter((item): item is NotificationChannel =>
    item === 'in-app' || item === 'email' || item === 'web-push',
  )
}
