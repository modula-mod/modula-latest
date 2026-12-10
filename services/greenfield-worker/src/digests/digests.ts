import {createHash, randomUUID} from 'node:crypto'
import {sql, type Kysely} from 'kysely'
import type {Database} from '../database.js'
import {renderDigestPaper} from '../newsroom/paper.js'

export const DIGEST_PASS_INTERVAL_MS = 5 * 60_000
export type DigestKind = 'weekly' | 'morning'

type LocalClock = {date: string; hour: number; weekday: number; isoWeek: string}

/** Wall-clock parts in a member's time zone. Falls back to UTC for an unknown zone. */
export function localClock(now: Date, timeZone: string): LocalClock {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-GB', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short'}).formatToParts(now)
  } catch {
    return localClock(now, 'UTC')
  }
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? ''
  const date = `${part('year')}-${part('month')}-${part('day')}`
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(part('weekday')) + 1
  return {date, hour: Number(part('hour')), weekday, isoWeek: isoWeekKey(date)}
}

export function isoWeekKey(localDate: string): string {
  const [year, month, day] = localDate.split('-').map(Number)
  const date = new Date(Date.UTC(year!, month! - 1, day!))
  const dayNumber = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - dayNumber)
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

/** Which digest period (if any) is due for a member right now. */
export function duePeriod(kind: DigestKind, clock: LocalClock): string | null {
  if (kind === 'morning') return clock.hour >= 7 && clock.hour < 11 ? clock.date : null
  return clock.weekday === 1 && clock.hour >= 8 && clock.hour < 14 ? clock.isoWeek : null
}

export type DigestSummary = {likes: number; reactions: number; comments: number; newFollowers: number; mentions: number; unreadNotifications: number}

export function isQuiet(summary: DigestSummary): boolean {
  return summary.likes + summary.reactions + summary.comments + summary.newFollowers + summary.mentions + summary.unreadNotifications === 0
}

type Candidate = {account_id: string; preferences: Record<string, unknown>; email: string | null; display_name: string | null; handle: string; quiet_hours: unknown}

/**
 * True while the member's quiet hours are on. The window is the canonical
 * push-preferences store (flaw-hunt H10 / no-fakes D-D1, migration 162) —
 * the same window push delivery honours — shaped here as the object this
 * check consumes.
 */
export function inQuietHours(quietHours: unknown, now: Date): boolean {
  if (!quietHours || typeof quietHours !== 'object') return false
  const value = quietHours as {enabled?: unknown; start?: unknown; end?: unknown; timezone?: unknown; manualActive?: unknown; manualUntil?: unknown}
  // Manual activation (Focus DND, S2a) holds digests identically to the
  // scheduled window: flag on and end (if any) not yet passed.
  if (value.manualActive === true) {
    if (value.manualUntil === null || value.manualUntil === undefined) return true
    const until = new Date(value.manualUntil as string)
    // An unparseable end cannot prove expiry, so it still holds; a parsed
    // future end holds; a parsed past end is expired and falls through to
    // the scheduled-window check below.
    if (Number.isNaN(until.getTime()) || until.getTime() > now.getTime()) return true
  }
  if (value.enabled !== true || typeof value.start !== 'string' || typeof value.end !== 'string') return false
  const toMinutes = (clock: string) => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(clock)
    if (!match) return null
    const hours = Number(match[1]), minutes = Number(match[2])
    return hours < 24 && minutes < 60 ? hours * 60 + minutes : null
  }
  const start = toMinutes(value.start), end = toMinutes(value.end)
  if (start === null || end === null || start === end) return false
  let zone = typeof value.timezone === 'string' ? value.timezone : 'UTC'
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-GB', {timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(now)
  } catch {
    zone = 'UTC'
    parts = new Intl.DateTimeFormat('en-GB', {timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(now)
  }
  const minute = Number(parts.find(p => p.type === 'hour')?.value ?? 0) * 60 + Number(parts.find(p => p.type === 'minute')?.value ?? 0)
  return start < end ? minute >= start && minute < end : minute >= start || minute < end
}

/**
 * One digest pass: for every member who turned a digest on, compose at most one
 * mail per period. The delivery row is claimed first (ON CONFLICT DO NOTHING) so
 * concurrent workers never send twice. Quiet periods are recorded, not mailed.
 */
/**
 * The latest platform news for the paper's "From Modula" section: the
 * latest SENT announcement edition only — drafts, scheduled, sending and
 * cancelled editions never count, and neither do other kinds (a sent
 * release note is module news, not platform news). Deterministic: newest
 * sent_at wins, edition_id breaks a tie; NULL sent_at sorts last so a
 * malformed sent row can never shadow a dated one.
 */
export async function latestSentAnnouncementHeadline(db: Kysely<Database>): Promise<string | null> {
  const row = await sql<{headline: string}>`
    SELECT headline FROM greenfield_newsroom_editions
    WHERE kind = 'announcement' AND status = 'sent'
    ORDER BY sent_at DESC NULLS LAST, edition_id DESC
    LIMIT 1`.execute(db)
  const headline = row.rows[0]?.headline?.trim() ?? ''
  return headline ? headline : null
}

export async function runDigestPass(db: Kysely<Database>, options: {now?: Date; webUrl?: string; limit?: number} = {}) {
  const now = options.now ?? new Date()
  const webUrl = options.webUrl ?? process.env.MODULA_PUBLIC_WEB_URL ?? 'https://modula.digital'
  // One lookup per pass, shared by every paper it queues.
  const fromModulaHeadline = await latestSentAnnouncementHeadline(db)
  const fromModula = fromModulaHeadline ? {headline: fromModulaHeadline} : null
  const candidates = await sql<Candidate>`
    SELECT p.account_id, p.preferences, a.primary_handle AS handle,
      (SELECT i.identifier FROM greenfield_auth_identities i WHERE i.account_id = p.account_id AND i.kind = 'email' AND i.verified_at IS NOT NULL ORDER BY i.created_at LIMIT 1) AS email,
      (SELECT pr.display_name FROM profiles pr JOIN actors ac ON ac.id = pr.actor_id WHERE ac.account_id = p.account_id AND pr.deleted_at IS NULL LIMIT 1) AS display_name,
      (SELECT jsonb_build_object('enabled', pp.quiet_hours_enabled, 'start', pp.quiet_hours_start, 'end', pp.quiet_hours_end, 'timezone', pp.timezone, 'manualActive', pp.quiet_hours_manual_active, 'manualUntil', pp.quiet_hours_manual_until) FROM push_notification_preferences pp JOIN actors ac ON ac.id = pp.actor_id WHERE ac.account_id = p.account_id LIMIT 1) AS quiet_hours
    FROM greenfield_account_app_preferences p
    JOIN greenfield_accounts a ON a.account_id = p.account_id AND a.status = 'active'
    WHERE (p.preferences->>'digests.weekly') = 'true' OR (p.preferences->>'digests.morning') = 'true'
    LIMIT ${options.limit ?? 500}`.execute(db)
  const result = {considered: candidates.rows.length, queued: 0, quiet: 0, noEmail: 0, held: 0}
  for (const candidate of candidates.rows) {
    // Held, not skipped: the period is claimed on a later pass once quiet hours end.
    if (inQuietHours(candidate.quiet_hours, now)) {
      result.held += 1
      continue
    }
    const zone = typeof candidate.preferences['digests.timeZone'] === 'string' ? candidate.preferences['digests.timeZone'] as string : 'UTC'
    const clock = localClock(now, zone)
    for (const kind of ['morning', 'weekly'] as const) {
      if (candidate.preferences[`digests.${kind}`] !== true) continue
      const period = duePeriod(kind, clock)
      if (!period) continue
      const outcome = await deliver(db, candidate, kind, period, now, webUrl, fromModula)
      if (outcome === 'queued') result.queued += 1
      else if (outcome === 'quiet') result.quiet += 1
      else if (outcome === 'no-email') result.noEmail += 1
    }
  }
  return result
}

async function deliver(db: Kysely<Database>, candidate: Candidate, kind: DigestKind, period: string, now: Date, webUrl: string, fromModula: {headline: string} | null) {
  return db.transaction().execute(async trx => {
    const claim = async (outcome: 'queued' | 'quiet' | 'no-email', summary: DigestSummary | Record<string, never>, mailJobId: string | null) => sql<{account_id: string}>`
      INSERT INTO greenfield_digest_deliveries (account_id, digest_kind, period_key, outcome, mail_job_id, summary, created_at)
      VALUES (${candidate.account_id}, ${kind}, ${period}, ${outcome}, ${mailJobId}, ${JSON.stringify(summary)}::jsonb, ${now})
      ON CONFLICT DO NOTHING RETURNING account_id`.execute(trx)
    if (!candidate.email) {
      const claimed = await claim('no-email', {}, null)
      return claimed.rows.length ? 'no-email' : 'already'
    }
    const since = new Date(now.getTime() - (kind === 'weekly' ? 7 : 1) * 86_400_000)
    const summary = await collectSummary(trx, candidate.account_id, since)
    if (isQuiet(summary)) {
      const claimed = await claim('quiet', summary, null)
      return claimed.rows.length ? 'quiet' : 'already'
    }
    // D3: the paper REPLACES the digest — the pass renders the paper, never
    // the old count-list digest, and never both. Same template id, same claim.
    const rendered = renderDigestPaper(kind, {displayName: candidate.display_name || candidate.handle, summary, webUrl, periodLabel: period, fromModula})
    const email = candidate.email.trim().toLowerCase()
    const [local = '', domain = 'unknown'] = email.split('@')
    const mailJobId = `mail-${randomUUID()}`
    const providerMessageId = `<${randomUUID()}@modula.digital>`
    const templateId = kind === 'weekly' ? 'digest-weekly' : 'digest-morning'
    const correlationId = `digest-${kind}-${period}`
    const claimed = await claim('queued', summary, mailJobId)
    if (claimed.rows.length === 0) return 'already'
    await sql`
      INSERT INTO greenfield_mail_jobs (mail_job_id, template_id, recipient_account_id, recipient_address, recipient_hash, recipient_domain, recipient_safe, locale, variables, subject, text_body, html_body, status, attempt_count, maximum_attempts, provider_message_id, correlation_id, available_at, queued_at, created_at, updated_at)
      VALUES (${mailJobId}, ${templateId}, ${candidate.account_id}, ${email}, ${createHash('sha256').update(email).digest('hex')}, ${domain}, ${`${local.slice(0, 2)}${local.length > 2 ? '***' : '*'}@${domain}`}, 'en', ${JSON.stringify({kind, period, ...summary})}::jsonb, ${rendered.subject}, ${rendered.textBody}, ${rendered.htmlBody}, 'queued', 0, 4, ${providerMessageId}, ${correlationId}, ${now}, ${now}, ${now}, ${now})`.execute(trx)
    await sql`
      INSERT INTO background_jobs (id, job_type, payload, status, action, trace_id, priority, available_at, attempt_count, maximum_attempts, created_at, updated_at)
      VALUES (${`job-${mailJobId}`}, 'mail.deliver', ${JSON.stringify({mailJobId, templateId, correlationId})}::jsonb, 'QUEUED', 'mail.deliver', ${correlationId}, 20, ${now}, 0, 4, ${now}, ${now})`.execute(trx)
    return 'queued'
  })
}

async function collectSummary(db: Kysely<Database>, accountId: string, since: Date): Promise<DigestSummary> {
  const row = await sql<{likes: string; reactions: string; comments: string; followers: string; mentions: string; unread: string}>`
    WITH me AS (SELECT id FROM actors WHERE account_id = ${accountId}),
    mine AS (SELECT id FROM posts WHERE author_actor_id IN (SELECT id FROM me) AND deleted_at IS NULL)
    SELECT
      (SELECT count(*) FROM post_likes WHERE post_id IN (SELECT id FROM mine) AND deleted_at IS NULL AND actor_id NOT IN (SELECT id FROM me) AND created_at >= ${since}) AS likes,
      (SELECT count(*) FROM greenfield_reactions WHERE post_id IN (SELECT id FROM mine) AND actor_id NOT IN (SELECT id FROM me) AND created_at >= ${since}) AS reactions,
      (SELECT count(*) FROM greenfield_comments WHERE post_id IN (SELECT id FROM mine) AND deleted_at IS NULL AND author_actor_id NOT IN (SELECT id FROM me) AND created_at >= ${since}) AS comments,
      (SELECT count(*) FROM follows WHERE followed_actor_id IN (SELECT id FROM me) AND deleted_at IS NULL AND created_at >= ${since}) AS followers,
      (SELECT count(*) FROM notifications WHERE recipient_actor_id IN (SELECT id FROM me) AND type = 'mention' AND deleted_at IS NULL AND created_at >= ${since}) AS mentions,
      (SELECT count(*) FROM notifications WHERE recipient_actor_id IN (SELECT id FROM me) AND read_at IS NULL AND deleted_at IS NULL AND created_at >= ${since}) AS unread`.execute(db)
  const value = row.rows[0]
  return {
    likes: Number(value?.likes ?? 0),
    reactions: Number(value?.reactions ?? 0),
    comments: Number(value?.comments ?? 0),
    newFollowers: Number(value?.followers ?? 0),
    mentions: Number(value?.mentions ?? 0),
    unreadNotifications: Number(value?.unread ?? 0),
  }
}
