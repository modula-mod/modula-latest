import {randomUUID} from 'node:crypto'
import type {ReorderSavedCollectionItemsResult, SavedCollectionDto, SavedCollectionItemDto, TransferSavedCollectionItemsResult} from '@modula/api-contracts'
import {sql} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {AuditRepository} from '../audit/repository.js'
import {PostRepository} from '../posts/repository.js'

export type CollectionRequestContext = {
  accountId?: string | null
  requestId?: string | null
  correlationId?: string | null
}

export class SavedCollectionService {
  private readonly posts: PostRepository

  constructor(private readonly db: ModulaDb, config: AppConfig) {
    this.posts = new PostRepository(db, config.publicApiUrl)
  }

  async list(actorId: string, limit: number, cursor: string | null): Promise<SavedCollectionDto[]> {
    const decoded = decodeCollectionCursor(cursor)
    let query = this.db.selectFrom('greenfield_saved_collections as collection')
      .selectAll('collection')
      .select(sql<number>`(
        SELECT count(*)::int FROM greenfield_saved_collection_items item
        WHERE item.collection_id = collection.collection_id AND item.deleted_at IS NULL
      )`.as('item_count'))
      .where('collection.owner_actor_id', '=', actorId)
      .where('collection.deleted_at', 'is', null)
      .orderBy('collection.updated_at', 'desc')
      .orderBy('collection.collection_id', 'desc')
      .limit(limit + 1)
    if (decoded) {
      query = query.where(eb => eb.or([
        eb('collection.updated_at', '<', decoded.updatedAt),
        eb.and([
          eb('collection.updated_at', '=', decoded.updatedAt),
          eb('collection.collection_id', '<', decoded.id),
        ]),
      ]))
    }
    return (await query.execute()).map(row => collectionDto(row, Number(row.item_count)))
  }

  async get(actorId: string, collectionId: string): Promise<SavedCollectionDto> {
    const row = await this.ownedCollection(actorId, collectionId)
    const count = await this.db.selectFrom('greenfield_saved_collection_items')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('collection_id', '=', collectionId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    return collectionDto(row, Number(count.count))
  }

  /**
   * Create a collection. M12: when the caller supplies an idempotency key
   * (the pattern post drafts already use), a replayed create returns the
   * ORIGINAL collection instead of failing or — as the native recovery
   * used to — remapping onto a different collection matched by name. The
   * same key with a different name is a CONFLICT, never a silent remap.
   */
  async create(
    actorId: string,
    nameInput: string,
    context: CollectionRequestContext = {},
    idempotencyKeyInput?: string | null,
  ): Promise<{collection: SavedCollectionDto; replayed: boolean}> {
    const name = collectionName(nameInput)
    const idempotencyKey = cleanCollectionIdempotencyKey(idempotencyKeyInput)
    if (idempotencyKey) {
      const existing = await this.collectionByIdempotencyKey(actorId, idempotencyKey)
      if (existing) {
        if (existing.name.toLowerCase() !== name.toLowerCase()) {
          throw domainError('Collection idempotency key was reused with a different name', 'CONFLICT')
        }
        return {collection: existing, replayed: true}
      }
    }
    const id = randomUUID()
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        await trx.insertInto('greenfield_saved_collections').values({
          collection_id: id, owner_actor_id: actorId, name, idempotency_key: idempotencyKey,
          created_at: now, updated_at: now, deleted_at: null, version: 1,
        }).execute()
        await new AuditRepository(trx).append('saved.collection.created', {},
          {type: 'savedCollection', id, actorId}, auditContext(context))
      })
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') {
        // Lost a race with a concurrent create carrying the same key: the
        // winner's row is the answer, exactly like a sequential replay.
        if (idempotencyKey) {
          const existing = await this.collectionByIdempotencyKey(actorId, idempotencyKey)
          if (existing) {
            if (existing.name.toLowerCase() !== name.toLowerCase()) {
              throw domainError('Collection idempotency key was reused with a different name', 'CONFLICT')
            }
            return {collection: existing, replayed: true}
          }
        }
        throw domainError('A collection with that name already exists', 'CONFLICT')
      }
      throw error
    }
    return {collection: {id, name, itemCount: 0, version: 1, createdAt: now.toISOString(), updatedAt: now.toISOString()}, replayed: false}
  }

  private async collectionByIdempotencyKey(actorId: string, idempotencyKey: string): Promise<SavedCollectionDto | null> {
    const row = await this.db.selectFrom('greenfield_saved_collections')
      .selectAll()
      .where('owner_actor_id', '=', actorId)
      .where('idempotency_key', '=', idempotencyKey)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) return null
    const count = await this.db.selectFrom('greenfield_saved_collection_items')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('collection_id', '=', row.collection_id).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    return collectionDto(row, Number(count.count))
  }

  async update(
    actorId: string,
    collectionId: string,
    input: {name: string; expectedVersion: number},
    context: CollectionRequestContext = {},
  ): Promise<SavedCollectionDto> {
    const name = collectionName(input.name)
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        const updated = await trx.updateTable('greenfield_saved_collections')
          .set({name, updated_at: now, version: input.expectedVersion + 1})
          .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
          .where('deleted_at', 'is', null).where('version', '=', input.expectedVersion).executeTakeFirst()
        if (updated.numUpdatedRows !== 1n) await assertCollectionConflict(trx, actorId, collectionId)
        await new AuditRepository(trx).append('saved.collection.updated', {expectedVersion: input.expectedVersion},
          {type: 'savedCollection', id: collectionId, actorId}, auditContext(context))
      })
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') throw domainError('A collection with that name already exists', 'CONFLICT')
      throw error
    }
    return this.get(actorId, collectionId)
  }

  async remove(
    actorId: string,
    collectionId: string,
    expectedVersion: number,
    context: CollectionRequestContext = {},
  ): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const now = new Date()
      const removed = await trx.updateTable('greenfield_saved_collections')
        .set({deleted_at: now, updated_at: now, version: expectedVersion + 1})
        .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).where('version', '=', expectedVersion).executeTakeFirst()
      if (removed.numUpdatedRows !== 1n) await assertCollectionConflict(trx, actorId, collectionId)
      await new AuditRepository(trx).append('saved.collection.deleted', {expectedVersion},
        {type: 'savedCollection', id: collectionId, actorId}, auditContext(context))
    })
  }

  async listItems(actorId: string, collectionId: string, limit: number, cursor: string | null): Promise<SavedCollectionItemDto[]> {
    await this.ownedCollection(actorId, collectionId)
    const decoded = decodeItemCursor(cursor)
    let query = this.db.selectFrom('greenfield_saved_collection_items as item')
      .innerJoin('post_saves as save', 'save.id', 'item.save_id')
      .selectAll('item').select(['save.post_id', 'save.deleted_at as save_deleted_at'])
      .where('item.collection_id', '=', collectionId).where('item.deleted_at', 'is', null)
      .orderBy('item.position', 'asc').orderBy('item.item_id', 'asc').limit(limit + 1)
    if (decoded) {
      query = query.where(eb => eb.or([
        eb('item.position', '>', decoded.position),
        eb.and([eb('item.position', '=', decoded.position), eb('item.item_id', '>', decoded.id)]),
      ]))
    }
    const rows = await query.execute()
    return Promise.all(rows.map(async row => {
      const post = row.save_deleted_at ? null : await this.posts.getById(row.post_id, actorId)
      return itemDto(row, post ? {...post, saved: true} : null)
    }))
  }

  async addItem(
    actorId: string,
    collectionId: string,
    postId: string,
    context: CollectionRequestContext = {},
  ): Promise<{item: SavedCollectionItemDto; created: boolean}> {
    const outcome = await this.db.transaction().execute(async trx => {
      const collection = await trx.selectFrom('greenfield_saved_collections').selectAll()
        .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!collection) throw domainError('Collection not found', 'NOT_FOUND')
      const save = await trx.selectFrom('post_saves').selectAll().where('actor_id', '=', actorId)
        .where('post_id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
      if (!save) throw domainError('Only currently saved posts can be added to a collection', 'VALIDATION_FAILED')
      const existing = await trx.selectFrom('greenfield_saved_collection_items').selectAll()
        .where('collection_id', '=', collectionId).where('save_id', '=', save.id).executeTakeFirst()
      if (existing && !existing.deleted_at) return {row: existing, created: false, postId}
      const max = await trx.selectFrom('greenfield_saved_collection_items')
        .select(sql<number>`coalesce(max(position), -1)::int`.as('position'))
        .where('collection_id', '=', collectionId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
      const now = new Date()
      const row = existing
        ? await trx.updateTable('greenfield_saved_collection_items').set({
            position: Number(max.position) + 1, deleted_at: null, updated_at: now, version: existing.version + 1,
          }).where('item_id', '=', existing.item_id).returningAll().executeTakeFirstOrThrow()
        : await trx.insertInto('greenfield_saved_collection_items').values({
            item_id: randomUUID(), collection_id: collectionId, save_id: save.id,
            position: Number(max.position) + 1, created_at: now, updated_at: now, deleted_at: null, version: 1,
          }).returningAll().executeTakeFirstOrThrow()
      await trx.updateTable('greenfield_saved_collections').set({updated_at: now, version: collection.version + 1})
        .where('collection_id', '=', collectionId).execute()
      await new AuditRepository(trx).append('saved.collection-item.added', {postId},
        {type: 'savedCollection', id: collectionId, actorId}, auditContext(context))
      return {row, created: true, postId}
    })
    const post = await this.posts.getById(postId, actorId)
    return {item: itemDto({...outcome.row, post_id: postId}, post ? {...post, saved: true} : null), created: outcome.created}
  }

  async removeItem(
    actorId: string,
    collectionId: string,
    itemId: string,
    context: CollectionRequestContext = {},
  ): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const collection = await trx.selectFrom('greenfield_saved_collections').selectAll()
        .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!collection) throw domainError('Collection not found', 'NOT_FOUND')
      const now = new Date()
      const removed = await trx.updateTable('greenfield_saved_collection_items')
        .set(eb => ({deleted_at: now, updated_at: now, version: eb('version', '+', 1)}))
        .where('item_id', '=', itemId).where('collection_id', '=', collectionId)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (removed.numUpdatedRows !== 1n) throw domainError('Collection item not found', 'NOT_FOUND')
      await trx.updateTable('greenfield_saved_collections').set({updated_at: now, version: collection.version + 1})
        .where('collection_id', '=', collectionId).execute()
      await new AuditRepository(trx).append('saved.collection-item.removed', {},
        {type: 'savedCollectionItem', id: itemId, actorId}, auditContext(context))
    })
  }

  /**
   * Find 135 — rule-aware reorder. The caller sends the FULL ordered set of
   * live item ids plus the collection version it saw, so a stale drag (an
   * item added or removed on another device meanwhile) conflicts instead of
   * silently dropping or resurrecting anything. Positions are rewritten
   * contiguously from 0 in one transaction, which also compacts the gaps
   * removeItem leaves. An order that is already exactly this contiguous
   * order is a no-op: the version does not move.
   */
  async reorderItems(
    actorId: string,
    collectionId: string,
    input: {expectedVersion: number; itemIds: string[]},
    context: CollectionRequestContext = {},
  ): Promise<ReorderSavedCollectionItemsResult> {
    const expectedVersion = validVersion(input.expectedVersion, 'expectedVersion')
    const itemIds = validItemIds(input.itemIds, MAX_COLLECTION_ORDER_ITEMS, true)
    await this.db.transaction().execute(async trx => {
      const collection = await lockOwnedCollection(trx, actorId, collectionId)
      if (collection.version !== expectedVersion) throw domainError('Collection version conflict', 'CONFLICT')
      const live = await liveItems(trx, collectionId)
      if (live.length > MAX_COLLECTION_ORDER_ITEMS) {
        throw domainError(`Collections with more than ${MAX_COLLECTION_ORDER_ITEMS} items cannot be reordered in one request`, 'VALIDATION_FAILED')
      }
      const byId = new Map(live.map(row => [row.item_id, row]))
      if (itemIds.length !== live.length || itemIds.some(id => !byId.has(id))) {
        throw domainError('Collection items changed since this order was made', 'CONFLICT')
      }
      const ordered = itemIds.map(id => byId.get(id)!)
      if (ordered.every((row, index) => row.position === index)) return
      const now = new Date()
      await assignPositions(trx, collectionId, ordered.map(row => ({row, countChange: true})), now)
      await trx.updateTable('greenfield_saved_collections').set({updated_at: now, version: collection.version + 1})
        .where('collection_id', '=', collectionId).execute()
      await new AuditRepository(trx).append('saved.collection-items.reordered', {itemCount: ordered.length},
        {type: 'savedCollection', id: collectionId, actorId}, auditContext(context))
    })
    return {collection: await this.get(actorId, collectionId), itemIds}
  }

  /**
   * Find 135 — atomic multi-item move/copy between the caller's own
   * collections, the server half of drag-into-a-collection and of the
   * non-drag "Move to" route. Every rule is checked before anything is
   * written and the whole transfer is one transaction, so an invalid drop
   * (a collection that is not yours, an item not in the source, a post the
   * target already holds, a save that no longer exists, a stale version on
   * either side) changes nothing at all. Selected items keep the order the
   * caller sent them in and land at `targetIndex` (default: the end);
   * both sides end contiguously numbered. Copy leaves the source, including
   * its version, untouched. A soft-deleted target row for the same save is
   * revived, exactly as addItem revives it.
   */
  async transferItems(
    actorId: string,
    collectionId: string,
    input: {
      targetCollectionId: string
      itemIds: string[]
      mode: 'move' | 'copy'
      expectedSourceVersion: number
      expectedTargetVersion: number
      targetIndex?: number
    },
    context: CollectionRequestContext = {},
  ): Promise<TransferSavedCollectionItemsResult> {
    if (input.mode !== 'move' && input.mode !== 'copy') throw domainError('mode must be move or copy', 'VALIDATION_FAILED')
    if (!input.targetCollectionId || input.targetCollectionId === collectionId) {
      throw domainError('Target collection must be a different collection', 'VALIDATION_FAILED')
    }
    const expectedSourceVersion = validVersion(input.expectedSourceVersion, 'expectedSourceVersion')
    const expectedTargetVersion = validVersion(input.expectedTargetVersion, 'expectedTargetVersion')
    const itemIds = validItemIds(input.itemIds, MAX_COLLECTION_TRANSFER_ITEMS, false)
    if (input.targetIndex !== undefined && (!Number.isSafeInteger(input.targetIndex) || input.targetIndex < 0)) {
      throw domainError('targetIndex must be a non-negative integer', 'VALIDATION_FAILED')
    }
    const transferredItemIds = await this.db.transaction().execute(async trx => {
      // Lock both rows in id order so two opposite transfers cannot deadlock.
      const locked = await trx.selectFrom('greenfield_saved_collections').selectAll()
        .where('collection_id', 'in', [collectionId, input.targetCollectionId])
        .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null)
        .orderBy('collection_id', 'asc').forUpdate().execute()
      const source = locked.find(row => row.collection_id === collectionId)
      const target = locked.find(row => row.collection_id === input.targetCollectionId)
      if (!source || !target) throw domainError('Collection not found', 'NOT_FOUND')
      if (source.version !== expectedSourceVersion || target.version !== expectedTargetVersion) {
        throw domainError('Collection version conflict', 'CONFLICT')
      }
      const sourceLive = await liveItems(trx, collectionId)
      const targetLive = await liveItems(trx, input.targetCollectionId)
      if (sourceLive.length > MAX_COLLECTION_ORDER_ITEMS || targetLive.length + itemIds.length > MAX_COLLECTION_ORDER_ITEMS) {
        throw domainError(`Collections with more than ${MAX_COLLECTION_ORDER_ITEMS} items cannot take part in a transfer`, 'VALIDATION_FAILED')
      }
      const sourceById = new Map(sourceLive.map(row => [row.item_id, row]))
      const selected = itemIds.map(id => sourceById.get(id))
      if (selected.some(row => !row)) throw domainError('Collection item not found', 'NOT_FOUND')
      const chosen = selected as typeof sourceLive
      const saves = await trx.selectFrom('post_saves').select(['id', 'actor_id', 'deleted_at'])
        .where('id', 'in', chosen.map(row => row.save_id)).execute()
      const saveById = new Map(saves.map(row => [row.id, row]))
      if (chosen.some(row => { const save = saveById.get(row.save_id); return !save || save.actor_id !== actorId || save.deleted_at })) {
        throw domainError('Only currently saved posts can be moved or copied', 'VALIDATION_FAILED')
      }
      const targetIndex = input.targetIndex ?? targetLive.length
      if (targetIndex > targetLive.length) throw domainError('targetIndex is past the end of the target collection', 'VALIDATION_FAILED')
      const targetSaveIds = new Set(targetLive.map(row => row.save_id))
      if (chosen.some(row => targetSaveIds.has(row.save_id))) {
        throw domainError('Target collection already holds one of these posts', 'CONFLICT')
      }

      const now = new Date()
      // Land the incoming rows past the current end first (reviving a
      // soft-deleted row for the same save), then renumber the target as
      // one contiguous order below.
      const deletedTarget = await trx.selectFrom('greenfield_saved_collection_items').selectAll()
        .where('collection_id', '=', input.targetCollectionId).where('deleted_at', 'is not', null)
        .where('save_id', 'in', chosen.map(row => row.save_id)).execute()
      const deletedBySave = new Map(deletedTarget.map(row => [row.save_id, row]))
      let nextPosition = targetLive.reduce((max, row) => Math.max(max, row.position), -1) + 1
      const incoming = []
      for (const row of chosen) {
        const revived = deletedBySave.get(row.save_id)
        incoming.push(revived
          ? await trx.updateTable('greenfield_saved_collection_items').set({
              position: nextPosition++, deleted_at: null, updated_at: now, version: revived.version + 1,
            }).where('item_id', '=', revived.item_id).returningAll().executeTakeFirstOrThrow()
          : await trx.insertInto('greenfield_saved_collection_items').values({
              item_id: randomUUID(), collection_id: input.targetCollectionId, save_id: row.save_id,
              position: nextPosition++, created_at: now, updated_at: now, deleted_at: null, version: 1,
            }).returningAll().executeTakeFirstOrThrow())
      }
      const targetOrder = [
        ...targetLive.slice(0, targetIndex).map(row => ({row, countChange: true})),
        ...incoming.map(row => ({row, countChange: false})),
        ...targetLive.slice(targetIndex).map(row => ({row, countChange: true})),
      ]
      await assignPositions(trx, input.targetCollectionId, targetOrder, now)
      await trx.updateTable('greenfield_saved_collections').set({updated_at: now, version: target.version + 1})
        .where('collection_id', '=', input.targetCollectionId).execute()

      if (input.mode === 'move') {
        for (const row of chosen) {
          await trx.updateTable('greenfield_saved_collection_items')
            .set({deleted_at: now, updated_at: now, version: row.version + 1})
            .where('item_id', '=', row.item_id).execute()
        }
        const remaining = sourceLive.filter(row => !itemIds.includes(row.item_id))
        await assignPositions(trx, collectionId, remaining.map(row => ({row, countChange: true})), now)
        await trx.updateTable('greenfield_saved_collections').set({updated_at: now, version: source.version + 1})
          .where('collection_id', '=', collectionId).execute()
      }
      await new AuditRepository(trx).append('saved.collection-items.transferred',
        {mode: input.mode, targetCollectionId: input.targetCollectionId, itemCount: chosen.length},
        {type: 'savedCollection', id: collectionId, actorId}, auditContext(context))
      return incoming.map(row => row.item_id)
    })
    return {
      mode: input.mode,
      source: await this.get(actorId, collectionId),
      target: await this.get(actorId, input.targetCollectionId),
      transferredItemIds,
    }
  }

  private async ownedCollection(actorId: string, collectionId: string) {
    const row = await this.db.selectFrom('greenfield_saved_collections').selectAll()
      .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('Collection not found', 'NOT_FOUND')
    return row
  }
}

function collectionDto(row: any, itemCount: number): SavedCollectionDto {
  return {id: row.collection_id, name: row.name, itemCount, version: row.version,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}

function itemDto(row: any, post: any): SavedCollectionItemDto {
  return {id: row.item_id, collectionId: row.collection_id, postId: row.post_id, position: row.position,
    available: Boolean(post), post, version: row.version,
    addedAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}

function collectionName(value: string): string {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (!name || name.length > 120) throw domainError('Collection name must be between 1 and 120 characters', 'VALIDATION_FAILED')
  return name
}

function cleanCollectionIdempotencyKey(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null
  const key = raw.trim()
  if (!key) return null
  if (key.length > 200) throw domainError('Collection idempotency key is too long', 'VALIDATION_FAILED')
  return key
}

function decodeCollectionCursor(cursor: string | null): {updatedAt: Date; id: string} | null {
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  const updatedAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || Number.isNaN(updatedAt.valueOf()) || !id) throw domainError('Invalid collection cursor', 'VALIDATION_FAILED')
  return {updatedAt, id}
}

function decodeItemCursor(cursor: string | null): {position: number; id: string} | null {
  if (!cursor) return null
  const separator = cursor.indexOf('|')
  const position = Number(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || !Number.isSafeInteger(position) || position < 0 || !id) throw domainError('Invalid collection item cursor', 'VALIDATION_FAILED')
  return {position, id}
}

async function assertCollectionConflict(trx: any, actorId: string, collectionId: string): Promise<never> {
  const exists = await trx.selectFrom('greenfield_saved_collections').select('collection_id')
    .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
    .where('deleted_at', 'is', null).executeTakeFirst()
  throw domainError(exists ? 'Collection version conflict' : 'Collection not found', exists ? 'CONFLICT' : 'NOT_FOUND')
}

function auditContext(context: CollectionRequestContext) {
  return {accountId: context.accountId ?? null, requestId: context.requestId ?? null,
    correlationId: context.correlationId ?? context.requestId ?? null}
}

function domainError(message: string, code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT') {
  return Object.assign(new Error(message), {code})
}

/** Bounded so one drag can never rewrite an unbounded table (find 135). */
export const MAX_COLLECTION_ORDER_ITEMS = 1000
export const MAX_COLLECTION_TRANSFER_ITEMS = 50

function validVersion(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw domainError(`${field} must be a positive integer`, 'VALIDATION_FAILED')
  return value
}

function validItemIds(value: string[], max: number, allowEmpty: boolean): string[] {
  if (!Array.isArray(value) || value.length > max || (!allowEmpty && value.length === 0)) {
    throw domainError(`itemIds must be an array of ${allowEmpty ? 0 : 1}..${max} item ids`, 'VALIDATION_FAILED')
  }
  if (value.some(id => typeof id !== 'string' || !id || id.length > 200)) {
    throw domainError('itemIds must be item ids', 'VALIDATION_FAILED')
  }
  if (new Set(value).size !== value.length) throw domainError('itemIds must not repeat an item', 'VALIDATION_FAILED')
  return [...value]
}

async function lockOwnedCollection(trx: any, actorId: string, collectionId: string): Promise<any> {
  const collection = await trx.selectFrom('greenfield_saved_collections').selectAll()
    .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
    .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
  if (!collection) throw domainError('Collection not found', 'NOT_FOUND')
  return collection
}

async function liveItems(trx: any, collectionId: string): Promise<any[]> {
  return trx.selectFrom('greenfield_saved_collection_items').selectAll()
    .where('collection_id', '=', collectionId).where('deleted_at', 'is', null)
    .orderBy('position', 'asc').orderBy('item_id', 'asc').execute()
}

/**
 * Rewrite every live item of a collection to the contiguous order given.
 * Live positions are unique per collection, so the rows first move as one
 * block past the current end (no intermediate position can collide), then
 * take their final 0..n-1 places. An existing item whose place really
 * changed counts one version; a row created or revived by the same
 * operation (`countChange: false`) already counted it.
 */
async function assignPositions(
  trx: any,
  collectionId: string,
  ordered: {row: any; countChange: boolean}[],
  now: Date,
): Promise<void> {
  if (ordered.length === 0) return
  const offset = ordered.reduce((max, entry) => Math.max(max, entry.row.position), -1) + 1
  await trx.updateTable('greenfield_saved_collection_items')
    .set((eb: any) => ({position: eb('position', '+', offset)}))
    .where('collection_id', '=', collectionId).where('deleted_at', 'is', null).execute()
  for (const [index, entry] of ordered.entries()) {
    const changed = entry.countChange && entry.row.position !== index
    await trx.updateTable('greenfield_saved_collection_items').set({
      position: index,
      version: entry.row.version + (changed ? 1 : 0),
      updated_at: changed || !entry.countChange ? now : entry.row.updated_at,
    }).where('item_id', '=', entry.row.item_id).execute()
  }
}
