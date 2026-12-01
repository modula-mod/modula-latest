// Newsroom render — API side.
//
// The canonical render: it composes the shared mail shell in
// ./components.ts (Variant D — the same shell the transactional templates
// use), exactly as the design requires (NEWSROOM-DESIGN.md §3: "Newsroom
// mail renders through the same shell code as the transactional
// templates"). The worker's renderNewsroom
// (services/greenfield-worker/src/newsroom/render.ts) is the deliberate
// mirror of this shell for the stored-body send path — the worker does not
// depend on the API package, so the mirror is a copy, not a second design.
// tests/newsroom-render-api.test.ts pins the two renders together: same
// subject, same plain-text twin byte-for-byte, same <style> block, and
// both pass both conformance guards. If the shell changes, change the
// components here and the worker mirror with it.
//
// Blocks are the design's components (§3): the wordmark and the footer are
// not blocks — they are always present, not editable, and rendered by this
// module. Everything a caller composes is plain text; it is escaped on
// render, never trusted as HTML.
import {
  MailBodyParagraph,
  MailButton,
  MailFallbackLink,
  MailFooter,
  MailHeader,
  MailHeadline,
  MailLayout,
  MailOptOutLine,
  MailSection,
  MailSummaryList,
} from './components.js'

export type NewsroomBlock =
  | {type: 'headline'; text: string}
  | {type: 'standfirst'; text: string}
  | {type: 'story'; text: string}
  | {type: 'summary'; rows: string[]}
  | {type: 'section'; heading: string; rows: string[]}
  | {type: 'button'; label: string; url: string}

export type NewsroomOptOut = {
  /** Plain sentence, e.g. 'You get this because you turned on the morning summary.' */
  reason: string
  /** Where to turn it off, e.g. 'Settings → Notifications → Digests'. */
  where: string
  settingsUrl: string
}

export type NewsroomRenderContext = {
  /** Email subject (the edition's title is the headline block; the subject is set separately). */
  subject: string
  /** Public web origin, e.g. 'https://modula.digital'. The wordmark URL is derived from it. */
  webUrl: string
  supportEmail?: string
  securityEmail?: string
  /** Digest opt-out line, appended for digests (the paper). Absent for announcements. */
  optOut?: NewsroomOptOut
}

export type NewsroomRender = {subject: string; textBody: string; htmlBody: string}

export const NEWSROOM_HEADLINE_MAX = 90
export const NEWSROOM_STANDFIRST_MAX = 280
export const NEWSROOM_SUBJECT_MAX = 180
export const NEWSROOM_SUMMARY_ROWS_MAX = 8
export const NEWSROOM_SECTION_HEADING_MAX = 90
export const NEWSROOM_SECTION_ROWS_MAX = 8
export const NEWSROOM_BUTTON_LABEL_MAX = 40

export const NEWSROOM_TAGLINE = 'Your profile-first modular digital ecosystem.'
export const NEWSROOM_DEFAULT_SUPPORT_EMAIL = 'support@modula.digital'
export const NEWSROOM_DEFAULT_SECURITY_EMAIL = 'security@modula.digital'

/** Teal hexes that must never appear in mail (the post-glow teal lives in other domains). */
export const NEWSROOM_TEAL_HEXES = ['#369CAA', '#1F7D90', '#268396', '#2FB7C5', '#1E4F67']

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function normaliseWebUrl(webUrl: string): string {
  return webUrl.replace(/\/$/, '')
}

function wordmarkUrlFor(webUrl: string): string {
  return `${normaliseWebUrl(webUrl)}/pwa/modula-wordmark-bw.png`
}

type ParsedBlocks = {
  headline: string
  standfirst: string | null
  story: string[]
  summaryRows: string[]
  sections: Array<{heading: string; rows: string[]}>
  button: {label: string; url: string} | null
}

/**
 * Validate the edition's blocks against the §3 rules. Throws on the first
 * violation — a render that breaks the design is refused, never rendered.
 * Mirrors parseNewsroomBlocks in the worker; the parity test pins the two.
 */
export function parseNewsroomBlocks(blocks: NewsroomBlock[]): ParsedBlocks {
  if (!Array.isArray(blocks)) throw new Error('Newsroom blocks must be an array')
  const headlines = blocks.filter(block => block.type === 'headline')
  if (headlines.length === 0) throw new Error('Newsroom headline is required (exactly one)')
  if (headlines.length > 1) throw new Error('Newsroom headline must appear exactly once')
  const headline = headlines[0]!.text.trim()
  if (!headline) throw new Error('Newsroom headline must not be empty')
  if (headline.length > NEWSROOM_HEADLINE_MAX) {
    throw new Error(`Newsroom headline must be at most ${NEWSROOM_HEADLINE_MAX} characters (got ${headline.length})`)
  }
  const standfirsts = blocks.filter(block => block.type === 'standfirst')
  if (standfirsts.length > 1) throw new Error('Newsroom standfirst must appear at most once')
  let standfirst: string | null = null
  if (standfirsts.length === 1) {
    standfirst = standfirsts[0]!.text.trim()
    if (!standfirst) throw new Error('Newsroom standfirst must not be empty')
    if (standfirst.length > NEWSROOM_STANDFIRST_MAX) {
      throw new Error(`Newsroom standfirst must be at most ${NEWSROOM_STANDFIRST_MAX} characters (got ${standfirst.length})`)
    }
  }
  const story = blocks
    .filter(block => block.type === 'story')
    .map(block => block.text.trim())
  if (story.length === 0) throw new Error('Newsroom story needs at least one paragraph')
  for (const paragraph of story) {
    if (!paragraph) throw new Error('Newsroom story paragraphs must not be empty')
  }
  const summaries = blocks.filter(block => block.type === 'summary')
  if (summaries.length > 1) throw new Error('Newsroom summary list must appear at most once')
  let summaryRows: string[] = []
  if (summaries.length === 1) {
    // Zero-count lines are omitted, as the digest paper does: blank rows
    // never reach the render.
    summaryRows = summaries[0]!.rows.map(row => row.trim()).filter(row => row.length > 0)
    if (summaryRows.length === 0) throw new Error('Newsroom summary list must have at least one row')
    if (summaryRows.length > NEWSROOM_SUMMARY_ROWS_MAX) {
      throw new Error(`Newsroom summary list must have at most ${NEWSROOM_SUMMARY_ROWS_MAX} rows (got ${summaryRows.length})`)
    }
  }
  // Sections (the morning paper, NEWSROOM-DESIGN.md §2): a sub-headline
  // with its ruled rows beneath. Any number of sections, but the total row
  // budget is shared with the summary list — a mail stays short.
  const sections = blocks
    .filter(block => block.type === 'section')
    .map(block => {
      const heading = block.heading.trim()
      if (!heading) throw new Error('Newsroom section heading must not be empty')
      if (heading.length > NEWSROOM_SECTION_HEADING_MAX) {
        throw new Error(`Newsroom section heading must be at most ${NEWSROOM_SECTION_HEADING_MAX} characters (got ${heading.length})`)
      }
      const rows = block.rows.map(row => row.trim()).filter(row => row.length > 0)
      if (rows.length === 0) throw new Error('Newsroom section must have at least one row')
      if (rows.length > NEWSROOM_SECTION_ROWS_MAX) {
        throw new Error(`Newsroom section must have at most ${NEWSROOM_SECTION_ROWS_MAX} rows (got ${rows.length})`)
      }
      return {heading, rows}
    })
  const totalRows = summaryRows.length + sections.reduce((count, section) => count + section.rows.length, 0)
  if (totalRows > NEWSROOM_SUMMARY_ROWS_MAX) {
    throw new Error(`Newsroom summary rows must be at most ${NEWSROOM_SUMMARY_ROWS_MAX} in total (got ${totalRows})`)
  }
  const buttons = blocks.filter(block => block.type === 'button')
  if (buttons.length > 1) throw new Error('Newsroom button must appear at most once')
  let button: {label: string; url: string} | null = null
  if (buttons.length === 1) {
    const label = buttons[0]!.label.trim()
    const url = buttons[0]!.url.trim()
    if (!label) throw new Error('Newsroom button label must not be empty')
    if (label.length > NEWSROOM_BUTTON_LABEL_MAX) {
      throw new Error(`Newsroom button label must be at most ${NEWSROOM_BUTTON_LABEL_MAX} characters (got ${label.length})`)
    }
    if (!isHttpUrl(url)) throw new Error('Newsroom button URL must be an http(s) URL')
    button = {label, url}
  }
  return {headline, standfirst, story, summaryRows, sections, button}
}

function optOutText(optOut: NewsroomOptOut): string {
  return `${optOut.reason} Turn it off in ${optOut.where} (${optOut.settingsUrl}).`
}

/**
 * Design conformance, as a value: every structural assertion the
 * transactional templates carry (mail.templates.test.ts), plus the digest's
 * old-navy exclusion. Returns the list of violations; empty means conformant.
 * The queue step calls this on a stored render and refuses to queue one that
 * fails it. Mirrors checkNewsroomDesignConformance in the worker; the parity
 * test pins the two guards to the same verdicts.
 */
export function checkNewsroomDesignConformance(htmlBody: string, wordmarkUrl?: string): string[] {
  const violations: string[] = []
  const lower = htmlBody.toLowerCase()
  const imgCount = htmlBody.match(/<img /g)?.length ?? 0
  if (imgCount !== 1) violations.push(`expected exactly one <img>, found ${imgCount}`)
  if (!htmlBody.includes('pwa/modula-wordmark-bw.png')) violations.push('wordmark URL not present')
  if (wordmarkUrl && !htmlBody.includes(wordmarkUrl)) violations.push(`wordmark URL ${wordmarkUrl} not present`)
  if (lower.includes('data:image/')) violations.push('data-URI image in stored body (never a data URI in a real send)')
  if (htmlBody.includes('modula-icon-512.png')) violations.push('icon present')
  if (htmlBody.includes('modula-wordmark-teal')) violations.push('teal wordmark present')
  if (htmlBody.includes('modula-wordmark-dark')) violations.push('dark wordmark variant present')
  for (const hex of NEWSROOM_TEAL_HEXES) {
    if (lower.includes(hex.toLowerCase())) violations.push(`teal hex ${hex} present`)
  }
  if (lower.includes('#0b0b10')) violations.push('old dark-navy #0b0b10 present')
  if (lower.includes('#15151d')) violations.push('old dark-navy #15151d present')
  // The pill assertions only apply when a button was rendered — the button
  // is optional, so a button-less edition legitimately has no pill.
  if (htmlBody.includes('<a class="modula-button"') && !htmlBody.includes('border-radius:999px')) {
    violations.push('pill border-radius:999px missing')
  }
  if (!htmlBody.includes('text-align:center')) violations.push('centred heading/body missing')
  if (!htmlBody.includes('max-width:600px')) violations.push('600px panel missing')
  if (!htmlBody.includes('@media (prefers-color-scheme: dark)')) violations.push('dark media query missing')
  if (!htmlBody.includes('background:#0B1416')) violations.push('OLED dark background #0B1416 missing')
  return violations
}

/** Throwing guard over {@link checkNewsroomDesignConformance}. */
export function assertNewsroomDesignConformance(htmlBody: string, wordmarkUrl?: string): void {
  const violations = checkNewsroomDesignConformance(htmlBody, wordmarkUrl)
  if (violations.length > 0) {
    throw new Error(`Newsroom render failed design conformance: ${violations.join('; ')}`)
  }
}

/**
 * Render an edition's blocks to the mail the fan-out stores and queues:
 * `{subject, textBody, htmlBody}`. The plain-text twin is generated from the
 * same blocks (headline, standfirst, story, section headings + `•` list
 * rows, button URL, opt-out line), byte-for-byte the digest's current
 * plain-text shape: sections separated by one blank line — and byte-for-byte
 * the worker mirror's twin, pinned by the parity test.
 */
export function renderNewsroomEdition(blocks: NewsroomBlock[], context: NewsroomRenderContext): NewsroomRender {
  const subject = context.subject.trim()
  if (!subject) throw new Error('Newsroom subject must not be empty')
  if (subject.length > NEWSROOM_SUBJECT_MAX) {
    throw new Error(`Newsroom subject must be at most ${NEWSROOM_SUBJECT_MAX} characters (got ${subject.length})`)
  }
  if (!isHttpUrl(context.webUrl)) throw new Error('Newsroom webUrl must be an http(s) URL')
  const parsed = parseNewsroomBlocks(blocks)
  const webUrl = normaliseWebUrl(context.webUrl)
  const wordmarkUrl = wordmarkUrlFor(context.webUrl)
  const supportEmail = context.supportEmail ?? NEWSROOM_DEFAULT_SUPPORT_EMAIL
  const securityEmail = context.securityEmail ?? NEWSROOM_DEFAULT_SECURITY_EMAIL
  const privacyUrl = `${webUrl}/privacy`
  const accountUrl = `${webUrl}/settings/account`
  const settingsUrl = `${webUrl}/settings`

  // Plain-text twin: the digest's shape — headline, standfirst, story, `•`
  // list rows, button URL, opt-out line, one blank line between sections.
  // Section headings sit on their own line above their rows, in the same
  // order as the HTML.
  const textLines: string[] = [parsed.headline]
  if (parsed.standfirst) textLines.push('', parsed.standfirst)
  for (const paragraph of parsed.story) textLines.push('', paragraph)
  for (const section of parsed.sections) textLines.push('', section.heading, ...section.rows.map(row => `• ${row}`))
  if (parsed.summaryRows.length > 0) textLines.push('', ...parsed.summaryRows.map(row => `• ${row}`))
  if (parsed.button) textLines.push('', `${parsed.button.label}: ${parsed.button.url}`)
  if (context.optOut) textLines.push('', optOutText(context.optOut))
  const textBody = textLines.join('\n')

  // HTML: the shared shell — white canvas, 600px table, grey wordmark image
  // centred 56px tall, 26px centred headline, 17px body, ruled summary
  // list, full-width near-black pill, tagline + links footer, identical
  // dark media-query block (OLED #0B1416). Zero teal, no icon, exactly one
  // <img>. Body paragraphs share the shell's 17px centred body style; the
  // last one before the list/button/footer keeps the shell's 48px gap, the
  // earlier ones 24px.
  const preheader = parsed.standfirst ?? parsed.headline
  const bodyParagraphs: string[] = []
  if (parsed.standfirst) bodyParagraphs.push(parsed.standfirst)
  bodyParagraphs.push(...parsed.story)
  const bodyHtml = bodyParagraphs
    .map((paragraph, index) => MailBodyParagraph({text: paragraph, last: index === bodyParagraphs.length - 1}))
    .join('\n                ')
  const sectionsHtml = parsed.sections.map(section => MailSection(section)).join('\n                ')
  const summaryHtml = MailSummaryList({rows: parsed.summaryRows})
  const buttonHtml = parsed.button
    ? `${MailButton({label: parsed.button.label, href: parsed.button.url})}
                ${MailFallbackLink({label: parsed.button.label, href: parsed.button.url, linkLabel: 'open the link in your browser'})}`
    : ''
  const optOutHtml = context.optOut ? MailOptOutLine(context.optOut) : ''
  const children = `${MailHeader({wordmarkUrl})}
                ${MailHeadline({headline: parsed.headline})}
                ${bodyHtml}
                ${sectionsHtml}
                ${summaryHtml}
                ${buttonHtml}
                ${optOutHtml}
                ${MailFooter({supportEmail, securityEmail, privacyUrl, accountUrl, wordmarkUrl})}`
  const htmlBody = MailLayout({title: subject, preheader, children})
  const rendered = {subject, textBody, htmlBody}
  // A render that fails the design assertions never leaves this function —
  // the queue step re-checks the stored render with the same guard.
  assertNewsroomDesignConformance(htmlBody, wordmarkUrl)
  return rendered
}

/**
 * The dark preview variant (NEWSROOM-DESIGN.md §3, same convention as the
 * #265 previews: dark files carry the forced-dark style block). Takes a
 * rendered body and re-applies its own dark media-query rules
 * unconditionally, for clients that ignore `prefers-color-scheme` (Gmail
 * iOS). The rules are extracted from the render's own media query, so the
 * forced-dark variant can never drift from the render. The original
 * `<style>` block is kept, so the result still passes conformance.
 */
export function forceDarkPreview(htmlBody: string): string {
  const marker = '@media (prefers-color-scheme: dark) {'
  const start = htmlBody.indexOf(marker)
  if (start === -1) throw new Error('Newsroom dark preview needs the dark media query in the render')
  // Brace-match from the media query's opening brace to its close.
  let depth = 0
  let end = -1
  for (let i = start + marker.length - 1; i < htmlBody.length; i += 1) {
    const char = htmlBody[i]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end === -1) throw new Error('Newsroom dark preview could not close the dark media query')
  const inner = htmlBody.slice(start + marker.length, end)
  const forced = `<style>
      /* Forced-dark preview: the render's own dark media-query rules, applied unconditionally. */
${inner}
    </style>`
  const styleClose = htmlBody.indexOf('</style>')
  if (styleClose === -1) throw new Error('Newsroom dark preview needs a <style> block in the render')
  return `${htmlBody.slice(0, styleClose + '</style>'.length)}\n    ${forced}${htmlBody.slice(styleClose + '</style>'.length)}`
}
