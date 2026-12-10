import nodemailer, {type Transporter} from 'nodemailer'
import type {WorkerConfig} from '../config.js'

export type MailTransportInput = {
  to: string
  subject: string
  text: string
  html: string
  /** The mail job's template id. When it names personalised mail, the
   * personalised sender (MODULA_MAIL_FROM_PERSONALISED) is used (see resolveMailSender). */
  templateId?: string
  /** The mail job's persisted Message-ID, generated once at enqueue. Set on
   * the outgoing message so every delivery attempt sends the same one. */
  messageId?: string
}

export type MailSender = {
  from: string
  user?: string
  pass?: string
}

/**
 * Template ids whose mail is personalised (digests, In-Mail summaries,
 * Newsroom editions) and therefore sends from the personalised sender
 * (MODULA_MAIL_FROM_PERSONALISED — Digest@modula.digital once set at
 * deploy) instead of the transactional sender. Transactional auth mail
 * stays on no-reply@modula.digital. A new personalised template joins
 * this set by adding one id here.
 */
export const PERSONALISED_MAIL_TEMPLATE_IDS: readonly string[] = ['digest-morning', 'digest-weekly', 'newsroom-send']

export function resolveMailSender(
  config: Pick<WorkerConfig, 'mailFrom' | 'mailFromPersonalised' | 'smtpUser' | 'smtpUserPersonalised' | 'smtpPassword' | 'smtpPasswordPersonalised'>,
  templateId?: string,
): MailSender {
  if (templateId && PERSONALISED_MAIL_TEMPLATE_IDS.includes(templateId)) {
    return {from: config.mailFromPersonalised, user: config.smtpUserPersonalised, pass: config.smtpPasswordPersonalised}
  }
  return {from: config.mailFrom, user: config.smtpUser, pass: config.smtpPassword}
}

export type MailTransportResult = {
  providerMessageId: string
}

export type MailDeliveryFailureCategory =
  | 'temporary'
  | 'permanent'
  | 'authentication'
  | 'rate-limit'
  | 'DNS'
  | 'TLS'
  | 'invalid-recipient'

export class MailDeliveryError extends Error {
  constructor(
    readonly category: MailDeliveryFailureCategory,
    message: string,
    readonly permanent: boolean,
  ) {
    super(message)
    this.name = 'MailDeliveryError'
  }
}

export async function sendTransactionalMail(
  config: WorkerConfig,
  input: MailTransportInput,
): Promise<MailTransportResult> {
  if (config.mailTransport === 'disabled') {
    throw new MailDeliveryError('authentication', 'Transactional mail transport is disabled', true)
  }
  if (config.mailTransport === 'log') {
    return {providerMessageId: input.messageId ?? `log:${Date.now()}`}
  }

  const sender = resolveMailSender(config, input.templateId)
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    requireTLS: config.smtpRequireTls,
    tls: {
      rejectUnauthorized: config.smtpTlsRejectUnauthorized,
    },
    auth: {
      user: sender.user,
      pass: sender.pass,
    },
  })

  try {
    const result = await transporter.sendMail({
      from: sender.from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
      messageId: input.messageId,
    })
    return {providerMessageId: String(result.messageId ?? input.messageId ?? `smtp:${Date.now()}`)}
  } catch (error) {
    throw classifySmtpError(error)
  }
}

export function classifySmtpError(error: unknown): MailDeliveryError {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const code = typeof record.code === 'string' ? record.code : ''
  const responseCode = typeof record.responseCode === 'number' ? record.responseCode : undefined
  const message = sanitizeFailureMessage(error instanceof Error ? error.message : String(error))

  if (code === 'EAUTH' || /auth|credential|login/i.test(message)) {
    return new MailDeliveryError('authentication', message, true)
  }
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || code === 'ECONNRESET') {
    return new MailDeliveryError('temporary', message, false)
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new MailDeliveryError('DNS', message, false)
  }
  if (code === 'ESOCKET' || /tls|certificate|ssl/i.test(message)) {
    return new MailDeliveryError('TLS', message, false)
  }
  if (responseCode === 421 || responseCode === 450 || responseCode === 451 || responseCode === 452) {
    return new MailDeliveryError('temporary', message, false)
  }
  if (responseCode === 429 || responseCode === 454 || responseCode === 471) {
    return new MailDeliveryError('rate-limit', message, false)
  }
  if (responseCode === 550 || responseCode === 551 || responseCode === 553) {
    return new MailDeliveryError('invalid-recipient', message, true)
  }
  if (responseCode && responseCode >= 500) {
    return new MailDeliveryError('permanent', message, true)
  }
  return new MailDeliveryError('temporary', message, false)
}


export type MailSendAsInput = {
  fromName: string
  /** Forced equal to the sender identity address — never client input. */
  fromAddress: string
  to: string[]
  cc: string[]
  subject: string
  text: string
  /**
   * Rendered HTML alternative (S1/S2): the B&W letterhead shell around
   * the same words. Absent when the render failed — the send is
   * text-only then, never blocked.
   */
  html?: string
  /** Worker-generated `<uuid@modula.digital>`; stored before sending. */
  messageId: string
  inReplyTo?: string | null
  references?: string | null
  /**
   * The decrypted mailbox password. The caller owns the Buffer and zeroes
   * it after sendMail settles; this function only borrows it for the
   * transport auth (nodemailer needs a string, so a transient string copy
   * exists until GC — it is never logged or stored).
   */
  password: Buffer
}

/** Test seam: builds the SMTP transport for a `{user, pass}` pair. */
export type SendAsTransportFactory = (auth: {user: string; pass: string}) => Transporter

/**
 * Display-name sanitiser for the forced From header (DESIGN.md §5): no
 * CR/LF, quotes, angle brackets or control characters can smuggle a second
 * header or a different address in; nodemailer quotes the rest.
 */
export function sanitizeDisplayName(name: string): string {
  return name.replace(/[\r\n"<>]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

/**
 * Default send-as transport (DESIGN.md §3): SMTP submission to the
 * configured SMTP host (MODULA_SMTP_HOST, default mail.modula.digital)
 * on port 587, authenticated as the user's own mailbox. The submission
 * host follows MODULA_SMTP_HOST — not the IMAP host — so a deploy-time
 * host flip moves both SMTP send paths together. Port 587 stays fixed:
 * this is user-mailbox submission, unlike the transactional path, which
 * may point at a relay on another port.
 */
export function createDefaultSendAsTransport(config: WorkerConfig, auth: {user: string; pass: string}): Transporter {
  return nodemailer.createTransport({
    host: config.smtpHost,
    port: 587,
    secure: false,
    requireTLS: true,
    tls: {
      rejectUnauthorized: true,
    },
    auth,
  })
}

/**
 * Send-as SMTP send (DESIGN.md §3): authenticated as the user's own
 * mailbox on the submission port, forced From/Reply-To, worker-generated
 * Message-ID, multipart/alternative (text first) when the HTML render
 * is present, text-only otherwise. The worker NEVER falls back to the
 * system SMTP account for a send-as message.
 */
export async function sendSendAsMail(
  config: WorkerConfig,
  input: MailSendAsInput,
  deps: {createTransport?: SendAsTransportFactory} = {},
): Promise<MailTransportResult> {
  const auth = {user: input.fromAddress, pass: input.password.toString('utf8')}
  const transporter = deps.createTransport?.(auth) ?? createDefaultSendAsTransport(config, auth)

  try {
    const result = await transporter.sendMail({
      from: {name: sanitizeDisplayName(input.fromName), address: input.fromAddress},
      to: input.to,
      cc: input.cc.length > 0 ? input.cc : undefined,
      replyTo: input.fromAddress,
      messageId: input.messageId,
      inReplyTo: input.inReplyTo ?? undefined,
      references: input.references ?? undefined,
      subject: input.subject,
      text: input.text,
      ...(input.html ? {html: input.html} : {}),
    })
    return {providerMessageId: String(result.messageId ?? input.messageId)}
  } catch (error) {
    throw classifySmtpError(error)
  }
}

export function sanitizeFailureMessage(message: string): string {
  return message
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/([?&](?:token|code|verificationToken|recoveryToken)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, 300)
}
