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
  templateId: MailTemplateId
  recipientSafe: string
  recipientDomain: string
  status: MailJobStatus
}

// Brand assets served from the web app (public/pwa/). These are the single
// source of truth for the mail defaults: the env schema defaults to them in
// config/env.ts, and the mail components fall back to them when a caller
// passes a partial config, so a missing logo URL can never crash rendering.
// - logo: the real Modula app icon (white four-lobed flower on the teal
//   gradient). NOTE: public/pwa/icon-512.png is a different image (a blue
//   lambda) and must not be used for mail.
// - wordmark: the traced lowercase "modula" wordmark in Modula Teal
//   (#369CAA). One wordmark for both modes: teal reads on the white canvas
//   and on a dark canvas alike, so mail never depends on a
//   prefers-color-scheme image swap — Gmail on iOS ignores that query and
//   inverts inline colours instead, which left the old light/dark wordmark
//   swap showing dark ink on a dark background. Images are never inverted
//   by Gmail, so the teal wordmark image is legible in both modes.
export const DEFAULT_MAIL_LOGO_URL = 'https://modula.digital/pwa/modula-icon-512.png'
export const DEFAULT_MAIL_WORDMARK_URL = 'https://modula.digital/pwa/modula-wordmark-teal.png'

export function isMailTemplateId(value: string): value is MailTemplateId {
  return (MAIL_TEMPLATE_IDS as readonly string[]).includes(value)
}
