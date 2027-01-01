import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {isTeenInQuietHours} from '../teen-safety/service.js'
import {isActorInQuietCompany} from '../moliboo-presence/service.js'

export const PUSH_CATEGORIES = [
  'likes',
  'comments',
  'replies',
  'mentions',
  'follows',
  'messages',
  'stories',
  'molibooCare',
  'gubicInvites',
  'live',
] as const
export type PushCategory = (typeof PUSH_CATEGORIES)[number]
export type PushDeliveryCategory =
  | 'likes' | 'comments' | 'replies' | 'mentions' | 'follows' | 'messages' | 'stories' | 'moliboo_care' | 'gubic_invites' | 'system' | 'live'

const COLUMN: Record<PushCategory, keyof Database['push_notification_preferences']> = {
  likes: 'likes_enabled',
  comments: 'comments_enabled',
  replies: 'replies_enabled',
  mentions: 'mentions_enabled',
  follows: 'follows_enabled',
  messages: 'messages_enabled',
  stories: 'stories_enabled',
  molibooCare: 'moliboo_care_enabled',
  gubicInvites: 'gubic_invites_enabled',
  live: 'live_enabled',
}

export interface QuietHoursDto {
  enabled: boolean
  start: string
  end: string
  timezone: string
  /** Effective manual activation (Focus DND): stored flag set and not expired. */
  manualActive: boolean
  /** Stored manual end instant, or null for "until I turn it off" / inactive. */
  manualUntil: string | null
  /** True while the manual form OR the scheduled window is in effect now. */
  activeNow: boolean
  /** When the active form ends; null when inactive or manual-until-off. */
  effectiveEndsAt: string | null
}

export interface PushPreferencesDto {
  enabled: boolean
  categories: Record<PushCategory, boolean>
  quietHours: QuietHoursDto
  version: number
  updatedAt: string
}

export interface PushDeviceDto {
  id: string
  platform: 'ios'
  environment: 'development' | 'production'
  bundleId: string
  appVersion: string | null
  registeredAt: string
  lastSeenAt: string
}

const TOKEN_RE = /^[0-9a-f]{64,200}$/
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/

function validation(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

export function isValidTimeZone(value: string): boolean {
  if (!value || value.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-GB', {timeZone: value})
    return true
  } catch {
    return false
  }
}

function optionalText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
}

export function normalizeDeviceToken(value: unknown): string {
  const token = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s<>]/g, '') : ''
  if (!TOKEN_RE.test(token)) throw validation('token must be a hex APNs device token')
  return token
}

export class PushDeviceService {
  constructor(private readonly db: ModulaDb, private readonly defaultBundleId: string) {}

  async register(
    auth: {accountId: string; actorId: string},
    input: Record<string, unknown>,
  ): Promise<PushDeviceDto> {
    const token = normalizeDeviceToken(input.token)
    const platform = input.platform ?? 'ios'
    if (platform !== 'ios') throw validation('platform must be ios')
    const environment = input.environment ?? 'production'
    if (environment !== 'development' && environment !== 'production') {
      throw validation('environment must be development or production')
    }
    const bundleId = optionalText(input.bundleId, 200) ?? this.defaultBundleId
    if (bundleId !== this.defaultBundleId) throw validation('bundleId is not accepted by this server')
    const timezone = optionalText(input.timezone, 64)
    if (timezone && !isValidTimeZone(timezone)) throw validation('timezone is not a valid IANA zone')
    const now = new Date()
    const row = await this.db
      .insertInto('push_device_tokens')
      .values({
        id: randomUUID(),
        account_id: auth.accountId,
        actor_id: auth.actorId,
        token,
        platform: 'ios',
        environment,
        bundle_id: bundleId,
        app_version: optionalText(input.appVersion, 40),
        device_name: optionalText(input.deviceName, 120),
        locale: optionalText(input.locale, 35),
        timezone,
        created_at: now,
        updated_at: now,
        last_seen_at: now,
        disabled_at: null,
        disabled_reason: null,
      })
      // A token belongs to exactly one device install; if another account signs in
      // on the same phone the token is re-assigned to the latest account.
      .onConflict(oc => oc.column('token').doUpdateSet({
        account_id: auth.accountId,
        actor_id: auth.actorId,
        environment,
        bundle_id: bundleId,
        app_version: optionalText(input.appVersion, 40),
        device_name: optionalText(input.deviceName, 120),
        locale: optionalText(input.locale, 35),
        timezone,
        updated_at: now,
        last_seen_at: now,
        disabled_at: null,
        disabled_reason: null,
      }))
      .returningAll()
      .executeTakeFirstOrThrow()
    if (timezone) {
      // Seed quiet-hours timezone from the device the first time.
      await this.db
        .insertInto('push_notification_preferences')
        .values({actor_id: auth.actorId, timezone} as any)
        .onConflict(oc => oc.column('actor_id').doNothing())
        .execute()
    }
    return toDevice(row)
  }

  async unregister(actorId: string, rawToken: unknown): Promise<boolean> {
    const token = normalizeDeviceToken(rawToken)
    const result = await this.db
      .deleteFrom('push_device_tokens')
      .where('token', '=', token)
      .where('actor_id', '=', actorId)
      .executeTakeFirst()
    return Number(result.numDeletedRows ?? 0) > 0
  }

  async list(actorId: string): Promise<PushDeviceDto[]> {
    const rows = await this.db
      .selectFrom('push_device_tokens')
      .selectAll()
      .where('actor_id', '=', actorId)
      .where('disabled_at', 'is', null)
      .orderBy('last_seen_at', 'desc')
      .execute()
    return rows.map(toDevice)
  }
}

function toDevice(row: Database['push_device_tokens']): PushDeviceDto {
  return {
    id: row.id,
    platform: row.platform,
    environment: row.environment,
    bundleId: row.bundle_id,
    appVersion: row.app_version,
    registeredAt: row.created_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
  }
}

export class PushPreferencesService {
  constructor(private readonly db: ModulaDb) {}

  private async ensure(actorId: string): Promise<Database['push_notification_preferences']> {
    await this.db
      .insertInto('push_notification_preferences')
      .values({actor_id: actorId} as any)
      .onConflict(oc => oc.column('actor_id').doNothing())
      .execute()
    return this.db
      .selectFrom('push_notification_preferences')
      .selectAll()
      .where('actor_id', '=', actorId)
      .executeTakeFirstOrThrow()
  }

  async get(actorId: string): Promise<PushPreferencesDto> {
    return toPreferences(await this.ensure(actorId))
  }

  async patch(actorId: string, input: Record<string, unknown>): Promise<PushPreferencesDto> {
    const current = await this.ensure(actorId)
    if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
      throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
    }
    const set: Record<string, unknown> = {}
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw validation('enabled must be boolean')
      set.push_enabled = input.enabled
    }
    if (input.categories !== undefined) {
      if (!input.categories || typeof input.categories !== 'object' || Array.isArray(input.categories)) {
        throw validation('categories must be an object')
      }
      for (const [key, value] of Object.entries(input.categories as Record<string, unknown>)) {
        if (!(PUSH_CATEGORIES as readonly string[]).includes(key)) throw validation(`Unknown category ${key}`)
        if (typeof value !== 'boolean') throw validation(`categories.${key} must be boolean`)
        set[COLUMN[key as PushCategory]] = value
      }
    }
    if (input.quietHours !== undefined) {
      const q = input.quietHours as Record<string, unknown>
      if (!q || typeof q !== 'object' || Array.isArray(q)) throw validation('quietHours must be an object')
      if (q.enabled !== undefined) {
        if (typeof q.enabled !== 'boolean') throw validation('quietHours.enabled must be boolean')
        set.quiet_hours_enabled = q.enabled
      }
      for (const [key, column] of [['start', 'quiet_hours_start'], ['end', 'quiet_hours_end']] as const) {
        if (q[key] === undefined) continue
        if (typeof q[key] !== 'string' || !TIME_RE.test(q[key] as string)) throw validation(`quietHours.${key} must be HH:MM`)
        set[column] = q[key]
      }
      if (q.timezone !== undefined) {
        if (typeof q.timezone !== 'string' || !isValidTimeZone(q.timezone)) throw validation('quietHours.timezone is invalid')
        set.timezone = q.timezone
      }
      // Manual activation (Focus Do Not Disturb, tab-bar S2a): an
      // active-now form of this same canonical window. `manualActive`
      // sets/clears it; `manualUntil` is its optional end instant (null =
      // until turned off). Setting an end on its own activates it.
      let manualUntil: Date | null | undefined
      if (q.manualUntil !== undefined) {
        if (q.manualUntil === null) {
          manualUntil = null
        } else if (typeof q.manualUntil === 'string' && !Number.isNaN(Date.parse(q.manualUntil))) {
          manualUntil = new Date(q.manualUntil)
        } else {
          throw validation('quietHours.manualUntil must be an ISO date or null')
        }
      }
      if (q.manualActive !== undefined && typeof q.manualActive !== 'boolean') {
        throw validation('quietHours.manualActive must be boolean')
      }
      const nextManualActive = q.manualActive !== undefined
        ? q.manualActive as boolean
        : manualUntil !== undefined ? true : undefined
      if (nextManualActive !== undefined) {
        const until = manualUntil !== undefined ? manualUntil : (nextManualActive ? current.quiet_hours_manual_until : null)
        if (nextManualActive && until && until.getTime() <= Date.now()) {
          throw validation('quietHours.manualUntil must be in the future')
        }
        set.quiet_hours_manual_active = nextManualActive
        set.quiet_hours_manual_until = nextManualActive ? until : null
      } else if (manualUntil !== undefined) {
        set.quiet_hours_manual_until = manualUntil
      }
    }
    if (Object.keys(set).length === 0) return toPreferences(current)
    const updated = await this.db
      .updateTable('push_notification_preferences')
      .set({...set, version: current.version + 1, updated_at: new Date()} as any)
      .where('actor_id', '=', actorId)
      .where('version', '=', current.version)
      .returningAll()
      .executeTakeFirst()
    if (!updated) throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
    return toPreferences(updated)
  }
}

function toPreferences(row: Database['push_notification_preferences']): PushPreferencesDto {
  const categories = {} as Record<PushCategory, boolean>
  for (const key of PUSH_CATEGORIES) categories[key] = Boolean(row[COLUMN[key]])
  return {
    enabled: row.push_enabled,
    categories,
    quietHours: toQuietHoursDto(row),
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  }
}

function quietMinutes(value: string): number {
  const [h, m] = value.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

function localMinutes(now: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(now)
    return Number(parts.find(p => p.type === 'hour')?.value ?? 0) * 60 + Number(parts.find(p => p.type === 'minute')?.value ?? 0)
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes()
  }
}

/** End instant of the scheduled window if `now` is inside it, else null. Mirrors the worker's quietHoursEnd. */
export function scheduledQuietHoursEnd(now: Date, quiet: {enabled: boolean; start: string; end: string; timezone: string}): Date | null {
  if (!quiet.enabled) return null
  const start = quietMinutes(quiet.start)
  const end = quietMinutes(quiet.end)
  if (start === end) return null
  const current = localMinutes(now, quiet.timezone)
  const inside = start < end ? current >= start && current < end : current >= start || current < end
  if (!inside) return null
  const wait = (end - current + 24 * 60) % (24 * 60)
  const resume = new Date(now.getTime() + wait * 60_000)
  resume.setUTCSeconds(0, 0)
  return resume
}

/** True while a stored manual activation is in effect (flag set, end not passed). */
export function manualQuietHoursActive(row: {quiet_hours_manual_active: boolean; quiet_hours_manual_until: Date | null}, now: Date = new Date()): boolean {
  return row.quiet_hours_manual_active && (!row.quiet_hours_manual_until || row.quiet_hours_manual_until.getTime() > now.getTime())
}

/**
 * The one client-visible Quiet Hours state, composed from the canonical
 * push-preferences row: the scheduled window plus its manual-activation
 * form (Focus Do Not Disturb, tab-bar S2a), and the effective state the
 * native Activity-badge mirror consumes — activeNow / effectiveEndsAt are
 * exactly what push dispatch and the digest worker honour.
 */
export function toQuietHoursDto(row: Database['push_notification_preferences'], now: Date = new Date()): QuietHoursDto {
  const manualActive = manualQuietHoursActive(row, now)
  const scheduledEnd = scheduledQuietHoursEnd(now, {
    enabled: row.quiet_hours_enabled,
    start: row.quiet_hours_start,
    end: row.quiet_hours_end,
    timezone: row.timezone,
  })
  return {
    enabled: row.quiet_hours_enabled,
    start: row.quiet_hours_start,
    end: row.quiet_hours_end,
    timezone: row.timezone,
    manualActive,
    manualUntil: row.quiet_hours_manual_until ? row.quiet_hours_manual_until.toISOString() : null,
    activeNow: manualActive || scheduledEnd !== null,
    effectiveEndsAt: manualActive
      ? (row.quiet_hours_manual_until ? row.quiet_hours_manual_until.toISOString() : null)
      : (scheduledEnd ? scheduledEnd.toISOString() : null),
  }
}

export interface EnqueuePushInput {
  recipientActorId: string
  category: PushDeliveryCategory
  actorId?: string | null
  /**
   * Admin sends only: when true, the sender also receives their own
   * broadcast. Default false — social notifications keep suppressing
   * self-notifications exactly as today.
   */
  allowSelf?: boolean
  title?: string | null
  body: string
  deepLink?: string | null
  threadId?: string | null
  data?: Record<string, unknown>
  /** Links the delivery to an admin-composed send (migration 111). */
  adminSendId?: string | null
  /**
   * P17: when true, the teen quiet-hours suppression below is skipped.
   * Admin sends set this (operator intent — the in-app Activity mirror
   * still delivers the announcement in-app); social pushes never do.
   */
  bypassQuietHours?: boolean
}

/**
 * Enqueue a push for events that do not create an in-app notification row
 * (messages, stories, Moliboo care, GUBIC invites). In-app notification rows
 * are enqueued by the notifications_push_enqueue trigger (migration 080,
 * widened by 110). Recipients without a registered device or an active
 * web push subscription are skipped. Self-notifications are suppressed
 * unless allowSelf is set (admin sends). P17: pushes to a teen inside
 * their quiet hours are suppressed (the server backstop — the native
 * client enforces local quiet hours; the notification itself is not
 * created, so nothing buzzes the phone at night).
 */
export async function enqueuePush(db: ModulaDb, input: EnqueuePushInput): Promise<boolean> {
  if (!input.allowSelf && input.actorId && input.actorId === input.recipientActorId) return false
  if (!input.bypassQuietHours && (await isTeenInQuietHours(db, input.recipientActorId))) return false
  // Quiet Company (migration 187): Moliboo-care push never interrupts an
  // explicit quiet session. Messages and everything else are untouched.
  if (input.category === 'moliboo_care' && (await isActorInQuietCompany(db, input.recipientActorId))) return false
  const result = await sql<{id: string}>`
    INSERT INTO push_deliveries (id, recipient_actor_id, category, actor_id, title, body, deep_link, thread_id, data, admin_send_id)
    SELECT ${randomUUID()}, ${input.recipientActorId}, ${input.category}, ${input.actorId ?? null},
           ${input.title?.slice(0, 120) ?? null}, ${input.body.slice(0, 1000)}, ${input.deepLink ?? null},
           ${input.threadId ?? null}, ${JSON.stringify(input.data ?? {})}::jsonb, ${input.adminSendId ?? null}
    WHERE EXISTS (
      SELECT 1 FROM push_device_tokens
      WHERE actor_id = ${input.recipientActorId} AND disabled_at IS NULL
    ) OR EXISTS (
      SELECT 1 FROM web_push_subscriptions
      WHERE actor_id = ${input.recipientActorId} AND disabled_at IS NULL
    )
    RETURNING id
  `.execute(db)
  return result.rows.length > 0
}
