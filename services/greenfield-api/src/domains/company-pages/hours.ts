/**
 * Find 453: opening hours for a Company/Page identity.
 *
 * Hours are published in the page's own IANA time zone, never the
 * server's and never the visitor's: "09:00-17:00 in Europe/London" is
 * the fact, and open-now plus the next opening/closing instant are
 * derived from it at read time as UTC instants, so a visitor anywhere
 * renders those instants in their own time without the stored hours
 * ever being rewritten. Nothing here sends a message: the away state
 * is a published line tied to these hours, not a server auto-reply,
 * so an encrypted chat can never receive one.
 */

export const PAGE_HOUR_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type PageHourDay = (typeof PAGE_HOUR_DAYS)[number]
export type PageHoursInterval = {opens: string; closes: string}
export type PageHours = {
  timeZone: string
  weekly: Record<PageHourDay, PageHoursInterval[]>
  /** One date that differs from the week (a holiday, a late night). An empty list means closed that date. */
  overrides: {date: string; intervals: PageHoursInterval[]}[]
}
export type PageHoursState = {openNow: boolean; closesAt: string | null; opensAt: string | null}

export const PAGE_HOURS_MAX_INTERVALS_PER_DAY = 4
export const PAGE_HOURS_MAX_OVERRIDES = 60

function invalid(message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function minutesOf(value: unknown, allowMidnightEnd: boolean): number | null {
  if (typeof value !== 'string') return null
  const match = /^([0-9]{2}):([0-9]{2})$/.exec(value)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (allowMidnightEnd && hours === 24 && minutes === 0) return 24 * 60
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

function validateIntervals(input: unknown, where: string): PageHoursInterval[] {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw invalid(`${where} must be a list of opening intervals`)
  if (input.length > PAGE_HOURS_MAX_INTERVALS_PER_DAY) {
    throw invalid(`${where} may have at most ${PAGE_HOURS_MAX_INTERVALS_PER_DAY} opening intervals`)
  }
  const intervals = input.map(item => {
    if (!item || typeof item !== 'object') throw invalid(`Each ${where} interval needs opens and closes`)
    const opens = (item as {opens?: unknown}).opens
    const closes = (item as {closes?: unknown}).closes
    const start = minutesOf(opens, false)
    const end = minutesOf(closes, true)
    if (start === null || end === null) throw invalid('Opening times must be HH:MM, with 24:00 allowed only as a closing time')
    // An overnight span is written as the evening of one date and the
    // small hours of the next, so no interval ever wraps a date and
    // open-now never has to guess which date owns it.
    if (end <= start) throw invalid('A closing time must be after its opening time on the same date')
    return {opens: opens as string, closes: closes as string, start, end}
  })
  intervals.sort((a, b) => a.start - b.start)
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i]!.start < intervals[i - 1]!.end) throw invalid(`${where} opening intervals must not overlap`)
  }
  return intervals.map(({opens, closes}) => ({opens, closes}))
}

function isRealDate(value: string): boolean {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value)
  if (!match) return false
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return date.toISOString().slice(0, 10) === value
}

/** Validate a published hours object. `null` clears the hours; anything malformed is refused, never repaired. */
export function validatePageHours(input: unknown): PageHours | null {
  if (input === null) return null
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('hours must be an object or null')
  const raw = input as {timeZone?: unknown; weekly?: unknown; overrides?: unknown}
  if (typeof raw.timeZone !== 'string' || !raw.timeZone.trim() || raw.timeZone.length > 80) {
    throw invalid('hours.timeZone must be an IANA time zone name')
  }
  let timeZone: string
  try {
    timeZone = new Intl.DateTimeFormat('en-GB', {timeZone: raw.timeZone.trim()}).resolvedOptions().timeZone
  } catch {
    throw invalid('hours.timeZone must be an IANA time zone name')
  }
  if (!raw.weekly || typeof raw.weekly !== 'object' || Array.isArray(raw.weekly)) {
    throw invalid('hours.weekly must be an object keyed by day')
  }
  for (const key of Object.keys(raw.weekly)) {
    if (!(PAGE_HOUR_DAYS as readonly string[]).includes(key)) throw invalid(`Unknown hours day ${key}`)
  }
  const weekly = Object.fromEntries(
    PAGE_HOUR_DAYS.map(day => [day, validateIntervals((raw.weekly as Record<string, unknown>)[day], day)]),
  ) as Record<PageHourDay, PageHoursInterval[]>
  if (raw.overrides !== undefined && !Array.isArray(raw.overrides)) throw invalid('hours.overrides must be a list')
  const rawOverrides = (raw.overrides ?? []) as unknown[]
  if (rawOverrides.length > PAGE_HOURS_MAX_OVERRIDES) {
    throw invalid(`Hours may carry at most ${PAGE_HOURS_MAX_OVERRIDES} date overrides`)
  }
  const seen = new Set<string>()
  const overrides = rawOverrides.map(item => {
    if (!item || typeof item !== 'object') throw invalid('Each hours override needs a date')
    const date = (item as {date?: unknown}).date
    if (typeof date !== 'string' || !isRealDate(date)) throw invalid('Hours override dates must be real YYYY-MM-DD dates')
    if (seen.has(date)) throw invalid('A date may have only one hours override')
    seen.add(date)
    return {date, intervals: validateIntervals((item as {intervals?: unknown}).intervals, date)}
  })
  overrides.sort((a, b) => a.date.localeCompare(b.date))
  return {timeZone, weekly, overrides}
}

export function validateAwayMessage(input: unknown): string | null {
  if (input === undefined || input === null) return null
  if (typeof input !== 'string') throw invalid('awayMessage must be a string')
  const message = input.trim()
  if (message.length > 500) throw invalid('awayMessage is too long (max 500 characters)')
  return message ? message : null
}

// ---------------------------------------------------------- time zone maths

type LocalParts = {date: string; minutes: number; day: PageHourDay}

const WEEKDAY: Record<string, PageHourDay> = {Mon: 'mon', Tue: 'tue', Wed: 'wed', Thu: 'thu', Fri: 'fri', Sat: 'sat', Sun: 'sun'}

function localParts(instant: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant)
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')) + Number(get('second')) / 60,
    day: WEEKDAY[get('weekday')]!,
  }
}

function addDays(date: string, days: number): string {
  const base = new Date(`${date}T00:00:00.000Z`)
  base.setUTCDate(base.getUTCDate() + days)
  return base.toISOString().slice(0, 10)
}

function dayOf(date: string): PageHourDay {
  // getUTCDay: 0 Sunday. The date string is a calendar date, so UTC is
  // only the arithmetic frame here, never a claim about the page's zone.
  return (['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as PageHourDay[])[new Date(`${date}T00:00:00.000Z`).getUTCDay()]!
}

/**
 * The UTC instant of a wall-clock time in a zone. Guess, read back what
 * the zone says, correct by the difference, and repeat once so a guess
 * on the wrong side of a daylight-saving change still lands right.
 * A wall time a spring-forward gap swallows lands after the gap,
 * never before it.
 */
export function pageLocalToUtc(date: string, minutes: number, timeZone: string): Date {
  const wanted = new Date(`${date}T00:00:00.000Z`).getTime() + minutes * 60_000
  let instant = wanted
  const tried: number[] = []
  for (let i = 0; i < 4; i++) {
    tried.push(instant)
    const local = localParts(new Date(instant), timeZone)
    const seen = new Date(`${local.date}T00:00:00.000Z`).getTime() + local.minutes * 60_000
    if (seen === wanted) return new Date(instant)
    instant += wanted - seen
  }
  // No instant reads back as the wanted wall time: a spring-forward
  // gap swallowed it, and the correction oscillates across the gap.
  // The later side is the honest one — the page is never shown open
  // at a time that did not happen.
  return new Date(Math.max(...tried, instant))
}

function intervalsOn(hours: PageHours, date: string): PageHoursInterval[] {
  return hours.overrides.find(o => o.date === date)?.intervals ?? hours.weekly[dayOf(date)]
}

/**
 * Open now, and the instant that changes: `closesAt` while open,
 * `opensAt` while closed, both UTC so the visitor renders them in
 * their own time. A page whose week is entirely closed has no next
 * opening and says so with null rather than inventing one. The search
 * runs a full year plus the override span, because overrides can close
 * a long stretch that the weekly pattern would have opened.
 */
export function pageHoursState(hours: PageHours, now: Date): PageHoursState {
  const local = localParts(now, hours.timeZone)
  for (const interval of intervalsOn(hours, local.date)) {
    const start = minutesOf(interval.opens, false)!
    const end = minutesOf(interval.closes, true)!
    if (local.minutes >= start && local.minutes < end) {
      return {openNow: true, closesAt: pageLocalToUtc(local.date, end, hours.timeZone).toISOString(), opensAt: null}
    }
  }
  for (let offset = 0; offset <= 400; offset++) {
    const date = addDays(local.date, offset)
    for (const interval of intervalsOn(hours, date)) {
      const start = minutesOf(interval.opens, false)!
      if (offset === 0 && start <= local.minutes) continue
      return {openNow: false, closesAt: null, opensAt: pageLocalToUtc(date, start, hours.timeZone).toISOString()}
    }
  }
  return {openNow: false, closesAt: null, opensAt: null}
}
