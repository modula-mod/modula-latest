import {
  DEFAULT_MAIL_LOGO_URL,
  DEFAULT_MAIL_WORDMARK_DARK_URL,
  DEFAULT_MAIL_WORDMARK_URL,
} from './contract.js'

type MailLayoutInput = {
  title: string
  preheader: string
  children: string
  hero?: string
  receiptNote?: string
}

type MailHeaderInput = {
  eyebrow: string
  logoUrl?: string
  wordmarkDarkUrl?: string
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
  logoUrl?: string
  wordmarkUrl?: string
  wordmarkDarkUrl?: string
}

const TAGLINE = 'Your profile-first modular digital ecosystem.'
const HERO_GRADIENT = 'linear-gradient(90deg,#2FB7C5 0%,#369CAA 45%,#1E4F67 100%)'

export function MailLayout(input: MailLayoutInput): string {
  const title = escapeHtml(input.title)
  const preheader = escapeHtml(input.preheader)
  const receiptNote = input.receiptNote
    ? `<p class="modula-muted" style="margin:16px 0 0;font-size:11px;line-height:1.5;color:#8A867E;">${escapeHtml(input.receiptNote)}</p>`
    : ''
  const hero = input.hero
    ? `<tr>
              <td bgcolor="#369CAA" class="modula-hero" style="background-color:#369CAA;background:${HERO_GRADIENT};border-radius:16px 16px 0 0;padding:26px 32px 24px;">
                ${input.hero}
              </td>
            </tr>`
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
      .modula-wordmark-dark { display:none !important; }
      @media (prefers-color-scheme: dark) {
        body { background:#0B1416 !important; color:#F2F5F6 !important; }
        .modula-shell { background:#0B1416 !important; }
        .modula-panel { background:#121E22 !important; border-color:#24333A !important; }
        .modula-ink { color:#F2F5F6 !important; }
        .modula-body { color:#D7DEDF !important; }
        .modula-muted { color:#9AA8AB !important; }
        .modula-code-panel { background:#16262B !important; border-color:#24333A !important; }
        .modula-code { color:#F2F5F6 !important; }
        .modula-code-label { color:#8FD0DA !important; }
        .modula-button { background:#F2F5F6 !important; color:#0B1416 !important; }
        .modula-button-td { background:#F2F5F6 !important; }
        .modula-link { color:#8FD0DA !important; }
        .modula-rule { border-color:#24333A !important; }
        .modula-eyebrow { color:#8FD0DA !important; }
        .modula-step-num { color:#8FD0DA !important; }
        .modula-step-box { background:#16262B !important; border-color:#24333A !important; }
        .modula-wordmark { display:none !important; }
        .modula-wordmark-dark { display:block !important; }
      }
      @media only screen and (max-width: 620px) {
        .modula-content { padding:28px 20px 28px !important; }
        .modula-hero { padding:22px 20px 20px !important; }
        .modula-headline { font-size:24px !important; }
        .modula-code-text { font-size:34px !important; letter-spacing:5px !important; }
      }
    </style>
  </head>
  <body style="margin:0;padding:0;background:#f4f2ef;color:#141C1F;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;line-height:1.5;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${preheader}&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;&#8204;&#160;</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-shell" style="width:100%;background:#f4f2ef;">
      <tr>
        <td align="center" style="padding:32px 16px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-panel" style="max-width:600px;width:100%;background:#ffffff;border:1px solid #E3DED4;border-radius:16px;">
${hero}
            <tr>
              <td class="modula-content" style="padding:36px 32px 32px;">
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
  // The hero band is teal in light and dark mode alike, so the wordmark
  // here is always the light-ink variant (modula-wordmark-dark.png).
  // Logo URLs fall back to the shipped defaults: a partial config (or a
  // caller that passes none) must never crash all mail rendering.
  const logoUrl = escapeAttribute(input.logoUrl ?? DEFAULT_MAIL_LOGO_URL)
  const wordmarkDarkUrl = escapeAttribute(input.wordmarkDarkUrl ?? DEFAULT_MAIL_WORDMARK_DARK_URL)
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;">
  <tr>
    <td valign="middle" style="vertical-align:middle;">
      <table role="presentation" cellspacing="0" cellpadding="0">
        <tr>
          <td valign="middle" style="vertical-align:middle;">
            <img src="${logoUrl}" width="48" height="48" alt="Modula" style="display:block;width:48px;height:48px;border:0;border-radius:12px;">
          </td>
          <td valign="middle" style="vertical-align:middle;padding-left:14px;font-size:20px;line-height:1;color:#F2F5F6;">
            <img src="${wordmarkDarkUrl}" height="24" alt="modula" style="display:block;height:24px;width:auto;border:0;">
          </td>
        </tr>
      </table>
    </td>
    <td align="right" valign="middle" style="vertical-align:middle;font-size:11px;line-height:1.4;letter-spacing:0.12em;text-transform:uppercase;color:#D9F0F3;">${escapeHtml(input.eyebrow)}</td>
  </tr>
</table>`
}

export function MailHeading(input: MailHeadingInput): string {
  return `<h1 class="modula-headline modula-ink" style="margin:0 0 16px;font-size:28px;line-height:1.2;font-weight:700;letter-spacing:-0.01em;color:#141C1F;">${escapeHtml(input.headline)}</h1>
<p class="modula-body" style="margin:0 0 28px;font-size:16px;line-height:1.55;color:#2B2A27;">${escapeHtml(input.body)}</p>`
}

export function MailButton(input: MailButtonInput): string {
  const href = escapeAttribute(input.href)
  return `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 20px;">
  <tr>
    <td class="modula-button-td" bgcolor="#1E4F67" style="background-color:#1E4F67;border-radius:10px;">
      <a class="modula-button" href="${href}" style="display:inline-block;background:#1E4F67;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;line-height:1.2;border-radius:10px;padding:14px 22px;">${escapeHtml(input.label)}</a>
    </td>
  </tr>
</table>`
}

export function MailCode(input: MailCodeInput): string {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 24px;">
  <tr>
    <td class="modula-code-panel" style="background:#EAF3F4;border:1px solid #CFE3E6;border-radius:12px;padding:28px 16px;text-align:center;">
      <div class="modula-code-label" style="font-size:11px;line-height:1.4;letter-spacing:0.14em;text-transform:uppercase;color:#268396;margin:0 0 12px;">${escapeHtml(input.label)}</div>
      <div class="modula-code-text modula-code" style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:40px;line-height:1.1;font-weight:700;letter-spacing:7px;color:#141C1F;">${escapeHtml(input.code)}</div>
    </td>
  </tr>
</table>`
}

export function MailSteps(input: MailStepsInput): string {
  if (!input.steps.length) return ''
  const rows = input.steps
    .map(
      (step, index) => `<tr>
  <td valign="top" class="modula-step-num" style="width:28px;font-size:16px;font-weight:700;color:#268396;padding:0 0 12px;">${index + 1}</td>
  <td valign="top" style="padding:0 0 12px;">
    <div class="modula-ink" style="font-size:15px;font-weight:700;color:#141C1F;">${escapeHtml(step.title)}</div>
    <div class="modula-body" style="font-size:14px;line-height:1.5;color:#2B2A27;">${escapeHtml(step.body)}</div>
  </td>
</tr>`,
    )
    .join('')
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin:0 0 24px;">
  <tr>
    <td class="modula-step-box" style="background:#F7F5F1;border:1px solid #E6E1D8;border-radius:12px;padding:20px 20px 8px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;">
${rows}
      </table>
    </td>
  </tr>
</table>`
}

export function MailFallbackLink(input: MailButtonInput & {linkLabel?: string}): string {
  const label = input.linkLabel ?? 'open the secure Modula link in your browser'
  return `<p class="modula-muted" style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#6D6A64;">If the button does not work, <a class="modula-link" href="${escapeAttribute(input.href)}" style="color:#1E4F67;text-decoration:underline;">${escapeHtml(label)}</a>.</p>`
}

export function MailInfoBox(input: MailInfoBoxInput): string {
  if (!input.items.length) return ''
  const rows = input.items
    .map(
      item => `<tr>
  <td class="modula-muted" style="padding:12px 0;font-size:12px;line-height:1.4;letter-spacing:0.08em;text-transform:uppercase;color:#6D6A64;">${escapeHtml(item.label)}</td>
  <td align="right" class="modula-body" style="padding:12px 0;font-size:14px;line-height:1.4;color:#2B2A27;">${escapeHtml(item.value)}</td>
</tr>`,
    )
    .join('')
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;margin:0 0 20px;border-top:1px solid #E6E1D8;border-bottom:1px solid #E6E1D8;">
${rows}
</table>`
}

export function MailSecurityNotice(input: MailSecurityNoticeInput): string {
  return `<p class="modula-muted" style="margin:0 0 32px;font-size:14px;line-height:1.55;color:#6D6A64;">${escapeHtml(input.text)}</p>`
}

export function MailFooter(input: MailFooterInput): string {
  const support = escapeHtml(input.supportEmail)
  const security = escapeHtml(input.securityEmail)
  const logoUrl = escapeAttribute(input.logoUrl ?? DEFAULT_MAIL_LOGO_URL)
  const wordmarkUrl = escapeAttribute(input.wordmarkUrl ?? DEFAULT_MAIL_WORDMARK_URL)
  const wordmarkDarkUrl = escapeAttribute(input.wordmarkDarkUrl ?? DEFAULT_MAIL_WORDMARK_DARK_URL)
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="modula-rule" style="width:100%;border-top:1px solid #E6E1D8;padding-top:24px;">
  <tr>
    <td>
      <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 14px;">
        <tr>
          <td valign="middle" style="vertical-align:middle;">
            <img src="${logoUrl}" width="24" height="24" alt="" style="display:block;width:24px;height:24px;border:0;border-radius:6px;">
          </td>
          <td valign="middle" class="modula-ink" style="vertical-align:middle;padding-left:10px;font-size:14px;line-height:1;color:#141C1F;">
            <img class="modula-wordmark" src="${wordmarkUrl}" height="14" alt="modula" style="display:block;height:14px;width:auto;border:0;">
            <img class="modula-wordmark-dark" src="${wordmarkDarkUrl}" height="14" alt="modula" style="display:none;height:14px;width:auto;border:0;">
          </td>
        </tr>
      </table>
      <p class="modula-muted" style="margin:0 0 12px;font-size:12px;line-height:1.6;color:#77736C;">${escapeHtml(TAGLINE)}</p>
      <p class="modula-muted" style="margin:0;font-size:12px;line-height:1.6;color:#77736C;">
        Support: <a class="modula-link" href="mailto:${support}" style="color:#1E4F67;text-decoration:underline;">${support}</a><br>
        Security: <a class="modula-link" href="mailto:${security}" style="color:#1E4F67;text-decoration:underline;">${security}</a><br>
        <a class="modula-link" href="${escapeAttribute(input.privacyUrl)}" style="color:#1E4F67;text-decoration:underline;">Privacy</a> &middot;
        <a class="modula-link" href="${escapeAttribute(input.accountUrl)}" style="color:#1E4F67;text-decoration:underline;">Account</a>
      </p>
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
