export const MAIL_TEMPLATE_IDS = [
  'verification',
  'verification-code',
  'verify-email',
  'welcome',
  'password-reset',
  'password-changed',
  'passwordless-login',
  'new-sign-in',
  'email-changed',
  'contact-email-changed',
  'passkey-added',
  'passkey-removed',
  'authenticator-enabled',
  'authenticator-disabled',
  'recovery-used',
  'recovery-code-used',
  'sessions-revoked',
  'mail-forwarding-changed',
  'forwarding-changed',
  'modula-mail-activated',
  'invite',
  'account-deletion',
  'account-deletion-requested',
  'support-case',
] as const

export type MailTemplateId = (typeof MAIL_TEMPLATE_IDS)[number]

export type MailJobStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'retrying' | 'dead-letter'

export type MailFailureCategory =
  | 'temporary'
  | 'permanent'
  | 'authentication'
  | 'rate-limit'
  | 'DNS'
  | 'TLS'
  | 'invalid-recipient'

export type MailMessage = {
  templateId: MailTemplateId
  recipientAccountId?: string
  to: string
  locale: string
  variables: Record<string, string>
  correlationId?: string
}

export type RenderedMail = {
  subject: string
  textBody: string
  htmlBody: string
}

export type QueuedMailJob = {
  mailJobId: string
  // 'inmail-send' is a real greenfield_mail_jobs template id (migration 122)
  // but has no renderable template: it is only ever queued through
  // insertInMailSendJob, never through insertMailJob's template render.
  // 'newsroom-send' is the same shape (migration 126): a real template id
  // with no renderable template, queued only through the Newsroom fan-out's
  // dedicated insert (worker-side render), never through insertMailJob.
  templateId: MailTemplateId | 'inmail-send' | 'newsroom-send'
  recipientSafe: string
  recipientDomain: string
  status: MailJobStatus
}

// Brand assets served from the web app (public/pwa/). These are the single
// source of truth for the mail defaults: the env schema defaults to them in
// config/env.ts, and the mail components fall back to them when a caller
// passes a partial config, so a missing wordmark URL can never crash
// rendering. The shell is black and white only, and the wordmark alone
// carries the brand — there is no icon and no accent colour in mail.
// - wordmark: the traced lowercase "modula" wordmark in near-black ink
//   (#141C1F) with a thin white outline stroke. One image for both modes:
//   on a white canvas the stroke is invisible, so it reads as a pure black
//   wordmark; on a dark canvas the image is never recolored (Gmail on iOS
//   ignores prefers-color-scheme and inverts inline colours but never
//   inverts images), so the white outline defines the letterforms at
//   ~18.9:1. The old teal wordmark PNG stays published: already-sent
//   emails reference it.
export const DEFAULT_MAIL_WORDMARK_URL = 'https://modula.digital/pwa/modula-wordmark-bw.png'

export function isMailTemplateId(value: string): value is MailTemplateId {
  return (MAIL_TEMPLATE_IDS as readonly string[]).includes(value)
}
