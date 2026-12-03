import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {MessagingService} from './service.js'

/**
 * In-Mail folders (migration 106). The decided set, grounded in the
 * In-Mail thread model:
 *
 * - One folder per thread per viewer. Folder state lives on the
 *   greenfield_conversation_members row (like archived_at / pinned_at),
 *   so the sender's copy of a thread can sit in Sent while the
 *   recipient's copy sits in Inbox.
 * - System folders: inbox, sent, drafts, spam, trash, archive. 'all'
 *   (All Mail) is a view over everything except spam and trash, not a
 *   stored folder. Drafts has no server create path yet and stays empty
 *   until one lands.
 * - Inbox category tabs (primary/social/promotions/updates/forums) apply
 *   inside the inbox only; NULL reads as 'primary'. There is no v1
 *   classifier — the viewer moves a thread to a tab explicitly.
 * - Important is a user-set boolean flag, shown as a view (?important),
 *   not a folder. Unread is a state filter, not a folder.
 * - Custom folders are per-actor, nestable (max depth 5), coloured
 *   (#RRGGBB), at most 50 per actor. Deleting one moves its threads back
 *   to the inbox and re-parents its children to the deleted folder's
 *   parent. Threads in a deleted folder are never deleted.
 * - Trash auto-deletes after 30 days: purgeTrashedInMail() deletes the
 *   trashed member row, and the thread itself only once no member rows
 *   remain (messages cascade from the conversation). The worker timer
 *   calls it alongside the disappearing-message sweep.
 *
 * This is deliberately separate from the CHAT folders in features4.ts
 * (greenfield_chat_folders + a join table, many chats per folder):
 * mail folders are one-folder-per-thread, stored on the member row.
 */

export const INMAIL_SYSTEM_FOLDERS = ['inbox', 'sent', 'drafts', 'spam', 'trash', 'archive'] as const
export type InMailSystemFolder = (typeof INMAIL_SYSTEM_FOLDERS)[number]
export const INMAIL_CATEGORIES = ['primary', 'social', 'promotions', 'updates', 'forums'] as const
export type InMailCategory = (typeof INMAIL_CATEGORIES)[number]
export const INMAIL_TRASH_RETENTION_DAYS = 30
export const INMAIL_FOLDERS_MAX = 50
export const INMAIL_FOLDER_NAME_MAX = 40
export const INMAIL_FOLDER_DEPTH_MAX = 5

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const COLOUR_RE = /^#[0-9a-fA-F]{6}$/
const TRASH_RETENTION_MS = INMAIL_TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000

type Code = 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT'
function fail(code: Code, message: string, reason?: string): never {
  throw Object.assign(new Error(message), {code, ...(reason ? {details: {reason}} : {})})
}

function text(raw: unknown, max: number, label: string): string {
  if (typeof raw !== 'string') fail('VALIDATION_FAILED', `${label} is required`)
  const value = raw.trim()
  if (!value || value.length > max) fail('VALIDATION_FAILED', `${label} must be 1-${max} characters`)
  return value
}

/** Normalised list filters, as produced by resolveListFilter. */
export type InMailListFilters = {
  folder?: string | null
  category?: InMailCategory | null
  important?: boolean
  unread?: boolean
  /** Server-side list search (?q=): normalised, trimmed; absent when not given. */
  q?: string
}

export type InMailFolderDto = {
  id: string
  name: string
  parentId: string | null
  colour: string | null
  counts: {total: number; unread: number}
  createdAt: string
  updatedAt: string
}

export type InMailSystemFolderDto = {id: InMailSystemFolder; total: number; unread: number}

export type InMailThreadFolderState = {
  id: string
  folder: string
  category: InMailCategory | null
  important: boolean
  trashedAt: string | null
}

function folderDto(row: {
  folder_id: string
  name: string
  parent_folder_id: string | null
  colour: string | null
  created_at: Date
  updated_at: Date
}, counts: {total: number; unread: number}): InMailFolderDto {
  return {
    id: row.folder_id,
    name: row.name,
    parentId: row.parent_folder_id,
    colour: row.colour,
    counts,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

export class InMailFolderService extends MessagingService {
  constructor(private readonly fdb: ModulaDb, options: {publicApiUrl?: string} = {}) {
    super(fdb, options)
  }

  // ---- list filtering ------------------------------------------------------

  private parseBool(raw: unknown, label: string): boolean {
    if (raw === undefined) return false
    if (raw === 'true') return true
    if (raw === 'false') return false
    fail('VALIDATION_FAILED', `${label} must be true or false`)
  }

  /**
   * Validate the ?folder=/?category=/?important=/?unread=/?q= query params.
   * A custom folder is addressed by its bare UUID; anything that is not
   * a system name, 'all', or one of the viewer's own folders is a 400.
   * Category is only accepted with folder=inbox; without it the inbox
   * defaults to the Primary tab (NULL reads as primary).
   */
  async resolveListFilter(
    viewer: string,
    query: {folder?: unknown; category?: unknown; important?: unknown; unread?: unknown; q?: unknown},
  ): Promise<InMailListFilters> {
    let folder: string | null = null
    if (query.folder !== undefined) {
      const raw = query.folder
      if (typeof raw !== 'string' || !raw) fail('VALIDATION_FAILED', 'Unknown folder')
      if (raw === 'all') {
        folder = 'all'
      } else if ((INMAIL_SYSTEM_FOLDERS as readonly string[]).includes(raw)) {
        folder = raw
      } else if (UUID_RE.test(raw)) {
        const own = await this.fdb
          .selectFrom('greenfield_inmail_folders')
          .select('folder_id')
          .where('folder_id', '=', raw)
          .where('actor_id', '=', viewer)
          .executeTakeFirst()
        if (!own) fail('VALIDATION_FAILED', 'Unknown folder')
        folder = raw
      } else {
        fail('VALIDATION_FAILED', 'Unknown folder')
      }
    }
    let category: InMailCategory | null = null
    if (query.category !== undefined) {
      if (typeof query.category !== 'string' || !(INMAIL_CATEGORIES as readonly string[]).includes(query.category)) {
        fail('VALIDATION_FAILED', 'Unknown category')
      }
      if (folder !== 'inbox') fail('VALIDATION_FAILED', 'category only applies to the inbox')
      category = query.category as InMailCategory
    }
    return {folder, category, important: this.parseBool(query.important, 'important'), unread: this.parseBool(query.unread, 'unread'), q: this.parseSearch(query.q)}
  }

  /**
   * Normalise the ?q= list search. Same bounds as the full-history
   * search (searchMessages): at least 2 characters so a one-letter
   * query cannot scan the whole mailbox, at most 200. A blank query is
   * rejected rather than read as "no filter", so the client can tell a
   * typo from an empty mailbox.
   */
  private parseSearch(raw: unknown): string | undefined {
    if (raw === undefined) return undefined
    if (typeof raw !== 'string') fail('VALIDATION_FAILED', 'Search must be text')
    const q = raw.trim()
    if (q.length < 2) fail('VALIDATION_FAILED', 'Search needs at least 2 characters')
    if (q.length > 200) fail('VALIDATION_FAILED', 'Search is too long')
    return q
  }

  // ---- counts ----------------------------------------------------------------

  /** Total + unread thread counts per stored folder value for one viewer. */
  private async folderCounts(viewer: string): Promise<Map<string, {total: number; unread: number}>> {
    const result = await sql<{folder: string; total: number; unread: number}>`
      select m.inmail_folder as folder,
        count(*)::int as total,
        -- A12: a manually marked-unread thread counts as unread too.
        count(*) filter (where exists (
          select 1 from greenfield_conversation_messages msg
          where msg.conversation_id = m.conversation_id
            -- A NULL sender is an inbound external message, not the viewer's
            -- own: <> alone is NULL for it, so it would never count as
            -- unread (migration 122).
            and (msg.sender_actor_id is null or msg.sender_actor_id <> ${viewer})
            and (m.last_read_at is null or msg.created_at > m.last_read_at)
        ) or m.marked_unread_at is not null)::int as unread
      from greenfield_conversation_members m
      inner join greenfield_conversations c on c.conversation_id = m.conversation_id
      where m.actor_id = ${viewer} and m.state = 'active' and c.kind = 'inmail'
      group by m.inmail_folder
    `.execute(this.fdb)
    const map = new Map<string, {total: number; unread: number}>()
    for (const row of result.rows) map.set(row.folder, {total: row.total, unread: row.unread})
    return map
  }

  // ---- custom folders ----------------------------------------------------------

  async listFolders(viewer: string): Promise<{folders: InMailFolderDto[]; system: InMailSystemFolderDto[]}> {
    const [folders, counts] = await Promise.all([
      this.fdb
        .selectFrom('greenfield_inmail_folders')
        .selectAll()
        .where('actor_id', '=', viewer)
        .orderBy('created_at', 'asc')
        .execute(),
      this.folderCounts(viewer),
    ])
    const zero = {total: 0, unread: 0}
    return {
      folders: folders.map(f => folderDto(f, counts.get(f.folder_id) ?? zero)),
      system: INMAIL_SYSTEM_FOLDERS.map(id => ({id, ...(counts.get(id) ?? zero)})),
    }
  }

  private async ownFolder(viewer: string, folderId: string) {
    const folder = await this.fdb
      .selectFrom('greenfield_inmail_folders')
      .selectAll()
      .where('folder_id', '=', folderId)
      .where('actor_id', '=', viewer)
      .executeTakeFirst()
    if (!folder) fail('NOT_FOUND', 'Folder not found')
    return folder!
  }

  /** Depth of a folder (root = 1). Walks the parent chain; a corrupt cycle reads as too deep. */
  private async folderDepth(folderId: string): Promise<number> {
    let depth = 0
    let current: string | null = folderId
    const seen = new Set<string>()
    while (current !== null) {
      if (seen.has(current)) return INMAIL_FOLDER_DEPTH_MAX + 1
      seen.add(current)
      depth += 1
      if (depth > INMAIL_FOLDER_DEPTH_MAX) return depth
      const row = await this.fdb
        .selectFrom('greenfield_inmail_folders')
        .select('parent_folder_id')
        .where('folder_id', '=', current)
        .executeTakeFirst()
      current = row?.parent_folder_id ?? null
    }
    return depth
  }

  /** Deepest descendant depth below a folder (0 = leaf). */
  private async subtreeHeight(folderId: string): Promise<number> {
    let height = 0
    let frontier = [folderId]
    const seen = new Set<string>([folderId])
    while (frontier.length > 0) {
      const children = await this.fdb
        .selectFrom('greenfield_inmail_folders')
        .select('folder_id')
        .where('parent_folder_id', 'in', frontier)
        .execute()
      const next = children.map(c => c.folder_id).filter(id => !seen.has(id))
      if (next.length === 0) break
      for (const id of next) seen.add(id)
      height += 1
      if (height > INMAIL_FOLDER_DEPTH_MAX) return height
      frontier = next
    }
    return height
  }

  private async assertNoDuplicateName(viewer: string, name: string, parentId: string | null, excludeId?: string): Promise<void> {
    let query = this.fdb
      .selectFrom('greenfield_inmail_folders')
      .select('folder_id')
      .where('actor_id', '=', viewer)
      .where('name', '=', name)
    query = parentId === null ? query.where('parent_folder_id', 'is', null) : query.where('parent_folder_id', '=', parentId)
    if (excludeId) query = query.where('folder_id', '!=', excludeId)
    const clash = await query.executeTakeFirst()
    if (clash) fail('CONFLICT', 'A folder with this name already exists here', 'duplicate-name')
  }

  private parseColour(raw: unknown): string | null {
    if (raw === undefined || raw === null) return null
    if (typeof raw !== 'string' || !COLOUR_RE.test(raw)) fail('VALIDATION_FAILED', 'colour must be a #RRGGBB hex value')
    return raw
  }

  private async parseParent(viewer: string, raw: unknown): Promise<string | null> {
    if (raw === undefined || raw === null) return null
    if (typeof raw !== 'string' || !UUID_RE.test(raw)) fail('VALIDATION_FAILED', 'Unknown parent folder')
    const parent = await this.fdb
      .selectFrom('greenfield_inmail_folders')
      .select('folder_id')
      .where('folder_id', '=', raw)
      .where('actor_id', '=', viewer)
      .executeTakeFirst()
    if (!parent) fail('VALIDATION_FAILED', 'Unknown parent folder')
    return raw
  }

  async createFolder(viewer: string, input: Record<string, unknown>): Promise<InMailFolderDto> {
    if (Object.keys(input).some(k => !['name', 'parentId', 'colour'].includes(k))) fail('VALIDATION_FAILED', 'Unknown folder field')
    const name = text(input.name, INMAIL_FOLDER_NAME_MAX, 'Folder name')
    const colour = this.parseColour(input.colour)
    const parentId = await this.parseParent(viewer, input.parentId)
    if (parentId !== null && (await this.folderDepth(parentId)) + 1 > INMAIL_FOLDER_DEPTH_MAX) {
      fail('VALIDATION_FAILED', 'Folder nesting is too deep')
    }
    await this.assertNoDuplicateName(viewer, name, parentId)
    const id = randomUUID()
    const now = new Date()
    await this.fdb.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`inmail-folders:${viewer}`}))`.execute(trx)
      const count = await trx
        .selectFrom('greenfield_inmail_folders')
        .select(eb => eb.fn.countAll<number>().as('count'))
        .where('actor_id', '=', viewer)
        .executeTakeFirst()
      if (Number(count?.count ?? 0) >= INMAIL_FOLDERS_MAX) fail('CONFLICT', 'Folder limit reached', 'folder-limit')
      await trx
        .insertInto('greenfield_inmail_folders')
        .values({folder_id: id, actor_id: viewer, name, parent_folder_id: parentId, colour, created_at: now, updated_at: now})
        .execute()
    })
    return folderDto(
      {folder_id: id, name, parent_folder_id: parentId, colour, created_at: now, updated_at: now},
      {total: 0, unread: 0},
    )
  }

  async updateFolder(viewer: string, folderId: string, input: Record<string, unknown>): Promise<InMailFolderDto> {
    if (Object.keys(input).some(k => !['name', 'parentId', 'colour'].includes(k))) fail('VALIDATION_FAILED', 'Unknown folder field')
    const folder = await this.ownFolder(viewer, folderId)
    const name = input.name !== undefined ? text(input.name, INMAIL_FOLDER_NAME_MAX, 'Folder name') : undefined
    const colour = input.colour !== undefined ? this.parseColour(input.colour) : undefined
    const reparent = input.parentId !== undefined
    const parentId: string | null = reparent ? await this.parseParent(viewer, input.parentId) : null
    if (name === undefined && colour === undefined && !reparent) fail('VALIDATION_FAILED', 'Nothing to update')
    if (reparent && parentId !== null) {
      if (parentId === folderId) fail('VALIDATION_FAILED', 'A folder cannot be its own parent')
      // Walking up from the new parent must never reach this folder (cycle),
      // and the move must keep the whole subtree within the depth cap.
      let current: string | null = parentId
      const seen = new Set<string>()
      while (current !== null) {
        if (current === folderId) fail('VALIDATION_FAILED', 'A folder cannot move into its own subtree')
        if (seen.has(current)) fail('VALIDATION_FAILED', 'Folder nesting is too deep')
        seen.add(current)
        const row = await this.fdb
          .selectFrom('greenfield_inmail_folders')
          .select('parent_folder_id')
          .where('folder_id', '=', current)
          .executeTakeFirst()
        current = row?.parent_folder_id ?? null
      }
      const newDepth = (await this.folderDepth(parentId)) + 1
      if (newDepth + (await this.subtreeHeight(folderId)) > INMAIL_FOLDER_DEPTH_MAX) {
        fail('VALIDATION_FAILED', 'Folder nesting is too deep')
      }
    }
    const targetName = name ?? folder.name
    const targetParent = reparent ? parentId! : folder.parent_folder_id
    await this.assertNoDuplicateName(viewer, targetName, targetParent, folderId)
    const now = new Date()
    await this.fdb
      .updateTable('greenfield_inmail_folders')
      .set({
        ...(name !== undefined ? {name} : {}),
        ...(colour !== undefined ? {colour} : {}),
        ...(reparent ? {parent_folder_id: parentId} : {}),
        updated_at: now,
      })
      .where('folder_id', '=', folderId)
      .execute()
    const counts = await this.folderCounts(viewer)
    return folderDto(
      {...folder, name: targetName, parent_folder_id: targetParent, colour: colour !== undefined ? colour : folder.colour, updated_at: now},
      counts.get(folderId) ?? {total: 0, unread: 0},
    )
  }

  async deleteFolder(viewer: string, folderId: string): Promise<{deleted: boolean; movedToInbox: number}> {
    const folder = await this.ownFolder(viewer, folderId)
    const moved = await this.fdb.transaction().execute(async trx => {
      // Children move up to the deleted folder's parent (never deleted).
      await trx
        .updateTable('greenfield_inmail_folders')
        .set({parent_folder_id: folder.parent_folder_id, updated_at: new Date()})
        .where('parent_folder_id', '=', folderId)
        .execute()
      // Threads in the folder move back to the inbox (never deleted).
      const movedRows = await trx
        .updateTable('greenfield_conversation_members')
        .set({inmail_folder: 'inbox', inmail_trashed_at: null, updated_at: new Date()})
        .where('actor_id', '=', viewer)
        .where('inmail_folder', '=', folderId)
        .executeTakeFirst()
      await trx.deleteFrom('greenfield_inmail_folders').where('folder_id', '=', folderId).execute()
      return Number(movedRows.numUpdatedRows ?? 0)
    })
    return {deleted: true, movedToInbox: moved}
  }

  // ---- per-thread folder state -------------------------------------------------

  /** Active In-Mail membership gate (non-members get 404, like everywhere else). */
  private async activeInMail(viewer: string, threadId: string) {
    const member = await this.membership(threadId, viewer, 'inmail')
    if (member.state !== 'active') fail('NOT_FOUND', 'In-Mail thread not found')
    return member
  }

  private async resolveTarget(viewer: string, raw: unknown): Promise<string> {
    if (typeof raw !== 'string' || !raw) fail('VALIDATION_FAILED', 'folder is required')
    if ((INMAIL_SYSTEM_FOLDERS as readonly string[]).includes(raw)) return raw
    if (UUID_RE.test(raw)) {
      const own = await this.fdb
        .selectFrom('greenfield_inmail_folders')
        .select('folder_id')
        .where('folder_id', '=', raw)
        .where('actor_id', '=', viewer)
        .executeTakeFirst()
      if (own) return raw
    }
    fail('VALIDATION_FAILED', 'Unknown folder')
  }

  async moveThread(viewer: string, threadId: string, input: Record<string, unknown>): Promise<InMailThreadFolderState> {
    if (Object.keys(input).some(k => !['folder', 'category'].includes(k))) fail('VALIDATION_FAILED', 'Unknown field')
    const member = await this.activeInMail(viewer, threadId)
    const folder = await this.resolveTarget(viewer, input.folder)
    let category: InMailCategory | null | undefined
    if (input.category !== undefined) {
      if (typeof input.category !== 'string' || !(INMAIL_CATEGORIES as readonly string[]).includes(input.category)) {
        fail('VALIDATION_FAILED', 'Unknown category')
      }
      if (folder !== 'inbox') fail('VALIDATION_FAILED', 'category only applies to the inbox')
      category = input.category as InMailCategory
    }
    const now = new Date()
    await this.fdb
      .updateTable('greenfield_conversation_members')
      .set({
        inmail_folder: folder,
        ...(category !== undefined ? {inmail_category: category} : {}),
        inmail_trashed_at: folder === 'trash' ? now : null,
        updated_at: now,
      })
      .where('conversation_id', '=', threadId)
      .where('actor_id', '=', viewer)
      .execute()
    const keptCategory = category !== undefined ? category : member.inmail_category
    return {
      id: threadId,
      folder,
      category: folder === 'inbox' ? (keptCategory ?? 'primary') : keptCategory,
      important: member.inmail_important,
      trashedAt: folder === 'trash' ? now.toISOString() : null,
    }
  }

  async setImportant(viewer: string, threadId: string, input: Record<string, unknown>): Promise<{id: string; important: boolean}> {
    if (Object.keys(input).some(k => !['important'].includes(k))) fail('VALIDATION_FAILED', 'Unknown field')
    await this.activeInMail(viewer, threadId)
    const important = input.important !== false
    await this.fdb
      .updateTable('greenfield_conversation_members')
      .set({inmail_important: important, updated_at: new Date()})
      .where('conversation_id', '=', threadId)
      .where('actor_id', '=', viewer)
      .execute()
    return {id: threadId, important}
  }

  // ---- trash purge ---------------------------------------------------------------

  /**
   * Permanently delete In-Mail threads trashed more than 30 days ago.
   * Deletes the trashed member row; the thread (and its messages, which
   * cascade from the conversation) is deleted only once no member rows
   * remain, so one side emptying trash never deletes the other side's
   * copy. Bounded per run and skip-locked so concurrent runs cooperate.
   */
  async purgeTrashedInMail(
    now: Date = new Date(),
    limit = 500,
  ): Promise<{purgedMemberships: number; purgedThreads: number; actorIds: string[]}> {
    const cutoff = new Date(now.getTime() - TRASH_RETENTION_MS)
    return this.fdb.transaction().execute(async trx => {
      const stale = await trx
        .selectFrom('greenfield_conversation_members as m')
        .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'm.conversation_id')
        .select(['m.conversation_id', 'm.actor_id'])
        .where('m.inmail_folder', '=', 'trash')
        .where('m.inmail_trashed_at', '<', cutoff)
        .where('c.kind', '=', 'inmail')
        .orderBy('m.inmail_trashed_at')
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .execute()
      if (stale.length === 0) return {purgedMemberships: 0, purgedThreads: 0, actorIds: []}
      const ids = [...new Set(stale.map(r => r.conversation_id))]
      await trx
        .deleteFrom('greenfield_conversation_members')
        .where('conversation_id', 'in', ids)
        .where('inmail_folder', '=', 'trash')
        .where('inmail_trashed_at', '<', cutoff)
        .execute()
      const removed = await trx
        .deleteFrom('greenfield_conversations')
        .where('conversation_id', 'in', ids)
        .where(eb =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('greenfield_conversation_members as m2')
                .select('m2.conversation_id')
                .whereRef('m2.conversation_id', '=', 'greenfield_conversations.conversation_id'),
            ),
          ),
        )
        .executeTakeFirst()
      return {
        purgedMemberships: stale.length,
        purgedThreads: Number(removed.numDeletedRows ?? 0),
        actorIds: [...new Set(stale.map(r => r.actor_id))],
      }
    })
  }
}
