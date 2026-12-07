import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'
import {PermanentJobError} from '../jobs/errors.js'

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

/**
 * `live.started` fan-out (P1 LIVE): when a host goes live, every follower
 * gets one in-app notification ("<name> is live: <title>", deep link
 * modula://live/<streamId>). The push itself is enqueued by the
 * notifications_push_enqueue trigger (migration 080, widened by 141 to map
 * 'live' notifications to the 'live' push category); the dispatcher
 * honours push_notification_preferences.live_enabled at dispatch time.
 *
 * Why this is a job, not a push-rules-registry entry: the registry sweep
 * runs daily, which would notify followers up to 24 h late and cap the
 * rule at 3 fires per account. A live event needs immediate fan-out, so
 * the API enqueues one `live.started` outbox event at go-live and this
 * handler fans it out. The copy/deep-link defaults live here, next to the
 * other social notification writers.
 *
 * Idempotent: the dedupe key is `live:<streamId>` per recipient, so an
 * at-least-once retry converges via ON CONFLICT DO NOTHING (same shape as
 * the idempotent path in notifications/create.ts).
 */
export async function handleLiveStarted(
  db: ModulaWorkerDb,
  rawPayload: unknown,
): Promise<{notified: number; skipped: number}> {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new PermanentJobError('VALIDATION_FAILED', 'live.started payload must be an object')
  }
  const p = rawPayload as Record<string, unknown>
  const streamId = String(p.streamId ?? p.aggregateId ?? '')
  if (!streamId) throw new PermanentJobError('VALIDATION_FAILED', 'live.started payload requires streamId')
  const stream = await db
    .selectFrom('live_streams')
    .selectAll()
    .where('id', '=', streamId)
    .executeTakeFirst()
  // Ended before the job ran: nothing to notify about.
  if (!stream || stream.status !== 'live') return {notified: 0, skipped: 0}
  const host = await db
    .selectFrom('profiles')
    .select(['handle', 'display_name'])
    .where('actor_id', '=', stream.host_actor_id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!host) return {notified: 0, skipped: 0}
  const hostName = host.display_name || host.handle

  const followerRows = await db
    .selectFrom('follows')
    .select('follower_actor_id')
    .where('followed_actor_id', '=', stream.host_actor_id)
    .where('deleted_at', 'is', null)
    .execute()
  const followerIds = [...new Set(followerRows.map(row => row.follower_actor_id))].filter(id => id !== stream.host_actor_id)
  if (followerIds.length === 0) return {notified: 0, skipped: 0}

  const [prefsRows, blockedRows] = await Promise.all([
    db.selectFrom('notification_preferences').selectAll().where('actor_id', 'in', followerIds).execute(),
    db
      .selectFrom('blocks')
      .select(['blocker_actor_id', 'blocked_actor_id'])
      .where('deleted_at', 'is', null)
      .where(({eb, or}) => or([eb('blocker_actor_id', '=', stream.host_actor_id), eb('blocked_actor_id', '=', stream.host_actor_id)]))
      .execute(),
  ])
  const prefsByActor = new Map(prefsRows.map(row => [row.actor_id, row]))
  const blocked = new Set<string>()
  for (const row of blockedRows) {
    if (row.blocker_actor_id === stream.host_actor_id) blocked.add(row.blocked_actor_id)
    if (row.blocked_actor_id === stream.host_actor_id) blocked.add(row.blocker_actor_id)
  }
  const categoryDisabled = (value: unknown): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    return (value as Record<string, unknown>).social === false
  }
  const now = new Date()
  const body = `${hostName} is live: ${stream.title}`.slice(0, 1000)
  const title = `${hostName} is live`
  const dedupeKey = `live:${streamId}`
  let notified = 0
  let skipped = 0
  // Chunked inserts so a host with many followers does not build one giant statement.
  for (let offset = 0; offset < followerIds.length; offset += 500) {
    const chunk = followerIds.slice(offset, offset + 500)
    const values = []
    for (const recipientActorId of chunk) {
      if (blocked.has(recipientActorId)) { skipped += 1; continue }
      const prefs = prefsByActor.get(recipientActorId)
      if (prefs && (!prefs.in_app_enabled || !prefs.live_enabled || categoryDisabled(prefs.category_preferences))) { skipped += 1; continue }
      values.push({
        id: randomUUID(),
        recipient_actor_id: recipientActorId,
        actor_id: stream.host_actor_id,
        type: 'live' as const,
        category: 'social' as const,
        channels: jsonb(['in-app']),
        dedupe_key: dedupeKey,
        aggregate_count: 1,
        aggregate_window_started_at: now,
        last_aggregated_at: now,
        resource_type: 'live-stream',
        resource_id: streamId,
        body,
        title,
        deep_link: `modula://live/${streamId}`,
        read_at: null,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        version: 1,
      })
    }
    if (values.length === 0) continue
    const inserted = await db
      .insertInto('notifications')
      .values(values)
      .onConflict(conflict => conflict
        .columns(['recipient_actor_id', 'dedupe_key'])
        .where('dedupe_key', 'is not', null)
        .where('deleted_at', 'is', null)
        .doNothing())
      .execute()
    // execute() returns one InsertResult per statement, not per row:
    // the count lives in numInsertedOrUpdatedRows (NOT numAffectedRows —
    // that is the update/delete result shape; inserts report here).
    notified += Number(inserted[0]?.numInsertedOrUpdatedRows ?? 0n)
  }
  return {notified, skipped}
}
