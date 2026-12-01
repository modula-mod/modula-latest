import { DEFAULT_MAIL_WORDMARK_URL } from './contract.js'

type MailLayoutInput = {
  title: string
  preheader: string
  children: string
  receiptNote?: string
}

type MailHeaderInput = {
  wordmarkUrl?: string
}

type MailHeadingInput = {
  headline: string
  body: string
}

type MailButtonInput = {
  label: string
  href: string
}

type MailCodeInput = {
  code: string
  label: string
}

type MailStepsInput = {
  steps: Array<{title: string; body: string}>
}

type MailInfoBoxInput = {
  items: Array<{label: string; value: string}>
}

type MailSecurityNoticeInput = {
  text: string
}

type MailFooterInput = {
  supportEmail: string
  securityEmail: string
  privacyUrl: string
  accountUrl: string
  wordmarkUrl?: string
}

const TAGLINE = 'Your profile-first modular digital ecosystem.'

export function MailLayout(input: MailLayoutInput): string {
  const title = escapeHtml(input.title)
  const preheader = escapeHtml(input.preheader)
  const receiptNote = input.receiptNote
    ? `<p class="modula-muted" style="margin:16px 0 0;font-size:11px;line-height:1.5;color:#6E6E73;">${escapeHtml(input.receiptNote)}</p>`
    : ''
  return `<!doctype html>
<html lang="en-GB">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="supported-color-schemes" content="light dark">
    <meta name="x-apple-disable-message-reformatting">
    <title>${title}</title>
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
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${preheader}&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-shell" style="width:100%;background:#ffffff;">
      <tr>
        <td align="center" style="padding:48px 16px 40px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-panel" style="max-width:600px;width:100%;background:#ffffff;">
            <tr>
              <td class="modula-content" style="padding:40px 40px 40px;">
                ${input.children}
              </td>
            </tr>
          </table>
          ${receiptNote}
        </td>
      </tr>
    </table>
  </body>
</html>`
}

export function MailHeader(input: MailHeaderInput): string {
  // Black and white only. The wordmark alone carries the brand — no icon,
  // no accent colour. The image is the traced wordmark in near-black ink
  // with a thin white outline stroke: on a white canvas the stroke is
  // invisible, so it reads as a pure black wordmark; on a dark canvas the
  // image is never recolored (Gmail on iOS ignores prefers-color-scheme
  // and inverts inline colours but never inverts images), so the white
  // outline defines the letterforms at ~18.9:1. That is why the wordmark
  // is a single image in both modes, with no media-query swap.
  // The wordmark URL falls back to the shipped default: a partial config
  // (or a caller that passes none) must never crash all mail rendering.
  const wordmarkUrl = escapeAttribute(input.wordmarkUrl ?? DEFAULT_MAIL_WORDMARK_URL)
  return `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 auto 64px;">
  <tr><td align="center"><img src="${wordmarkUrl}" width="201" height="56" alt="modula" style="display:block;width:201px;height:56px;border:0;"></td></tr>
</table>`
}

export function MailHeading(input: MailHeadingInput): string {
  return `<h1 class="modula-headline modula-ink" style="margin:0 0 16px;font-size:26px;line-height:1.25;font-weight:700;letter-spacing:-0.02em;color:#1D1D1F;text-align:center;">${escapeHtml(input.headline)}</h1>
<p class="modula-body" style="margin:0 0 48px;font-size:17px;line-height:1.55;color:#333333;text-align:center;">${escapeHtml(input.body)}</p>`
}

/**
 * One 17px centred body paragraph of a Newsroom edition. The last paragraph
 * before the list/button/footer keeps the shell's 48px gap; earlier ones
 * get 24px — the same rule the worker-side renderNewsroom mirror uses, so
 * the API render and the worker mirror stay structurally identical.
 */
export function MailBodyParagraph(input: {text: string; last: boolean}): string {
  const margin = input.last ? '0 0 48px' : '0 0 24px'
  return `<p class="modula-body" style="margin:${margin};font-size:17px;line-height:1.55;color:#333333;text-align:center;">${escapeHtml(input.text)}</p>`
}

export function MailHeadline(input: {headline: string}): string {
  return `<h1 class="modula-headline modula-ink" style="margin:0 0 16px;font-size:26px;line-height:1.25;font-weight:700;letter-spacing:-0.02em;color:#1D1D1F;text-align:center;">${escapeHtml(input.headline)}</h1>`
}

export function MailButton(input: MailButtonInput): string {
  const href = escapeAttribute(input.href)
  // A near-black pill in light mode, a near-white pill in dark mode. The
  // two are symmetric under Gmail's dark-mode colour inversion (dark pill
  // becomes a light pill, white text becomes dark text), so the button
  // stays a clean pill with legible text whichever way the client renders
  // dark mode — unlike the old deep-teal button, which inverted to a
  // washed-out blue-grey.
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 20px;">
  <tr>
    <td class="modula-button-td" bgcolor="#1D1D1F" style="background-color:#1D1D1F;border-radius:999px;">
      <a class="modula-button" href="${href}" style="display:block;background:#1D1D1F;color:#ffffff;text-decoration:none;font-size:17px;font-weight:600;line-height:1.2;border-radius:999px;padding:16px 28px;text-align:center;">${escapeHtml(input.label)}</a>
    </td>
  </tr>
</table>`
}

export function MailCode(input: MailCodeInput): string {
  // No box: the code stands on the bare canvas, framed by two hairlines.
  // Monospace is tabular by construction; the explicit tabular-nums states
  // the intent for any fallback stack.
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 28px;">
  <tr>
    <td class="modula-rule" align="center" style="border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA;padding:32px 0;text-align:center;">
      <div class="modula-code-label" style="font-size:11px;line-height:1.4;letter-spacing:0.14em;text-transform:uppercase;color:#6E6E73;margin:0 0 16px;">${escapeHtml(input.label)}</div>
      <div class="modula-code-text modula-code" style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:72px;line-height:1.1;font-weight:700;letter-spacing:12px;color:#1D1D1F;font-variant-numeric:tabular-nums;">${escapeHtml(input.code)}</div>
    </td>
  </tr>
</table>`
}

export function MailSteps(input: MailStepsInput): string {
  if (!input.steps.length) return ''
  const rows = input.steps
    .map(
      (step, index) => `<tr>
  <td valign="top" class="modula-step-num" style="width:28px;font-size:16px;font-weight:700;color:#1D1D1F;padding:0 0 ${index === input.steps.length - 1 ? 0 : 24}px;">${index + 1}</td>
  <td valign="top" style="padding:0 0 ${index === input.steps.length - 1 ? 0 : 24}px;">
    <div class="modula-ink" style="font-size:15px;font-weight:700;color:#1D1D1F;">${escapeHtml(step.title)}</div>
    <div class="modula-body" style="font-size:14px;line-height:1.5;color:#333333;">${escapeHtml(step.body)}</div>
  </td>
</tr>`,
    )
    .join('')
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 28px;">
${rows}
</table>`
}

export function MailFallbackLink(input: MailButtonInput & {linkLabel?: string}): string {
  const label = input.linkLabel ?? 'open the secure Modula link in your browser'
  return `<p class="modula-muted" style="margin:0 0 28px;font-size:13px;line-height:1.5;color:#6E6E73;text-align:center;">If the button does not work, <a class="modula-link" href="${escapeAttribute(input.href)}" style="color:#1D1D1F;text-decoration:underline;">${escapeHtml(label)}</a>.</p>`
}

export function MailInfoBox(input: MailInfoBoxInput): string {
  if (!input.items.length) return ''
  const rows = input.items
    .map(
      item => `<tr>
  <td class="modula-muted" style="padding:14px 0;font-size:12px;line-height:1.4;letter-spacing:0.08em;text-transform:uppercase;color:#6E6E73;">${escapeHtml(item.label)}</td>
  <td align="right" class="modula-ink" style="padding:14px 0;font-size:15px;line-height:1.4;color:#1D1D1F;">${escapeHtml(item.value)}</td>
</tr>`,
    )
    .join('')
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:0 0 20px;border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA;">
${rows}
</table>`
}

export function MailSecurityNotice(input: MailSecurityNoticeInput): string {
  return `<p class="modula-muted" style="margin:0 0 40px;font-size:13px;line-height:1.55;color:#6E6E73;text-align:center;">${escapeHtml(input.text)}</p>`
}

/**
 * The Newsroom ruled summary list (NEWSROOM-DESIGN.md §3): plain rows, no
 * label/value split — unlike MailInfoBox, which is a two-column key/value
 * table. Same markup as the worker-side renderNewsroom mirror.
 */
export function MailSummaryList(input: {rows: string[]}): string {
  if (!input.rows.length) return ''
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:0 0 28px;border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA;">
${input.rows.map(row => `<tr><td class="modula-ink" style="padding:14px 0;font-size:15px;line-height:1.4;color:#1D1D1F;">${escapeHtml(row)}</td></tr>`).join('')}
</table>`
}

/**
 * One Newsroom section (NEWSROOM-DESIGN.md §2: the morning paper is
 * sections with headlines, not a count list): a 20px centred sub-headline
 * with its ruled rows beneath. The heading uses the shell's .modula-ink
 * class, so the dark media-query block recolours it with no new CSS and
 * the <style> block stays identical to the worker mirror. Same markup as
 * the worker-side renderNewsroom mirror. Sections are paper-only in v1:
 * the compose API's block schema does not accept them (the editor offers
 * the six design blocks); only the digest paper builds them.
 */
export function MailSection(input: {heading: string; rows: string[]}): string {
  if (!input.rows.length) return ''
  return `<h2 class="modula-ink" style="margin:0 0 12px;font-size:20px;line-height:1.3;font-weight:700;color:#1D1D1F;text-align:center;">${escapeHtml(input.heading)}</h2>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:0 0 28px;border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA;">
${input.rows.map(row => `<tr><td class="modula-ink" style="padding:14px 0;font-size:15px;line-height:1.4;color:#1D1D1F;">${escapeHtml(row)}</td></tr>`).join('')}
</table>`
}

/**
 * The Newsroom opt-out line (digest paper, or the announcement opt-out
 * from D8 once it exists): a sentence plus a link to where it is turned
 * off. Same markup as the worker-side renderNewsroom mirror.
 */
export function MailOptOutLine(input: {reason: string; where: string; settingsUrl: string}): string {
  return `<p class="modula-muted" style="margin:0 0 40px;font-size:13px;line-height:1.55;color:#6E6E73;text-align:center;">${escapeHtml(input.reason)} Turn it off in <a class="modula-link" href="${escapeAttribute(input.settingsUrl)}" style="color:#1D1D1F;text-decoration:underline;">${escapeHtml(input.where)}</a>.</p>`
}

export function MailFooter(input: MailFooterInput): string {
  const support = escapeHtml(input.supportEmail)
  const security = escapeHtml(input.securityEmail)
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;border-top:1px solid #E5E5EA;padding-top:24px;">
  <tr>
    <td align="center">
      <p class="modula-muted" style="margin:0 0 10px;font-size:12px;line-height:1.5;color:#6E6E73;">${escapeHtml(TAGLINE)}</p>
      <p class="modula-muted" style="margin:0;font-size:12px;line-height:1.6;color:#6E6E73;"><a class="modula-link" href="mailto:${support}" style="color:#1D1D1F;text-decoration:underline;">${support}</a> &nbsp;·&nbsp; <a class="modula-link" href="mailto:${security}" style="color:#1D1D1F;text-decoration:underline;">${security}</a> &nbsp;·&nbsp; <a class="modula-link" href="${escapeAttribute(input.privacyUrl)}" style="color:#1D1D1F;text-decoration:underline;">Privacy</a> &nbsp;·&nbsp; <a class="modula-link" href="${escapeAttribute(input.accountUrl)}" style="color:#1D1D1F;text-decoration:underline;">Account</a></p>
    </td>
  </tr>
</table>`
}

export function mailTagline(): string {
  return TAGLINE
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/`/g, '&#96;')
}
