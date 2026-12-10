export interface QuietHours {
  enabled: boolean
  start: string // HH:MM local
  end: string // HH:MM local
  timezone: string
}

/**
 * The canonical Quiet Hours state as read from the push-preferences store:
 * the scheduled window plus its manual-activation form (Focus Do Not
 * Disturb, tab-bar S2a, migration 169).
 */
export interface QuietHoursState extends QuietHours {
  manualActive?: boolean
  manualUntil?: Date | string | null
}

/**
 * While a manual activation runs with no end ("until I turn it off"), a
 * deferred push is re-checked after this interval instead of being given
 * a resume instant that does not exist.
 */
export const MANUAL_QUIET_RECHECK_MS = 60 * 60_000

function minutes(value: string): number {
  const [h, m] = value.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

function localMinutes(now: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(now)
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0)
    const minute = Number(parts.find(p => p.type === 'minute')?.value ?? 0)
    return hour * 60 + minute
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes()
  }
}

/**
 * When `now` falls inside the quiet window, returns the instant the window
 * ends (so the delivery can be deferred); otherwise null. Windows may wrap
 * midnight (22:00 -> 07:00). start === end means no window.
 */
export function quietHoursEnd(now: Date, quiet: QuietHours | null | undefined): Date | null {
  if (!quiet?.enabled) return null
  const start = minutes(quiet.start)
  const end = minutes(quiet.end)
  if (start === end) return null
  const current = localMinutes(now, quiet.timezone)
  const inside = start < end ? current >= start && current < end : current >= start || current < end
  if (!inside) return null
  const wait = (end - current + 24 * 60) % (24 * 60)
  const resume = new Date(now.getTime() + wait * 60_000)
  resume.setUTCSeconds(0, 0)
  return resume
}

/**
 * The resume instant for a manual activation in effect at `now`: its end
 * time, or a re-check instant one hour out when it runs until turned off.
 * Null when no manual activation is in effect (flag off, or end passed —
 * an expired timed activation restores normal delivery on its own).
 */
export function manualQuietHoursResume(now: Date, state: Pick<QuietHoursState, 'manualActive' | 'manualUntil'> | null | undefined): Date | null {
  if (!state?.manualActive) return null
  if (state.manualUntil) {
    const until = state.manualUntil instanceof Date ? state.manualUntil : new Date(state.manualUntil)
    if (Number.isNaN(until.getTime()) || until.getTime() <= now.getTime()) return null
    return until
  }
  return new Date(now.getTime() + MANUAL_QUIET_RECHECK_MS)
}

/**
 * The single predicate push dispatch defers on: manual activation and the
 * scheduled window feed the SAME decision — whichever form is in effect,
 * the delivery waits until it ends (manual wins when both are in effect,
 * since it is the form the user just asked for).
 */
export function effectiveQuietHoursEnd(now: Date, state: QuietHoursState | null | undefined): Date | null {
  if (!state) return null
  return manualQuietHoursResume(now, state) ?? quietHoursEnd(now, state)
}
