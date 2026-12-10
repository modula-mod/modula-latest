import {createHash} from 'node:crypto'
import type {Kysely, Transaction} from 'kysely'
import {sql} from 'kysely'
import type {AppConfig} from '../config/index.js'
import type {Database} from '../database/types.js'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import type {MailMessage, QueuedMailJob} from './contract.js'
import {
  DEFAULT_MAIL_WORDMARK_URL,
  isMailTemplateId,
} from './contract.js'
import {mailValidationError} from './errors.js'
import {renderMailTemplate} from './templates.js'

type MailWriteDb = Kysely<Database> | Transaction<Database>

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

export class MailService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
  ) {}

  verificationUrl(_email: string, token: string): string {
    const url = new URL(this.config.publicWebUrl)
    url.pathname = '/verify-email'
    url.search = ''
    url.searchParams.set('t', token)
    return url.toString()
  }

  passwordResetUrl(token: string): string {
    const url = new URL(this.config.publicWebUrl)
    url.pathname = '/reset-password'
    url.search = ''
    url.searchParams.set('t', token)
    return url.toString()
  }

  accountUrl(): string {
    const url = new URL(this.config.publicWebUrl)
    url.pathname = '/settings/account'
    return url.toString()
  }

  securityUrl(): string {
    const url = new URL(this.config.publicWebUrl)
    url.pathname = '/settings/security'
    return url.toString()
  }

  signInUrl(): string {
    const url = new URL(this.config.publicWebUrl)
    url.pathname = '/sign-in'
    return url.toString()
  }

  modulaMailUrl(): string {
    const url = new URL(this.config.publicWebUrl)
    url.pathname = '/settings/account/modula-mail'
    return url.toString()
  }

  async queue(message: MailMessage): Promise<QueuedMailJob> {
    return this.db.transaction().execute(trx => this.queueInTransaction(trx, message))
  }

  async queueInTransaction(db: Transaction<Database>, message: MailMessage): Promise<QueuedMailJob> {
    return insertMailJob(db, this.config, message)
  }

  async queueVerification(
    db: Transaction<Database>,
    input: {
      accountId: string
      email: string
      displayName: string
      handle?: string
      code: string
      expiresAt: Date
      correlationId?: string
    },
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'verification-code',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        handle: input.handle ?? '',
        actionUrl: this.signInUrl(),
        code: input.code,
        expiresIn: expiresIn(input.expiresAt),
      },
    })
  }

  async queueWelcome(
    db: Transaction<Database>,
    input: {
      accountId: string
      email: string
      displayName: string
      handle?: string
      correlationId?: string
    },
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'welcome',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        handle: input.handle ?? '',
      },
    })
  }

  async queuePasswordlessLogin(
    db: Transaction<Database>,
    input: {
      accountId: string
      email: string
      displayName: string
      handle?: string
      code: string
      expiresAt: Date
      correlationId?: string
    },
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'passwordless-login',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        handle: input.handle ?? '',
        actionUrl: this.signInUrl(),
        code: input.code,
        expiresIn: expiresIn(input.expiresAt),
      },
    })
  }

  async queuePasswordReset(
    db: Transaction<Database>,
    input: {
      accountId: string
      email: string
      displayName: string
      handle?: string
      token: string
      expiresAt: Date
      correlationId?: string
    },
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'password-reset',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        handle: input.handle ?? '',
        actionUrl: this.passwordResetUrl(input.token),
        expiresIn: expiresIn(input.expiresAt),
      },
    })
  }

  async queuePasswordChanged(
    db: Transaction<Database>,
    input: {accountId: string; email: string; displayName: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'password-changed',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        actionUrl: this.securityUrl(),
      },
    })
  }

  async queuePasskeyAdded(
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueSecurityAlert('passkey-added', input, this.securityUrl())
  }

  async queuePasskeyRemoved(
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueSecurityAlert('passkey-removed', input, this.securityUrl())
  }

  async queueRecoveryUsed(
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueSecurityAlert('recovery-code-used', input, this.securityUrl())
  }

  async queueSessionsRevoked(
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueSecurityAlert('sessions-revoked', input, this.securityUrl())
  }

  async queueMailForwardingChanged(
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueSecurityAlert('forwarding-changed', input, this.modulaMailUrl())
  }

  async queueAuthenticatorEnabled(
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueSecurityAlert('authenticator-enabled', input, this.securityUrl())
  }

  async queueAuthenticatorDisabled(
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueSecurityAlert('authenticator-disabled', input, this.securityUrl())
  }

  async queueModulaMailActivated(
    input: {
      accountId: string
      email: string
      displayName: string
      handle?: string
      mailAddress: string
      correlationId?: string
    },
  ): Promise<QueuedMailJob> {
    return this.queue({
      templateId: 'modula-mail-activated',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        handle: input.handle ?? '',
        mailAddress: input.mailAddress,
        actionUrl: this.modulaMailUrl(),
      },
    })
  }

  async queueNewSignIn(
    input: {accountId: string; email: string; displayName: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queue({
      templateId: 'new-sign-in',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        actionUrl: this.securityUrl(),
      },
    })
  }

  async queueEmailChanged(
    db: Transaction<Database>,
    input: {accountId: string; email: string; displayName: string; correlationId?: string},
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'contact-email-changed',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        actionUrl: this.accountUrl(),
      },
    })
  }

  async queueInvite(
    db: Transaction<Database>,
    input: {
      email: string
      displayName?: string
      actionUrl: string
      expiresAt: Date
      explanation?: string
      correlationId?: string
    },
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'invite',
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName ?? 'there',
        actionUrl: input.actionUrl,
        expiresIn: expiresIn(input.expiresAt),
        explanation: input.explanation ?? 'A Modula invitation was issued for this email address.',
      },
    })
  }

  async queueAccountDeletion(
    db: Transaction<Database>,
    input: {
      accountId: string
      email: string
      displayName: string
      title: string
      explanation: string
      correlationId?: string
    },
  ): Promise<QueuedMailJob> {
    return this.queueInTransaction(db, {
      templateId: 'account-deletion-requested',
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        title: input.title,
        explanation: input.explanation,
        actionUrl: this.accountUrl(),
      },
    })
  }

  async summary(): Promise<{
    queued: number
    sending: number
    sent: number
    failed: number
    retrying: number
    deadLetter: number
  }> {
    const rows = await this.db
      .selectFrom('greenfield_mail_jobs')
      .select(['status', sql<string>`count(*)`.as('count')])
      .groupBy('status')
      .execute()
    const counts = new Map(rows.map(row => [row.status, Number(row.count)]))
    return {
      queued: counts.get('queued') ?? 0,
      sending: counts.get('sending') ?? 0,
      sent: counts.get('sent') ?? 0,
      failed: counts.get('failed') ?? 0,
      retrying: counts.get('retrying') ?? 0,
      deadLetter: counts.get('dead-letter') ?? 0,
    }
  }

  private async queueSecurityAlert(
    templateId: Extract<
      MailMessage['templateId'],
      | 'passkey-added'
      | 'passkey-removed'
      | 'authenticator-enabled'
      | 'authenticator-disabled'
      | 'recovery-code-used'
      | 'sessions-revoked'
      | 'forwarding-changed'
    >,
    input: {accountId: string; email: string; displayName: string; handle?: string; correlationId?: string},
    actionUrl: string,
  ): Promise<QueuedMailJob> {
    return this.queue({
      templateId,
      recipientAccountId: input.accountId,
      to: input.email,
      locale: 'en',
      correlationId: input.correlationId,
      variables: {
        displayName: input.displayName,
        handle: input.handle ?? '',
        actionUrl,
      },
    })
  }
}

/** The Message-ID for a mail job, generated once at enqueue and persisted on the
 *  job row (provider_message_id). Every delivery attempt reuses it, so a retry
 *  after a post-SMTP crash carries the same Message-ID and the recipient's
 *  server / threading can dedupe the copies. */
function newMailMessageId(): string {
  return `<${uuidv7()}@modula.digital>`
}

async function insertMailJob(db: MailWriteDb, config: AppConfig, message: MailMessage): Promise<QueuedMailJob> {
  const to = normalizeEmail(message.to)
  if (!to) throw mailValidationError('Valid mail recipient required')
  if (!isMailTemplateId(message.templateId)) throw mailValidationError('Known mail template required')
  const now = new Date()
  const mailJobId = `mail-${uuidv7()}`
  const rendered = renderMailTemplate(message, {
    supportEmail: config.mailSupportEmail,
    publicWebUrl: config.publicWebUrl,
    wordmarkUrl: config.mailWordmarkUrl ?? DEFAULT_MAIL_WORDMARK_URL,
  })
  const recipientDomain = to.split('@')[1] ?? 'unknown'
  const recipientSafe = maskRecipient(to)

  await db
    .insertInto('greenfield_mail_jobs')
    .values({
      mail_job_id: mailJobId,
      template_id: message.templateId,
      recipient_account_id: message.recipientAccountId ?? null,
      recipient_address: to,
      recipient_hash: hashRecipient(to),
      recipient_domain: recipientDomain,
      recipient_safe: recipientSafe,
      locale: message.locale || 'en',
      variables: jsonb(message.variables),
      subject: rendered.subject,
      text_body: rendered.textBody,
      html_body: rendered.htmlBody,
      status: 'queued',
      attempt_count: 0,
      maximum_attempts: 4,
      provider_message_id: newMailMessageId(),
      failure_category: null,
      failure_message: null,
      correlation_id: message.correlationId ?? null,
      available_at: now,
      queued_at: now,
      sending_at: null,
      sent_at: null,
      failed_at: null,
      dead_lettered_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute()

  await db
    .insertInto('background_jobs')
    .values({
      id: `job-${mailJobId}`,
      job_type: 'mail.deliver',
      payload: jsonb({mailJobId, templateId: message.templateId, correlationId: message.correlationId ?? null}),
      status: 'QUEUED',
      action: 'mail.deliver',
      trace_id: message.correlationId ?? mailJobId,
      priority: 20,
      available_at: now,
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: 0,
      maximum_attempts: 4,
      last_error: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
    })
    .execute()

  return {
    mailJobId,
    templateId: message.templateId,
    recipientSafe,
    recipientDomain,
    status: 'queued',
  }
}

export type InMailSendJobInput = {
  senderAccountId: string
  senderMailIdentityId: string
  inmailConversationId: string
  inmailMessageId: string
  /** First `to` address; the full recipient lists live on the mail sidecar. */
  to: string
  subject: string
  textBody: string
  correlationId?: string
}

/**
 * Send-as mail job (DESIGN.md §3): the API inserts the greenfield_mail_jobs
 * row (template 'inmail-send', sender columns set) and the background_jobs
 * (`mail.deliver`) row in the caller's transaction — the same pattern as
 * insertMailJob for transactional mail, so the message row and its send job
 * commit atomically. No template is rendered: subject/body are the user's
 * own words. `html_body` stays empty — v1 is plain text only.
 */
export async function insertInMailSendJob(
  db: Transaction<Database>,
  input: InMailSendJobInput,
): Promise<QueuedMailJob> {
  const to = normalizeEmail(input.to)
  if (!to) throw mailValidationError('Valid mail recipient required')
  const now = new Date()
  const mailJobId = `mail-${uuidv7()}`
  const recipientDomain = to.split('@')[1] ?? 'unknown'
  const recipientSafe = maskRecipient(to)

  await db
    .insertInto('greenfield_mail_jobs')
    .values({
      mail_job_id: mailJobId,
      template_id: 'inmail-send',
      recipient_account_id: null,
      recipient_address: to,
      recipient_hash: hashRecipient(to),
      recipient_domain: recipientDomain,
      recipient_safe: recipientSafe,
      locale: 'en',
      variables: jsonb({}),
      subject: input.subject,
      text_body: input.textBody,
      html_body: '',
      status: 'queued',
      attempt_count: 0,
      maximum_attempts: 4,
      provider_message_id: newMailMessageId(),
      failure_category: null,
      failure_message: null,
      correlation_id: input.correlationId ?? null,
      sender_account_id: input.senderAccountId,
      sender_mail_identity_id: input.senderMailIdentityId,
      inmail_conversation_id: input.inmailConversationId,
      inmail_message_id: input.inmailMessageId,
      available_at: now,
      queued_at: now,
      sending_at: null,
      sent_at: null,
      failed_at: null,
      dead_lettered_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute()

  await db
    .insertInto('background_jobs')
    .values({
      id: `job-${mailJobId}`,
      job_type: 'mail.deliver',
      payload: jsonb({mailJobId, templateId: 'inmail-send', correlationId: input.correlationId ?? null}),
      status: 'QUEUED',
      action: 'mail.deliver',
      trace_id: input.correlationId ?? mailJobId,
      priority: 20,
      available_at: now,
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: 0,
      maximum_attempts: 4,
      last_error: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
    })
    .execute()

  return {
    mailJobId,
    templateId: 'inmail-send',
    recipientSafe,
    recipientDomain,
    status: 'queued',
  }
}

export type NewsroomMailJobInput = {
  /** The recipient's verified email address. */
  to: string
  recipientAccountId: string
  /** The rendered edition (API-side render, already conformance-checked by the caller). */
  subject: string
  textBody: string
  htmlBody: string
  /** The edition id — the audit trail for the email leg (NEWSROOM-DESIGN.md §4). */
  correlationId: string
  /** Scheduled send time; the job is not picked up before this. Defaults to now. */
  availableAt?: Date
}

/**
 * Newsroom mail job (NEWSROOM-DESIGN.md §4): the fan-out inserts one
 * greenfield_mail_jobs row per recipient with template id 'newsroom-send'
 * and a background_jobs (`mail.deliver`) row in the caller's transaction —
 * the same pattern as insertMailJob for transactional mail, so the send is
 * durably queued before the API answers. No template is rendered here: the
 * subject/bodies are the edition's render, produced by the caller through
 * the real render path and refused there if it fails design conformance.
 * The worker sends the stored bodies with the personalised sender
 * (MODULA_MAIL_FROM_PERSONALISED) because 'newsroom-send' is in
 * PERSONALISED_MAIL_TEMPLATE_IDS.
 */
export async function insertNewsroomMailJob(
  db: Transaction<Database>,
  input: NewsroomMailJobInput,
): Promise<QueuedMailJob> {
  const to = normalizeEmail(input.to)
  if (!to) throw mailValidationError('Valid mail recipient required')
  const now = new Date()
  const availableAt = input.availableAt ?? now
  const mailJobId = `mail-${uuidv7()}`
  const recipientDomain = to.split('@')[1] ?? 'unknown'
  const recipientSafe = maskRecipient(to)

  await db
    .insertInto('greenfield_mail_jobs')
    .values({
      mail_job_id: mailJobId,
      template_id: 'newsroom-send',
      recipient_account_id: input.recipientAccountId,
      recipient_address: to,
      recipient_hash: hashRecipient(to),
      recipient_domain: recipientDomain,
      recipient_safe: recipientSafe,
      locale: 'en',
      variables: jsonb({}),
      subject: input.subject,
      text_body: input.textBody,
      html_body: input.htmlBody,
      status: 'queued',
      attempt_count: 0,
      maximum_attempts: 4,
      provider_message_id: newMailMessageId(),
      failure_category: null,
      failure_message: null,
      correlation_id: input.correlationId,
      available_at: availableAt,
      queued_at: now,
      sending_at: null,
      sent_at: null,
      failed_at: null,
      dead_lettered_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute()

  await db
    .insertInto('background_jobs')
    .values({
      id: `job-${mailJobId}`,
      job_type: 'mail.deliver',
      payload: jsonb({mailJobId, templateId: 'newsroom-send', correlationId: input.correlationId}),
      status: 'QUEUED',
      action: 'mail.deliver',
      trace_id: input.correlationId,
      priority: 20,
      available_at: availableAt,
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: 0,
      maximum_attempts: 4,
      last_error: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
    })
    .execute()

  return {
    mailJobId,
    templateId: 'newsroom-send',
    recipientSafe,
    recipientDomain,
    status: 'queued',
  }
}

/**
 * Repair trigger for a missing/revoked/undecryptable mailbox credential
 * (DESIGN.md §3): enqueues `mail.identity.rotate-credential` (payload
 * carries the identity id only — never an address or secret). Best-effort
 * from the 409 path: a failed enqueue must not mask the 409, so callers
 * swallow errors from this helper.
 */
export async function enqueueRotateCredentialJob(
  db: ModulaDb | Transaction<Database>,
  mailIdentityId: string,
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('background_jobs')
    .values({
      id: `job-mail-rotate-${uuidv7()}`,
      job_type: 'mail.identity.rotate-credential',
      payload: jsonb({mailIdentityId}),
      status: 'QUEUED',
      action: 'mail.identity.rotate-credential',
      trace_id: mailIdentityId,
      priority: 5,
      available_at: now,
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: 0,
      maximum_attempts: 3,
      last_error: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
    })
    .execute()
}

export function normalizeEmail(value: string): string | null {
  const email = value.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null
  if (email.length > 320) return null
  return email
}

function hashRecipient(email: string): string {
  return createHash('sha256').update(email).digest('hex')
}

function maskRecipient(email: string): string {
  const [local = '', domain = 'unknown'] = email.split('@')
  const prefix = local.slice(0, 2)
  return `${prefix}${local.length > 2 ? '***' : '*'}@${domain}`
}

function expiresIn(expiresAt: Date): string {
  const millis = Math.max(0, expiresAt.getTime() - Date.now())
  if (millis <= 90 * 60_000) {
    const minutes = Math.max(1, Math.ceil(millis / 60_000))
    return minutes === 1 ? 'This code expires in 1 minute.' : `This code expires in ${minutes} minutes.`
  }
  const hours = Math.max(1, Math.ceil(millis / 3_600_000))
  return hours === 1 ? 'This link expires in 1 hour.' : `This link expires in ${hours} hours.`
}

export function displayNameFromIdentityMetadata(metadata: unknown, fallback: string): string {
  if (metadata && typeof metadata === 'object' && 'displayName' in metadata) {
    const displayName = (metadata as {displayName?: unknown}).displayName
    if (typeof displayName === 'string' && displayName.trim()) return displayName.trim()
  }
  return fallback
}
