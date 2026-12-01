// Newsroom render — worker side.
//
// A deliberate mirror of the shared mail shell in
// services/greenfield-api/src/mail/components.ts (Variant D — the same shell
// the transactional templates use), exactly as the digest re-skin in
// ../digests/digests.ts is. The worker renders its own HTML because the
// worker sends the stored html_body (mail.deliver never re-renders), and the
// worker does not depend on the API package — so this is a mirror, not a
// second design: same canvas, same grey wordmark image (never inverted by
// Gmail), same headline/body/button/footer styling, same dark media-query
// block. If the shared shell changes, change this with it.
//
// Blocks are the design's components (NEWSROOM-DESIGN.md §3): the wordmark
// and the footer are not blocks — they are always present, not editable, and
// rendered by this module. Everything a caller composes is plain text; it is
// escaped on render, never trusted as HTML.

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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]!)
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/`/g, '&#96;')
}

function normaliseWebUrl(webUrl: string): string {
  return webUrl.replace(/\/$/, '')
}

function wordmarkUrlFor(webUrl: string): string {
  return `${normaliseWebUrl(webUrl)}/pwa/modula-wordmark-bw.png`
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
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
 * The queue step (PR 3) calls this on a stored render and refuses to queue
 * one that fails it.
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
  // is optional, so a button-less edition legitimately has no pill. The
  // presence of the button is read from the render itself (the
  // modula-button anchor — the class name alone also appears in the <style>
  // block), so the guard needs no extra input from the queue step.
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
 * Render an edition's blocks to the mail the worker stores and sends:
 * `{subject, textBody, htmlBody}`. The plain-text twin is generated from the
 * same blocks (headline, standfirst, story, section headings + `•` list
 * rows, button URL, opt-out line), byte-for-byte the digest's current
 * plain-text shape: sections separated by one blank line.
 */
export function renderNewsroom(blocks: NewsroomBlock[], context: NewsroomRenderContext): NewsroomRender {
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

  // HTML: the same shell as the digest re-skin — white canvas, 600px table,
  // grey wordmark image centred 56px tall, 26px centred headline, 17px body,
  // ruled summary list, full-width near-black pill, tagline + links footer,
  // identical dark media-query block (OLED #0B1416). Zero teal, no icon,
  // exactly one <img>. Body paragraphs share the shell's 17px centred body
  // style; the last one before the list/button/footer keeps the shell's 48px
  // gap, the earlier ones 24px.
  const preheader = parsed.standfirst ?? parsed.headline
  const bodyParagraphs: string[] = []
  if (parsed.standfirst) bodyParagraphs.push(parsed.standfirst)
  bodyParagraphs.push(...parsed.story)
  const bodyHtml = bodyParagraphs
    .map((paragraph, index) => {
      const last = index === bodyParagraphs.length - 1
      const margin = last ? '0 0 48px' : '0 0 24px'
      return `<p class="modula-body" style="margin:${margin};font-size:17px;line-height:1.55;color:#333333;text-align:center;">${escapeHtml(paragraph)}</p>`
    })
    .join('\n                ')
  const summaryHtml =
    parsed.summaryRows.length > 0
      ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:0 0 28px;border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA;">
                  ${parsed.summaryRows.map(row => `<tr><td class="modula-ink" style="padding:14px 0;font-size:15px;line-height:1.4;color:#1D1D1F;">${escapeHtml(row)}</td></tr>`).join('')}
                </table>`
      : ''
  // Sections: a 20px centred sub-headline with its ruled rows beneath —
  // the mirror of MailSection in the API's components.ts. The heading uses
  // the shell's .modula-ink class, so the dark media-query block recolours
  // it with no new CSS.
  const sectionsHtml = parsed.sections
    .map(
      section => `<h2 class="modula-ink" style="margin:0 0 12px;font-size:20px;line-height:1.3;font-weight:700;color:#1D1D1F;text-align:center;">${escapeHtml(section.heading)}</h2>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:0 0 28px;border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA;">
                  ${section.rows.map(row => `<tr><td class="modula-ink" style="padding:14px 0;font-size:15px;line-height:1.4;color:#1D1D1F;">${escapeHtml(row)}</td></tr>`).join('')}
                </table>`,
    )
    .join('\n                ')
  const buttonHtml = parsed.button
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 20px;">
                  <tr>
                    <td class="modula-button-td" bgcolor="#1D1D1F" style="background-color:#1D1D1F;border-radius:999px;">
                      <a class="modula-button" href="${escapeAttribute(parsed.button.url)}" style="display:block;background:#1D1D1F;color:#ffffff;text-decoration:none;font-size:17px;font-weight:600;line-height:1.2;border-radius:999px;padding:16px 28px;text-align:center;">${escapeHtml(parsed.button.label)}</a>
                    </td>
                  </tr>
                </table>
                <p class="modula-muted" style="margin:0 0 28px;font-size:13px;line-height:1.5;color:#6E6E73;text-align:center;">If the button does not work, <a class="modula-link" href="${escapeAttribute(parsed.button.url)}" style="color:#1D1D1F;text-decoration:underline;">open the link in your browser</a>.</p>`
    : ''
  const optOutHtml = context.optOut
    ? `<p class="modula-muted" style="margin:0 0 40px;font-size:13px;line-height:1.55;color:#6E6E73;text-align:center;">${escapeHtml(context.optOut.reason)} Turn it off in <a class="modula-link" href="${escapeAttribute(context.optOut.settingsUrl)}" style="color:#1D1D1F;text-decoration:underline;">${escapeHtml(context.optOut.where)}</a>.</p>`
    : ''
  const htmlBody = `<!doctype html>
<html lang="en-GB">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="supported-color-schemes" content="light dark">
    <meta name="x-apple-disable-message-reformatting">
    <title>${escapeHtml(subject)}</title>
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
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${escapeHtml(preheader)}&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-shell" style="width:100%;background:#ffffff;">
      <tr>
        <td align="center" style="padding:48px 16px 40px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-panel" style="max-width:600px;width:100%;background:#ffffff;">
            <tr>
              <td class="modula-content" style="padding:40px 40px 40px;">
                <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 auto 64px;">
                  <tr><td align="center"><img src="${escapeAttribute(wordmarkUrl)}" width="201" height="56" alt="modula" style="display:block;width:201px;height:56px;border:0;"></td></tr>
                </table>
                <h1 class="modula-headline modula-ink" style="margin:0 0 16px;font-size:26px;line-height:1.25;font-weight:700;letter-spacing:-0.02em;color:#1D1D1F;text-align:center;">${escapeHtml(parsed.headline)}</h1>
                ${bodyHtml}
                ${sectionsHtml}
                ${summaryHtml}
                ${buttonHtml}
                ${optOutHtml}
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;border-top:1px solid #E5E5EA;padding-top:24px;">
                  <tr>
                    <td align="center">
                      <p class="modula-muted" style="margin:0 0 10px;font-size:12px;line-height:1.5;color:#6E6E73;">${escapeHtml(NEWSROOM_TAGLINE)}</p>
                      <p class="modula-muted" style="margin:0;font-size:12px;line-height:1.6;color:#6E6E73;"><a class="modula-link" href="mailto:${escapeAttribute(supportEmail)}" style="color:#1D1D1F;text-decoration:underline;">${escapeHtml(supportEmail)}</a> &nbsp;·&nbsp; <a class="modula-link" href="mailto:${escapeAttribute(securityEmail)}" style="color:#1D1D1F;text-decoration:underline;">${escapeHtml(securityEmail)}</a> &nbsp;·&nbsp; <a class="modula-link" href="${escapeAttribute(privacyUrl)}" style="color:#1D1D1F;text-decoration:underline;">Privacy</a> &nbsp;·&nbsp; <a class="modula-link" href="${escapeAttribute(accountUrl)}" style="color:#1D1D1F;text-decoration:underline;">Account</a></p>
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
  const rendered = {subject, textBody, htmlBody}
  // A render that fails the design assertions never leaves this function —
  // the queue step re-checks the stored render with the same guard.
  assertNewsroomDesignConformance(htmlBody, wordmarkUrl)
  return rendered
}
