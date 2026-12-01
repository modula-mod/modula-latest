// The morning paper — the digest reimagined as news (NEWSROOM-DESIGN.md
// §1/§2, decision D3).
//
// The paper REPLACES the digest: the digest pass renders the paper, never a
// plain count-list digest, and never both. Same DigestSummary data, same
// schedule (07:00–11:00 member TZ; weekly Mondays 08:00–14:00), same prefs
// (digests.morning / digests.weekly), same quiet-hours behaviour (held, not
// skipped), same claim (greenfield_digest_deliveries ON CONFLICT DO NOTHING),
// same template ids (digest-morning / digest-weekly) — only the render
// changes. The paper is built on renderNewsroom (PR 2), not a third
// renderer: the digest's counts become sections with headlines, one section
// per non-zero group, zero-count groups omitted exactly as the old digest
// did. The section rows reuse the digest's exact count lines, so every
// digest content line survives byte-for-byte in the paper's plain-text twin
// (the digest's text shape is the contract for In-Mail plain-text bodies).
// Phase 2: the paper carries one platform-news section — "From Modula",
// the latest sent announcement's headline — after the digest sections and
// before the button. It rides the existing digest pass; no separate send.
// It is text-only (the paper already has its one button) and is appended
// only while the shared 8-row budget still fits it (digest sections are
// at most 5 rows, so it always fits in practice; the render's conformance
// guard is the backstop).
import {NEWSROOM_SUMMARY_ROWS_MAX, renderNewsroom, type NewsroomBlock, type NewsroomRender, type NewsroomRenderContext} from './render.js'
import type {DigestKind, DigestSummary} from '../digests/digests.js'

export type DigestPaperInput = {displayName: string; summary: DigestSummary; webUrl: string; periodLabel: string; fromModula?: {headline: string} | null}

/**
 * One paper section per non-zero digest group, in the digest's own order.
 * The row is the digest's exact count line (same wording, same plural
 * rule); the heading is the section's name. A group with a zero count
 * produces no section — the paper never prints an empty section.
 */
export function digestPaperSections(summary: DigestSummary): Array<{type: 'section'; heading: string; rows: string[]}> {
  const groups: Array<{heading: string; count: number; one: string; many: string}> = [
    {heading: 'New followers', count: summary.newFollowers, one: 'new follower', many: 'new followers'},
    {heading: 'Likes and reactions', count: summary.likes + summary.reactions, one: 'like or reaction on your posts', many: 'likes and reactions on your posts'},
    {heading: 'Comments', count: summary.comments, one: 'comment on your posts', many: 'comments on your posts'},
    {heading: 'Mentions', count: summary.mentions, one: 'mention', many: 'mentions'},
    {heading: 'Unread notifications', count: summary.unreadNotifications, one: 'unread notification', many: 'unread notifications'},
  ]
  return groups
    .filter(group => group.count > 0)
    .map(group => ({type: 'section', heading: group.heading, rows: [`${group.count} ${group.count === 1 ? group.one : group.many}`]}))
}

/**
 * Render a digest as the morning paper (or the week in review). The title,
 * subject, greeting, intro, button and opt-out line are the digest's own
 * strings, unchanged: the paper is the same send with a new shape, so the
 * subject a reader already recognises stays the subject.
 */
export function renderDigestPaper(kind: DigestKind, input: DigestPaperInput): NewsroomRender {
  const title = kind === 'weekly' ? 'Your week on Modula' : 'Your morning on Modula'
  const subject = kind === 'weekly' ? `Your week on Modula · ${input.periodLabel}` : 'Your morning summary from Modula'
  const greeting = `Hi ${input.displayName},`
  const intro = kind === 'weekly' ? 'Here is what happened around you last week.' : 'Here is what happened since yesterday morning.'
  const sections = digestPaperSections(input.summary)
  const fromModulaHeadline = input.fromModula?.headline.trim() ?? ''
  if (fromModulaHeadline) {
    const totalRows = sections.reduce((count, section) => count + section.rows.length, 0)
    if (totalRows + 1 <= NEWSROOM_SUMMARY_ROWS_MAX) {
      sections.push({type: 'section', heading: 'From Modula', rows: [fromModulaHeadline]})
    }
  }
  const blocks: NewsroomBlock[] = [
    {type: 'headline', text: title},
    {type: 'story', text: greeting},
    {type: 'story', text: intro},
    ...sections,
    {type: 'button', label: 'Open Modula', url: input.webUrl},
  ]
  const context: NewsroomRenderContext = {
    subject,
    webUrl: input.webUrl,
    optOut: {
      reason: `You get this because you turned on ${kind === 'weekly' ? 'the weekly digest' : 'the morning summary'}.`,
      where: 'Settings → Notifications → Digests',
      settingsUrl: `${input.webUrl.replace(/\/$/, '')}/settings`,
    },
  }
  return renderNewsroom(blocks, context)
}
