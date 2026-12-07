import {createHash, randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'
import {OutboxRepository} from '../outbox/repository.js'
import {enqueuePush} from './service.js'

export const ADMIN_SEND_TITLE_MAX = 120
export const ADMIN_SEND_BODY_MAX = 1000
export const ADMIN_SEND_DEEP_LINK_MAX = 500
export const ADMIN_SEND_ACCOUNTS_MAX = 100

export type AdminSendAudience =
  | {type: 'all'}
  | {type: 'accounts'; accounts: string[]}

export interface AdminSendInput {
  title: unknown
  body: unknown
  deepLink?: unknown
  audience: unknown
}

export interface AdminSendSender {
  accountId: string
  actorId: string
  handle: string
}

export interface AdminSendDto {
  id: string
  senderActorId: string
  senderAccountId: string
  senderHandle: string
  title: string
  body: string
  deepLink: string | null
  audienceType: 'all' | 'accounts'
  audience: unknown
  audienceCount: number
  enqueuedCount: number
  skippedCount: number
  contentHash: string
  createdAt: string
}

export interface AdminSendCreated extends AdminSendDto {
  unresolved: string[]
}

export type DeliveryStatus = Database['push_deliveries']['status']

export interface AdminSendDetail extends AdminSendDto {
  deliveries: Record<DeliveryStatus, number> & {total: number}
}

const DELIVERY_STATUSES: DeliveryStatus[] = ['queued', 'sending', 'sent', 'suppressed', 'failed', 'dead_letter']

function validation(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), {code: 'NOT_FOUND'})
}

export function adminSendContentHash(title: string, body: string, deepLink: string | null): string {
  return createHash('sha256').update(`${title}\n${body}\n${deepLink ?? ''}`).digest('hex')
}

function validateInput(input: AdminSendInput): {title: string; body: string; deepLink: string | null; audience: AdminSendAudience} {
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title) throw validation('title is required')
  if (title.length > ADMIN_SEND_TITLE_MAX) throw validation('title must be at most 120 characters')
  const body = typeof input.body === 'string' ? input.body.trim() : ''
  if (!body) throw validation('body is required')
  if (body.length > ADMIN_SEND_BODY_MAX) throw validation('body must be at most 1000 characters')
  let deepLink: string | null = null
  if (input.deepLink !== undefined && input.deepLink !== null && input.deepLink !== '') {
    if (typeof input.deepLink !== 'string') throw validation('deepLink must be a string')
    deepLink = input.deepLink.trim()
    if (deepLink.length > ADMIN_SEND_DEEP_LINK_MAX) throw validation('deepLink must be at most 500 characters')
    if (!deepLink.startsWith('modula://')) throw validation('deepLink must start with modula://')
  }
  const audience = input.audience as Record<string, unknown> | null | undefined
  if (!audience || typeof audience !== 'object' || Array.isArray(audience)) throw validation('audience is required')
  if (audience.type === 'all') return {title, body, deepLink, audience: {type: 'all'}}
  if (audience.type === 'accounts') {
    const accounts = audience.accounts
    if (!Array.isArray(accounts)) throw validation('audience.accounts must be an array')
    if (accounts.length === 0) throw validation('audience.accounts must not be empty')
    if (accounts.length > ADMIN_SEND_ACCOUNTS_MAX) throw validation('audience.accounts must have at most 100 entries')
    const entries: string[] = []
    for (const entry of accounts) {
      if (typeof entry !== 'string' || !entry.trim()) throw validation('audience.accounts entries must be non-empty strings')
      entries.push(entry.trim())
    }
    return {title, body, deepLink, audience: {type: 'accounts', accounts: entries}}
  }
  throw validation('audience.type must be all or accounts')
}

function toDto(row: Database['push_admin_sends']): AdminSendDto {
  return {
    id: row.id,
    senderActorId: row.sender_actor_id,
    senderAccountId: row.sender_account_id,
    senderHandle: row.sender_handle,
    title: row.title,
    body: row.body,
    deepLink: row.deep_link,
    audienceType: row.audience_type,
    audience: row.audience,
    audienceCount: row.audience_count,
    enqueuedCount: row.enqueued_count,
    skippedCount: row.skipped_count,
    contentHash: row.content_hash,
    createdAt: row.created_at.toISOString(),
  }
}

/**
 * Admin-composed notifications for the native iOS app (APNs).
 *
 * The send only decides the audience and enqueues through the existing
 * enqueuePush path (category 'system'). Preferences and quiet hours are
 * enforced at delivery time by runPushPass in the worker — this service
 * never bypasses them, and it never sends anything itself.
 */
export class AdminPushSendService {
  constructor(private readonly db: ModulaDb) {}

  async create(sender: AdminSendSender, input: AdminSendInput, requestId?: string): Promise<AdminSendCreated> {
    const {title, body, deepLink, audience} = validateInput(input)
    const contentHash = adminSendContentHash(title, body, deepLink)
    const {recipientActorIds, unresolved} = await this.resolveAudience(audience)
    const now = new Date()
    const sendId = randomUUID()
    await this.db
      .insertInto('push_admin_sends')
      .values({
        id: sendId,
        sender_actor_id: sender.actorId,
        sender_account_id: sender.accountId,
        sender_handle: sender.handle,
        title,
        body,
        deep_link: deepLink,
        audience_type: audience.type,
        audience: sql`${JSON.stringify(audience)}::jsonb`,
        audience_count: recipientActorIds.length,
        enqueued_count: 0,
        skipped_count: 0,
        content_hash: contentHash,
        created_at: now,
      } as any)
      .execute()
    let enqueuedCount = 0
    let activityMirroredCount = 0
    for (const recipientActorId of recipientActorIds) {
      const enqueued = await enqueuePush(this.db, {
        recipientActorId,
        category: 'system',
        actorId: sender.actorId,
        // The sender receives their own broadcast like any other
        // recipient (Andrei, 2026-11-29): an admin announcement is
        // not a social self-notification.
        allowSelf: true,
        // P17: operator broadcasts bypass teen quiet-hours suppression
        // (the in-app Activity mirror still delivers the announcement).
        bypassQuietHours: true,
        title,
        body,
        deepLink,
        data: {adminSendId: sendId, source: 'admin-send'},
        adminSendId: sendId,
      })
      if (enqueued) enqueuedCount++
      // Mirror into the recipient's in-app Activity feed (GET /v1/notifications).
      // In-app channel only — never a second push. The worker's
      // handleNotificationCreate applies the usual suppression (in_app_enabled,
      // category_preferences.system, admin_announcement_enabled, blocks, self).
      await new OutboxRepository(this.db).enqueue(this.db, {
        eventType: 'notification.create',
        aggregateType: 'admin_send',
        aggregateId: sendId,
        payload: {
          type: 'admin_announcement',
          actorId: sender.actorId,
          recipientActorId,
          resourceType: 'admin_send',
          resourceId: sendId,
          dedupeKey: `admin-send:${sendId}:${recipientActorId}`,
          body,
          title,
          deepLink: deepLink ?? undefined,
          category: 'system',
          channels: ['in-app'],
          deliveryMode: 'idempotent',
        },
      })
      activityMirroredCount++
    }
    const skippedCount = recipientActorIds.length - enqueuedCount
    await this.db
      .updateTable('push_admin_sends')
      .set({enqueued_count: enqueuedCount, skipped_count: skippedCount} as any)
      .where('id', '=', sendId)
      .execute()
    await new AuditRepository(this.db).append(
      'push.admin_send',
      {contentHash, audienceType: audience.type, audienceCount: recipientActorIds.length, enqueuedCount, skippedCount, activityMirroredCount, unresolvedCount: unresolved.length},
      {type: 'push_admin_send', id: sendId, actorId: sender.actorId},
      {accountId: sender.accountId, requestId: requestId ?? null},
    )
    const row = await this.db.selectFrom('push_admin_sends').selectAll().where('id', '=', sendId).executeTakeFirstOrThrow()
    return {...toDto(row), unresolved}
  }

  async list(limit = 20): Promise<AdminSendDto[]> {
    const bounded = Math.min(Math.max(1, Math.floor(limit) || 20), 100)
    const rows = await this.db
      .selectFrom('push_admin_sends')
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(bounded)
      .execute()
    return rows.map(toDto)
  }

  async get(id: string): Promise<AdminSendDetail> {
    const row = await this.db.selectFrom('push_admin_sends').selectAll().where('id', '=', id).executeTakeFirst()
    if (!row) throw notFound('Admin send not found')
    const summary = await sql<{status: DeliveryStatus; count: number}>`
      SELECT status, count(*)::int AS count FROM push_deliveries WHERE admin_send_id = ${id} GROUP BY status
    `.execute(this.db)
    const deliveries = {queued: 0, sending: 0, sent: 0, suppressed: 0, failed: 0, dead_letter: 0, total: 0} as AdminSendDetail['deliveries']
    for (const entry of summary.rows) {
      if (DELIVERY_STATUSES.includes(entry.status)) {
        deliveries[entry.status] = entry.count
        deliveries.total += entry.count
      }
    }
    return {...toDto(row), deliveries}
  }

  /**
   * Audience 'all' is the phone-app audience: actors with at least one
   * active APNs device token who have not opted out. A missing preferences
   * row counts as enabled, matching runPushPass.
   */
  private async resolveAudience(audience: AdminSendAudience): Promise<{recipientActorIds: string[]; unresolved: string[]}> {
    if (audience.type === 'all') {
      const rows = await sql<{actor_id: string}>`
        SELECT DISTINCT t.actor_id FROM push_device_tokens t
        LEFT JOIN push_notification_preferences p ON p.actor_id = t.actor_id
        WHERE t.disabled_at IS NULL AND (p.actor_id IS NULL OR p.push_enabled = TRUE)
      `.execute(this.db)
      return {recipientActorIds: rows.rows.map(r => r.actor_id), unresolved: []}
    }
    const recipientActorIds: string[] = []
    const unresolved: string[] = []
    for (const entry of audience.accounts) {
      const actorId = await this.resolveAccountEntry(entry)
      if (!actorId) unresolved.push(entry)
      else if (!recipientActorIds.includes(actorId)) recipientActorIds.push(actorId)
    }
    return {recipientActorIds, unresolved}
  }

  private async resolveAccountEntry(entry: string): Promise<string | null> {
    const byAccount = await this.db
      .selectFrom('greenfield_accounts')
      .select('account_id')
      .where('account_id', '=', entry)
      .executeTakeFirst()
    if (byAccount) return this.actorForAccount(byAccount.account_id)
    const profile = await this.db
      .selectFrom('profiles')
      .select('actor_id')
      .where(sql`lower(handle)`, '=', entry.toLowerCase())
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!profile) return null
    const actor = await this.db
      .selectFrom('actors')
      .select('id')
      .where('id', '=', profile.actor_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return actor?.id ?? null
  }

  private async actorForAccount(accountId: string): Promise<string | null> {
    const actor = await this.db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select('actors.id as actorId')
      .where('actors.account_id', '=', accountId)
      .where('actors.deleted_at', 'is', null)
      .where('profiles.deleted_at', 'is', null)
      .orderBy('actors.created_at', 'asc')
      .executeTakeFirst()
    return actor?.actorId ?? null
  }
}
