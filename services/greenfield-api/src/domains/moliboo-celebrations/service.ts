import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

/**
 * MOLIBOO-CELEBRATIONS-01 (S6a). Celebration events for the Moliboo
 * Presence programme, recorded in the append-only event log from
 * migration 083 (greenfield_moliboo_events). No new table, no migration.
 *
 * FENCE: this service is deliberately NOT a general-purpose event
 * writer. The underlying table is shared with the Moliboo game systems
 * (care, skill_use, equip, ...), so every write and every read here is
 * restricted to the celebration namespace:
 *
 * - recordCelebration rejects any eventType or idempotencyKey that does
 *   not start with "celebration:" (VALIDATION_FAILED). The check lives
 *   in the service layer, not only in the route schema, so no other
 *   caller can widen it.
 * - listCelebrations always filters event_type LIKE 'celebration:%'
 *   server-side for the calling account only; there is no query
 *   parameter that can widen the filter.
 * - The account is always the authenticated caller, never the body.
 *
 * Idempotency mirrors MolibooGameService.recordEvent: INSERT ... ON
 * CONFLICT (account_id, idempotency_key) DO NOTHING; on conflict the
 * existing row is read back and returned with created=false.
 */

export const CELEBRATION_PREFIX = 'celebration:'

export type CelebrationEventDto = {
  eventId: string
  eventType: string
  characterId: string | null
  detail: Record<string, unknown>
  idempotencyKey: string | null
  occurredAt: string
}

type EventRow = {
  event_id: string
  event_type: string
  character_id: string | null
  detail: unknown
  idempotency_key: string | null
  occurred_at: Date | string
}

function eventDto(row: EventRow): CelebrationEventDto {
  return {
    eventId: row.event_id,
    eventType: row.event_type,
    characterId: row.character_id ?? null,
    detail: row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail)
      ? (row.detail as Record<string, unknown>)
      : {},
    idempotencyKey: row.idempotency_key ?? null,
    occurredAt: row.occurred_at instanceof Date ? row.occurred_at.toISOString() : new Date(row.occurred_at).toISOString(),
  }
}

function requireCelebrationValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.startsWith(CELEBRATION_PREFIX) || value.length <= CELEBRATION_PREFIX.length || value.length > 128) {
    fail('VALIDATION_FAILED', `${field} must start with "${CELEBRATION_PREFIX}"`)
  }
  return value as string
}

function cleanCharacterId(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0 || value.length > 96) {
    fail('VALIDATION_FAILED', 'characterId must be a non-empty string of at most 96 characters')
  }
  return value
}

function cleanDetail(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail('VALIDATION_FAILED', 'detail must be an object')
  }
  return value as Record<string, unknown>
}

function pageLimit(value: unknown): number {
  if (value === undefined || value === null) return 50
  const limit = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) fail('VALIDATION_FAILED', 'limit must be an integer between 1 and 50')
  return limit
}

export class MolibooCelebrationService {
  constructor(private readonly db: ModulaDb) {}

  async recordCelebration(
    accountId: string,
    body: {eventType?: unknown; characterId?: unknown; detail?: unknown; idempotencyKey?: unknown},
  ): Promise<CelebrationEventDto & {created: boolean}> {
    const eventType = requireCelebrationValue(body?.eventType, 'eventType')
    const idempotencyKey = requireCelebrationValue(body?.idempotencyKey, 'idempotencyKey')
    const characterId = cleanCharacterId(body?.characterId)
    const detail = cleanDetail(body?.detail)
    const eventId = `mev_${randomUUID()}`
    const inserted = await sql<EventRow>`
      INSERT INTO greenfield_moliboo_events (event_id, account_id, event_type, character_id, detail, idempotency_key)
      VALUES (${eventId}, ${accountId}, ${eventType}, ${characterId}, ${jsonb(detail)}, ${idempotencyKey})
      ON CONFLICT (account_id, idempotency_key) DO NOTHING
      RETURNING event_id, event_type, character_id, detail, idempotency_key, occurred_at
    `.execute(this.db)
    const row = inserted.rows[0]
    if (row) return {...eventDto(row), created: true}
    const existing = await sql<EventRow>`
      SELECT event_id, event_type, character_id, detail, idempotency_key, occurred_at
      FROM greenfield_moliboo_events
      WHERE account_id = ${accountId} AND idempotency_key = ${idempotencyKey}
    `.execute(this.db)
    const existingRow = existing.rows[0]
    if (!existingRow) fail('SERVER_ERROR', 'Celebration event conflict without an existing row')
    return {...eventDto(existingRow!), created: false}
  }

  async listCelebrations(
    accountId: string,
    input: {limit?: unknown} = {},
  ): Promise<{events: CelebrationEventDto[]}> {
    const limit = pageLimit(input.limit)
    const rows = await sql<EventRow>`
      SELECT event_id, event_type, character_id, detail, idempotency_key, occurred_at
      FROM greenfield_moliboo_events
      WHERE account_id = ${accountId} AND event_type LIKE 'celebration:%'
      ORDER BY occurred_at DESC, event_id DESC
      LIMIT ${limit}
    `.execute(this.db)
    return {events: rows.rows.map(eventDto)}
  }
}
