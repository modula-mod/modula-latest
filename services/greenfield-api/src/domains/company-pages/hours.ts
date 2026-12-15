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
  // Intl also accepts bare offsets such as +01:00, which name no place
  // and follow no daylight-saving rules; hours need a real zone.
  if (timeZone !== 'UTC' && !timeZone.startsWith('Etc/')
    && !Intl.supportedValuesOf('timeZone').includes(timeZone)) {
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

const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

function localParts(instant: Date, timeZone: string): LocalParts {
  let formatter = FORMATTERS.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })
    FORMATTERS.set(timeZone, formatter)
  }
  const parts = formatter.formatToParts(instant)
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

const HOUR_MS = 3_600_000

/** A wall-clock reading as pseudo-UTC ms, so wall times compare as numbers. */
function wallMs(instantMs: number, timeZone: string): number {
  const local = localParts(new Date(instantMs), timeZone)
  return new Date(`${local.date}T00:00:00.000Z`).getTime() + local.minutes * 60_000
}

function offsetMs(instantMs: number, timeZone: string): number {
  const aligned = Math.floor(instantMs / 1000) * 1000
  return wallMs(aligned, timeZone) - aligned
}

/**
 * Every UTC instant that reads back as one wall time: none when a
 * spring-forward gap swallows it, two when a fall-back overlap repeats
 * it, one otherwise. Offsets a day either side cover both sides of any
 * transition near the wanted time; a candidate only counts if it reads
 * back exactly.
 */
function wallOccurrences(date: string, minutes: number, timeZone: string): number[] {
  const wanted = new Date(`${date}T00:00:00.000Z`).getTime() + minutes * 60_000
  const found = new Set<number>()
  for (const shift of [-24 * HOUR_MS, 0, 24 * HOUR_MS]) {
    const candidate = wanted - offsetMs(wanted + shift, timeZone)
    if (wallMs(candidate, timeZone) === wanted) found.add(candidate)
  }
  return [...found].sort((a, b) => a - b)
}

/** Clock-change instants in a range, found by offset change and bisected to the second. */
function zoneTransitions(startMs: number, endMs: number, timeZone: string): number[] {
  const transitions: number[] = []
  let previous = startMs
  let previousOffset = offsetMs(previous, timeZone)
  for (let at = startMs + 8 * HOUR_MS; at <= endMs + 8 * HOUR_MS; at += 8 * HOUR_MS) {
    const probe = Math.min(at, endMs)
    const probeOffset = offsetMs(probe, timeZone)
    if (probeOffset !== previousOffset) {
      let lo = previous
      let hi = probe
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2000) * 1000
        if (offsetMs(mid, timeZone) === previousOffset) lo = mid
        else hi = mid
      }
      transitions.push(hi)
    }
    previous = probe
    previousOffset = probeOffset
    if (probe === endMs) break
  }
  return transitions
}

/**
 * The first UTC instant of a wall-clock time in a zone. A wall time a
 * spring-forward gap swallows resolves to the clock-change instant
 * itself -- the first moment after the gap, never a time that did not
 * happen and never the gap time shifted by the new offset.
 */
export function pageLocalToUtc(date: string, minutes: number, timeZone: string): Date {
  const occurrences = wallOccurrences(date, minutes, timeZone)
  if (occurrences.length > 0) return new Date(occurrences[0]!)
  const wanted = new Date(`${date}T00:00:00.000Z`).getTime() + minutes * 60_000
  const transition = zoneTransitions(wanted - 18 * HOUR_MS, wanted + 18 * HOUR_MS, timeZone)
    .find(at => wallMs(at - 1000, timeZone) < wanted && wallMs(at, timeZone) > wanted)
  // No occurrence and no gap should be impossible; fail to the wanted
  // pseudo-instant rather than throwing on a published page read.
  return new Date(transition ?? wanted)
}

function intervalsOn(hours: PageHours, date: string): PageHoursInterval[] {
  return hours.overrides.find(o => o.date === date)?.intervals ?? hours.weekly[dayOf(date)]
}

/** Open at one instant, from that instant's own wall reading. The single definition both openNow and next-change use. */
function openAt(hours: PageHours, instantMs: number): boolean {
  const local = localParts(new Date(instantMs), hours.timeZone)
  return intervalsOn(hours, local.date).some(interval =>
    local.minutes >= minutesOf(interval.opens, false)! && local.minutes < minutesOf(interval.closes, true)!)
}

/**
 * Every instant on one local date at which the open state can change:
 * each occurrence of each interval boundary (two in a fall-back
 * overlap, none in a spring-forward gap) plus the clock-change instant
 * itself, because the jump can close a page whose closing time fell in
 * the gap, open one whose opening did, or reopen one in the repeated
 * hour. Evaluating openAt at these instants keeps the next change
 * consistent with openNow by construction.
 */
function changeCandidates(hours: PageHours, date: string): number[] {
  const intervals = intervalsOn(hours, date)
  if (intervals.length === 0) return []
  const candidates = new Set<number>()
  for (const interval of intervals) {
    for (const at of wallOccurrences(date, minutesOf(interval.opens, false)!, hours.timeZone)) candidates.add(at)
    for (const at of wallOccurrences(date, minutesOf(interval.closes, true)!, hours.timeZone)) candidates.add(at)
  }
  const dayStart = new Date(`${date}T00:00:00.000Z`).getTime()
  for (const at of zoneTransitions(dayStart - 18 * HOUR_MS, dayStart + 42 * HOUR_MS, hours.timeZone)) {
    if (localParts(new Date(at), hours.timeZone).date === date
      || localParts(new Date(at - 1000), hours.timeZone).date === date) candidates.add(at)
  }
  return [...candidates].sort((a, b) => a - b)
}

/**
 * Open now, and the instant that changes: `closesAt` while open,
 * `opensAt` while closed, both UTC so the visitor renders them in
 * their own time. One instant-based model: the state is openAt(now),
 * and the next change is the first later candidate instant whose
 * openAt differs, so a daylight-saving jump is a change exactly when
 * the clocks move, a repeated hour can reopen a page, and contiguous
 * intervals across midnight do not invent a closing. The day search
 * covers 470 days (60 overrides can each close the one open weekday,
 * or each hold a near-always-open page open, for about 420) and then
 * jumps to any override date beyond that, so a far holiday opening or
 * closing is still found. A page that never changes says null rather
 * than inventing an instant.
 */
export function pageHoursState(hours: PageHours, now: Date): PageHoursState {
  const nowMs = now.getTime()
  const openNow = openAt(hours, nowMs)
  const today = localParts(now, hours.timeZone).date
  const dates = new Set<string>()
  for (let offset = 0; offset <= 470; offset++) dates.add(addDays(today, offset))
  for (const override of hours.overrides) {
    // The day before carries a 24:00 closing into the override date.
    for (const date of [addDays(override.date, -1), override.date, addDays(override.date, 1)]) {
      if (date >= today) dates.add(date)
    }
  }
  for (const date of [...dates].sort()) {
    for (const at of changeCandidates(hours, date)) {
      if (at <= nowMs) continue
      if (openAt(hours, at) !== openNow) {
        const instant = new Date(at).toISOString()
        return openNow
          ? {openNow, closesAt: instant, opensAt: null}
          : {openNow, closesAt: null, opensAt: instant}
      }
    }
  }
  return {openNow, closesAt: null, opensAt: null}
}
