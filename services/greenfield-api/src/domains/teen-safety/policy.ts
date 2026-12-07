/**
 * P17 Teen Accounts + Family Centre — pure policy helpers (no DB).
 *
 * Everything here is a pure function of its inputs so the rules can be
 * unit-tested without a database and reused by the service, the
 * messaging guard, the profile guard and the push guard. The thresholds
 * themselves come from AppConfig.teenSafety; the defaults live in
 * TEEN_SAFETY_DEFAULTS (config/env.ts).
 */
import type {TeenAgeGroup, TeenMessagingMode} from '@modula/api-contracts'

/** Strict YYYY-MM-DD with a real calendar date behind it. Returns the UTC-midnight Date, or null. */
export function parseDateOfBirth(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return date
}

/** Whole years lived on `now` (UTC dates; a birthday today counts). */
export function ageOn(dateOfBirth: Date, now: Date): number {
  const birth = new Date(Date.UTC(dateOfBirth.getUTCFullYear(), dateOfBirth.getUTCMonth(), dateOfBirth.getUTCDate()))
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  let age = today.getUTCFullYear() - birth.getUTCFullYear()
  if (
    today.getUTCMonth() < birth.getUTCMonth() ||
    (today.getUTCMonth() === birth.getUTCMonth() && today.getUTCDate() < birth.getUTCDate())
  ) {
    age -= 1
  }
  return age
}

export function ageGroupForDateOfBirth(
  dateOfBirth: Date | null,
  now: Date,
  config: {teenAge: number; youngTeenAge: number},
): TeenAgeGroup {
  if (!dateOfBirth) return 'unknown'
  const age = ageOn(dateOfBirth, now)
  if (age < config.youngTeenAge) return 'young-teen'
  if (age < config.teenAge) return 'teen'
  return 'adult'
}

/** A date of birth is usable when it is a real past date and the age it implies is at most 120. */
export function isUsableDateOfBirth(dateOfBirth: Date, now: Date): boolean {
  if (dateOfBirth.getTime() >= now.getTime()) return false
  return ageOn(dateOfBirth, now) <= 120
}

/** Hour of day (0-23) in `timeZone` (IANA name; falls back to UTC when invalid or unset). */
export function hourInTimeZone(now: Date, timeZone: string | null): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {hour: 'numeric', hour12: false, timeZone: timeZone ?? 'UTC'}).formatToParts(now)
    const hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0')
    return hour === 24 ? 0 : hour
  } catch {
    return now.getUTCHours()
  }
}

export function isValidTimeZone(value: string | null | undefined): boolean {
  if (!value) return false
  try {
    new Intl.DateTimeFormat('en-GB', {timeZone: value})
    return true
  } catch {
    return false
  }
}

export type QuietHours = {enabled: boolean; start: number; end: number; timeZone: string | null}

/**
 * True when `now` falls inside the quiet-hours window. start === end
 * means the window covers the whole day. The window is evaluated in the
 * teen's timezone when set, otherwise UTC (the native client enforces
 * local quiet hours; the server window is the backstop).
 */
export function isQuietHours(now: Date, quietHours: QuietHours): boolean {
  if (!quietHours.enabled) return false
  if (quietHours.start === quietHours.end) return true
  const hour = hourInTimeZone(now, quietHours.timeZone)
  if (quietHours.start < quietHours.end) return hour >= quietHours.start && hour < quietHours.end
  return hour >= quietHours.start || hour < quietHours.end
}

/** Strictness order for messaging modes: off is strictest, followed-only is loosest. */
const MESSAGING_MODE_STRICTNESS: Record<TeenMessagingMode, number> = {
  off: 3,
  'parents-only': 2,
  'followed-only': 1,
}

export function isMessagingModeAtLeastAsStrict(next: TeenMessagingMode, current: TeenMessagingMode): boolean {
  return MESSAGING_MODE_STRICTNESS[next] >= MESSAGING_MODE_STRICTNESS[current]
}

/** True when the new quiet window covers every minute the old one did (a teen may only widen it). */
export function quietWindowCovers(next: {start: number; end: number}, current: {start: number; end: number}): boolean {
  const minutes = (window: {start: number; end: number}): Set<number> => {
    const set = new Set<number>()
    if (window.start === window.end) {
      for (let minute = 0; minute < 1440; minute += 1) set.add(minute)
      return set
    }
    let minute = window.start * 60
    const endMinute = window.end * 60
    while (minute !== endMinute) {
      set.add(minute)
      minute = (minute + 1) % 1440
    }
    return set
  }
  const nextMinutes = minutes(next)
  for (const minute of minutes(current)) {
    if (!nextMinutes.has(minute)) return false
  }
  return true
}

/** UTC calendar day (YYYY-MM-DD) for a timestamp — the daily-activity bucket. */
export function utcDayString(at: Date): string {
  return at.toISOString().slice(0, 10)
}

/**
 * Default teen-safety settings row values (minus actor id and
 * timestamps), shared by the service and by account verification so a
 * teen's row is identical whichever path creates it first.
 */
export function defaultTeenSettingsValues(config: {
  quietHoursStart: number
  quietHoursEnd: number
}, ageGroup: TeenAgeGroup): {
  daily_screen_time_minutes: null
  quiet_hours_enabled: boolean
  quiet_hours_start: number
  quiet_hours_end: number
  quiet_hours_time_zone: null
  messaging_mode: 'followed-only' | 'parents-only' | 'off'
  sensitive_content_limited: boolean
  downloads_enabled: boolean
  allow_public_profile: boolean
  allow_public_profile_granted_by_actor_id: null
  allow_public_profile_granted_at: null
  limits_set_by_parent: boolean
} {
  return {
    daily_screen_time_minutes: null,
    quiet_hours_enabled: true,
    quiet_hours_start: config.quietHoursStart,
    quiet_hours_end: config.quietHoursEnd,
    quiet_hours_time_zone: null,
    messaging_mode: ageGroup === 'young-teen' ? 'parents-only' : 'followed-only',
    sensitive_content_limited: true,
    downloads_enabled: false,
    allow_public_profile: false,
    allow_public_profile_granted_by_actor_id: null,
    allow_public_profile_granted_at: null,
    limits_set_by_parent: false,
  }
}

/**
 * Active-minutes credit for one heartbeat: the minutes since the previous
 * heartbeat, capped at the 5-minute quantum (a gap longer than that means
 * the app was backgrounded — credit the quantum, not the gap).
 */
export function heartbeatCreditMinutes(previousHeartbeatAt: Date | null, at: Date): number {
  if (!previousHeartbeatAt) return 1
  const elapsedMs = at.getTime() - previousHeartbeatAt.getTime()
  if (elapsedMs <= 0) return 0
  return Math.min(5, Math.floor(elapsedMs / 60_000))
}
