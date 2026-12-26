import {IntelligenceError} from '@modula/intelligence-contracts'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'

/**
 * DB-backed GAIA memory.
 *
 * The Python fork kept GAIA memory in two JSON files under /tmp
 * (short_term_memory.json, long_term_memory.json): process-local, lost
 * on restart, and — because the files were keyed by nothing but the
 * caller's user id string inside one shared process — one step away
 * from cross-user leakage. This store is the same two-kind model
 * (short_term / long_term, key → JSON value) as owner-scoped rows:
 * every read and write is filtered by the authenticated account, keys
 * are unique per (owner, kind), and values are bounded JSON documents.
 * Nothing is inferred or auto-written here — memory changes only when
 * the owner (or a surface acting for the owner) calls remember/forget.
 */

export type GaiaMemoryKind = 'short_term' | 'long_term'
export const GAIA_MEMORY_KINDS: readonly GaiaMemoryKind[] = ['short_term', 'long_term']

export type GaiaMemoryItem = {
  id: string
  kind: GaiaMemoryKind
  key: string
  value: unknown
  missionId?: string
  createdAt: string
  updatedAt: string
}

/** The shape the GAIA context bundle carries: values included, ids not. */
export type GaiaMemoryContextItem = {
  kind: GaiaMemoryKind
  key: string
  value: unknown
  updatedAt: string
}

const MAX_KEY_LENGTH = 200
const MAX_VALUE_BYTES = 16_384

export function isGaiaMemoryKind(value: unknown): value is GaiaMemoryKind {
  return value === 'short_term' || value === 'long_term'
}

export function validateGaiaMemoryKey(key: unknown): string {
  if (typeof key !== 'string' || key.trim().length === 0 || key.trim().length > MAX_KEY_LENGTH) {
    throw new IntelligenceError('INVALID_ACTION_SCHEMA', `GAIA memory key must be a string of 1-${MAX_KEY_LENGTH} characters.`)
  }
  return key.trim()
}

export function validateGaiaMemoryValue(value: unknown): unknown {
  if (value === undefined) throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'GAIA memory value is required.')
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    serialized = undefined
  }
  if (serialized === undefined) throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'GAIA memory value must be JSON-serialisable.')
  if (serialized.length > MAX_VALUE_BYTES) throw new IntelligenceError('INVALID_ACTION_SCHEMA', `GAIA memory value exceeds ${MAX_VALUE_BYTES} bytes serialised.`)
  return value
}

type MemoryRow = {
  memory_id: string
  kind: GaiaMemoryKind
  key: string
  value: unknown
  mission_id: string | null
  created_at: Date
  updated_at: Date
}

function toItem(row: MemoryRow): GaiaMemoryItem {
  return {
    id: row.memory_id,
    kind: row.kind,
    key: row.key,
    value: row.value,
    ...(row.mission_id ? {missionId: row.mission_id} : {}),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

export class GaiaMemoryService {
  constructor(private readonly db: ModulaDb) {}

  /** Upsert one memory. Returns the stored item. */
  async remember(accountId: string, kind: GaiaMemoryKind, key: string, value: unknown, missionId?: string): Promise<GaiaMemoryItem> {
    const validKey = validateGaiaMemoryKey(key)
    const validValue = validateGaiaMemoryValue(value)
    const now = new Date()
    const row = await this.db
      .insertInto('intelligence_gaia_memories')
      .values({
        memory_id: uuidv7(),
        owner_account_id: accountId,
        kind,
        key: validKey,
        value: validValue as never,
        mission_id: missionId ?? null,
        created_at: now,
        updated_at: now,
      })
      .onConflict(oc => oc.columns(['owner_account_id', 'kind', 'key']).doUpdateSet({
        value: validValue as never,
        mission_id: missionId ?? null,
        updated_at: now,
      }))
      .returningAll()
      .executeTakeFirstOrThrow()
    return toItem(row as MemoryRow)
  }

  async recall(accountId: string, kind: GaiaMemoryKind, key: string): Promise<GaiaMemoryItem | null> {
    const row = await this.db
      .selectFrom('intelligence_gaia_memories')
      .selectAll()
      .where('owner_account_id', '=', accountId)
      .where('kind', '=', kind)
      .where('key', '=', validateGaiaMemoryKey(key))
      .executeTakeFirst()
    return row ? toItem(row as MemoryRow) : null
  }

  async list(accountId: string, kind?: GaiaMemoryKind, limit = 50): Promise<GaiaMemoryItem[]> {
    let query = this.db
      .selectFrom('intelligence_gaia_memories')
      .selectAll()
      .where('owner_account_id', '=', accountId)
      .orderBy('updated_at', 'desc')
      .limit(Math.min(Math.max(limit, 1), 200))
    if (kind) query = query.where('kind', '=', kind)
    const rows = await query.execute()
    return rows.map(row => toItem(row as MemoryRow))
  }

  /** Returns true when a row was deleted. */
  async forget(accountId: string, kind: GaiaMemoryKind, key: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('intelligence_gaia_memories')
      .where('owner_account_id', '=', accountId)
      .where('kind', '=', kind)
      .where('key', '=', validateGaiaMemoryKey(key))
      .executeTakeFirst()
    return Number(result.numDeletedRows ?? 0n) > 0
  }

  /**
   * The bounded memory slice the GAIA context bundle carries: all
   * long-term items up to 20, plus the 10 most recently updated
   * short-term items. Deliberately small — the bundle is context, not a
   * memory dump.
   */
  async contextItems(accountId: string): Promise<GaiaMemoryContextItem[]> {
    const [longTerm, shortTerm] = await Promise.all([
      this.list(accountId, 'long_term', 20),
      this.list(accountId, 'short_term', 10),
    ])
    return [...longTerm, ...shortTerm].map(item => ({kind: item.kind, key: item.key, value: item.value, updatedAt: item.updatedAt}))
  }
}
