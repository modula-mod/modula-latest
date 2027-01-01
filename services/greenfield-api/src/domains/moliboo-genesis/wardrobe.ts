import {sql, type Kysely, type Transaction} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {GameRuleError, validateLoadout, type CatalogueItem} from '../moliboo-game/rules.js'
import {MolibooGenesisService} from './service.js'

type Exec = Kysely<any> | Transaction<any>
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

type ItemRow = {
  item_id: string; name: string; slot: any; access: any; family: string | null
  set_id: string | null; icon_key: string; palette: string[]; active: boolean
}

/**
 * The canonical wardrobe of a bonded Personal Moliboo.
 *
 * Dresses the caller's own Genesis instance and nothing else: the account
 * comes from auth, the instance is resolved server-side (backfilled
 * idempotently, as GET genesis does), and no client-supplied instance,
 * account or character id is accepted. Items must be real fenced
 * catalogue cosmetics (cosmetic, wearable, unrevoked, active) that are
 * free or in the caller's unrevoked inventory; premium is never
 * equippable here, so no money, price, rarity or age-gated path exists
 * for a minor or anyone else to fall through. DNA, certificate and bond
 * are never read for writing and never changed.
 *
 * PUT is idempotent: replaying the same look returns the same revision.
 * A caller may send the revision it saw; a stale one conflicts instead
 * of silently overwriting another device.
 */
export class MolibooGenesisWardrobeService {
  constructor(private readonly db: ModulaDb) {}

  private get exec(): Exec {
    return this.db as unknown as Kysely<any>
  }

  private async instanceFor(accountId: string) {
    const {companion} = await new MolibooGenesisService(this.db).ensureGenesisForAccount(accountId)
    return companion
  }

  private async catalogue(exec: Exec): Promise<Map<string, ItemRow>> {
    const rows = await sql<ItemRow>`SELECT item_id, name, slot, access, family, set_id, icon_key, palette, active
      FROM greenfield_moliboo_items
      WHERE item_type = 'cosmetic' AND wearable AND revoked_at IS NULL`.execute(exec)
    return new Map(rows.rows.map(row => [row.item_id, row]))
  }

  private dto(companion: {instanceId: string; registryId: string}, row: any, items: Map<string, ItemRow>) {
    const itemIds: string[] = Array.isArray(row?.item_ids) ? row.item_ids : []
    return {
      schema: 'modula.moliboo.genesis-wardrobe.v1',
      instanceId: companion.instanceId,
      registryId: companion.registryId,
      // An item revoked or removed since it was worn drops out of the
      // look honestly instead of rendering a piece the server no longer
      // stands behind.
      itemIds: itemIds.filter(id => items.has(id)),
      items: itemIds.map(id => items.get(id)).filter(Boolean).map((i: any) => ({
        itemId: i.item_id, name: i.name, slot: i.slot, access: i.access, family: i.family,
        setId: i.set_id, iconKey: i.icon_key, palette: i.palette,
      })),
      revision: row?.revision ?? 0,
      updatedAt: row ? new Date(row.updated_at).toISOString() : null,
    }
  }

  async wardrobe(accountId: string) {
    const companion = await this.instanceFor(accountId)
    const [row, items, owned] = await Promise.all([
      sql<any>`SELECT item_ids, revision, updated_at FROM greenfield_moliboo_genesis_equipped
        WHERE instance_id = ${companion.instanceId}`.execute(this.exec),
      this.catalogue(this.exec),
      sql<{item_id: string}>`SELECT item_id FROM greenfield_moliboo_inventory
        WHERE account_id = ${accountId} AND revoked_at IS NULL`.execute(this.exec),
    ])
    const inventory = new Set(owned.rows.map(item => item.item_id))
    for (const [id, item] of items) {
      if (!item.active || (item.access !== 'free' && !(item.access === 'earnable' && inventory.has(id)))) items.delete(id)
    }
    return this.dto(companion, row.rows[0], items)
  }

  async equip(accountId: string, body: {itemIds?: unknown; revision?: unknown}) {
    const companion = await this.instanceFor(accountId)
    if (body.revision !== undefined && (!Number.isInteger(body.revision) || (body.revision as number) < 0)) {
      throw new GameRuleError('VALIDATION_FAILED', 'revision must be a non-negative integer')
    }
    return this.db.transaction().execute(async trx => {
      const t = trx as unknown as Transaction<any>
      // Serialise first writes for this instance so two devices cannot
      // both observe no row and both claim revision 1.
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'moliboo-genesis-wardrobe:' + companion.instanceId}))`.execute(t)
      const [items, owned, current] = await Promise.all([
        this.catalogue(t),
        sql<{item_id: string}>`SELECT item_id FROM greenfield_moliboo_inventory
          WHERE account_id = ${accountId} AND revoked_at IS NULL`.execute(t),
        sql<any>`SELECT item_ids, revision, updated_at FROM greenfield_moliboo_genesis_equipped
          WHERE instance_id = ${companion.instanceId} FOR UPDATE`.execute(t),
      ])
      const asCatalogue = new Map<string, CatalogueItem>(
        [...items.values()].map(i => [i.item_id, {itemId: i.item_id, slot: i.slot, access: i.access, active: i.active}]),
      )
      const ids = validateLoadout(body.itemIds, asCatalogue, new Set(owned.rows.map(r => r.item_id)), {premiumEnabled: false})
      const row = current.rows[0]
      const currentRevision: number = row?.revision ?? 0
      const currentIds: string[] = Array.isArray(row?.item_ids) ? row.item_ids : []
      if (row && JSON.stringify(currentIds) === JSON.stringify(ids)) return this.dto(companion, row, items)
      if (body.revision !== undefined && body.revision !== currentRevision) {
        throw new GameRuleError('CONFLICT', 'Your Moliboo look changed on another device', {revision: currentRevision})
      }
      const written = await sql<any>`INSERT INTO greenfield_moliboo_genesis_equipped (instance_id, item_ids)
        VALUES (${companion.instanceId}, ${jsonb(ids)})
        ON CONFLICT (instance_id) DO UPDATE SET item_ids = EXCLUDED.item_ids,
          revision = greenfield_moliboo_genesis_equipped.revision + 1, updated_at = NOW()
        RETURNING item_ids, revision, updated_at`.execute(t)
      return this.dto(companion, written.rows[0], items)
    })
  }
}
