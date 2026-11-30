import {createHash, randomUUID} from 'node:crypto'
import {sql, type Kysely} from 'kysely'
import type {Database} from '../database.js'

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

export function renderDigest(kind: DigestKind, input: {displayName: string; summary: DigestSummary; webUrl: string; periodLabel: string}) {
  const s = input.summary
  const lines = [
    [s.newFollowers, 'new follower', 'new followers'],
    [s.likes + s.reactions, 'like or reaction on your posts', 'likes and reactions on your posts'],
    [s.comments, 'comment on your posts', 'comments on your posts'],
    [s.mentions, 'mention', 'mentions'],
    [s.unreadNotifications, 'unread notification', 'unread notifications'],
  ].filter(([count]) => Number(count) > 0).map(([count, one, many]) => `${count} ${Number(count) === 1 ? one : many}`)
  const title = kind === 'weekly' ? 'Your week on Modula' : 'Your morning on Modula'
  const subject = kind === 'weekly' ? `Your week on Modula · ${input.periodLabel}` : 'Your morning summary from Modula'
  const greeting = `Hi ${input.displayName},`
  const intro = kind === 'weekly' ? 'Here is what happened around you last week.' : 'Here is what happened since yesterday morning.'
  const settingsUrl = `${input.webUrl.replace(/\/$/, '')}/settings`
  const accountUrl = `${input.webUrl.replace(/\/$/, '')}/settings/account`
  const privacyUrl = `${input.webUrl.replace(/\/$/, '')}/privacy`
  const textBody = [greeting, '', intro, '', ...lines.map(line => `• ${line}`), '', `Open Modula: ${input.webUrl}`, '', `You get this because you turned on ${kind === 'weekly' ? 'the weekly digest' : 'the morning summary'}. Turn it off in Settings → Notifications → Digests (${settingsUrl}).`].join('\n')
  const escape = (value: string) => value.replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]!)
  // Black-and-white shell, mirroring services/greenfield-api/src/mail/components.ts
  // (Variant D — the same shell the 24 transactional templates use). The digest
  // pass renders its own HTML because the worker sends the stored html_body
  // (mail.deliver never re-renders), and the worker does not depend on the API
  // package — so this is a deliberate mirror, not a second design: same canvas,
  // same grey wordmark image (never inverted by Gmail), same headline/body/
  // button/footer styling, same dark media-query block. If the shared shell
  // changes, change this with it. The wordmark URL is derived from webUrl so a
  // non-production deployment serves its own asset; on modula.digital it is
  // exactly DEFAULT_MAIL_WORDMARK_URL.
  const wordmarkUrl = `${input.webUrl.replace(/\/$/, '')}/pwa/modula-wordmark-bw.png`
  const htmlBody = `<!doctype html>
<html lang="en-GB">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="supported-color-schemes" content="light dark">
    <meta name="x-apple-disable-message-reformatting">
    <title>${escape(subject)}</title>
    <style>
      :root { color-scheme: light dark; supported-color-schemes: light dark; }
      @media (prefers-color-scheme: dark) {
        body { background:#0B1416 !important; color:#F5F5F7 !important; }
        .modula-shell { background:#0B1416 !important; }
        .modula-panel { background:#0B1416 !important; }
        .modula-ink { color:#F5F5F7 !important; }
        .modula-body { color:#D2D2D7 !important; }
        .modula-muted { color:#86868B !important; }
        .modula-code { color:#F5F5F7 !important; }
        .modula-code-label { color:#86868B !important; }
        .modula-button { background:#F5F5F7 !important; color:#1D1D1F !important; }
        .modula-button-td { background:#F5F5F7 !important; }
        .modula-link { color:#F5F5F7 !important; }
        .modula-rule { border-color:#2C2C2E !important; }
        .modula-step-num { color:#F5F5F7 !important; }
      }
      @media only screen and (max-width: 620px) {
        .modula-content { padding:32px 24px 32px !important; }
        .modula-headline { font-size:26px !important; }
        .modula-code-text { font-size:52px !important; letter-spacing:8px !important; }
      }
    </style>
  </head>
  <body style="margin:0;padding:0;background:#ffffff;color:#1D1D1F;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;line-height:1.5;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${escape(intro)}&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-shell" style="width:100%;background:#ffffff;">
      <tr>
        <td align="center" style="padding:48px 16px 40px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-panel" style="max-width:600px;width:100%;background:#ffffff;">
            <tr>
              <td class="modula-content" style="padding:40px 40px 40px;">
                <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 auto 64px;">
                  <tr><td align="center"><img src="${escape(wordmarkUrl)}" width="201" height="56" alt="modula" style="display:block;width:201px;height:56px;border:0;"></td></tr>
                </table>
                <h1 class="modula-headline modula-ink" style="margin:0 0 16px;font-size:26px;line-height:1.25;font-weight:700;letter-spacing:-0.02em;color:#1D1D1F;text-align:center;">${escape(title)}</h1>
                <p class="modula-body" style="margin:0 0 48px;font-size:17px;line-height:1.55;color:#333333;text-align:center;">${escape(greeting)} ${escape(intro)}</p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:0 0 28px;border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA;">
                  ${lines.map(line => `<tr><td class="modula-ink" style="padding:14px 0;font-size:15px;line-height:1.4;color:#1D1D1F;">${escape(line)}</td></tr>`).join('')}
                </table>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 20px;">
                  <tr>
                    <td class="modula-button-td" bgcolor="#1D1D1F" style="background-color:#1D1D1F;border-radius:999px;">
                      <a class="modula-button" href="${escape(input.webUrl)}" style="display:block;background:#1D1D1F;color:#ffffff;text-decoration:none;font-size:17px;font-weight:600;line-height:1.2;border-radius:999px;padding:16px 28px;text-align:center;">Open Modula</a>
                    </td>
                  </tr>
                </table>
                <p class="modula-muted" style="margin:0 0 28px;font-size:13px;line-height:1.5;color:#6E6E73;text-align:center;">If the button does not work, <a class="modula-link" href="${escape(input.webUrl)}" style="color:#1D1D1F;text-decoration:underline;">open Modula in your browser</a>.</p>
                <p class="modula-muted" style="margin:0 0 40px;font-size:13px;line-height:1.55;color:#6E6E73;text-align:center;">You get this because you turned on ${kind === 'weekly' ? 'the weekly digest' : 'the morning summary'}. Turn it off in <a class="modula-link" href="${escape(settingsUrl)}" style="color:#1D1D1F;text-decoration:underline;">Settings &rarr; Notifications &rarr; Digests</a>.</p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;border-top:1px solid #E5E5EA;padding-top:24px;">
                  <tr>
                    <td align="center">
                      <p class="modula-muted" style="margin:0 0 10px;font-size:12px;line-height:1.5;color:#6E6E73;">Your profile-first modular digital ecosystem.</p>
                      <p class="modula-muted" style="margin:0;font-size:12px;line-height:1.6;color:#6E6E73;"><a class="modula-link" href="mailto:support@modula.digital" style="color:#1D1D1F;text-decoration:underline;">support@modula.digital</a> &nbsp;·&nbsp; <a class="modula-link" href="mailto:security@modula.digital" style="color:#1D1D1F;text-decoration:underline;">security@modula.digital</a> &nbsp;·&nbsp; <a class="modula-link" href="${escape(privacyUrl)}" style="color:#1D1D1F;text-decoration:underline;">Privacy</a> &nbsp;·&nbsp; <a class="modula-link" href="${escape(accountUrl)}" style="color:#1D1D1F;text-decoration:underline;">Account</a></p>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`
  return {subject, textBody, htmlBody}
}

type Candidate = {account_id: string; preferences: Record<string, unknown>; email: string | null; display_name: string | null; handle: string; quiet_hours: unknown}

/** True while the member's quiet hours (Settings → Notifications → Quiet Hours) are on. */
export function inQuietHours(quietHours: unknown, now: Date): boolean {
  if (!quietHours || typeof quietHours !== 'object') return false
  const value = quietHours as {enabled?: unknown; start?: unknown; end?: unknown; timezone?: unknown}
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
export async function runDigestPass(db: Kysely<Database>, options: {now?: Date; webUrl?: string; limit?: number} = {}) {
  const now = options.now ?? new Date()
  const webUrl = options.webUrl ?? process.env.MODULA_PUBLIC_WEB_URL ?? 'https://modula.digital'
  const candidates = await sql<Candidate>`
    SELECT p.account_id, p.preferences, a.primary_handle AS handle,
      (SELECT i.identifier FROM greenfield_auth_identities i WHERE i.account_id = p.account_id AND i.kind = 'email' AND i.verified_at IS NOT NULL ORDER BY i.created_at LIMIT 1) AS email,
      (SELECT pr.display_name FROM profiles pr JOIN actors ac ON ac.id = pr.actor_id WHERE ac.account_id = p.account_id AND pr.deleted_at IS NULL LIMIT 1) AS display_name,
      (SELECT np.quiet_hours FROM notification_preferences np JOIN actors ac ON ac.id = np.actor_id WHERE ac.account_id = p.account_id LIMIT 1) AS quiet_hours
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
      const outcome = await deliver(db, candidate, kind, period, now, webUrl)
      if (outcome === 'queued') result.queued += 1
      else if (outcome === 'quiet') result.quiet += 1
      else if (outcome === 'no-email') result.noEmail += 1
    }
  }
  return result
}

async function deliver(db: Kysely<Database>, candidate: Candidate, kind: DigestKind, period: string, now: Date, webUrl: string) {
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
    const rendered = renderDigest(kind, {displayName: candidate.display_name || candidate.handle, summary, webUrl, periodLabel: period})
    const email = candidate.email.trim().toLowerCase()
    const [local = '', domain = 'unknown'] = email.split('@')
    const mailJobId = `mail-${randomUUID()}`
    const templateId = kind === 'weekly' ? 'digest-weekly' : 'digest-morning'
    const correlationId = `digest-${kind}-${period}`
    const claimed = await claim('queued', summary, mailJobId)
    if (claimed.rows.length === 0) return 'already'
    await sql`
      INSERT INTO greenfield_mail_jobs (mail_job_id, template_id, recipient_account_id, recipient_address, recipient_hash, recipient_domain, recipient_safe, locale, variables, subject, text_body, html_body, status, attempt_count, maximum_attempts, correlation_id, available_at, queued_at, created_at, updated_at)
      VALUES (${mailJobId}, ${templateId}, ${candidate.account_id}, ${email}, ${createHash('sha256').update(email).digest('hex')}, ${domain}, ${`${local.slice(0, 2)}${local.length > 2 ? '***' : '*'}@${domain}`}, 'en', ${JSON.stringify({kind, period, ...summary})}::jsonb, ${rendered.subject}, ${rendered.textBody}, ${rendered.htmlBody}, 'queued', 0, 4, ${correlationId}, ${now}, ${now}, ${now}, ${now})`.execute(trx)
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
