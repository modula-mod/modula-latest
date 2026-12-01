import nodemailer, {type Transporter} from 'nodemailer'
import type {WorkerConfig} from '../config.js'

export type MailTransportInput = {
  to: string
  subject: string
  text: string
  html: string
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
    return {providerMessageId: `log:${Date.now()}`}
  }

  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    requireTLS: config.smtpRequireTls,
    tls: {
      rejectUnauthorized: config.smtpTlsRejectUnauthorized,
    },
    auth: {
      user: config.smtpUser,
      pass: config.smtpPassword,
    },
  })

  try {
    const result = await transporter.sendMail({
      from: config.mailFrom,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
    })
    return {providerMessageId: String(result.messageId ?? `smtp:${Date.now()}`)}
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
 * Send-as SMTP send (DESIGN.md §3): authenticated as the user's own
 * mailbox on the submission port, forced From/Reply-To, worker-generated
 * Message-ID, plain text only (no HTML alternative in v1). The worker
 * NEVER falls back to the system SMTP account for a send-as message.
 */
export async function sendSendAsMail(
  config: WorkerConfig,
  input: MailSendAsInput,
  deps: {createTransport?: SendAsTransportFactory} = {},
): Promise<MailTransportResult> {
  const auth = {user: input.fromAddress, pass: input.password.toString('utf8')}
  const transporter =
    deps.createTransport?.(auth) ??
    nodemailer.createTransport({
      host: config.mailImapHost,
      port: 587,
      secure: false,
      requireTLS: true,
      tls: {
        rejectUnauthorized: true,
      },
      auth,
    })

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
