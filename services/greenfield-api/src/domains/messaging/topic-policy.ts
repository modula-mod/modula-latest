import {sql, type Transaction} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'

/**
 * Group topics (find 503): shared rules with no import of the messaging
 * service, so the core send/read paths and the topics service can both use
 * them without a cycle.
 *
 * General is not a row: it is `topic_id IS NULL`, which is exactly where
 * every message sent before topics were turned on already lives. Turning
 * topics on therefore rewrites no history, and turning them off again
 * deletes nothing.
 */

export const GROUP_TOPICS_MAX = 50
export const GROUP_TOPIC_NAME_MAX = 64
export const GROUP_TOPIC_ICON_MAX = 16
export const TOPIC_NOTIFY_LEVELS = ['all', 'mentions', 'none'] as const
export type TopicNotifyLevel = (typeof TOPIC_NOTIFY_LEVELS)[number]

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

/** A topic name, trimmed. "General" is reserved for the un-topiced stream. */
export function topicName(value: unknown): string {
  if (typeof value !== 'string') fail('VALIDATION_FAILED', 'Topic name is required')
  const name = (value as string).trim().replace(/\s+/g, ' ')
  if (!name || name.length > GROUP_TOPIC_NAME_MAX) {
    fail('VALIDATION_FAILED', `Topic name must be 1-${GROUP_TOPIC_NAME_MAX} characters`)
  }
  if (name.toLowerCase() === 'general') fail('VALIDATION_FAILED', 'General is already the name of the main stream')
  return name
}

/**
 * Optional short icon (an emoji in practice); null clears it. An empty or
 * whitespace-only string clears it too: returning the trimmed empty string
 * would break the database icon length check as an unmapped 500.
 */
export function topicIcon(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    fail('VALIDATION_FAILED', `Topic icon must be at most ${GROUP_TOPIC_ICON_MAX} characters`)
  }
  const icon = (value as string).trim()
  if (!icon) return null
  if (icon.length > GROUP_TOPIC_ICON_MAX) {
    fail('VALIDATION_FAILED', `Topic icon must be at most ${GROUP_TOPIC_ICON_MAX} characters`)
  }
  return icon
}

/**
 * Topic state may only be written while topics are on. Turning topics off
 * preserves every stored read point and notification choice, inactive,
 * for when they come back; it does not leave a side door that keeps
 * accepting per-topic state for a group that is one stream again. The
 * legacy whole-chat read and the group notification level are the paths
 * while topics are off.
 */
export function requireTopicsEnabled(topicsEnabled: boolean): void {
  if (!topicsEnabled) fail('CONFLICT', 'Topics are not turned on for this group')
}

/**
 * Per-topic notification choice. `null` means "no choice here, follow the
 * group", which is different from choosing the same level as the group:
 * a later group change must move the first and not the second.
 */
export function topicNotifyLevel(value: unknown): TopicNotifyLevel | null {
  if (value === null) return null
  if ((TOPIC_NOTIFY_LEVELS as readonly string[]).includes(value as string)) return value as TopicNotifyLevel
  return fail('VALIDATION_FAILED', 'notificationLevel must be all, mentions, none or null')
}

/** Shape of a topic id coming from a client; absent/null is General. */
export function parseTopicId(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 64) fail('VALIDATION_FAILED', 'topicId is invalid')
  return value as string
}

/**
 * A read scope from a query string: absent is the whole conversation,
 * `general` is the un-topiced stream, anything else is one topic. General
 * needs a word here because a query string cannot carry null.
 */
export function topicStream(value: unknown): {scoped: boolean; topicId: string | null} {
  if (value === undefined || value === null || value === '') return {scoped: false, topicId: null}
  if (value === 'general') return {scoped: true, topicId: null}
  return {scoped: true, topicId: parseTopicId(value)}
}

/**
 * Whether a push may go out, given the group level and an optional topic
 * choice. While topics are on the topic choice replaces the group level
 * for that topic only. While they are off the group is one stream and the
 * group level alone governs: a General choice of none made while topics
 * were on must not keep silencing the whole group, and a loud topic must
 * not keep overriding a quiet group. The stored choice is preserved, not
 * cleared, so turning topics back on restores it exactly. A mute is
 * handled by the caller and still lets a direct mention through.
 */
export function topicAllowsPush(
  groupLevel: TopicNotifyLevel | 'generic',
  topicLevel: TopicNotifyLevel | null | undefined,
  isMention: boolean,
  topicsEnabled: boolean,
): boolean {
  const level = topicsEnabled ? topicLevel ?? groupLevel : groupLevel
  if (level === 'none') return false
  if (level === 'mentions') return isMention
  return true
}

type Db = ModulaDb | Transaction<Database>

/**
 * Upsert one member's state for one stream (a topic, or General when
 * topicId is null). Two partial unique indexes carry the two cases, so the
 * conflict target differs; fields left undefined keep their stored value.
 */
export async function upsertTopicState(
  db: Db,
  conversationId: string,
  topicId: string | null,
  actorId: string,
  fields: {lastReadAt?: Date; notifyLevel?: TopicNotifyLevel | null},
): Promise<void> {
  const now = new Date()
  const lastReadAt = fields.lastReadAt ?? null
  const notifyLevel = fields.notifyLevel ?? null
  const setRead = fields.lastReadAt !== undefined
  const setNotify = fields.notifyLevel !== undefined
  if (topicId === null) {
    await sql`
      INSERT INTO greenfield_conversation_topic_state
        (conversation_id, topic_id, actor_id, last_read_at, notify_level, updated_at)
      VALUES (${conversationId}, NULL, ${actorId}, ${lastReadAt}, ${notifyLevel}, ${now})
      ON CONFLICT (conversation_id, actor_id) WHERE topic_id IS NULL DO UPDATE SET
        last_read_at = CASE WHEN ${setRead} THEN EXCLUDED.last_read_at
                            ELSE greenfield_conversation_topic_state.last_read_at END,
        notify_level = CASE WHEN ${setNotify} THEN EXCLUDED.notify_level
                            ELSE greenfield_conversation_topic_state.notify_level END,
        updated_at = EXCLUDED.updated_at`.execute(db)
    return
  }
  await sql`
    INSERT INTO greenfield_conversation_topic_state
      (conversation_id, topic_id, actor_id, last_read_at, notify_level, updated_at)
    VALUES (${conversationId}, ${topicId}, ${actorId}, ${lastReadAt}, ${notifyLevel}, ${now})
    ON CONFLICT (conversation_id, topic_id, actor_id) WHERE topic_id IS NOT NULL DO UPDATE SET
      last_read_at = CASE WHEN ${setRead} THEN EXCLUDED.last_read_at
                          ELSE greenfield_conversation_topic_state.last_read_at END,
      notify_level = CASE WHEN ${setNotify} THEN EXCLUDED.notify_level
                          ELSE greenfield_conversation_topic_state.notify_level END,
      updated_at = EXCLUDED.updated_at`.execute(db)
}
