// In-Mail send render — worker side (In-Mail UI polish, Half B, S1).
//
// A deliberate mirror of the shared mail shell in
// services/greenfield-api/src/mail/components.ts (Variant D) and the
// Newsroom worker render in ./render.ts — the same B&W family: white
// canvas, 600px table, grey wordmark image (never inverted by Gmail),
// the same dark media-query block (OLED #0B1416). It is not a third
// renderer: the shell, the wordmark and the dark rules are shared; only
// the layout differs, because this is personal mail, not a newsletter —
// a letterhead, left-aligned, with the sender's words as the content,
// no headline, no button, no tagline links.
//
// The plain-text twin is the user's text with the ModulaMarkup markers
// stripped (D2) plus the quote history, verbatim — it is the deliverability
// anchor, not a summary. The HTML never adds words the twin does not have
// (the subject lives in the <title> only, never as a visible block), so the
// twins cannot drift: the twin carries the words, the HTML carries the
// formatting. The quote history stays verbatim in both twins — it is plain
// text already, and the S2 quote block renders it styled.
//
// Dark-mode survival (DESIGN.md §0b): Gmail iOS full-inverts CSS and
// ignores prefers-color-scheme, never inverts images — so the grey
// wordmark image survives both modes, colours are symmetric
// black/white where a fill is needed, no legibility depends on the
// media query, and `:root { color-scheme: light dark; }` is set.
// Outlook desktop ignores the query and shows light, which is correct.

import {NEWSROOM_TEAL_HEXES} from './render.js'
import {renderModulaMarkupHtml, stripModulaMarkup} from './modula-markup.js'

export type InMailSendRenderInput = {
  /** Sender display name, e.g. 'Andrei milea'. Shown as-is, never looked up. */
  senderName: string
  /** Sender address — the user's own mailbox address, the From. */
  senderAddress: string
  /**
   * Subject. Used for the HTML <title> only — the HTML has no subject
   * block, and the text twin never carries it, so the sent text stays
   * byte-identical to the user's words.
   */
  subject: string
  /**
   * The user's message text (new text only — no quote block), in the
   * ModulaMarkup grammar comments use (Phase 2). The HTML renders the
   * markup; the text twin carries the same words with the markers stripped.
   */
  text: string
  /**
   * Already-formatted quote history ("On … wrote:" + "> " lines), as
   * the API builds it at queue time (S2). Null for first sends.
   */
  quotedHistory?: string | null
  /** Public web origin, e.g. 'https://modula.digital'. The wordmark URL is derived from it. */
  webUrl: string
}

export type InMailSendRender = {textBody: string; htmlBody: string}

/** D6: small grey wordmark, 28–32 px tall, top. The asset is 720×201. */
export const INMAIL_SEND_WORDMARK_HEIGHT_PX = 30
export const INMAIL_SEND_WORDMARK_WIDTH_PX = 107
export const INMAIL_SEND_SUBJECT_MAX = 180
export const INMAIL_SEND_FOOTER = 'Sent from Modula In-Mail'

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

/**
 * Split a queued send body into the new text and the trailing quote
 * block the API appends at queue time (S2): "\n\nOn <date>, <name>
 * <address> wrote:\n" followed by "> " lines to the end. Splits at the
 * LAST such block, so a quote the user pasted mid-text (followed by
 * more of their own words) is never mistaken for it — the block must
 * run to the end of the body. Returns the body untouched when there is
 * no trailing quote block. The split is exact: rejoining with "\n\n"
 * reproduces the input byte-for-byte, so the text twin never drifts
 * from what was queued.
 */
export function splitInMailQuote(textBody: string): {text: string; quotedHistory: string | null} {
  let searchFrom = textBody.length
  while (true) {
    const at = textBody.lastIndexOf('\n\nOn ', searchFrom)
    if (at === -1) return {text: textBody, quotedHistory: null}
    const candidate = textBody.slice(at + 2)
    const nl = candidate.indexOf('\n')
    if (nl === -1) return {text: textBody, quotedHistory: null}
    const header = candidate.slice(0, nl)
    if (!/^On .+ wrote:$/.test(header)) {
      searchFrom = at - 1
      continue
    }
    const rest = candidate.slice(nl + 1)
    const lines = rest.split('\n')
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (lines.length === 0 || !lines.every(line => line.startsWith('>'))) {
      searchFrom = at - 1
      continue
    }
    return {text: textBody.slice(0, at), quotedHistory: candidate}
  }
}

/** The quote header line plus the quoted lines with one "> " level removed. */
function quoteParts(quotedHistory: string): {header: string; lines: string[]} {
  const trimmed = quotedHistory.trimEnd()
  const nl = trimmed.indexOf('\n')
  const header = nl === -1 ? trimmed : trimmed.slice(0, nl)
  const rest = nl === -1 ? '' : trimmed.slice(nl + 1)
  const lines = rest.split('\n').map(line => (line.startsWith('> ') ? line.slice(2) : line.startsWith('>') ? line.slice(1) : line))
  return {header, lines}
}

/**
 * Design conformance, as a value: the Newsroom assertions, adapted for
 * personal mail (no button, no centred headline — the letterhead is
 * left-aligned; the 600px panel, the single wordmark image, the dark
 * block and the quiet footer are the shared shell). Returns the list of
 * violations; empty means conformant.
 */
export function checkInMailSendDesignConformance(htmlBody: string, wordmarkUrl?: string): string[] {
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
  // N4: a bare 'tracking' substring over the full HTML also matched
  // legitimate user words ("tracking" in a message), which made the
  // render throw and the send fall back to text-only. User content is
  // HTML-escaped into text nodes, so a tracking mechanism can only
  // live in template-controlled markup — a tag attribute (an <img
  // src>, a link href). Scan tags only, never text nodes.
  // Phase 2: the user can now type a link, so a user <a href> may
  // legitimately contain "tracking" (a parcel-tracking URL). A link only
  // phones home when tapped, and the destination is visible to the
  // reader — it is not a silent tracking mechanism. The <img> src check
  // below is the tracking-pixel guard; exempt <a> tags here.
  const templateTags = htmlBody.match(/<[^>]*>/g) ?? []
  if (
    templateTags.some(tag => {
      const lowerTag = tag.toLowerCase()
      return lowerTag.includes('tracking') && !lowerTag.startsWith('<a ') && lowerTag !== '<a>'
    })
  ) {
    violations.push('tracking reference present in template markup')
  }
  if (templateTags.some(tag => /<img[^>]*\bsrc="[^"]*(?:pixel|\btrack)/i.test(tag))) {
    violations.push('tracking-pixel URL present in template markup')
  }
  if (htmlBody.includes('width="1"') || htmlBody.includes('height="1"')) violations.push('1x1 tracking-pixel-sized image present')
  if (!htmlBody.includes('max-width:600px')) violations.push('600px panel missing')
  if (!htmlBody.includes('@media (prefers-color-scheme: dark)')) violations.push('dark media query missing')
  if (!htmlBody.includes('background:#0B1416')) violations.push('OLED dark background #0B1416 missing')
  if (!htmlBody.includes('color-scheme: light dark')) violations.push('color-scheme light dark missing')
  if (!htmlBody.includes(INMAIL_SEND_FOOTER)) violations.push('quiet footer line missing')
  return violations
}

/** Throwing guard over {@link checkInMailSendDesignConformance}. */
export function assertInMailSendDesignConformance(htmlBody: string, wordmarkUrl?: string): void {
  const violations = checkInMailSendDesignConformance(htmlBody, wordmarkUrl)
  if (violations.length > 0) {
    throw new Error(`In-Mail send render failed design conformance: ${violations.join('; ')}`)
  }
}

/**
 * Render an In-Mail send to the mail the worker sends: `{textBody,
 * htmlBody}`. The text twin is the user's text with the markup markers
 * stripped (D2) plus the quote history, verbatim. The HTML is the B&W
 * letterhead shell around those same words: small grey wordmark top (D6),
 * sender identity line, body paragraphs with the user's ModulaMarkup
 * formatting rendered, styled quote block, one quiet footer line (D7), no
 * button, no links except the user's own.
 */
export function renderInMailSend(input: InMailSendRenderInput): InMailSendRender {
  const senderName = input.senderName.trim()
  if (!senderName) throw new Error('In-Mail sender name must not be empty')
  if (senderName.length > 200) throw new Error(`In-Mail sender name must be at most 200 characters (got ${senderName.length})`)
  const senderAddress = input.senderAddress.trim()
  if (!senderAddress || /\s/.test(senderAddress) || !senderAddress.includes('@')) {
    throw new Error('In-Mail sender address must be a single email address')
  }
  const subject = input.subject.trim()
  if (!subject) throw new Error('In-Mail subject must not be empty')
  if (subject.length > INMAIL_SEND_SUBJECT_MAX) {
    throw new Error(`In-Mail subject must be at most ${INMAIL_SEND_SUBJECT_MAX} characters (got ${subject.length})`)
  }
  if (!input.text || !input.text.trim()) throw new Error('In-Mail message text must not be empty')
  if (!isHttpUrl(input.webUrl)) throw new Error('In-Mail webUrl must be an http(s) URL')
  const quotedHistory = input.quotedHistory?.trim() ? input.quotedHistory : null
  if (quotedHistory) {
    const quoteLines = quotedHistory.trimEnd().split('\n')
    if (!/^On .+ wrote:$/.test(quoteLines[0]!)) throw new Error('In-Mail quoted history must start with an "On … wrote:" line')
    if (quoteLines.length < 2 || !quoteLines.slice(1).every(line => line.startsWith('>'))) {
      throw new Error('In-Mail quoted history must carry at least one "> " line')
    }
  }
  const webUrl = normaliseWebUrl(input.webUrl)
  const wordmarkUrl = wordmarkUrlFor(input.webUrl)

  // Plain-text twin: the user's text with the markup markers stripped
  // (D2) plus the quote history, verbatim. No subject line, no footer
  // line — the twin is what was queued, minus the markers.
  const strippedText = stripModulaMarkup(input.text)
  const textBody = quotedHistory ? `${strippedText}\n\n${quotedHistory}` : strippedText

  // HTML body: the user's ModulaMarkup rendered into the shell (blank line
  // = new paragraph, single newline = line break, markup = formatting).
  // Plain text with no markup renders exactly as the old paragraph split
  // did, so old sends are unaffected.
  const bodyHtml = renderModulaMarkupHtml(input.text)
  const quoteHtml = quotedHistory
    ? (() => {
        const {header, lines} = quoteParts(quotedHistory)
        return `<div class="gmail_quote" style="margin:24px 0 0;border-left:2px solid #E5E5EA;padding:0 0 0 16px;">
                  <p class="modula-muted" style="margin:0 0 8px;font-size:14px;line-height:1.5;color:#6E6E73;">${escapeHtml(header)}</p>
                  <p class="modula-muted" style="margin:0;font-size:14px;line-height:1.55;color:#6E6E73;">${lines.map(line => escapeHtml(line)).join('<br>')}</p>
                </div>`
      })()
    : ''
  const preheader = strippedText.replace(/\s+/g, ' ').trim().slice(0, 120)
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
        .modula-link { color:#F5F5F7 !important; }
        .modula-rule { border-color:#2C2C2E !important; }
        .modula-spoiler { background:#F5F5F7 !important; color:#F5F5F7 !important; }
        .modula-highlight { background:#3A3000 !important; color:#F5F5F7 !important; }
        .modula-code { background:#1C1C1E !important; color:#F5F5F7 !important; }
        .modula-codeblock { background:#1C1C1E !important; color:#F5F5F7 !important; }
      }
      @media only screen and (max-width: 620px) {
        .modula-content { padding:32px 24px 32px !important; }
      }
    </style>
  </head>
  <body style="margin:0;padding:0;background:#ffffff;color:#1D1D1F;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;line-height:1.5;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${escapeHtml(preheader)}&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-shell" style="width:100%;background:#ffffff;">
      <tr>
        <td align="center" style="padding:40px 16px 40px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-panel" style="max-width:600px;width:100%;background:#ffffff;">
            <tr>
              <td class="modula-content" style="padding:40px 40px 40px;">
                <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 32px;">
                  <tr><td><img src="${escapeAttribute(wordmarkUrl)}" width="${INMAIL_SEND_WORDMARK_WIDTH_PX}" height="${INMAIL_SEND_WORDMARK_HEIGHT_PX}" alt="modula" style="display:block;width:${INMAIL_SEND_WORDMARK_WIDTH_PX}px;height:${INMAIL_SEND_WORDMARK_HEIGHT_PX}px;border:0;"></td></tr>
                </table>
                <p class="modula-muted" style="margin:0 0 24px;font-size:14px;line-height:1.5;color:#6E6E73;">${escapeHtml(senderName)} &middot; ${escapeHtml(senderAddress)}</p>
                ${bodyHtml}
                ${quoteHtml}
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:32px 0 0;border-top:1px solid #E5E5EA;padding-top:20px;">
                  <tr>
                    <td>
                      <p class="modula-muted" style="margin:0;font-size:12px;line-height:1.5;color:#6E6E73;">${escapeHtml(INMAIL_SEND_FOOTER)}</p>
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
  const rendered = {textBody, htmlBody}
  // A render that fails the design assertions never leaves this function —
  // the send path (S2) treats that as a render failure and falls back to
  // text-only, so a bad render can never block or corrupt a send.
  assertInMailSendDesignConformance(htmlBody, wordmarkUrl)
  return rendered
}

/**
 * The dark preview variant (same convention as the Newsroom #265
 * previews: dark files carry the forced-dark style block). Takes a
 * rendered body and re-applies its own dark media-query rules
 * unconditionally, for clients that ignore `prefers-color-scheme`
 * (Gmail iOS). The rules are extracted from the render's own media
 * query, so the forced-dark variant can never drift from the render.
 * The original `<style>` block is kept, so the result still passes
 * conformance.
 */
export function forceDarkInMailSendPreview(htmlBody: string): string {
  const marker = '@media (prefers-color-scheme: dark) {'
  const start = htmlBody.indexOf(marker)
  if (start === -1) throw new Error('In-Mail send dark preview needs the dark media query in the render')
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
  if (end === -1) throw new Error('In-Mail send dark preview could not close the dark media query')
  const inner = htmlBody.slice(start + marker.length, end)
  const forced = `<style>
      /* Forced-dark preview: the render's own dark media-query rules, applied unconditionally. */
${inner}
    </style>`
  const styleClose = htmlBody.indexOf('</style>')
  if (styleClose === -1) throw new Error('In-Mail send dark preview needs a <style> block in the render')
  return `${htmlBody.slice(0, styleClose + '</style>'.length)}\n    ${forced}${htmlBody.slice(styleClose + '</style>'.length)}`
}
