import {sql, type Kysely, type Transaction} from 'kysely'

import type {ModulaDb} from '../../database/client.js'

type Exec = Kysely<any> | Transaction<any>

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

/**
 * MOLIBOO-BONDING-01. Daily care actions for a Personal Moliboo and the
 * bonding state derived from them.
 *
 * A Personal Moliboo (migration 099) is NEVER transferable: every method
 * here first verifies the Genesis instance exists and belongs to the
 * calling account (404 unknown, 403 another account's). This service
 * only READS the Genesis instances table; it never writes to Genesis,
 * certificates, DNA, Marketplace or inventory tables.
 *
 * Bonding state is computed in the read path from care history — there
 * is no separate level table in v1, so state can never drift from
 * history. All dates are UTC calendar dates ('YYYY-MM-DD'); the server
 * records the current UTC date and never trusts a client-supplied one.
 */
export const CARE_ACTIONS = ['feed', 'play', 'groom', 'chat'] as const
export type CareAction = (typeof CARE_ACTIONS)[number]

/**
 * Bond level thresholds, from TOTAL care days (distinct UTC days with at
 * least one care action): level 1 covers 0–6 days, level 2 covers 7–29,
 * level 3 covers 30–89, level 4 is 90 days and over.
 */
export const BOND_LEVEL_THRESHOLDS = {level2At: 7, level3At: 30, level4At: 90} as const

export function bondLevelForTotalCareDays(totalCareDays: number): 1 | 2 | 3 | 4 {
  if (totalCareDays >= BOND_LEVEL_THRESHOLDS.level4At) return 4
  if (totalCareDays >= BOND_LEVEL_THRESHOLDS.level3At) return 3
  if (totalCareDays >= BOND_LEVEL_THRESHOLDS.level2At) return 2
  return 1
}

/** Current UTC calendar date, 'YYYY-MM-DD'. */
export function utcToday(date = new Date()): string {
  return date.toISOString().slice(0, 10)
}

export type BondingState = {
  /** Consecutive UTC days with at least one care action, ending today or yesterday (0 when the last care day is older). */
  currentStreak: number
  /** Longest run of consecutive UTC care days ever. */
  longestStreak: number
  /** Distinct UTC days with at least one care action. */
  totalCareDays: number
  /** Care actions recorded in total (up to four per day, one per action). */
  totalCareActions: number
  /** Most recent UTC care day, or null when no care has ever been recorded. */
  lastCareDate: string | null
  /** Bond level derived from total care days (see BOND_LEVEL_THRESHOLDS). */
  bondLevel: 1 | 2 | 3 | 4
}

function dayNumber(day: string): number {
  const [year, month, date] = day.split('-').map(Number)
  return Math.floor(Date.UTC(year!, month! - 1, date!) / 86_400_000)
}

/**
 * Pure streak math, over distinct UTC care days. `todayUtc` is injected
 * so tests can pin "today" without touching the clock.
 */
export function computeBonding(days: string[], totalCareActions: number, todayUtc: string): BondingState {
  const unique = [...new Set(days)].sort()
  const totalCareDays = unique.length
  const lastCareDate = unique.at(-1) ?? null
  let longestStreak = 0
  let run = 0
  let previous: number | null = null
  for (const day of unique) {
    const current = dayNumber(day)
    run = previous !== null && current - previous === 1 ? run + 1 : 1
    previous = current
    if (run > longestStreak) longestStreak = run
  }
  let currentStreak = 0
  if (lastCareDate !== null) {
    const gap = dayNumber(todayUtc) - dayNumber(lastCareDate)
    if (gap === 0 || gap === 1) {
      currentStreak = 1
      for (let index = unique.length - 2; index >= 0; index -= 1) {
        if (dayNumber(unique[index + 1]!) - dayNumber(unique[index]!) === 1) currentStreak += 1
        else break
      }
    }
  }
  return {
    currentStreak,
    longestStreak,
    totalCareDays,
    totalCareActions,
    lastCareDate,
    bondLevel: bondLevelForTotalCareDays(totalCareDays),
  }
}

function pageLimit(value: unknown): number {
  if (value === undefined || value === null) return 20
  const limit = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) fail('VALIDATION_FAILED', 'limit must be an integer between 1 and 50')
  return limit
}

function encodeCareCursor(day: string, action: CareAction): string {
  return Buffer.from(JSON.stringify({d: day, a: action}), 'utf8').toString('base64url')
}

function decodeCareCursor(value: unknown): {day: string; action: CareAction} | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 512) fail('INVALID_CURSOR', 'Invalid care history cursor')
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {d?: unknown; a?: unknown}
    if (
      typeof parsed.d !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.d)
      || Number.isNaN(Date.parse(`${parsed.d}T00:00:00.000Z`))
      || typeof parsed.a !== 'string'
      || !(CARE_ACTIONS as readonly string[]).includes(parsed.a)
    ) {
      throw new Error('bad cursor')
    }
    return {day: parsed.d, action: parsed.a as CareAction}
  } catch {
    fail('INVALID_CURSOR', 'Invalid care history cursor')
  }
}

type CareDayRow = {day: string; actions: number}

export class MolibooBondingService {
  constructor(private readonly db: ModulaDb) {}

  /** 404 when the instance does not exist, 403 when it belongs to another account. */
  private async requireOwnedInstance(exec: Exec, accountId: string, instanceId: string): Promise<void> {
    const found = await exec
      .selectFrom('greenfield_moliboo_genesis_instances')
      .select(['instance_id', 'account_id'])
      .where('instance_id', '=', instanceId)
      .executeTakeFirst()
    if (!found) fail('NOT_FOUND', 'Moliboo not found')
    if (found.account_id !== accountId) fail('FORBIDDEN', 'This Moliboo belongs to another account')
  }

  private async bondingFor(exec: Exec, accountId: string, instanceId: string): Promise<BondingState> {
    const rows = await sql<CareDayRow>`
      SELECT performed_at::text AS day, count(*)::int AS actions
      FROM greenfield_moliboo_care_actions
      WHERE account_id = ${accountId} AND moliboo_instance_id = ${instanceId}
      GROUP BY performed_at
      ORDER BY day ASC
    `.execute(exec)
    const totalCareActions = rows.rows.reduce((sum, row) => sum + row.actions, 0)
    return computeBonding(rows.rows.map(row => row.day), totalCareActions, utcToday())
  }

  async recordCare(accountId: string, rawInstanceId: unknown, body: {action?: unknown}) {
    const instanceId = typeof rawInstanceId === 'string' ? rawInstanceId : ''
    if (typeof body.action !== 'string' || !(CARE_ACTIONS as readonly string[]).includes(body.action)) {
      fail('VALIDATION_FAILED', `action must be one of ${CARE_ACTIONS.join(', ')}`)
    }
    const action = body.action as CareAction
    const today = utcToday()
    return this.db.transaction().execute(async trx => {
      const t = trx as unknown as Transaction<any>
      await this.requireOwnedInstance(t, accountId, instanceId)
      const inserted = await sql<{performed_at: string}>`
        INSERT INTO greenfield_moliboo_care_actions (account_id, moliboo_instance_id, action, performed_at)
        VALUES (${accountId}, ${instanceId}, ${action}, ${today}::date)
        ON CONFLICT (account_id, moliboo_instance_id, action, performed_at) DO NOTHING
        RETURNING performed_at::text AS performed_at
      `.execute(t)
      const created = inserted.rows.length > 0
      const bonding = await this.bondingFor(t, accountId, instanceId)
      return {instanceId, action, performedAt: today, created, bonding}
    })
  }

  async getBonding(accountId: string, rawInstanceId: unknown) {
    const instanceId = typeof rawInstanceId === 'string' ? rawInstanceId : ''
    await this.requireOwnedInstance(this.db, accountId, instanceId)
    return {instanceId, ...(await this.bondingFor(this.db, accountId, instanceId))}
  }

  async listCare(accountId: string, rawInstanceId: unknown, input: {cursor?: unknown; limit?: unknown} = {}) {
    const instanceId = typeof rawInstanceId === 'string' ? rawInstanceId : ''
    const limit = pageLimit(input.limit)
    const after = decodeCareCursor(input.cursor)
    await this.requireOwnedInstance(this.db, accountId, instanceId)
    const cursorFilter = after
      ? sql`AND (performed_at < ${after.day}::date OR (performed_at = ${after.day}::date AND action > ${after.action}))`
      : sql``
    const rows = await sql<{action: CareAction; performed_at: string; created_at: Date}>`
      SELECT action, performed_at::text AS performed_at, created_at
      FROM greenfield_moliboo_care_actions
      WHERE account_id = ${accountId} AND moliboo_instance_id = ${instanceId}
      ${cursorFilter}
      ORDER BY performed_at DESC, action ASC
      LIMIT ${limit + 1}
    `.execute(this.db)
    const hasMore = rows.rows.length > limit
    const page = hasMore ? rows.rows.slice(0, limit) : rows.rows
    const last = page.at(-1)
    return {
      instanceId,
      actions: page.map(row => ({
        action: row.action,
        performedAt: row.performed_at,
        createdAt: row.created_at.toISOString(),
      })),
      nextCursor: hasMore && last ? encodeCareCursor(last.performed_at, last.action) : null,
      hasMore,
    }
  }
}
