import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {assertConversationAcceptsPlaintext} from './service.js'

/**
 * Checklist as a real chat message, replying to one item (find 477).
 *
 * The checklist is a message row (kind 'checklist', body = title), so chat
 * and In-Mail ordering, unread and deletion behave normally. Items have
 * stable ids, separate can-add / can-tick permissions, who-and-when
 * completion, soft deletion (an item reply keeps a tombstone, never a
 * dangling id), a revision on every atomic mutation and an append-only
 * history. A reply to an item is a real text message replying to the
 * checklist message, pinned to the item.
 *
 * Encrypted conversations are refused through the same guard as every
 * other plaintext write: an encrypted checklist needs an encrypted
 * protocol, and this is never a plaintext fallback.
 */

export const CHECKLIST_ITEMS_MAX = 100
export type ChecklistPermission = 'members' | 'creator'

export function checklistText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw Object.assign(new Error(`${field} must be 1-${max} characters`), {code: 'VALIDATION_FAILED'})
  }
  return value.trim()
}
export function checklistPermission(value: unknown, field: string, fallback: ChecklistPermission): ChecklistPermission {
  if (value === undefined) return fallback
  if (value === 'members' || value === 'creator') return value
  throw Object.assign(new Error(`${field} must be members or creator`), {code: 'VALIDATION_FAILED'})
}
export function mayUse(permission: ChecklistPermission, actorId: string, creatorActorId: string): boolean {
  return permission === 'members' || actorId === creatorActorId
}

type Db = ModulaDb | Transaction<Database>
type ChecklistRow = {
  message_id: string; conversation_id: string; creator_actor_id: string
  can_add: ChecklistPermission; can_tick: ChecklistPermission; revision: number; body: string
}
type ItemRow = {
  item_id: string; position: number; text: string; added_by_actor_id: string
  completed_by_actor_id: string | null; completed_at: Date | null; deleted_at: Date | null
}
function fail(code: string, message: string): never { throw Object.assign(new Error(message), {code}) }

export class ChecklistsService {
  constructor(private readonly db: ModulaDb) {}

  /** Active members of direct/group/In-Mail only; strangers get 404. E2EE refused for writes. */
  private async member(db: Db, conversationId: string, actorId: string, write: boolean) {
    const {rows} = await sql<{kind: string; encryption: string; disappearing_ttl_seconds: number | null}>`
      SELECT c.kind, c.encryption, c.disappearing_ttl_seconds FROM greenfield_conversation_members m
      JOIN greenfield_conversations c ON c.conversation_id = m.conversation_id
      WHERE m.conversation_id = ${conversationId} AND m.actor_id = ${actorId} AND m.state = 'active'`.execute(db)
    const row = rows[0]
    if (!row || !['direct', 'group', 'inmail'].includes(row.kind)) fail('NOT_FOUND', 'Conversation not found')
    if (write) {
      assertConversationAcceptsPlaintext(row!.encryption)
      await this.assertSendAllowed(db, row!.kind, conversationId, actorId)
    }
    return row!
  }

  /** Actors blocked either way with the viewer (same set messaging hides). */
  private async blockedSet(db: Db, viewer: string): Promise<Set<string>> {
    const {rows} = await sql<{blocker_actor_id: string; blocked_actor_id: string}>`
      SELECT blocker_actor_id, blocked_actor_id FROM blocks WHERE deleted_at IS NULL
        AND (blocker_actor_id = ${viewer} OR blocked_actor_id = ${viewer})`.execute(db)
    return new Set(rows.map(r => r.blocker_actor_id === viewer ? r.blocked_actor_id : r.blocker_actor_id))
  }

  /**
   * The normal send gates, replicated exactly where a checklist write can
   * honour them (MessagingService.sendDetailed / replyInMail): a direct or
   * internal In-Mail thread refuses when either side blocked the other
   * (other members = everyone not left/removed, as otherMembers() reads
   * them), a Newsroom broadcast is read-only, and an external In-Mail
   * thread (any mail sidecar row) is refused outright -- a normal reply
   * there goes out as send-as email, and an interactive checklist cannot
   * be emailed, so it must never land as an internal-only message the
   * external person never sees. Groups keep normal group semantics:
   * sending is allowed, blocked-sender content is hidden on read.
   * Applied to every checklist write, not only create/item-reply, so a
   * blocked or read-only thread cannot be mutated either.
   */
  private async assertSendAllowed(db: Db, kind: string, conversationId: string, actorId: string) {
    if (kind === 'inmail') {
      const {rows: broadcast} = await sql<{inmail_conversation_id: string}>`
        SELECT inmail_conversation_id FROM greenfield_newsroom_sends
        WHERE inmail_conversation_id = ${conversationId} LIMIT 1`.execute(db)
      if (broadcast[0]) fail('FORBIDDEN', 'Newsroom broadcasts do not accept replies')
      const {rows: sidecar} = await sql<{message_id: string}>`
        SELECT mm.message_id FROM greenfield_mail_messages mm
        JOIN greenfield_conversation_messages cm ON cm.message_id = mm.message_id
        WHERE cm.conversation_id = ${conversationId} LIMIT 1`.execute(db)
      if (sidecar[0]) fail('FORBIDDEN', 'Checklists cannot be sent in an external email thread; reply by email instead')
    }
    if (kind === 'direct' || kind === 'inmail') {
      const {rows: others} = await sql<{actor_id: string}>`
        SELECT actor_id FROM greenfield_conversation_members
        WHERE conversation_id = ${conversationId} AND actor_id <> ${actorId}
          AND state NOT IN ('left', 'removed')`.execute(db)
      const blocked = await this.blockedSet(db, actorId)
      if (others.some(o => blocked.has(o.actor_id))) fail('FORBIDDEN', 'You cannot message this account')
    }
  }

  /**
   * Realtime recipients for checklist.updated: active members minus anyone
   * blocked either way with the actor (as MessagingService.realtimeRecipients)
   * and minus anyone blocked either way with the checklist creator, so the
   * event never supplies a hidden checklist id to a person it is hidden from.
   */
  async realtimeRecipients(conversationId: string, actorId: string, messageId: string): Promise<string[]> {
    const {rows} = await sql<{actor_id: string}>`SELECT actor_id FROM greenfield_conversation_members
      WHERE conversation_id = ${conversationId} AND state = 'active'`.execute(this.db)
    const {rows: cl} = await sql<{creator_actor_id: string}>`SELECT creator_actor_id
      FROM greenfield_message_checklists WHERE message_id = ${messageId}`.execute(this.db)
    const hidden = await this.blockedSet(this.db, actorId)
    if (cl[0] && cl[0].creator_actor_id !== actorId) {
      for (const id of await this.blockedSet(this.db, cl[0].creator_actor_id)) hidden.add(id)
    }
    return rows.map(r => r.actor_id).filter(id => id === actorId || !hidden.has(id))
  }

  private async load(db: Db, conversationId: string, messageId: string, lock = false, viewer?: {actorId: string; kind: string}): Promise<ChecklistRow> {
    const query = sql<ChecklistRow>`SELECT cl.*, m.body FROM greenfield_message_checklists cl
      JOIN greenfield_conversation_messages m ON m.message_id = cl.message_id
      WHERE cl.message_id = ${messageId} AND cl.conversation_id = ${conversationId} AND m.deleted_at IS NULL
      AND (m.expires_at IS NULL OR m.expires_at > NOW())
      ${lock ? sql`FOR UPDATE OF cl` : sql``}`
    const {rows} = await query.execute(db)
    const row = rows[0] ?? fail('NOT_FOUND', 'Checklist not found')
    // Group blocked-sender hiding, as listMessages: a checklist whose
    // creator is blocked either way with the viewer does not exist here.
    if (viewer?.kind === 'group' && row.creator_actor_id !== viewer.actorId
      && (await this.blockedSet(db, viewer.actorId)).has(row.creator_actor_id)) {
      fail('NOT_FOUND', 'Checklist not found')
    }
    return row
  }

  private checkRevision(row: ChecklistRow, expected: unknown) {
    if (expected !== undefined && expected !== row.revision) {
      fail('CONFLICT', 'This checklist changed since you loaded it; reload and try again')
    }
  }

  private async bump(trx: Transaction<Database>, row: ChecklistRow, actorId: string, type: string, itemId: string | null) {
    const revision = row.revision + 1
    await sql`UPDATE greenfield_message_checklists SET revision = ${revision}, updated_at = NOW()
      WHERE message_id = ${row.message_id}`.execute(trx)
    await sql`INSERT INTO greenfield_message_checklist_events
      (event_id, message_id, item_id, actor_id, event_type, revision)
      VALUES (${randomUUID()}, ${row.message_id}, ${itemId}, ${actorId}, ${type}, ${revision})`.execute(trx)
    return revision
  }

  private async dto(db: Db, row: ChecklistRow, revision = row.revision, viewer?: {actorId: string; kind: string}) {
    const {rows: items} = await sql<ItemRow>`SELECT * FROM greenfield_message_checklist_items
      WHERE message_id = ${row.message_id} ORDER BY position, item_id`.execute(db)
    const {rows: replyRows} = await sql<{item_id: string; reply_message_id: string; sender_actor_id: string | null}>`
      SELECT r.item_id, r.reply_message_id, m.sender_actor_id FROM greenfield_message_checklist_item_replies r
      JOIN greenfield_message_checklist_items i ON i.item_id = r.item_id
      JOIN greenfield_conversation_messages m ON m.message_id = r.reply_message_id
      WHERE i.message_id = ${row.message_id} AND m.deleted_at IS NULL
        AND (m.expires_at IS NULL OR m.expires_at > NOW()) ORDER BY r.created_at`.execute(db)
    // In a group, content from a blocked actor is not delivered: items they
    // added and replies they sent are omitted for this viewer.
    const hidden = viewer?.kind === 'group' ? await this.blockedSet(db, viewer.actorId) : new Set<string>()
    const replies = replyRows.filter(r => !r.sender_actor_id || !hidden.has(r.sender_actor_id))
    return {
      messageId: row.message_id, conversationId: row.conversation_id, title: row.body,
      creatorActorId: row.creator_actor_id, canAdd: row.can_add, canTick: row.can_tick, revision,
      deepLink: `modula://conversations/${row.conversation_id}/messages/${row.message_id}`,
      items: items.filter(i => !hidden.has(i.added_by_actor_id)).map(i => ({
        id: i.item_id, position: i.position,
        text: i.deleted_at ? null : i.text, deleted: Boolean(i.deleted_at),
        addedByActorId: i.added_by_actor_id,
        completedByActorId: i.completed_by_actor_id && hidden.has(i.completed_by_actor_id) ? null : i.completed_by_actor_id,
        completedAt: i.completed_at ? new Date(i.completed_at).toISOString() : null,
        replyMessageIds: replies.filter(r => r.item_id === i.item_id).map(r => r.reply_message_id),
        deepLink: `modula://conversations/${row.conversation_id}/messages/${row.message_id}?item=${i.item_id}`,
      })),
    }
  }

  async create(actorId: string, conversationId: string, body: Record<string, unknown>) {
    const title = checklistText(body.title, 'title', 200)
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > CHECKLIST_ITEMS_MAX) {
      fail('VALIDATION_FAILED', `items must list 1-${CHECKLIST_ITEMS_MAX} items`)
    }
    const texts = (body.items as unknown[]).map(i => checklistText(i, 'item', 500))
    const canAdd = checklistPermission(body.canAdd, 'canAdd', 'members')
    const canTick = checklistPermission(body.canTick, 'canTick', 'members')
    return this.db.transaction().execute(async trx => {
      const m = await this.member(trx, conversationId, actorId, true)
      const expires = m.disappearing_ttl_seconds ? new Date(Date.now() + m.disappearing_ttl_seconds * 1000) : null
      const messageId = randomUUID()
      await sql`INSERT INTO greenfield_conversation_messages
        (message_id, conversation_id, sender_actor_id, subject, body, message_kind, expires_at)
        VALUES (${messageId}, ${conversationId}, ${actorId}, NULL, ${title}, 'checklist', ${expires})`.execute(trx)
      await sql`INSERT INTO greenfield_message_checklists
        (message_id, conversation_id, creator_actor_id, can_add, can_tick)
        VALUES (${messageId}, ${conversationId}, ${actorId}, ${canAdd}, ${canTick})`.execute(trx)
      for (const [position, text] of texts.entries()) {
        await sql`INSERT INTO greenfield_message_checklist_items
          (item_id, message_id, position, text, added_by_actor_id)
          VALUES (${randomUUID()}, ${messageId}, ${position}, ${text}, ${actorId})`.execute(trx)
      }
      await sql`INSERT INTO greenfield_message_checklist_events
        (event_id, message_id, item_id, actor_id, event_type, revision)
        VALUES (${randomUUID()}, ${messageId}, NULL, ${actorId}, 'created', 1)`.execute(trx)
      await sql`UPDATE greenfield_conversations SET last_message_at = NOW(), updated_at = NOW()
        WHERE conversation_id = ${conversationId}`.execute(trx)
      return this.dto(trx, await this.load(trx, conversationId, messageId, false, {actorId, kind: m.kind}), undefined, {actorId, kind: m.kind})
    })
  }

  async get(actorId: string, conversationId: string, messageId: string) {
    const m = await this.member(this.db, conversationId, actorId, false)
    return this.dto(this.db, await this.load(this.db, conversationId, messageId, false, {actorId, kind: m.kind}), undefined, {actorId, kind: m.kind})
  }

  async history(actorId: string, conversationId: string, messageId: string) {
    const m = await this.member(this.db, conversationId, actorId, false)
    await this.load(this.db, conversationId, messageId, false, {actorId, kind: m.kind})
    const hidden = m.kind === 'group' ? await this.blockedSet(this.db, actorId) : new Set<string>()
    const {rows} = await sql<{item_id: string | null; actor_id: string; event_type: string; revision: number; created_at: Date}>`
      SELECT item_id, actor_id, event_type, revision, created_at FROM greenfield_message_checklist_events
      WHERE message_id = ${messageId} ORDER BY revision, created_at`.execute(this.db)
    return {items: rows.filter(r => !hidden.has(r.actor_id)).map(r => ({itemId: r.item_id, actorId: r.actor_id, type: r.event_type,
      revision: r.revision, at: new Date(r.created_at).toISOString()}))}
  }

  /** Creator only: rename and/or permissions. Completions are never touched by an edit. */
  async update(actorId: string, conversationId: string, messageId: string, body: Record<string, unknown>) {
    return this.db.transaction().execute(async trx => {
      const m = await this.member(trx, conversationId, actorId, true)
      const row = await this.load(trx, conversationId, messageId, true, {actorId, kind: m.kind})
      if (actorId !== row.creator_actor_id) fail('FORBIDDEN', 'Only the checklist creator can change this')
      this.checkRevision(row, body.expectedRevision)
      const title = body.title === undefined ? row.body : checklistText(body.title, 'title', 200)
      const canAdd = checklistPermission(body.canAdd, 'canAdd', row.can_add)
      const canTick = checklistPermission(body.canTick, 'canTick', row.can_tick)
      await sql`UPDATE greenfield_conversation_messages SET body = ${title}, edited_at = NOW()
        WHERE message_id = ${messageId}`.execute(trx)
      await sql`UPDATE greenfield_message_checklists SET can_add = ${canAdd}, can_tick = ${canTick}
        WHERE message_id = ${messageId}`.execute(trx)
      const revision = await this.bump(trx, row, actorId, title !== row.body ? 'renamed' : 'permissions_changed', null)
      return this.dto(trx, {...row, body: title, can_add: canAdd, can_tick: canTick}, revision, {actorId, kind: m.kind})
    })
  }

  async addItem(actorId: string, conversationId: string, messageId: string, body: Record<string, unknown>) {
    const text = checklistText(body.text, 'text', 500)
    return this.db.transaction().execute(async trx => {
      const m = await this.member(trx, conversationId, actorId, true)
      const row = await this.load(trx, conversationId, messageId, true, {actorId, kind: m.kind})
      if (!mayUse(row.can_add, actorId, row.creator_actor_id)) fail('FORBIDDEN', 'Only the creator can add items')
      this.checkRevision(row, body.expectedRevision)
      const {rows} = await sql<{n: number; next: number}>`SELECT count(*) FILTER (WHERE deleted_at IS NULL)::int AS n,
        COALESCE(max(position) + 1, 0)::int AS next FROM greenfield_message_checklist_items
        WHERE message_id = ${messageId}`.execute(trx)
      if ((rows[0]?.n ?? 0) >= CHECKLIST_ITEMS_MAX) fail('CONFLICT', 'This checklist is full')
      const itemId = randomUUID()
      await sql`INSERT INTO greenfield_message_checklist_items
        (item_id, message_id, position, text, added_by_actor_id)
        VALUES (${itemId}, ${messageId}, ${rows[0]!.next}, ${text}, ${actorId})`.execute(trx)
      return this.dto(trx, row, await this.bump(trx, row, actorId, 'item_added', itemId), {actorId, kind: m.kind})
    })
  }

  private async item(trx: Transaction<Database>, messageId: string, itemId: string): Promise<ItemRow> {
    const {rows} = await sql<ItemRow>`SELECT * FROM greenfield_message_checklist_items
      WHERE item_id = ${itemId} AND message_id = ${messageId} FOR UPDATE`.execute(trx)
    return rows[0] ?? fail('NOT_FOUND', 'Checklist item not found')
  }

  /** Tick/untick. A no-op tick writes nothing, so tick spam cannot churn history. */
  async tick(actorId: string, conversationId: string, messageId: string, itemId: string, body: Record<string, unknown>) {
    if (typeof body.completed !== 'boolean') fail('VALIDATION_FAILED', 'completed must be a boolean')
    return this.db.transaction().execute(async trx => {
      const m = await this.member(trx, conversationId, actorId, true)
      const row = await this.load(trx, conversationId, messageId, true, {actorId, kind: m.kind})
      if (!mayUse(row.can_tick, actorId, row.creator_actor_id)) fail('FORBIDDEN', 'Only the creator can tick items')
      const item = await this.item(trx, messageId, itemId)
      if (item.deleted_at) fail('NOT_FOUND', 'Checklist item not found')
      if (Boolean(item.completed_at) === body.completed) return this.dto(trx, row, undefined, {actorId, kind: m.kind})
      if (body.completed) {
        await sql`UPDATE greenfield_message_checklist_items
          SET completed_by_actor_id = ${actorId}, completed_at = NOW(), updated_at = NOW()
          WHERE item_id = ${itemId}`.execute(trx)
      } else {
        await sql`UPDATE greenfield_message_checklist_items
          SET completed_by_actor_id = NULL, completed_at = NULL, updated_at = NOW()
          WHERE item_id = ${itemId}`.execute(trx)
      }
      return this.dto(trx, row, await this.bump(trx, row, actorId, body.completed ? 'item_completed' : 'item_reopened', itemId), {actorId, kind: m.kind})
    })
  }

  /** Creator or the person who added it; text edits preserve completion exactly. */
  async editItem(actorId: string, conversationId: string, messageId: string, itemId: string, body: Record<string, unknown>) {
    const text = checklistText(body.text, 'text', 500)
    return this.db.transaction().execute(async trx => {
      const m = await this.member(trx, conversationId, actorId, true)
      const row = await this.load(trx, conversationId, messageId, true, {actorId, kind: m.kind})
      const item = await this.item(trx, messageId, itemId)
      if (item.deleted_at) fail('NOT_FOUND', 'Checklist item not found')
      if (actorId !== row.creator_actor_id && actorId !== item.added_by_actor_id) fail('FORBIDDEN', 'You cannot edit this item')
      await sql`UPDATE greenfield_message_checklist_items SET text = ${text}, updated_at = NOW()
        WHERE item_id = ${itemId}`.execute(trx)
      return this.dto(trx, row, await this.bump(trx, row, actorId, 'item_edited', itemId), {actorId, kind: m.kind})
    })
  }

  async deleteItem(actorId: string, conversationId: string, messageId: string, itemId: string) {
    return this.db.transaction().execute(async trx => {
      const m = await this.member(trx, conversationId, actorId, true)
      const row = await this.load(trx, conversationId, messageId, true, {actorId, kind: m.kind})
      const item = await this.item(trx, messageId, itemId)
      if (actorId !== row.creator_actor_id && actorId !== item.added_by_actor_id) fail('FORBIDDEN', 'You cannot delete this item')
      if (item.deleted_at) return this.dto(trx, row, undefined, {actorId, kind: m.kind})
      await sql`UPDATE greenfield_message_checklist_items SET deleted_at = NOW(), updated_at = NOW()
        WHERE item_id = ${itemId}`.execute(trx)
      return this.dto(trx, row, await this.bump(trx, row, actorId, 'item_deleted', itemId), {actorId, kind: m.kind})
    })
  }

  /** A real text message replying to the checklist, pinned to one live item. */
  async replyToItem(actorId: string, conversationId: string, messageId: string, itemId: string, body: Record<string, unknown>) {
    const text = checklistText(body.body, 'body', 5000)
    return this.db.transaction().execute(async trx => {
      const m = await this.member(trx, conversationId, actorId, true)
      const expires = m.disappearing_ttl_seconds ? new Date(Date.now() + m.disappearing_ttl_seconds * 1000) : null
      const row = await this.load(trx, conversationId, messageId, true, {actorId, kind: m.kind})
      const item = await this.item(trx, messageId, itemId)
      if (item.deleted_at) fail('CONFLICT', 'That checklist item was deleted')
      const replyId = randomUUID()
      await sql`INSERT INTO greenfield_conversation_messages
        (message_id, conversation_id, sender_actor_id, subject, body, reply_to_message_id, message_kind, expires_at)
        VALUES (${replyId}, ${conversationId}, ${actorId}, NULL, ${text}, ${messageId}, 'text', ${expires})`.execute(trx)
      await sql`INSERT INTO greenfield_message_checklist_item_replies (reply_message_id, item_id)
        VALUES (${replyId}, ${itemId})`.execute(trx)
      await sql`UPDATE greenfield_conversations SET last_message_at = NOW(), updated_at = NOW()
        WHERE conversation_id = ${conversationId}`.execute(trx)
      const revision = await this.bump(trx, row, actorId, 'item_replied', itemId)
      return {replyMessageId: replyId, itemId, checklist: await this.dto(trx, row, revision, {actorId, kind: m.kind})}
    })
  }
}
