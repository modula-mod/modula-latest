import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {
  GROUP_TOPICS_MAX, parseTopicId, requireTopicsEnabled, topicIcon, topicName,
  topicNotifyLevel, upsertTopicState, type TopicNotifyLevel,
} from './topic-policy.js'

/**
 * One group, distinct topics (find 503).
 *
 * A plaintext group chat can opt into topics without splitting its
 * membership: same members, same roles, same blocks, same disappearing
 * timer. General is `topic_id IS NULL`, so history is never rewritten and
 * turning topics off again keeps every topic and every message readable in
 * the one unfiltered stream. Closed is not deleted: there is no delete in
 * v1, a closed topic simply takes no new messages.
 *
 * Read state is per stream. The effective read point is the later of the
 * topic state and the conversation member row, so the legacy
 * mark-the-whole-chat-read still clears everything, while reading one topic
 * clears only that topic (the conversation unread count in the core
 * service reads the same state). Group read receipts stay
 * conversation-level: reading a topic publishes no receipt.
 *
 * Encrypted conversations are refused outright, in the service and by a
 * database check. Groups cannot be end-to-end encrypted today; if they
 * ever can, topics need an encrypted protocol, never a plaintext side
 * table naming what people talk about.
 *
 * Not in this slice: community or channel topics (a community is a post
 * feed and a channel is broadcast; neither is this membership), per-topic
 * drafts (draft sync is its own contract), topic deletion, and moving a
 * message between topics.
 */

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export type GroupTopicDto = {
  /** Null is General, the un-topiced stream every old message is in. */
  id: string | null
  name: string
  icon: string | null
  pinned: boolean
  closed: boolean
  unreadCount: number
  mentionCount: number
  /** The member's own choice for this stream; null follows the group. */
  notificationLevel: TopicNotifyLevel | null
  lastMessageAt: string | null
  createdAt: string | null
}

type Member = {
  kind: string; encryption: string; topics_enabled: boolean
  role: string; last_read_at: Date | null; notify_level: TopicNotifyLevel | 'generic'
}
type TopicRow = {
  topic_id: string; name: string; icon: string | null
  pinned_at: Date | null; closed_at: Date | null; created_at: Date
}

export class GroupTopicsService {
  constructor(private readonly db: ModulaDb) {}

  /** Active group members only; everyone else gets the same 404. */
  private async member(conversationId: string, actorId: string): Promise<Member> {
    const {rows} = await sql<Member>`
      SELECT c.kind, c.encryption, c.topics_enabled, m.role, m.last_read_at, m.notify_level
      FROM greenfield_conversation_members m
      JOIN greenfield_conversations c ON c.conversation_id = m.conversation_id
      WHERE m.conversation_id = ${conversationId} AND m.actor_id = ${actorId} AND m.state = 'active'`.execute(this.db)
    const row = rows[0]
    if (!row || row.kind !== 'group') fail('NOT_FOUND', 'Group not found')
    if (row!.encryption !== 'plaintext') {
      fail('CONVERSATION_ENCRYPTED', 'Topics are not available in an end-to-end encrypted conversation')
    }
    return row!
  }

  private async admin(conversationId: string, actorId: string): Promise<Member> {
    const member = await this.member(conversationId, actorId)
    if (member.role !== 'owner' && member.role !== 'admin') {
      fail('FORBIDDEN', 'Only group admins can change topics')
    }
    return member
  }

  private async topic(conversationId: string, topicId: string): Promise<TopicRow> {
    const {rows} = await sql<TopicRow>`
      SELECT topic_id, name, icon, pinned_at, closed_at, created_at
      FROM greenfield_conversation_topics
      WHERE conversation_id = ${conversationId} AND topic_id = ${topicId}`.execute(this.db)
    if (!rows[0]) fail('NOT_FOUND', 'Topic not found')
    return rows[0]!
  }

  /** Turn topics on or off. Off deletes nothing and rewrites nothing. */
  async setEnabled(actorId: string, conversationId: string, input: Record<string, unknown>) {
    if (typeof input.enabled !== 'boolean') fail('VALIDATION_FAILED', 'enabled must be a boolean')
    await this.admin(conversationId, actorId)
    await sql`
      UPDATE greenfield_conversations
      SET topics_enabled = ${input.enabled}, updated_at = ${new Date()}
      WHERE conversation_id = ${conversationId}`.execute(this.db)
    return this.list(actorId, conversationId)
  }

  async list(actorId: string, conversationId: string) {
    const member = await this.member(conversationId, actorId)
    const {rows: topics} = await sql<TopicRow>`
      SELECT topic_id, name, icon, pinned_at, closed_at, created_at
      FROM greenfield_conversation_topics
      WHERE conversation_id = ${conversationId}
      ORDER BY pinned_at DESC NULLS LAST, created_at ASC, topic_id ASC`.execute(this.db)
    const {rows: states} = await sql<{topic_id: string | null; notify_level: TopicNotifyLevel | null}>`
      SELECT topic_id, notify_level FROM greenfield_conversation_topic_state
      WHERE conversation_id = ${conversationId} AND actor_id = ${actorId}`.execute(this.db)
    const {rows: blocked} = await sql<{blocker_actor_id: string; blocked_actor_id: string}>`
      SELECT blocker_actor_id, blocked_actor_id FROM blocks WHERE deleted_at IS NULL
        AND (blocker_actor_id = ${actorId} OR blocked_actor_id = ${actorId})`.execute(this.db)
    const hidden = blocked.map(r => (r.blocker_actor_id === actorId ? r.blocked_actor_id : r.blocker_actor_id))
    // Same unread shape as the core count: not your own, not expired, and
    // nothing from an actor blocked either way. The read point is the later
    // of this stream's state and the whole-chat member row.
    const {rows: counts} = await sql<{
      topic_id: string | null; unread: string; mentions: string; last_message_at: Date | null
    }>`
      SELECT msg.topic_id,
        count(*) FILTER (WHERE (msg.sender_actor_id IS NULL OR msg.sender_actor_id <> ${actorId})
          AND (GREATEST(state.last_read_at, ${member.last_read_at}) IS NULL
               OR msg.created_at > GREATEST(state.last_read_at, ${member.last_read_at}))) AS unread,
        count(mention.message_id) FILTER (WHERE
          (GREATEST(state.last_read_at, ${member.last_read_at}) IS NULL
           OR msg.created_at > GREATEST(state.last_read_at, ${member.last_read_at}))) AS mentions,
        max(msg.created_at) AS last_message_at
      FROM greenfield_conversation_messages msg
      LEFT JOIN greenfield_conversation_topic_state state
        ON state.conversation_id = msg.conversation_id AND state.actor_id = ${actorId}
       AND state.topic_id IS NOT DISTINCT FROM msg.topic_id
      LEFT JOIN greenfield_message_mentions mention
        ON mention.message_id = msg.message_id AND mention.actor_id = ${actorId}
      WHERE msg.conversation_id = ${conversationId}
        AND (msg.expires_at IS NULL OR msg.expires_at > ${new Date()})
        AND (msg.sender_actor_id IS NULL OR msg.sender_actor_id <> ALL(${hidden}::text[]))
      GROUP BY msg.topic_id`.execute(this.db)
    const byTopic = new Map(counts.map(r => [r.topic_id, r]))
    const notifyOf = new Map(states.map(r => [r.topic_id, r.notify_level]))
    const dto = (row: TopicRow | null): GroupTopicDto => {
      const count = byTopic.get(row?.topic_id ?? null)
      return {
        id: row?.topic_id ?? null,
        name: row?.name ?? 'General',
        icon: row?.icon ?? null,
        pinned: Boolean(row?.pinned_at),
        closed: Boolean(row?.closed_at),
        unreadCount: Number(count?.unread ?? 0),
        mentionCount: Number(count?.mentions ?? 0),
        notificationLevel: notifyOf.get(row?.topic_id ?? null) ?? null,
        lastMessageAt: count?.last_message_at ? new Date(count.last_message_at).toISOString() : null,
        createdAt: row ? new Date(row.created_at).toISOString() : null,
      }
    }
    return {
      topicsEnabled: member.topics_enabled,
      groupNotificationLevel: member.notify_level,
      maxTopics: GROUP_TOPICS_MAX,
      topics: [dto(null), ...topics.map(dto)],
    }
  }

  async create(actorId: string, conversationId: string, input: Record<string, unknown>) {
    const member = await this.admin(conversationId, actorId)
    requireTopicsEnabled(member.topics_enabled)
    const name = topicName(input.name)
    const icon = topicIcon(input.icon)
    const topicId = randomUUID()
    const now = new Date()
    try {
      // One lock per group, so two admins cannot race past the cap.
      await this.db.transaction().execute(async trx => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${conversationId}, 0))`.execute(trx)
        const {rows} = await sql<{count: string}>`
          SELECT count(*) AS count FROM greenfield_conversation_topics
          WHERE conversation_id = ${conversationId}`.execute(trx)
        if (Number(rows[0]?.count ?? 0) >= GROUP_TOPICS_MAX) {
          fail('CONFLICT', `A group can have at most ${GROUP_TOPICS_MAX} topics`)
        }
        await sql`
          INSERT INTO greenfield_conversation_topics
            (topic_id, conversation_id, name, icon, created_by_actor_id, created_at, updated_at)
          VALUES (${topicId}, ${conversationId}, ${name}, ${icon}, ${actorId}, ${now}, ${now})`.execute(trx)
      })
    } catch (error: any) {
      if (error?.code === '23505') fail('CONFLICT', 'This group already has a topic with that name')
      throw error
    }
    const list = await this.list(actorId, conversationId)
    return {topic: list.topics.find(t => t.id === topicId)!, topicsEnabled: list.topicsEnabled}
  }

  async update(actorId: string, conversationId: string, topicId: string, input: Record<string, unknown>) {
    const member = await this.admin(conversationId, actorId)
    requireTopicsEnabled(member.topics_enabled)
    const allowed = new Set(['name', 'icon', 'pinned', 'closed'])
    for (const key of Object.keys(input)) if (!allowed.has(key)) fail('VALIDATION_FAILED', `Unknown field ${key}`)
    const current = await this.topic(conversationId, topicId)
    const bool = (key: string, at: Date | null): Date | null => {
      if (input[key] === undefined) return at
      if (typeof input[key] !== 'boolean') fail('VALIDATION_FAILED', `${key} must be a boolean`)
      return input[key] ? (at ?? new Date()) : null
    }
    const name = input.name === undefined ? current.name : topicName(input.name)
    const icon = input.icon === undefined ? current.icon : topicIcon(input.icon)
    try {
      await sql`
        UPDATE greenfield_conversation_topics
        SET name = ${name}, icon = ${icon},
            pinned_at = ${bool('pinned', current.pinned_at)},
            closed_at = ${bool('closed', current.closed_at)},
            updated_at = ${new Date()}
        WHERE conversation_id = ${conversationId} AND topic_id = ${topicId}`.execute(this.db)
    } catch (error: any) {
      if (error?.code === '23505') fail('CONFLICT', 'This group already has a topic with that name')
      throw error
    }
    const list = await this.list(actorId, conversationId)
    return {topic: list.topics.find(t => t.id === topicId)!, topicsEnabled: list.topicsEnabled}
  }

  /**
   * Read one stream only. A closed topic can still be read; while topics
   * are off this is refused, because the group is one stream again and the
   * legacy whole-chat read is the path that clears it.
   */
  async markRead(actorId: string, conversationId: string, rawTopicId: unknown) {
    const member = await this.member(conversationId, actorId)
    requireTopicsEnabled(member.topics_enabled)
    const topicId = parseTopicId(rawTopicId)
    if (topicId) await this.topic(conversationId, topicId)
    const now = new Date()
    await upsertTopicState(this.db, conversationId, topicId, actorId, {lastReadAt: now})
    return {ok: true, topicId, readAt: now.toISOString()}
  }

  /**
   * The member's own notification choice for one stream; null follows the
   * group. Refused while topics are off: the group level alone governs
   * then, and a choice stored in that state would spring back unannounced
   * when topics return.
   */
  async setNotificationLevel(actorId: string, conversationId: string, input: Record<string, unknown>) {
    const member = await this.member(conversationId, actorId)
    requireTopicsEnabled(member.topics_enabled)
    const topicId = parseTopicId(input.topicId)
    if (topicId) await this.topic(conversationId, topicId)
    const level = topicNotifyLevel(input.notificationLevel)
    await upsertTopicState(this.db, conversationId, topicId, actorId, {notifyLevel: level})
    return {ok: true, topicId, notificationLevel: level}
  }
}
