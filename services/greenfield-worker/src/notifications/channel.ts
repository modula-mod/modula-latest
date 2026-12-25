import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'
import {PermanentJobError} from '../jobs/errors.js'

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

type ChannelMessageRow = {
  message_id: string
  channel_id: string
  author_actor_id: string
  kind: 'text' | 'photo' | 'video' | 'voice'
  text: string | null
  media_kind: 'photo' | 'video' | 'voice' | null
  deleted_at: Date | null
}

/**
 * S1 dependency (pinned announcements): slice S1 adds
 * `pinned_at` to greenfield_broadcast_channel_messages in migration 191.
 * That migration is a separate PR and is NOT in this tree, so there is no
 * pinned column to read yet and every message reads as unpinned. The
 * highlights rule routes through this single helper on purpose: when S1
 * lands, this becomes `return message.pinned_at != null` (plus the column
 * on the worker Database type) and nothing else in the fan-out changes.
 */
function isPinned(_message: ChannelMessageRow): boolean {
  return false
}

/**
 * The highlights rule (Channels Wave 1, S3): a follower at level
 * 'highlights' is notified ONLY for a pinned announcement, a poll
 * announcement, or a media announcement (photo / video / voice). A plain
 * text announcement never notifies a highlights follower.
 */
async function pollExists(db: ModulaWorkerDb, messageId: string): Promise<boolean> {
  const poll = await db
    .selectFrom('greenfield_broadcast_channel_polls')
    .select('poll_id')
    .where('message_id', '=', messageId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return Boolean(poll)
}

async function isHighlightAnnouncement(db: ModulaWorkerDb, message: ChannelMessageRow): Promise<boolean> {
  if (isPinned(message)) return true
  if (message.kind !== 'text' || message.media_kind !== null) return true
  return pollExists(db, message.message_id)
}

function announcementBody(message: ChannelMessageRow, hasPoll: boolean, ownerName: string): string {
  if (hasPoll) return `${ownerName} posted a poll`
  if (message.kind === 'photo') return `${ownerName} posted a photo`
  if (message.kind === 'video') return `${ownerName} posted a video`
  if (message.kind === 'voice') return `${ownerName} posted a voice message`
  return `${ownerName}: ${message.text ?? ''}`.slice(0, 500)
}

/**
 * Channel announcement fan-out (Channels Wave 1, S3). Consumes the
 * `channel.message-created` outbox event (published by BroadcastChannel
 * Service.postMessage, migration 143's registry already lists
 * greenfield.notifications as a permitted subscriber) and the
 * `channel.poll-created` event, and writes one in-app notification
 * (type 'channel', category 'social') per eligible follower.
 *
 * Why two events: a poll is attached to an already-posted message
 * (createPoll takes a messageId), so at message-created time a poll
 * announcement is still a plain text message. The poll-created handler
 * re-runs the same fan-out; both use the per-recipient dedupe key
 * `channel-message:<messageId>` with ON CONFLICT DO NOTHING, so a
 * follower notified by the first pass is never notified twice, and a
 * follower whose level only qualifies once the poll exists (highlights)
 * is picked up by the second pass.
 *
 * Per-follower preference (migration 193, on the follows row):
 *   level 'all'        — every announcement.
 *   level 'highlights' — only highlight announcements (see above).
 *   level 'none'       — never.
 *   muted              — never, whatever the level (mute is the channel
 *                        mute state; it suppresses without erasing level).
 * The channel owner is never notified about their own announcement, and
 * the channels visibility rule is honoured: a follower who blocked the
 * owner, was blocked by the owner, or muted the owner (the
 * channelExcludedActorIds set from domains/channels/visibility.ts,
 * rebuilt here from blocks/mutes the way live.ts rebuilds its block set)
 * is not notified. Global notification preferences still apply the way
 * they do for live: a row with in_app_enabled off, or the social
 * category disabled, suppresses the in-app row.
 *
 * Push: in-app only. Inserting the notifications row is the whole send
 * path other kinds use, and the push trigger
 * (push_enqueue_for_notification) maps known types to push categories —
 * it has no mapping for 'channel', and the priority classifier tiers
 * these rows 'digest' by default, which never enqueues an immediate
 * push. No new push category or preference column is created here.
 *
 * Idempotent: at-least-once retries converge via the dedupe key.
 */
export async function handleChannelMessageCreated(
  db: ModulaWorkerDb,
  rawPayload: unknown,
): Promise<{notified: number; skipped: number}> {
  const messageId = payloadMessageId(rawPayload, 'channel.message-created')
  return fanOutChannelAnnouncement(db, messageId)
}

export async function handleChannelPollCreated(
  db: ModulaWorkerDb,
  rawPayload: unknown,
): Promise<{notified: number; skipped: number}> {
  const messageId = payloadMessageId(rawPayload, 'channel.poll-created')
  return fanOutChannelAnnouncement(db, messageId)
}

function payloadMessageId(rawPayload: unknown, eventType: string): string {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new PermanentJobError('VALIDATION_FAILED', `${eventType} payload must be an object`)
  }
  const p = rawPayload as Record<string, unknown>
  const messageId = String(p.messageId ?? p.aggregateId ?? '')
  if (!messageId) throw new PermanentJobError('VALIDATION_FAILED', `${eventType} payload requires messageId`)
  return messageId
}

async function fanOutChannelAnnouncement(
  db: ModulaWorkerDb,
  messageId: string,
): Promise<{notified: number; skipped: number}> {
  const message = await db
    .selectFrom('greenfield_broadcast_channel_messages')
    .selectAll()
    .where('message_id', '=', messageId)
    .executeTakeFirst()
  // Deleted (or never existed) before the job ran: nothing to notify about.
  if (!message || message.deleted_at) return {notified: 0, skipped: 0}
  const channel = await db
    .selectFrom('greenfield_broadcast_channels')
    .selectAll()
    .where('channel_id', '=', message.channel_id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!channel) return {notified: 0, skipped: 0}
  const ownerActorId = channel.owner_actor_id

  const owner = await db
    .selectFrom('profiles')
    .select(['handle', 'display_name'])
    .where('actor_id', '=', ownerActorId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  const ownerName = owner?.display_name || owner?.handle || 'Channel owner'

  const followRows = await db
    .selectFrom('greenfield_broadcast_channel_follows')
    .select(['actor_id', 'notification_level', 'muted'])
    .where('channel_id', '=', channel.channel_id)
    .execute()
  const followerIds = [...new Set(followRows.map(row => row.actor_id))].filter(id => id !== ownerActorId)
  if (followerIds.length === 0) return {notified: 0, skipped: 0}
  const followByActor = new Map(followRows.map(row => [row.actor_id, row]))

  const highlight = await isHighlightAnnouncement(db, message)
  const hasPoll = message.kind === 'text' && message.media_kind === null
    ? await pollExists(db, message.message_id)
    : false

  const [prefsRows, blockRows, muteRows] = await Promise.all([
    db.selectFrom('notification_preferences').selectAll().where('actor_id', 'in', followerIds).execute(),
    db
      .selectFrom('blocks')
      .select(['blocker_actor_id', 'blocked_actor_id'])
      .where('deleted_at', 'is', null)
      .where(({eb, or}) => or([eb('blocker_actor_id', '=', ownerActorId), eb('blocked_actor_id', '=', ownerActorId)]))
      .execute(),
    db
      .selectFrom('mutes')
      .select(['muter_actor_id', 'muted_actor_id'])
      .where('deleted_at', 'is', null)
      .where('muted_actor_id', '=', ownerActorId)
      .where('muter_actor_id', 'in', followerIds)
      .execute(),
  ])
  const prefsByActor = new Map(prefsRows.map(row => [row.actor_id, row]))
  // The channels visibility exclusion set, scoped to this owner: blocks in
  // either direction, plus followers who muted the owner.
  const excluded = new Set<string>()
  for (const row of blockRows) {
    if (row.blocker_actor_id === ownerActorId) excluded.add(row.blocked_actor_id)
    if (row.blocked_actor_id === ownerActorId) excluded.add(row.blocker_actor_id)
  }
  for (const row of muteRows) excluded.add(row.muter_actor_id)
  const categoryDisabled = (value: unknown): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    return (value as Record<string, unknown>).social === false
  }

  const now = new Date()
  const body = announcementBody(message, hasPoll, ownerName)
  const dedupeKey = `channel-message:${message.message_id}`
  let notified = 0
  let skipped = 0
  // Chunked inserts so a channel with many followers does not build one
  // giant statement (same shape as the live.started fan-out).
  for (let offset = 0; offset < followerIds.length; offset += 500) {
    const chunk = followerIds.slice(offset, offset + 500)
    const values = []
    for (const recipientActorId of chunk) {
      const follow = followByActor.get(recipientActorId)!
      if (excluded.has(recipientActorId)) { skipped += 1; continue }
      if (follow.muted || follow.notification_level === 'none') { skipped += 1; continue }
      if (follow.notification_level === 'highlights' && !highlight) { skipped += 1; continue }
      const prefs = prefsByActor.get(recipientActorId)
      if (prefs && (!prefs.in_app_enabled || categoryDisabled(prefs.category_preferences))) { skipped += 1; continue }
      values.push({
        id: randomUUID(),
        recipient_actor_id: recipientActorId,
        actor_id: ownerActorId,
        type: 'channel' as const,
        category: 'social' as const,
        channels: jsonb(['in-app']),
        dedupe_key: dedupeKey,
        aggregate_count: 1,
        aggregate_window_started_at: now,
        last_aggregated_at: now,
        resource_type: 'broadcast-channel-message',
        resource_id: message.message_id,
        body,
        title: channel.title,
        deep_link: `modula://channels/${channel.channel_id}`,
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
    notified += Number(inserted[0]?.numInsertedOrUpdatedRows ?? 0n)
  }
  return {notified, skipped}
}
