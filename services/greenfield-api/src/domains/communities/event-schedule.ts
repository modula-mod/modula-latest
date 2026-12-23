import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'

/**
 * Finds 988 + 973 (honest slices, no migration).
 *
 * 988 — one conflicts list for a community's events: computed live from
 * the real schedule, never stored, so a conflict disappears the moment
 * either event is edited or cancelled. A pair of scheduled events that
 * overlap in time conflicts when the same organiser created both, or
 * both claim the same place (same normalised location name, or the same
 * online room URL). Overlap is compared on the stored instants, so time
 * zones and DST cannot invent or hide a clash; each event keeps its own
 * IANA zone for display. Organiser-only (active owner/admin/moderator):
 * location names and meeting links are member-only data, and a private
 * community answers 404 to everyone who is not an active member, exactly
 * like the rest of the communities service. This warns, it never blocks
 * a create or an edit. Not built: intentional-clash acknowledgements and
 * change history (they need storage), speakers/rooms as first-class
 * records (the schema has a creator and a place, nothing more — a
 * "speaker" here is honestly the event's creator).
 *
 * 973 — the personal-schedule slice only: responding going/interested to
 * a real event is the star, and this returns one deterministic schedule
 * across every community the caller is still an active member of, with
 * the caller's own going-vs-going clashes explained, plus a real iCal
 * (RFC 5545) export of the same rows. Membership is re-checked on every
 * read, so leaving or being banned from a community removes its events
 * — and their links — from the schedule and the calendar file at once.
 * Not built: rooms, submissions, deterministic room assignment, 1:1
 * bookings or overrides (no such records exist; inventing a plan over
 * nothing would be fake).
 */

type EventRow = Database['greenfield_community_events']

const DAY_MS = 86_400_000
export const MAX_WINDOW_DAYS = 366
const MAX_EVENTS = 500
const MAX_CONFLICTS = 500

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export type ScheduleWindow = {from: Date; to: Date}

export function parseWindow(fromRaw?: string, toRaw?: string, now = new Date()): ScheduleWindow {
  const from = fromRaw === undefined ? now : new Date(fromRaw)
  const to = toRaw === undefined ? new Date(from.getTime() + 90 * DAY_MS) : new Date(toRaw)
  if (Number.isNaN(from.getTime())) fail('VALIDATION_FAILED', 'from must be a valid date-time')
  if (Number.isNaN(to.getTime())) fail('VALIDATION_FAILED', 'to must be a valid date-time')
  if (to <= from) fail('VALIDATION_FAILED', 'to must be after from')
  if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
    fail('VALIDATION_FAILED', `The window may span at most ${MAX_WINDOW_DAYS} days`)
  }
  return {from, to}
}

function eventSummary(row: EventRow) {
  return {
    id: row.event_id,
    communityId: row.community_id,
    creatorActorId: row.creator_actor_id,
    title: row.title,
    description: row.description,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    timezone: row.timezone,
    location: {type: row.location_type, name: row.location_name, onlineUrl: row.online_url},
    status: row.status,
    // Carried so a client can PATCH either event straight from the
    // conflicts list with the correct expectedVersion.
    version: row.version,
  }
}

function normalisePlace(value: string | null): string | null {
  if (!value) return null
  const cleaned = value.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
  return cleaned.length > 0 ? cleaned : null
}

export type ConflictReason = 'sameOrganiser' | 'samePlace' | 'sameOnlineRoom'

export function conflictReasons(a: EventRow, b: EventRow): ConflictReason[] {
  const reasons: ConflictReason[] = []
  if (a.creator_actor_id === b.creator_actor_id) reasons.push('sameOrganiser')
  const placeA = a.location_type === 'tba' ? null : normalisePlace(a.location_name)
  const placeB = b.location_type === 'tba' ? null : normalisePlace(b.location_name)
  if (placeA !== null && placeA === placeB) reasons.push('samePlace')
  const roomA = normalisePlace(a.online_url)
  const roomB = normalisePlace(b.online_url)
  if (roomA !== null && roomA === roomB) reasons.push('sameOnlineRoom')
  return reasons
}

/**
 * Overlapping pairs from rows sorted by (starts_at, event_id). Touching
 * end-to-start is not an overlap. The sweep stops scanning ahead as soon
 * as an event starts at or after the current event ends.
 */
export function overlappingPairs<T extends EventRow>(rows: T[]): Array<[T, T]> {
  const pairs: Array<[T, T]> = []
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[j]!.starts_at >= rows[i]!.ends_at) break
      if (rows[j]!.ends_at > rows[i]!.starts_at) pairs.push([rows[i]!, rows[j]!])
    }
  }
  return pairs
}

function overlapOf(a: EventRow, b: EventRow) {
  return {
    overlapStartsAt: new Date(Math.max(a.starts_at.getTime(), b.starts_at.getTime())).toISOString(),
    overlapEndsAt: new Date(Math.min(a.ends_at.getTime(), b.ends_at.getTime())).toISOString(),
  }
}

export class EventScheduleService {
  constructor(private readonly db: ModulaDb) {}

  async communityConflicts(actorId: string, communityId: string, window: ScheduleWindow) {
    const community = await this.db.selectFrom('greenfield_communities').selectAll()
      .where('community_id', '=', communityId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!community) fail('NOT_FOUND', 'Community not found')
    const membership = await this.db.selectFrom('greenfield_community_memberships').selectAll()
      .where('community_id', '=', communityId).where('actor_id', '=', actorId).executeTakeFirst()
    // Same rule as CommunityService.communityAccess: a private community
    // does not exist for anyone who is not an active member.
    if (community!.visibility === 'private' && membership?.status !== 'active') {
      fail('NOT_FOUND', 'Community not found')
    }
    if (!membership || membership.status !== 'active'
      || !['owner', 'admin', 'moderator'].includes(membership.role)) {
      fail('FORBIDDEN', 'A moderator role is required to see event conflicts')
    }
    const rows = await this.db.selectFrom('greenfield_community_events').selectAll()
      .where('community_id', '=', communityId).where('deleted_at', 'is', null)
      .where('status', '=', 'scheduled')
      .where('starts_at', '<', window.to).where('ends_at', '>', window.from)
      .orderBy('starts_at', 'asc').orderBy('event_id', 'asc').limit(MAX_EVENTS + 1).execute()
    const eventsTruncated = rows.length > MAX_EVENTS
    const events = rows.slice(0, MAX_EVENTS)
    const conflicts = []
    let conflictsTruncated = false
    for (const [a, b] of overlappingPairs(events)) {
      const reasons = conflictReasons(a, b)
      if (reasons.length === 0) continue
      if (conflicts.length >= MAX_CONFLICTS) { conflictsTruncated = true; break }
      conflicts.push({reasons, ...overlapOf(a, b), events: [eventSummary(a), eventSummary(b)]})
    }
    return {
      communityId,
      from: window.from.toISOString(),
      to: window.to.toISOString(),
      eventCount: events.length,
      eventsTruncated,
      conflictsTruncated,
      conflicts,
    }
  }

  async personalSchedule(
    actorId: string,
    window: ScheduleWindow,
    options: {response?: 'going' | 'interested'; includeCancelled?: boolean} = {},
  ) {
    let query = this.db.selectFrom('greenfield_community_event_responses as response')
      .innerJoin('greenfield_community_events as event', 'event.event_id', 'response.event_id')
      .innerJoin('greenfield_communities as community', 'community.community_id', 'event.community_id')
      // Re-authorised live: only communities the caller is still an
      // active, non-restricted member of — the same bar that gates
      // event location names and meeting links everywhere else.
      .innerJoin('greenfield_community_memberships as membership', join => join
        .onRef('membership.community_id', '=', 'event.community_id')
        .on('membership.actor_id', '=', actorId)
        .on('membership.status', '=', 'active')
        .on('membership.role', '!=', 'restricted'))
      .selectAll('event')
      .select(['response.response as viewer_response', 'community.name as community_name', 'community.slug as community_slug'])
      .where('response.actor_id', '=', actorId)
      .where('event.deleted_at', 'is', null)
      .where('community.deleted_at', 'is', null)
      .where('event.starts_at', '<', window.to).where('event.ends_at', '>', window.from)
      .orderBy('event.starts_at', 'asc').orderBy('event.event_id', 'asc').limit(MAX_EVENTS + 1)
    if (options.response) query = query.where('response.response', '=', options.response)
    if (!options.includeCancelled) query = query.where('event.status', '=', 'scheduled')
    const rows = await query.execute()
    const eventsTruncated = rows.length > MAX_EVENTS
    const events = rows.slice(0, MAX_EVENTS)
    const items = events.map(row => ({
      ...eventSummary(row),
      communityName: row.community_name,
      communitySlug: row.community_slug,
      viewerResponse: row.viewer_response,
    }))
    // Own clashes are going-vs-going only: interested is not a
    // commitment, and a cancelled event cannot clash with anything.
    const going = events.filter(row => row.viewer_response === 'going' && row.status === 'scheduled')
    const clashes = overlappingPairs(going).slice(0, MAX_CONFLICTS).map(([a, b]) => ({
      ...overlapOf(a, b),
      eventIds: [a.event_id, b.event_id],
    }))
    return {
      from: window.from.toISOString(),
      to: window.to.toISOString(),
      eventsTruncated,
      items,
      clashes,
    }
  }
}

export type ScheduleItem = Awaited<ReturnType<EventScheduleService['personalSchedule']>>['items'][number]

function icsEscape(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
}

function icsInstant(iso: string): string {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

/** Fold a content line at 75 octets (RFC 5545 §3.1), never inside a UTF-8 sequence. */
export function icsFold(line: string): string {
  const encoder = new TextEncoder()
  if (encoder.encode(line).length <= 75) return line
  const parts: string[] = []
  let current = ''
  let currentBytes = 0
  let limit = 75
  for (const char of line) {
    const bytes = encoder.encode(char).length
    if (currentBytes + bytes > limit) {
      parts.push(current)
      current = ' '
      currentBytes = 1
      limit = 75
    }
    current += char
    currentBytes += bytes
  }
  parts.push(current)
  return parts.join('\r\n')
}

export function scheduleToIcs(items: ScheduleItem[], now = new Date()): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//modula//event schedule//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ]
  for (const item of items) {
    lines.push('BEGIN:VEVENT')
    lines.push(`UID:${item.id}@modula.digital`)
    lines.push(`DTSTAMP:${icsInstant(now.toISOString())}`)
    // Instants in UTC: the stored time is unambiguous, so no VTIMEZONE
    // guessing; the event's own zone travels in the description.
    lines.push(`DTSTART:${icsInstant(item.startsAt)}`)
    lines.push(`DTEND:${icsInstant(item.endsAt)}`)
    lines.push(`SUMMARY:${icsEscape(item.title)}`)
    const description = [item.description, `${item.communityName} · ${item.timezone}`]
      .filter(part => part.trim().length > 0).join('\n\n')
    lines.push(`DESCRIPTION:${icsEscape(description)}`)
    const place = item.location.name ?? item.location.onlineUrl
    if (place) lines.push(`LOCATION:${icsEscape(place)}`)
    // Only a real HTTPS URL becomes a URL property: a non-online event
    // can carry arbitrary text in online_url, and control characters
    // must never be able to inject calendar lines.
    if (item.location.onlineUrl && !/[\u0000-\u001f\u007f]/.test(item.location.onlineUrl)) {
      try {
        const parsed = new URL(item.location.onlineUrl)
        if (parsed.protocol === 'https:') lines.push(`URL:${parsed.toString()}`)
      } catch { /* not a URL; the escaped LOCATION above already carries it */ }
    }
    lines.push(`STATUS:${item.status === 'cancelled' ? 'CANCELLED' : item.viewerResponse === 'going' ? 'CONFIRMED' : 'TENTATIVE'}`)
    lines.push(`SEQUENCE:${item.version}`)
    lines.push('END:VEVENT')
  }
  lines.push('END:VCALENDAR')
  return lines.map(icsFold).join('\r\n') + '\r\n'
}
