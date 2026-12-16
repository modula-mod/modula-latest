import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {GreenfieldPolicyEngine} from '../policy/index.js'
import {ProfileRepository} from '../profiles/repository.js'

/**
 * SAVED-ITEMS-01. A real first-party backing store for saved items.
 *
 * Until now "saved" only existed per type: posts live in post_saves (with
 * soft-delete + collections), and anything else a client wanted to save had
 * no owning table at all. This service owns the generic collection
 * `greenfield_saved_items`: one row per account + item type + item.
 *
 * A saved item is a pointer, not content. Saving validates the target
 * exists and the account may see it (posts go through the same policy as
 * SaveService; modules need a published release; records must belong to
 * the account and to the module named in item_context; an identity
 * picture (188) must be a live item on a profile the actor may see).
 * Unsave is a hard
 * delete — there is nothing to retain. Saving is idempotent: a re-save
 * returns the original row (and its position in the list) instead of
 * erroring or bumping it.
 */
export const SAVED_ITEM_TYPES = ['post', 'module', 'record', 'profile_media'] as const
export type SavedItemType = (typeof SAVED_ITEM_TYPES)[number]

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export function isValidSavedItemType(value: unknown): value is SavedItemType {
  return value === 'post' || value === 'module' || value === 'record' || value === 'profile_media'
}

export function isValidSavedItemId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128
}

export type SavedItemInput = {
  itemType: SavedItemType
  itemId: string
  itemContext?: string | null
}

export type SavedItemRow = {
  id: string
  itemType: SavedItemType
  itemId: string
  itemContext: string | null
  createdAt: Date
  updatedAt: Date
}

type SavedItemRowDb = {
  id: string
  item_type: string
  item_id: string
  item_context: string | null
  created_at: Date
  updated_at: Date
}

function toRow(row: SavedItemRowDb): SavedItemRow {
  return {
    id: row.id,
    itemType: row.item_type as SavedItemType,
    itemId: row.item_id,
    itemContext: row.item_context,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function decodeSavedItemsCursor(cursor: string | null): {createdAt: Date; id: string} | null {
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  const createdAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || Number.isNaN(createdAt.valueOf()) || !id) {
    fail('VALIDATION_FAILED', 'Invalid saved items cursor')
  }
  return {createdAt, id}
}

export class SavedItemsService {
  private readonly policies: GreenfieldPolicyEngine

  constructor(private readonly db: ModulaDb) {
    this.policies = new GreenfieldPolicyEngine(db)
  }

  async save(
    accountId: string,
    actorId: string,
    input: SavedItemInput,
  ): Promise<{item: SavedItemRow; created: boolean}> {
    const itemType = input.itemType
    const itemId = input.itemId
    const itemContext = input.itemContext ?? null
    if (!isValidSavedItemType(itemType)) fail('VALIDATION_FAILED', 'Unknown saved item type')
    if (!isValidSavedItemId(itemId)) fail('VALIDATION_FAILED', 'Invalid saved item id')
    if (itemContext !== null && (typeof itemContext !== 'string' || itemContext.length < 1 || itemContext.length > 128)) {
      fail('VALIDATION_FAILED', 'Invalid saved item context')
    }
    if (itemType === 'record') {
      if (!itemContext) fail('VALIDATION_FAILED', 'A saved record needs its owning module')
    } else if (itemContext !== null) {
      fail('VALIDATION_FAILED', 'Only saved records carry an owning module')
    }
    await this.assertTargetExists(accountId, actorId, itemType, itemId, itemContext)
    const now = new Date()
    const id = uuidv7()
    const inserted = await this.db
      .insertInto('greenfield_saved_items')
      .values({
        id,
        account_id: accountId,
        item_type: itemType,
        item_id: itemId,
        item_context: itemContext,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) => oc.columns(['account_id', 'item_type', 'item_id']).doNothing())
      .executeTakeFirst()
    if (Number(inserted.numInsertedOrUpdatedRows ?? 0n) > 0) {
      return {item: {id, itemType, itemId, itemContext, createdAt: now, updatedAt: now}, created: true}
    }
    const existing = await this.db
      .selectFrom('greenfield_saved_items')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('item_type', '=', itemType)
      .where('item_id', '=', itemId)
      .executeTakeFirstOrThrow()
    return {item: toRow(existing), created: false}
  }

  async unsave(accountId: string, itemType: SavedItemType, itemId: string): Promise<void> {
    if (!isValidSavedItemType(itemType)) fail('VALIDATION_FAILED', 'Unknown saved item type')
    if (!isValidSavedItemId(itemId)) fail('VALIDATION_FAILED', 'Invalid saved item id')
    const deleted = await this.db
      .deleteFrom('greenfield_saved_items')
      .where('account_id', '=', accountId)
      .where('item_type', '=', itemType)
      .where('item_id', '=', itemId)
      .executeTakeFirst()
    if (Number(deleted.numDeletedRows ?? 0n) === 0) fail('NOT_FOUND', 'Saved item not found')
  }

  async isSaved(accountId: string, itemType: SavedItemType, itemId: string): Promise<boolean> {
    if (!isValidSavedItemType(itemType) || !isValidSavedItemId(itemId)) return false
    const row = await this.db
      .selectFrom('greenfield_saved_items')
      .select('id')
      .where('account_id', '=', accountId)
      .where('item_type', '=', itemType)
      .where('item_id', '=', itemId)
      .executeTakeFirst()
    return Boolean(row)
  }

  async list(
    accountId: string,
    options: {type?: SavedItemType | null; limit: number; cursor: string | null},
  ): Promise<{items: SavedItemRow[]; hasMore: boolean; nextCursor: string | null}> {
    const type = options.type ?? null
    const {limit, cursor} = options
    if (type !== null && !isValidSavedItemType(type)) fail('VALIDATION_FAILED', 'Unknown saved item type')
    const decoded = decodeSavedItemsCursor(cursor)
    let query = this.db
      .selectFrom('greenfield_saved_items')
      .select(['id', 'item_type', 'item_id', 'item_context', 'created_at', 'updated_at'])
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)
    if (type) query = query.where('item_type', '=', type)
    if (decoded) {
      query = query.where((eb) =>
        eb.or([
          eb('created_at', '<', decoded.createdAt),
          eb.and([eb('created_at', '=', decoded.createdAt), eb('id', '<', decoded.id)]),
        ]),
      )
    }
    const rows = await query.execute()
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    return {
      items: page.map(toRow),
      hasMore,
      nextCursor: hasMore && last ? `${last.created_at.toISOString()}|${last.id}` : null,
    }
  }

  private async assertTargetExists(
    accountId: string,
    actorId: string,
    itemType: SavedItemType,
    itemId: string,
    itemContext: string | null,
  ): Promise<void> {
    if (itemType === 'post') {
      const post = await this.db
        .selectFrom('posts')
        .select(['id', 'author_actor_id', 'audience'])
        .where('id', '=', itemId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!post) fail('NOT_FOUND', 'Post not found')
      await this.policies.assertAllowed({
        actorId,
        action: 'post.save',
        resource: {type: 'post', id: itemId, ownerActorId: post.author_actor_id, visibility: post.audience},
      })
      return
    }
    if (itemType === 'profile_media') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId)) {
        fail('NOT_FOUND', 'Identity media not found')
      }
      const item = await this.db
        .selectFrom('greenfield_profile_media_items as item')
        .innerJoin('attachments as attachment', 'attachment.attachment_id', 'item.attachment_id')
        .select('item.profile_id as profile_id')
        .where('item.item_id', '=', itemId)
        .where('item.deleted_at', 'is', null)
        .where('attachment.status', '=', 'ready')
        .executeTakeFirst()
      // Missing, deleted and not-visible answer alike.
      if (!item || !(await new ProfileRepository(this.db).getById(item.profile_id, actorId))) {
        fail('NOT_FOUND', 'Identity media not found')
      }
      return
    }
    if (itemType === 'module') {
      const release = await this.db
        .selectFrom('greenfield_module_releases')
        .select('release_id')
        .where('module_id', '=', itemId)
        .where('release_state', '=', 'published')
        .executeTakeFirst()
      if (!release) fail('NOT_FOUND', 'Module not found')
      return
    }
    const record = await this.db
      .selectFrom('greenfield_module_records')
      .select('record_id')
      .where('record_id', '=', itemId)
      .where('account_id', '=', accountId)
      .where('module_id', '=', itemContext)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!record) fail('NOT_FOUND', 'Record not found')
  }
}
