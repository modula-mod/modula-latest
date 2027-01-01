import {createHash} from 'node:crypto'
import {sql, type Kysely, type Transaction} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {cleanCompanionName} from '../moliboo-genesis/dna.js'
import {MolibooGenesisService, type GenesisCompanion} from '../moliboo-genesis/service.js'

type Exec = Kysely<any> | Transaction<any>

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null)

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

/**
 * I1 Moliboo inventory configuration. Andrei accepted the naming rules
 * on 2026-12-12 (decision 4): first naming free forever, one free
 * correction, then a Name Change Scroll earned at the first milestone
 * and at each Genesis anniversary (the seasonal-quest scroll is parked:
 * the quest substrate has no seasonal kind, so it is not faked), and a
 * safety rename always free. The 10-minute undo grace stays a config
 * default. There is no price, no currency, no RNG and no trading:
 * scrolls are bound and earned only (decisions 16/17/39), which also
 * means teens earn and use exactly the same free item.
 */
export type MolibooInventoryConfig = {
  freeCorrectionRenames: number
  undoGraceMinutes: number
  now?: () => Date
}

export const DEFAULT_MOLIBOO_INVENTORY_CONFIG: MolibooInventoryConfig = {
  freeCorrectionRenames: 1,
  undoGraceMinutes: 10,
}

/** The closed server-side scroll effect enum. Clients never declare effects. */
export const MOLIBOO_SCROLL_EFFECTS = ['name_change'] as const
export type MolibooScrollEffect = (typeof MOLIBOO_SCROLL_EFFECTS)[number]

export const MOLIBOO_GRANT_SOURCES = [
  'achievement', 'quest', 'milestone', 'seasonal', 'admin_grant', 'system', 'qa_fixture',
] as const
export type MolibooGrantSource = (typeof MOLIBOO_GRANT_SOURCES)[number]

export const NAME_CHANGE_SCROLL_ITEM_ID = 'moliboo.item.name_change_scroll'

/**
 * The UTC anniversary of a Genesis birth, `years` later. A 29 February
 * birth celebrates on 28 February in non-leap years rather than sliding
 * into March. Time of day is the real born_at time, so an anniversary is
 * due only once the companion has actually been alive that long.
 */
export function molibooAnniversaryDate(bornAt: Date, years: number): Date {
  const year = bornAt.getUTCFullYear() + years
  const month = bornAt.getUTCMonth()
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return new Date(Date.UTC(
    year, month, Math.min(bornAt.getUTCDate(), lastDay),
    bornAt.getUTCHours(), bornAt.getUTCMinutes(), bornAt.getUTCSeconds(), bornAt.getUTCMilliseconds(),
  ))
}

function cleanIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._:-]{8,160}$/.test(raw)) {
    fail('VALIDATION_FAILED', 'idempotencyKey (8-160 safe characters) is required')
  }
  return raw as string
}

function rejectUnknownKeys(body: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(body ?? {})) {
    if (!allowed.includes(key)) fail('VALIDATION_FAILED', `Unknown field: ${key}`)
  }
}

function requestHash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function definitionDto(row: any) {
  return {
    itemId: row.item_id,
    name: row.name,
    itemType: row.item_type,
    effectKind: row.effect_kind,
    rarity: row.rarity,
    access: row.access,
    iconKey: row.icon_key,
    stackable: row.stackable,
    boundDefault: row.bound_default,
    description: row.description,
    definitionVersion: row.definition_version,
  }
}

function ledgerDto(row: any) {
  return {
    ledgerId: row.ledger_id,
    itemId: row.item_id,
    entryType: row.entry_type,
    effectKind: row.effect_kind,
    quantityDelta: row.quantity_delta,
    bound: row.bound,
    inventoryInstanceId: row.inventory_instance_id,
    undoesLedgerId: row.undoes_ledger_id,
    undoUntil: iso(row.undo_until),
    createdAt: iso(row.created_at),
  }
}

/**
 * The real Moliboo inventory (I1): stacks and instances over the
 * migration-083 catalogue, source-idempotent grants, an append-only
 * consumption ledger, entitlements, and the Name Change Scroll.
 *
 * Server authority throughout: quantities live only here, every mutation
 * serialises on a per-account advisory lock inside one transaction and
 * locks the rows it changes, client counts are never read, and a use is
 * validate + decrement + effect + history + ledger, or nothing.
 *
 * Naming rules: a Personal is born unnamed (Genesis); first naming is
 * free and stays free until used (companion state, never an item); the
 * configured free correction(s) come next; later renames take a scroll.
 * A safety rename is always free and never item-gated. Names are never
 * unique. No path here touches DNA, the certificate, bond or memory --
 * the only Genesis column written is the user-chosen name.
 */
export class MolibooInventoryService {
  private readonly genesis: MolibooGenesisService
  private readonly config: MolibooInventoryConfig

  constructor(private readonly db: ModulaDb, config: Partial<MolibooInventoryConfig> = {}) {
    this.genesis = new MolibooGenesisService(db)
    this.config = {...DEFAULT_MOLIBOO_INVENTORY_CONFIG, ...config}
  }

  private get exec(): Exec {
    return this.db as unknown as Kysely<any>
  }

  private now(): Date {
    return this.config.now ? this.config.now() : new Date()
  }

  private async lockAccount(trx: Transaction<any>, accountId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${'moliboo-inventory:' + accountId})::bigint)`.execute(trx)
  }

  private async lockedInstance(trx: Transaction<any>, accountId: string): Promise<any> {
    const row = await trx
      .selectFrom('greenfield_moliboo_genesis_instances')
      .selectAll()
      .where('account_id', '=', accountId)
      .forUpdate()
      .executeTakeFirst()
    if (!row) fail('SERVER_ERROR', 'Genesis companion could not be loaded')
    return row
  }

  private async namingState(trx: Transaction<any>, accountId: string): Promise<any> {
    const now = this.now()
    await trx
      .insertInto('greenfield_moliboo_naming_state')
      .values({account_id: accountId, free_corrections_used: 0, created_at: now, updated_at: now})
      .onConflict(oc => oc.column('account_id').doNothing())
      .execute()
    return trx
      .selectFrom('greenfield_moliboo_naming_state')
      .selectAll()
      .where('account_id', '=', accountId)
      .forUpdate()
      .executeTakeFirstOrThrow()
  }

  private async writeName(
    trx: Transaction<any>,
    accountId: string,
    instance: any,
    kind: string,
    name: string,
  ): Promise<string> {
    const now = this.now()
    const historyId = uuidv7()
    await trx
      .updateTable('greenfield_moliboo_genesis_instances')
      .set({name, updated_at: now})
      .where('account_id', '=', accountId)
      .execute()
    await trx
      .insertInto('greenfield_moliboo_name_history')
      .values({
        history_id: historyId,
        account_id: accountId,
        instance_id: instance.instance_id,
        kind,
        previous_name: instance.name,
        new_name: name,
        created_at: now,
      })
      .execute()
    return historyId
  }

  private async companion(accountId: string): Promise<GenesisCompanion> {
    const companion = await this.genesis.getGenesisForAccount(accountId)
    if (!companion) fail('SERVER_ERROR', 'Genesis companion could not be loaded')
    return companion as GenesisCompanion
  }

  /**
   * The existing POST /v1/me/moliboo/genesis/name path, with allowances.
   * First naming free, configured free correction(s), then a scroll is
   * required (the scroll has its own use route; this route never spends
   * one silently). Renaming to the current name is a free no-op, so a
   * retry can never burn an allowance.
   */
  async nameCompanion(accountId: string, rawName: unknown): Promise<GenesisCompanion> {
    const name = cleanCompanionName(rawName)
    await this.genesis.ensureGenesisForAccount(accountId)
    await this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, accountId)
      const instance = await this.lockedInstance(trx, accountId)
      if (instance.name === name) return
      if (instance.name === null) {
        await this.writeName(trx, accountId, instance, 'first_naming', name)
        return
      }
      const state = await this.namingState(trx, accountId)
      if (state.free_corrections_used >= this.config.freeCorrectionRenames) {
        fail('CONFLICT', 'Renaming your Moliboo again takes a Name Change Scroll')
      }
      await trx
        .updateTable('greenfield_moliboo_naming_state')
        .set({free_corrections_used: state.free_corrections_used + 1, updated_at: this.now()})
        .where('account_id', '=', accountId)
        .execute()
      await this.writeName(trx, accountId, instance, 'free_correction', name)
    })
    return this.companion(accountId)
  }

  /**
   * Safety rename: always free, never item-gated, no allowance consumed,
   * no reason demanded and none stored. Earlier private name history is
   * purged in the same transaction (the ledger keeps no names, so it can
   * stay append-only), leaving only the new name. Nobody is trapped with
   * a name; that this path can also bypass a scroll is a stated product
   * decision, not an oversight (docs/moliboo/INVENTORY-I1.md).
   */
  async safetyRename(accountId: string, rawName: unknown): Promise<GenesisCompanion> {
    const name = cleanCompanionName(rawName)
    await this.genesis.ensureGenesisForAccount(accountId)
    await this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, accountId)
      const instance = await this.lockedInstance(trx, accountId)
      await trx.deleteFrom('greenfield_moliboo_name_history').where('account_id', '=', accountId).execute()
      // previous_name stays null on purpose: the purged name is not
      // written straight back into the one surviving row.
      // An unnamed companion has no harmful name to escape: this is the
      // free first naming, labelled as such, correction still intact.
      await this.writeName(trx, accountId, {...instance, name: null}, instance.name === null ? 'first_naming' : 'safety', name)
    })
    return this.companion(accountId)
  }

  /**
   * Grant an item from a named source event. Idempotent per
   * (account, source, idempotencyKey): a replay returns the original
   * grant and adds nothing. Scroll definitions only in I1 -- wardrobe
   * ownership stays on the 083/084 tables until I2 migrates it, so a
   * grant here can never create a second wardrobe truth.
   */
  async grant(input: {
    accountId: string
    itemId: unknown
    quantity?: unknown
    source: MolibooGrantSource
    sourceRef: unknown
    idempotencyKey: unknown
  }) {
    if (!(MOLIBOO_GRANT_SOURCES as readonly string[]).includes(input.source)) {
      fail('VALIDATION_FAILED', 'Unknown grant source')
    }
    if (typeof input.itemId !== 'string' || input.itemId.length > 160) fail('VALIDATION_FAILED', 'itemId is required')
    const quantity = input.quantity === undefined ? 1 : input.quantity
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      fail('VALIDATION_FAILED', 'quantity must be an integer between 1 and 100')
    }
    if (typeof input.sourceRef !== 'string' || !input.sourceRef.trim() || input.sourceRef.length > 300) {
      fail('VALIDATION_FAILED', 'sourceRef is required')
    }
    const idempotencyKey = cleanIdempotencyKey(input.idempotencyKey)
    const itemId = input.itemId as string
    const sourceRef = (input.sourceRef as string).trim()

    return this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, input.accountId)
      const account = await trx.selectFrom('greenfield_accounts').select('account_id')
        .where('account_id', '=', input.accountId).executeTakeFirst()
      if (!account) fail('NOT_FOUND', 'Account not found')
      const existing = await trx.selectFrom('greenfield_moliboo_inventory_grants').selectAll()
        .where('account_id', '=', input.accountId)
        .where('source', '=', input.source)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst()
      if (existing) {
        if (existing.item_id !== itemId || existing.quantity !== quantity || existing.source_ref !== sourceRef) {
          fail('CONFLICT', 'That idempotency key was already used for a different grant')
        }
        return {grant: this.grantDto(existing), replayed: true}
      }
      const item = await trx.selectFrom('greenfield_moliboo_items').selectAll()
        .where('item_id', '=', itemId).executeTakeFirst()
      if (!item || !item.active || item.revoked_at) fail('NOT_FOUND', 'Item not found')
      if (item.item_type !== 'scroll') {
        fail('VALIDATION_FAILED', 'Only scroll definitions are granted through the I1 inventory')
      }
      const now = this.now()
      const bound = item.bound_default
      const instanceIds: string[] = []
      if (item.stackable) {
        await trx.insertInto('greenfield_moliboo_inventory_stacks')
          .values({account_id: input.accountId, item_id: itemId, bound, quantity, created_at: now, updated_at: now})
          .onConflict(oc => oc.columns(['account_id', 'item_id', 'bound']).doUpdateSet({
            quantity: sql`greenfield_moliboo_inventory_stacks.quantity + ${quantity}`,
            updated_at: now,
          }))
          .execute()
      } else {
        for (let index = 0; index < quantity; index += 1) {
          const inventoryInstanceId = uuidv7()
          instanceIds.push(inventoryInstanceId)
          await trx.insertInto('greenfield_moliboo_inventory_instances').values({
            inventory_instance_id: inventoryInstanceId,
            account_id: input.accountId,
            item_id: itemId,
            bound,
            enhancement_level: 0,
            provenance: jsonb({source: input.source, sourceRef}),
            acquired_at: now,
            created_at: now,
            updated_at: now,
          }).execute()
        }
      }
      const grantId = uuidv7()
      await trx.insertInto('greenfield_moliboo_inventory_grants').values({
        grant_id: grantId,
        account_id: input.accountId,
        item_id: itemId,
        quantity,
        bound,
        source: input.source,
        source_ref: sourceRef,
        idempotency_key: idempotencyKey,
        inventory_instance_ids: jsonb(instanceIds),
        created_at: now,
      }).execute()
      const row = await trx.selectFrom('greenfield_moliboo_inventory_grants').selectAll()
        .where('grant_id', '=', grantId).executeTakeFirstOrThrow()
      return {grant: this.grantDto(row), replayed: false}
    })
  }

  private grantDto(row: any) {
    return {
      grantId: row.grant_id,
      itemId: row.item_id,
      quantity: row.quantity,
      bound: row.bound,
      source: row.source,
      sourceRef: row.source_ref,
      inventoryInstanceIds: row.inventory_instance_ids,
      createdAt: iso(row.created_at),
    }
  }

  /**
   * Settle the Name Change Scrolls an account has actually earned
   * (Andrei 2026-12-12, decision 4), from real server signals only:
   *
   * - first milestone: the earliest completed achievement quest in
   *   greenfield_moliboo_quest_progress (completed_at set by the game
   *   service from counted server events; daily/weekly/collection
   *   progress is not a milestone, and nothing client-declared counts);
   * - each Genesis anniversary: one scroll per full year since the
   *   immutable born_at, so a returning account receives every year it
   *   missed, once each.
   *
   * The seasonal-quest scroll in the same decision is PARKED: the quest
   * substrate has no seasonal kind (daily/weekly/achievement/collection),
   * and inventing a season here would be fake earning. When seasonal
   * quests exist, they grant through this same idempotent path.
   *
   * Idempotent by deterministic grant key per source event, bound,
   * quantity one, no RNG, no price, no transfer. Called before the
   * inventory read and before a scroll use, so an earned scroll is
   * reachable without a separate claim step a client could forget.
   * A revoked or inactive scroll definition settles nothing.
   */
  async settleEarnedNameScrolls(accountId: string): Promise<string[]> {
    await this.genesis.ensureGenesisForAccount(accountId)
    const [item, instance, firstMilestone, existing] = await Promise.all([
      this.exec.selectFrom('greenfield_moliboo_items').selectAll()
        .where('item_id', '=', NAME_CHANGE_SCROLL_ITEM_ID).executeTakeFirst(),
      this.exec.selectFrom('greenfield_moliboo_genesis_instances').select(['born_at'])
        .where('account_id', '=', accountId).executeTakeFirst(),
      sql<any>`SELECT p.quest_id FROM greenfield_moliboo_quest_progress p
        JOIN greenfield_moliboo_quests q ON q.quest_id = p.quest_id
        WHERE p.account_id = ${accountId} AND q.kind = 'achievement' AND p.completed_at IS NOT NULL
        ORDER BY p.completed_at ASC, p.quest_id ASC LIMIT 1`.execute(this.exec),
      this.exec.selectFrom('greenfield_moliboo_inventory_grants').select(['idempotency_key'])
        .where('account_id', '=', accountId).where('source', '=', 'milestone').execute(),
    ])
    if (!item || !item.active || item.revoked_at || !instance) return []
    const granted = new Set(existing.map((row: any) => row.idempotency_key as string))
    const due: {idempotencyKey: string; sourceRef: string}[] = []
    const milestoneQuest = firstMilestone.rows[0]?.quest_id as string | undefined
    if (milestoneQuest) {
      due.push({idempotencyKey: 'name-scroll:first-milestone', sourceRef: `first_achievement:${milestoneQuest}`})
    }
    const bornAt = new Date(instance.born_at)
    const now = this.now()
    for (let years = 1; years <= 200 && molibooAnniversaryDate(bornAt, years).getTime() <= now.getTime(); years += 1) {
      due.push({idempotencyKey: `name-scroll:anniversary-${years}`, sourceRef: `genesis_anniversary:${years}`})
    }
    const settled: string[] = []
    for (const entry of due) {
      if (granted.has(entry.idempotencyKey)) continue
      // grant() serialises on the per-account lock and replays by key, so
      // two concurrent settlements can never grant the same year twice.
      const result = await this.grant({
        accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, quantity: 1,
        source: 'milestone', sourceRef: entry.sourceRef, idempotencyKey: entry.idempotencyKey,
      })
      if (!result.replayed) settled.push(entry.idempotencyKey)
    }
    return settled
  }

  /**
   * Use one scroll. The effect comes from the server definition, never
   * the request. One transaction: replay check, definition, row-locked
   * decrement (or instance consumption), the effect, private history and
   * the append-only ledger -- or nothing at all.
   */
  async useItem(accountId: string, itemId: string, body: {idempotencyKey?: unknown; name?: unknown}) {
    rejectUnknownKeys(body as Record<string, unknown>, ['idempotencyKey', 'name'])
    const idempotencyKey = cleanIdempotencyKey(body?.idempotencyKey)
    await this.genesis.ensureGenesisForAccount(accountId)
    if (itemId === NAME_CHANGE_SCROLL_ITEM_ID) await this.settleEarnedNameScrolls(accountId)
    const result = await this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, accountId)
      const item = await trx.selectFrom('greenfield_moliboo_items').selectAll()
        .where('item_id', '=', itemId).executeTakeFirst()
      if (!item || !item.active || item.revoked_at) fail('NOT_FOUND', 'Item not found')
      if (item.item_type !== 'scroll' || !item.effect_kind || !(MOLIBOO_SCROLL_EFFECTS as readonly string[]).includes(item.effect_kind)) {
        fail('VALIDATION_FAILED', 'That item cannot be used')
      }
      // Validate the effect input before anything is spent.
      const name = item.effect_kind === 'name_change' ? cleanCompanionName(body?.name) : null
      const hash = requestHash(['use', itemId, item.effect_kind, name])
      const replay = await trx.selectFrom('greenfield_moliboo_inventory_ledger').selectAll()
        .where('account_id', '=', accountId)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst()
      if (replay) {
        if (replay.request_hash !== hash) fail('CONFLICT', 'That idempotency key was already used for a different request')
        return {ledger: ledgerDto(replay), replayed: true}
      }

      const instance = await this.lockedInstance(trx, accountId)
      if (item.effect_kind === 'name_change') {
        if (instance.name === null) fail('CONFLICT', 'First naming is free; no scroll is needed')
        if (instance.name === name) fail('CONFLICT', 'Your Moliboo already has that name')
        const state = await this.namingState(trx, accountId)
        if (state.free_corrections_used < this.config.freeCorrectionRenames) {
          fail('CONFLICT', 'A free correction rename is still available; no scroll is needed')
        }
      }

      const now = this.now()
      let bound = item.bound_default
      let inventoryInstanceId: string | null = null
      if (item.stackable) {
        // Bound stacks are spent first; the row lock plus the advisory
        // lock make a concurrent double-spend impossible, and the
        // quantity CHECK is the final guard.
        const stacks = await trx.selectFrom('greenfield_moliboo_inventory_stacks').selectAll()
          .where('account_id', '=', accountId)
          .where('item_id', '=', itemId)
          .where('quantity', '>', 0)
          .orderBy('bound', 'desc')
          .forUpdate()
          .execute()
        const stack = stacks[0]
        if (!stack) fail('CONFLICT', 'You do not have that scroll')
        bound = stack.bound
        const updated = await trx.updateTable('greenfield_moliboo_inventory_stacks')
          .set({quantity: stack.quantity - 1, updated_at: now})
          .where('account_id', '=', accountId)
          .where('item_id', '=', itemId)
          .where('bound', '=', stack.bound)
          .where('quantity', '>', 0)
          .executeTakeFirst()
        if (Number(updated.numUpdatedRows) !== 1) fail('CONFLICT', 'You do not have that scroll')
      } else {
        const owned = await trx.selectFrom('greenfield_moliboo_inventory_instances').selectAll()
          .where('account_id', '=', accountId)
          .where('item_id', '=', itemId)
          .where('consumed_at', 'is', null)
          .where('revoked_at', 'is', null)
          .orderBy('bound', 'desc')
          .orderBy('acquired_at', 'asc')
          .forUpdate()
          .executeTakeFirst()
        if (!owned) fail('CONFLICT', 'You do not have that scroll')
        bound = owned.bound
        inventoryInstanceId = owned.inventory_instance_id
        await trx.updateTable('greenfield_moliboo_inventory_instances')
          .set({consumed_at: now, updated_at: now})
          .where('inventory_instance_id', '=', owned.inventory_instance_id)
          .execute()
      }

      let historyId: string | null = null
      if (item.effect_kind === 'name_change') {
        historyId = await this.writeName(trx, accountId, instance, 'scroll', name as string)
      }
      const ledgerId = uuidv7()
      await trx.insertInto('greenfield_moliboo_inventory_ledger').values({
        ledger_id: ledgerId,
        account_id: accountId,
        item_id: itemId,
        entry_type: 'consumption',
        effect_kind: item.effect_kind as MolibooScrollEffect,
        quantity_delta: -1,
        bound,
        inventory_instance_id: inventoryInstanceId,
        history_id: historyId,
        undoes_ledger_id: null,
        idempotency_key: idempotencyKey,
        request_hash: hash,
        undo_until: new Date(now.getTime() + this.config.undoGraceMinutes * 60_000),
        created_at: now,
      }).execute()
      const row = await trx.selectFrom('greenfield_moliboo_inventory_ledger').selectAll()
        .where('ledger_id', '=', ledgerId).executeTakeFirstOrThrow()
      return {ledger: ledgerDto(row), replayed: false}
    })
    return {...result, companion: await this.companion(accountId)}
  }

  /**
   * Undo a scroll use inside its grace window: the previous name comes
   * back without a second scroll. The scroll itself is not refunded
   * (design section 2), and the undo is a new append-only ledger entry.
   * Refused plainly when the window has passed, the name has moved on,
   * or a safety rename purged the history it would restore.
   */
  async undoUse(accountId: string, ledgerId: string, body: {idempotencyKey?: unknown}) {
    rejectUnknownKeys(body as Record<string, unknown>, ['idempotencyKey'])
    const idempotencyKey = cleanIdempotencyKey(body?.idempotencyKey)
    const hash = requestHash(['undo', ledgerId])
    const result = await this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, accountId)
      const replay = await trx.selectFrom('greenfield_moliboo_inventory_ledger').selectAll()
        .where('account_id', '=', accountId)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst()
      if (replay) {
        if (replay.request_hash !== hash) fail('CONFLICT', 'That idempotency key was already used for a different request')
        return {ledger: ledgerDto(replay), replayed: true}
      }
      const original = await trx.selectFrom('greenfield_moliboo_inventory_ledger').selectAll()
        .where('ledger_id', '=', ledgerId)
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      if (!original || original.entry_type !== 'consumption') fail('NOT_FOUND', 'That scroll use was not found')
      const already = await trx.selectFrom('greenfield_moliboo_inventory_ledger').select('ledger_id')
        .where('undoes_ledger_id', '=', ledgerId).executeTakeFirst()
      if (already) fail('CONFLICT', 'That scroll use was already undone')
      const now = this.now()
      if (!original.undo_until || now.getTime() > new Date(original.undo_until).getTime()) {
        fail('CONFLICT', 'The undo window for that scroll use has passed')
      }
      if (!original.history_id) fail('CONFLICT', 'That scroll use can no longer be undone')
      const history = await trx.selectFrom('greenfield_moliboo_name_history').selectAll()
        .where('history_id', '=', original.history_id)
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      if (!history || !history.previous_name) fail('CONFLICT', 'That scroll use can no longer be undone')
      const instance = await this.lockedInstance(trx, accountId)
      if (instance.name !== history.new_name) fail('CONFLICT', 'The name has changed since that scroll use')
      const later = await trx.selectFrom('greenfield_moliboo_name_history').select('history_id')
        .where('account_id', '=', accountId)
        .where('created_at', '>', new Date(history.created_at))
        .executeTakeFirst()
      if (later) fail('CONFLICT', 'The name has changed since that scroll use')
      const historyId = await this.writeName(trx, accountId, instance, 'undo', history.previous_name)
      const undoId = uuidv7()
      await trx.insertInto('greenfield_moliboo_inventory_ledger').values({
        ledger_id: undoId,
        account_id: accountId,
        item_id: original.item_id,
        entry_type: 'undo',
        effect_kind: original.effect_kind,
        quantity_delta: 0,
        bound: original.bound,
        inventory_instance_id: original.inventory_instance_id,
        history_id: historyId,
        undoes_ledger_id: ledgerId,
        idempotency_key: idempotencyKey,
        request_hash: hash,
        undo_until: null,
        created_at: now,
      }).execute()
      const row = await trx.selectFrom('greenfield_moliboo_inventory_ledger').selectAll()
        .where('ledger_id', '=', undoId).executeTakeFirstOrThrow()
      return {ledger: ledgerDto(row), replayed: false}
    })
    return {...result, companion: await this.companion(accountId)}
  }

  /**
   * The account inventory read. Stacks, instances and entitlements are
   * the I1 truth; 083/084 wardrobe ownership is surfaced as a labelled
   * legacy section (I2 migrates it) and the client-trusted progress blob
   * is never read. Definitions come from the server catalogue, so the
   * client renders effects it cannot invent.
   */
  async inventory(accountId: string) {
    await this.genesis.ensureGenesisForAccount(accountId)
    await this.settleEarnedNameScrolls(accountId)
    const [instance, state, definitions, stacks, instances, entitlements, legacy, milestoneGrants] = await Promise.all([
      this.exec.selectFrom('greenfield_moliboo_genesis_instances').select(['name'])
        .where('account_id', '=', accountId).executeTakeFirst(),
      this.exec.selectFrom('greenfield_moliboo_naming_state').selectAll()
        .where('account_id', '=', accountId).executeTakeFirst(),
      this.exec.selectFrom('greenfield_moliboo_items').selectAll()
        .where('item_type', '=', 'scroll').where('active', '=', true).where('revoked_at', 'is', null)
        .orderBy('sort_order', 'asc').orderBy('item_id', 'asc').execute(),
      this.exec.selectFrom('greenfield_moliboo_inventory_stacks').selectAll()
        .where('account_id', '=', accountId).where('quantity', '>', 0)
        .orderBy('item_id', 'asc').execute(),
      this.exec.selectFrom('greenfield_moliboo_inventory_instances').selectAll()
        .where('account_id', '=', accountId)
        .where('consumed_at', 'is', null).where('revoked_at', 'is', null)
        .orderBy('acquired_at', 'desc').execute(),
      this.exec.selectFrom('greenfield_moliboo_inventory_entitlements').selectAll()
        .where('account_id', '=', accountId).orderBy('entitlement_key', 'asc').execute(),
      this.exec.selectFrom('greenfield_moliboo_inventory as ownership')
        .innerJoin('greenfield_moliboo_items as item', 'item.item_id', 'ownership.item_id')
        .select(['ownership.item_id', 'ownership.source', 'ownership.acquired_at', 'item.name', 'item.item_type', 'item.slot', 'item.rarity'])
        .where('ownership.account_id', '=', accountId)
        .where('ownership.revoked_at', 'is', null)
        .orderBy('ownership.acquired_at', 'desc').execute(),
      this.exec.selectFrom('greenfield_moliboo_inventory_grants').select(['idempotency_key'])
        .where('account_id', '=', accountId).where('source', '=', 'milestone').execute(),
    ])
    const used = state?.free_corrections_used ?? 0
    return {
      naming: {
        named: instance?.name != null,
        firstNamingFree: instance?.name == null,
        freeCorrectionsRemaining: Math.max(0, this.config.freeCorrectionRenames - used),
        safetyRenameAlwaysFree: true,
        // Decision 4, stated plainly for the client: what earns a scroll,
        // what this account has already been granted, and the one source
        // that does not exist yet rather than a fake season.
        earnedScrolls: {
          firstMilestoneGranted: milestoneGrants.some((row: any) => row.idempotency_key === 'name-scroll:first-milestone'),
          anniversariesGranted: milestoneGrants
            .flatMap((row: any) => {
              const years = /^name-scroll:anniversary-(\d+)$/.exec(row.idempotency_key)?.[1]
              return years === undefined ? [] : [Number(years)]
            })
            .sort((a: number, b: number) => a - b),
          seasonalQuest: 'parked_no_seasonal_quest_substrate',
        },
      },
      definitions: definitions.map(definitionDto),
      stacks: stacks.map((row: any) => ({
        itemId: row.item_id, bound: row.bound, quantity: row.quantity, updatedAt: iso(row.updated_at),
      })),
      instances: instances.map((row: any) => ({
        inventoryInstanceId: row.inventory_instance_id,
        itemId: row.item_id,
        bound: row.bound,
        enhancementLevel: row.enhancement_level,
        provenance: row.provenance,
        acquiredAt: iso(row.acquired_at),
      })),
      entitlements: entitlements.map((row: any) => ({
        entitlementKey: row.entitlement_key,
        version: row.version,
        sourceItemId: row.source_item_id,
        grantedAt: iso(row.granted_at),
        expiresAt: iso(row.expires_at),
        revokedAt: iso(row.revoked_at),
      })),
      legacyWardrobe: {
        authority: 'migration_083_084_until_i2',
        items: legacy.map((row: any) => ({
          itemId: row.item_id, name: row.name, itemType: row.item_type, slot: row.slot,
          rarity: row.rarity, source: row.source, acquiredAt: iso(row.acquired_at),
        })),
      },
    }
  }

  async ledger(accountId: string) {
    const [entries, grants] = await Promise.all([
      this.exec.selectFrom('greenfield_moliboo_inventory_ledger').selectAll()
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc').orderBy('ledger_id', 'desc').limit(200).execute(),
      this.exec.selectFrom('greenfield_moliboo_inventory_grants').selectAll()
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc').orderBy('grant_id', 'desc').limit(200).execute(),
    ])
    return {entries: entries.map(ledgerDto), grants: grants.map((row: any) => this.grantDto(row))}
  }

  /** Private to the owner. Never public, never in certificate verification. */
  async nameHistory(accountId: string) {
    const rows = await this.exec.selectFrom('greenfield_moliboo_name_history').selectAll()
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'asc').orderBy('history_id', 'asc').execute()
    return {
      history: rows.map((row: any) => ({
        historyId: row.history_id,
        kind: row.kind,
        previousName: row.previous_name,
        newName: row.new_name,
        createdAt: iso(row.created_at),
      })),
    }
  }
}
