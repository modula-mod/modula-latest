import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {deliverBotWebhook, domainError} from './service.js'

/**
 * Find 155 slice B: the bot owner's webhook delivery inspector, with safe
 * manual redelivery. Slice A (deliverBotWebhook) already made the one
 * synchronous attempt SSRF-hardened and stored its outcome on
 * greenfield_bot_events.webhook_status, but nothing ever read that column
 * back: an owner could not see that a delivery had failed, let alone retry
 * it. This reads only rows that already exist -- no migration.
 *
 * Honest limits of the stored data, stated in every response instead of
 * invented: one status column, so there is no attempt history, no failure
 * class, no response status, no automatic retry and no next-retry time.
 * A redelivery overwrites that one status with its own outcome.
 *
 * Redelivery safety:
 *  - only a row whose stored status is 'failed' is eligible. A delivered
 *    event is never re-POSTed (that would be a duplicate external action).
 *    A NULL status is no_outcome_recorded, never more certain than that:
 *    recordEvent inserts the row first and stores the outcome after the
 *    bounded delivery, so NULL covers no webhook configured, a delivery
 *    still in flight, and an interruption before the outcome was stored.
 *    Such an event may already have reached the receiver, so it is not
 *    redelivered either.
 *  - the owner must explicitly confirm the duplicate risk: a 'failed'
 *    attempt may still have reached the receiver (for example a timeout
 *    after the receiver acted), so the same eventId is sent again and the
 *    receiver is expected to dedupe on it.
 *  - one redelivery per event at a time, under a per-event advisory lock
 *    held across the bounded (3 second) delivery, with the row re-read
 *    inside the lock so a second caller sees the new status.
 *  - delivery itself is slice A's deliverBotWebhook unchanged: SSRF-hardened
 *    safeFetch, no redirects, capped response, same HMAC over the same body
 *    shape. The signing secret never leaves the server.
 *
 * Payload values are never returned by the inspector: keys and byte size
 * only. The owner who needs the values already has the bot-token updates
 * feed; a console listing does not need other people's mini-app data in it.
 */

type Deliver = typeof deliverBotWebhook
type Bot = {bot_id: string; owner_account_id: string; status: string; webhook_url: string | null; webhook_signing_secret: string | null}
type EventRow = {
  event_id: string; bot_id: string; event_type: string
  conversation_id: string | null; actor_id: string | null; message_id: string | null
  payload: unknown; webhook_status: string | null; created_at: Date
}
/** created_at at the database's full microsecond precision, for the cursor
 * only: the pg Date (and toISOString) truncates to milliseconds, and a
 * truncated cursor would silently skip rows in the same millisecond. */
type ListRow = EventRow & {created_at_cursor: string}

const UNAVAILABLE = {
  attemptHistory: false,
  failureClass: false,
  responseStatus: false,
  automaticRetries: false,
  nextRetryAt: null,
  note: 'One stored status per event: no attempt history, failure class, response status or automatic retry exists to show. Redelivery is manual and overwrites that status. A no_outcome_recorded event has no stored outcome: no webhook may have been configured, delivery may still be in flight, or it may have been interrupted before the outcome was stored; those cannot be told apart, so it is not redelivered.',
} as const

const STATUSES = ['failed', 'delivered', 'no_outcome_recorded'] as const
type StatusFilter = (typeof STATUSES)[number]

export class BotWebhookInspectorService {
  constructor(private readonly db: ModulaDb, private readonly deliver: Deliver = deliverBotWebhook) {}

  private async ownBot(db: ModulaDb, ownerAccountId: string, botId: string): Promise<Bot> {
    const bot = (await db.selectFrom('greenfield_bots')
      .select(['bot_id', 'owner_account_id', 'status', 'webhook_url', 'webhook_signing_secret'])
      .where('bot_id', '=', botId).executeTakeFirst()) as Bot | undefined
    if (!bot) throw domainError('NOT_FOUND', 'Bot not found')
    if (bot.owner_account_id !== ownerAccountId) throw domainError('FORBIDDEN', 'Only the bot owner can inspect its webhook deliveries')
    return bot
  }

  async listDeliveries(ownerAccountId: string, botId: string, query: {status?: unknown; limit?: unknown; cursor?: unknown}) {
    const bot = await this.ownBot(this.db, ownerAccountId, botId)
    const status = parseStatus(query.status)
    const limit = parseLimit(query.limit)
    const cursor = parseCursor(query.cursor)

    let q = this.db.selectFrom('greenfield_bot_events').selectAll()
      .select(sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('created_at_cursor'))
      .where('bot_id', '=', botId)
    if (status === 'no_outcome_recorded') q = q.where('webhook_status', 'is', null)
    else if (status) q = q.where('webhook_status', '=', status)
    if (cursor) {
      q = q.where(sql<boolean>`(created_at, event_id) < (${cursor.createdAt}::timestamptz, ${cursor.eventId})`)
    }
    const rows = (await q.orderBy('created_at', 'desc').orderBy('event_id', 'desc')
      .limit(limit + 1).execute()) as ListRow[]
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]

    const grouped = await this.db.selectFrom('greenfield_bot_events')
      .select(['webhook_status', sql<number>`count(*)::int`.as('n')])
      .where('bot_id', '=', botId).groupBy('webhook_status').execute()
    const counts = {failed: 0, delivered: 0, noOutcomeRecorded: 0}
    for (const row of grouped) {
      if (row.webhook_status === 'failed') counts.failed = row.n
      else if (row.webhook_status === 'delivered') counts.delivered = row.n
      else counts.noOutcomeRecorded = row.n
    }

    return {
      botId,
      webhookConfigured: Boolean(bot.webhook_url && bot.webhook_signing_secret),
      botStatus: bot.status,
      counts,
      deliveries: page.map(row => deliveryDto(row, bot)),
      nextCursor: rows.length > limit && last
        ? Buffer.from(JSON.stringify([last.created_at_cursor, last.event_id])).toString('base64url')
        : null,
      ordering: 'newest first; delivery order to the receiver is not guaranteed',
      unavailable: UNAVAILABLE,
    }
  }

  async redeliver(ownerAccountId: string, botId: string, eventId: string, body: unknown) {
    parseRedeliverBody(body)
    return this.db.transaction().execute(async trx => {
      const db = trx as unknown as ModulaDb
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'bot-webhook-redeliver:' + eventId}, 0))`.execute(trx)
      const bot = await this.ownBot(db, ownerAccountId, botId)
      if (bot.status !== 'active') throw domainError('FORBIDDEN', 'This bot is suspended')
      if (!bot.webhook_url || !bot.webhook_signing_secret) {
        throw domainError('CONFLICT', 'This bot has no webhook configured, so there is nowhere to redeliver to')
      }
      const row = (await db.selectFrom('greenfield_bot_events').selectAll()
        .where('event_id', '=', eventId).where('bot_id', '=', botId)
        .executeTakeFirst()) as EventRow | undefined
      if (!row) throw domainError('NOT_FOUND', 'Webhook delivery not found for this bot')
      if (row.webhook_status === 'delivered') {
        throw domainError('CONFLICT', 'This event was already delivered; redelivering it would duplicate an external action')
      }
      if (row.webhook_status !== 'failed') {
        throw domainError('CONFLICT', 'This event has no outcome recorded: no webhook may have been configured when it was recorded, delivery may still be in flight, or it may have been interrupted before the outcome was stored. It may already have reached the receiver, so it is not redelivered')
      }
      const status = await this.deliver(bot, {
        eventId: row.event_id, type: row.event_type,
        conversationId: row.conversation_id, actorId: row.actor_id,
        messageId: row.message_id, payload: redeliveryPayload(row),
      })
      await db.updateTable('greenfield_bot_events').set({webhook_status: status} as never)
        .where('event_id', '=', eventId).where('bot_id', '=', botId).execute()
      return {
        botId, eventId, status,
        duplicateWarning: 'The same eventId was sent again. A failed attempt may still have reached the receiver, which must dedupe on eventId.',
        unavailable: UNAVAILABLE,
      }
    })
  }
}

function deliveryDto(row: EventRow, bot: Bot) {
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? row.payload as Record<string, unknown> : {}
  return {
    eventId: row.event_id,
    type: row.event_type,
    status: row.webhook_status ?? 'no_outcome_recorded',
    conversationId: row.conversation_id,
    actorId: row.actor_id,
    messageId: row.message_id,
    // Redacted excerpt: shape, never values.
    payloadKeys: Object.keys(payload).sort(),
    payloadBytes: Buffer.byteLength(JSON.stringify(payload)),
    createdAt: iso(row.created_at),
    redeliverable: row.webhook_status === 'failed' && bot.status === 'active'
      && Boolean(bot.webhook_url && bot.webhook_signing_secret),
  }
}

/** answerCallback stamps answered:true into the stored callback payload
 * after the original delivery; that server-side bookkeeping was not in the
 * body the receiver was first sent, so it is not in the redelivered one. */
function redeliveryPayload(row: EventRow): Record<string, unknown> {
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? {...row.payload as Record<string, unknown>} : {}
  if (row.event_type === 'callback') delete payload.answered
  return payload
}

function iso(value: Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function parseStatus(value: unknown): StatusFilter | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !(STATUSES as readonly string[]).includes(value)) {
    throw domainError('VALIDATION_FAILED', `status must be one of ${STATUSES.join(', ')}`)
  }
  return value as StatusFilter
}

function parseLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') return 50
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
  if (!Number.isInteger(n) || n < 1 || n > 100) throw domainError('VALIDATION_FAILED', 'limit must be an integer from 1 to 100')
  return n
}

function parseCursor(value: unknown): {createdAt: string; eventId: string} | null {
  if (value === undefined || value === null || value === '') return null
  try {
    if (typeof value !== 'string' || value.length > 300) throw new Error('bad')
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown
    if (!Array.isArray(parsed) || parsed.length !== 2) throw new Error('bad')
    const [createdAt, eventId] = parsed as unknown[]
    // Only the shape this endpoint issues: UTC with all six microsecond
    // digits. The string is passed through untouched -- round-tripping it
    // through a Date would truncate it to milliseconds and skip rows.
    // The millisecond prefix must still be a real instant, so a crafted
    // cursor cannot make the timestamptz cast fail in the database.
    const match = typeof createdAt === 'string'
      ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})\d{3}Z$/.exec(createdAt) : null
    if (!match) throw new Error('bad')
    // Year 0000, including its leap day, is a valid JS Date that
    // round-trips below, but Postgres timestamptz rejects it: without
    // this, a crafted cursor would 500 in the database instead of 400.
    // The valid bounds this shape allows are 0001 through 9999.
    if ((createdAt as string).startsWith('0000-')) throw new Error('bad')
    const millisecond = `${match[1]}.${match[2]}Z`
    const instant = new Date(millisecond)
    if (Number.isNaN(instant.getTime()) || instant.toISOString() !== millisecond) throw new Error('bad')
    // Control characters are never in an issued event id, and a NUL
    // would make the database reject the bound parameter outright.
    if (typeof eventId !== 'string' || !eventId || eventId.length > 100
      || [...eventId].some(char => {
        const code = char.codePointAt(0) ?? 0
        return code <= 0x1f || (code >= 0x7f && code <= 0x9f)
      })) throw new Error('bad')
    return {createdAt: createdAt as string, eventId}
  } catch {
    throw domainError('VALIDATION_FAILED', 'cursor is not a cursor this endpoint issued')
  }
}

function parseRedeliverBody(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw domainError('VALIDATION_FAILED', 'Redelivery needs {confirmDuplicateRisk: true}')
  }
  const b = body as Record<string, unknown>
  for (const key of Object.keys(b)) {
    if (key !== 'confirmDuplicateRisk') throw domainError('VALIDATION_FAILED', `Unknown redelivery field: ${key}`)
  }
  if (b.confirmDuplicateRisk !== true) {
    throw domainError('VALIDATION_FAILED', 'confirmDuplicateRisk must be true: a failed attempt may still have reached the receiver, and the same eventId will be sent again')
  }
}
