import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {WorkerConfig} from '../config.js'
import type {MailFailureCategory, ModulaWorkerDb} from '../database.js'
import {PermanentJobError, TransientJobError} from '../jobs/errors.js'
import {decryptMailboxSecret, MailboxCredentialUnavailableError, zeroBuffer} from './credential-crypto.js'
import {
  classifySmtpError,
  MailDeliveryError,
  sanitizeFailureMessage,
  sendSendAsMail,
  sendTransactionalMail,
  type SendAsTransportFactory,
} from './transport.js'
import {renderInMailSend, splitInMailQuote} from '../newsroom/inmail-send.js'

type MailDeliverPayload = {
  mailJobId?: unknown
}

export type MailDeliverDeps = {
  createSendAsTransport?: SendAsTransportFactory
  /** Optional structured log sink (the job runner's pino log); the render-fallback warn goes here. */
  log?: {warn(fields: Record<string, unknown>, message: string): void}
}

type ClaimedMailJob = {
  mail_job_id: string
  template_id: string
  recipient_address: string
  subject: string
  text_body: string
  html_body: string
  attempt_count: number
  maximum_attempts: number
  provider_message_id: string | null
  sender_account_id: string | null
  sender_mail_identity_id: string | null
  inmail_conversation_id: string | null
  inmail_message_id: string | null
}

export async function handleMailDeliver(
  db: ModulaWorkerDb,
  config: WorkerConfig,
  payload: unknown,
  deps: MailDeliverDeps = {},
): Promise<void> {
  const mailJobId = (payload as MailDeliverPayload | null)?.mailJobId
  if (typeof mailJobId !== 'string' || !mailJobId) {
    throw new PermanentJobError('VALIDATION_FAILED', 'mail.deliver payload missing mailJobId')
  }

  const now = new Date()
  const claimed = await sql<ClaimedMailJob>`
    UPDATE greenfield_mail_jobs
    SET
      status = 'sending',
      sending_at = ${now},
      attempt_count = attempt_count + 1,
      updated_at = ${now}
    WHERE mail_job_id = ${mailJobId}
      AND status IN ('queued', 'failed', 'retrying')
    RETURNING mail_job_id, template_id, recipient_address, subject, text_body, html_body, attempt_count, maximum_attempts, provider_message_id, sender_account_id, sender_mail_identity_id, inmail_conversation_id, inmail_message_id
  `.execute(db)
  const job = claimed.rows[0]
  if (!job) {
    const existing = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['status'])
      .where('mail_job_id', '=', mailJobId)
      .executeTakeFirst()
    if (!existing) throw new PermanentJobError('VALIDATION_FAILED', 'mail job not found')
    // A claim miss on a live job means another delivery attempt is already
    // in flight (the row is `sending`, or a concurrent claim won the race).
    // The dispatch must retry, not succeed silently: a silent return
    // strands the mail job — on 2026-12-01 a second dispatch for
    // mail-01a231e9 resolved while the first attempt was still hanging on a
    // blocked SMTP connect, and nothing ever delivered the job. Already
    // delivered / terminal jobs are a genuine no-op: the mail is sent or
    // will never send, so a duplicate dispatch succeeds.
    if (existing.status === 'sent' || existing.status === 'dead-letter') return
    throw new TransientJobError(
      'MAIL_DELIVERY_ALREADY_IN_PROGRESS',
      `mail job ${mailJobId} is already being delivered (status ${existing.status})`,
    )
  }

  // The Message-ID is fixed for the life of the job: it is generated once
  // at enqueue and persisted on the job row. A legacy row that predates
  // that (provider_message_id still NULL) gets one generated here and
  // persisted BEFORE any send, so every attempt — including a lease-reaper
  // retry after a crash that happened after SMTP accepted the message —
  // reuses the same Message-ID and recipients can dedupe the copies.
  if (!job.provider_message_id) {
    job.provider_message_id = `<${randomUUID()}@modula.digital>`
    await db
      .updateTable('greenfield_mail_jobs')
      .set({provider_message_id: job.provider_message_id, updated_at: new Date()})
      .where('mail_job_id', '=', mailJobId)
      .execute()
  }

  // Send-as branch (DESIGN.md §3): the job names a sender mailbox instead
  // of the system SMTP account. The transactional path below is untouched
  // for jobs without sender columns.
  if (job.sender_mail_identity_id) {
    await handleSendAsMail(db, config, job, job.sender_mail_identity_id, deps)
    return
  }

  try {
    const result = await sendTransactionalMail(config, {
      to: job.recipient_address,
      subject: job.subject,
      text: job.text_body,
      html: job.html_body,
      templateId: job.template_id,
      messageId: job.provider_message_id,
    })
    await db
      .updateTable('greenfield_mail_jobs')
      .set({
        status: 'sent',
        provider_message_id: result.providerMessageId,
        failure_category: null,
        failure_message: null,
        sent_at: new Date(),
        updated_at: new Date(),
      })
      .where('mail_job_id', '=', mailJobId)
      .execute()
  } catch (error) {
    const classified =
      error instanceof MailDeliveryError
        ? error
        : new MailDeliveryError('temporary', sanitizeFailureMessage(error instanceof Error ? error.message : String(error)), false)
    const exhausted = classified.permanent || job.attempt_count >= job.maximum_attempts
    const failedAt = new Date()
    await db
      .updateTable('greenfield_mail_jobs')
      .set({
        status: exhausted ? 'dead-letter' : 'retrying',
        failure_category: classified.category as MailFailureCategory,
        failure_message: classified.message,
        failed_at: failedAt,
        dead_lettered_at: exhausted ? failedAt : null,
        updated_at: failedAt,
      })
      .where('mail_job_id', '=', mailJobId)
      .execute()

    if (exhausted) {
      throw new PermanentJobError(mailPermanentCode(classified.category), classified.message)
    }
    throw new TransientJobError(mailTransientCode(classified.category), classified.message)
  }
}

type SendAsSidecarThreading = {
  in_reply_to: string | null
  references_header: string | null
  thread_root_message_id: string | null
}

/**
 * Send-time threading for a send-as reply: re-reads the parent message
 * (via `reply_to_message_id`) and takes its provider Message-ID when it
 * exists now, even though it was NULL at queue time. The API freezes
 * In-Reply-To from the thread's latest sidecar when the reply is queued;
 * when the parent itself has not been sent yet its Message-ID is still
 * NULL, so the reply would ship with an empty In-Reply-To (the 15:37
 * duplicate: the second "Hi" threaded only via the root). By send time
 * the parent's provider id exists — the worker stores it before sending
 * — so the re-read fixes the common case. Falls back to the queued
 * headers when the parent has no sidecar or no Message-ID yet (compose,
 * or a parent still unsent): the send still goes out, and the next reply
 * in the thread re-resolves from the corrected sidecar.
 */
async function resolveSendTimeThreading(
  db: ModulaWorkerDb,
  messageId: string | null,
  queued: SendAsSidecarThreading,
): Promise<SendAsSidecarThreading> {
  if (!messageId) return queued
  const parentLink = await db
    .selectFrom('greenfield_conversation_messages')
    .select('reply_to_message_id')
    .where('message_id', '=', messageId)
    .executeTakeFirst()
  const parentId = parentLink?.reply_to_message_id
  if (!parentId) return queued
  const parent = await db
    .selectFrom('greenfield_mail_messages')
    .select(['rfc822_message_id', 'references_header', 'thread_root_message_id'])
    .where('message_id', '=', parentId)
    .executeTakeFirst()
  if (!parent) return queued
  const parentMessageId = parent.rfc822_message_id
  const ids = [
    ...(queued.references_header ? queued.references_header.split(/\s+/).filter(Boolean) : []),
    ...(parent.references_header ? parent.references_header.split(/\s+/).filter(Boolean) : []),
    ...(parentMessageId ? [parentMessageId] : []),
  ]
  const deduped = [...new Set(ids)]
  return {
    in_reply_to: parentMessageId ?? queued.in_reply_to,
    references_header: deduped.length > 0 ? deduped.join(' ').slice(0, 4000) : null,
    thread_root_message_id: queued.thread_root_message_id ?? parent.thread_root_message_id ?? parentMessageId,
  }
}

/**
 * Send-as delivery (DESIGN.md §3/§5): decrypt the sender's mailbox
 * password in worker memory only, send authenticated as the user's own
 * address with a forced From, and record the outcome on both the job row
 * and the In-Mail message so failures stay visible in the thread.
 */
async function handleSendAsMail(
  db: ModulaWorkerDb,
  config: WorkerConfig,
  job: ClaimedMailJob,
  mailIdentityId: string,
  deps: MailDeliverDeps,
): Promise<void> {
  const mailJobId = job.mail_job_id

  const failMessage = async (reason: string): Promise<void> => {
    if (!job.inmail_message_id) return
    await db
      .updateTable('greenfield_conversation_messages')
      .set({send_status: 'failed', send_error: reason})
      .where('message_id', '=', job.inmail_message_id)
      .execute()
  }

  const failJob = async (category: MailFailureCategory, message: string): Promise<void> => {
    const failedAt = new Date()
    await db
      .updateTable('greenfield_mail_jobs')
      .set({
        status: 'dead-letter',
        failure_category: category,
        failure_message: message,
        failed_at: failedAt,
        dead_lettered_at: failedAt,
        updated_at: failedAt,
      })
      .where('mail_job_id', '=', mailJobId)
      .execute()
  }

  // Layer-2 isolation (DESIGN.md §5): the worker re-resolves the identity
  // and account from the database and re-checks state before touching the
  // network, so a forged payload can never send as another user's mailbox.
  // No SMTP attempt and no repair job here — the identity is fine (or
  // absent); the job itself is wrong.
  const identity = await db
    .selectFrom('greenfield_mail_identities')
    .select(['mail_identity_id', 'account_id', 'address', 'state'])
    .where('mail_identity_id', '=', mailIdentityId)
    .where('released_at', 'is', null)
    .executeTakeFirst()
  if (!identity || identity.state !== 'active' || identity.account_id !== job.sender_account_id) {
    await failJob('authentication', 'Your mailbox needs reconnecting')
    await failMessage('Authentication failed — your mailbox needs reconnecting')
    throw new PermanentJobError('SMTP_AUTHENTICATION_FAILED', 'Send-as identity does not belong to the sender')
  }

  const credential = await db
    .selectFrom('greenfield_mailbox_credentials')
    .select(['credential_id', 'encrypted_secret', 'encryption_key_version'])
    .where('mail_identity_id', '=', identity.mail_identity_id)
    .where('credential_kind', '=', 'imap_smtp_password')
    .where('revoked_at', 'is', null)
    .executeTakeFirst()
  if (!credential || !credential.encrypted_secret || credential.encryption_key_version === null) {
    await failJob('authentication', 'Your mailbox needs reconnecting')
    await failMessage('Authentication failed — your mailbox needs reconnecting')
    await enqueueRotateCredentialJob(db, identity.mail_identity_id)
    throw new PermanentJobError('SMTP_AUTHENTICATION_FAILED', 'No usable mailbox credential for send-as')
  }
  const storedVersion = Number(credential.encryption_key_version)
  if (!Number.isInteger(storedVersion)) {
    await failJob('authentication', 'Your mailbox needs reconnecting')
    await failMessage('Authentication failed — your mailbox needs reconnecting')
    await enqueueRotateCredentialJob(db, identity.mail_identity_id)
    throw new PermanentJobError('SMTP_AUTHENTICATION_FAILED', 'Stored mailbox credential has an invalid encryption key version')
  }

  const sidecar = job.inmail_message_id
    ? await db
        .selectFrom('greenfield_mail_messages')
        .select(['to_addresses', 'cc_addresses', 'from_display_name', 'in_reply_to', 'references_header', 'thread_root_message_id'])
        .where('message_id', '=', job.inmail_message_id)
        .executeTakeFirst()
    : undefined
  if (!sidecar) {
    await failJob('permanent', 'Delivery failed — please try again later')
    await failMessage('Delivery failed — please try again later')
    throw new PermanentJobError('SMTP_PERMANENT_FAILURE', 'Send-as message is missing its mail record')
  }

  // Send-time threading: the parent's provider Message-ID may not have
  // existed when this reply was queued. Re-resolve it now (see
  // resolveSendTimeThreading) and persist the computed headers with the
  // Message-ID below, so the stored sidecar matches what was sent.
  const sendThreading = await resolveSendTimeThreading(db, job.inmail_message_id, sidecar)

  let password: Buffer | null = null
  try {
    try {
      password = decryptMailboxSecret(config.mailboxCredentialKeysByVersion, credential.encrypted_secret, storedVersion)
    } catch (error) {
      if (error instanceof MailboxCredentialUnavailableError) {
        await failJob('authentication', 'Your mailbox needs reconnecting')
        await failMessage('Authentication failed — your mailbox needs reconnecting')
        await enqueueRotateCredentialJob(db, identity.mail_identity_id)
        throw new PermanentJobError('SMTP_AUTHENTICATION_FAILED', 'Stored mailbox credential cannot be decrypted')
      }
      throw error
    }

    // The job's persisted Message-ID (generated once at enqueue, or by
    // the claim path for legacy rows) is reused on every attempt and
    // stored on the job + sidecar BEFORE sending, so replies thread
    // correctly even if the send itself fails — and a retry after a
    // post-SMTP crash re-sends under the same Message-ID, never a new one.
    const messageId = job.provider_message_id ?? `<${randomUUID()}@modula.digital>`
    const threadRoot = sendThreading.thread_root_message_id ?? messageId
    await db
      .updateTable('greenfield_mail_jobs')
      .set({provider_message_id: messageId, updated_at: new Date()})
      .where('mail_job_id', '=', mailJobId)
      .execute()
    await db
      .updateTable('greenfield_mail_messages')
      .set({
        rfc822_message_id: messageId,
        in_reply_to: sendThreading.in_reply_to,
        references_header: sendThreading.references_header,
        thread_root_message_id: threadRoot,
      })
      .where('message_id', '=', job.inmail_message_id!)
      .execute()
    await db
      .updateTable('greenfield_conversation_messages')
      .set({send_status: 'sending'})
      .where('message_id', '=', job.inmail_message_id!)
      .execute()

    // Outbound template (S1/S2): render the HTML shell around the queued
    // text at send time — the render is deterministic from text_body +
    // sender, like the worker-generated Message-ID already is. A render
    // failure must never block a send: fall back to text-only.
    // Phase 2: the render also produces the plain-text twin (the user's
    // ModulaMarkup markers stripped, D2), and that twin is what is sent
    // as the text part — so plain-text readers see clean words, not
    // `**bold**`. On a render failure the twin stays the queued body.
    let html: string | undefined
    let textBody = job.text_body
    try {
      const {text, quotedHistory} = splitInMailQuote(job.text_body)
      const rendered = renderInMailSend({
        senderName: sidecar.from_display_name ?? identity.address.split('@')[0] ?? identity.address,
        senderAddress: identity.address,
        subject: job.subject.trim() ? job.subject : '(No subject)',
        text,
        quotedHistory,
        webUrl: process.env.MODULA_PUBLIC_WEB_URL ?? 'https://modula.digital',
      })
      html = rendered.htmlBody
      textBody = rendered.textBody
    } catch (error) {
      // N4: this used to fail silently — the send fell back to
      // text-only with nothing in the logs. Warn, with only safe
      // error fields (never the message body). The fallback itself
      // is unchanged.
      deps.log?.warn(
        {operation: 'mail.deliver.inmail-render-fallback', mailJobId, error: error instanceof Error ? error.name : 'UnknownError'},
        'In-Mail render failed; sending text-only',
      )
      html = undefined
    }

    try {
      const result = await sendSendAsMail(
        config,
        {
          fromName: sidecar.from_display_name ?? identity.address.split('@')[0] ?? identity.address,
          fromAddress: identity.address,
          to: sidecar.to_addresses,
          cc: sidecar.cc_addresses,
          subject: job.subject,
          text: textBody,
          html,
          messageId,
          inReplyTo: sendThreading.in_reply_to,
          references: sendThreading.references_header,
          password,
        },
        {createTransport: deps.createSendAsTransport},
      )
      await db
        .updateTable('greenfield_mail_jobs')
        .set({
          status: 'sent',
          provider_message_id: result.providerMessageId,
          failure_category: null,
          failure_message: null,
          sent_at: new Date(),
          updated_at: new Date(),
        })
        .where('mail_job_id', '=', mailJobId)
        .execute()
      await db
        .updateTable('greenfield_conversation_messages')
        .set({send_status: 'sent', send_error: null})
        .where('message_id', '=', job.inmail_message_id!)
        .execute()
    } catch (error) {
      const classified =
        error instanceof MailDeliveryError ? error : classifySmtpError(error)
      const exhausted = classified.permanent || job.attempt_count >= job.maximum_attempts
      const reason = userFacingSendReason(classified.category)
      if (classified.category === 'authentication') {
        // Permanent by design (DESIGN.md §3): retrying a bad credential
        // cannot succeed. Also triggers the rotate-repair path.
        await failJob('authentication', 'Your mailbox needs reconnecting')
        await failMessage('Authentication failed — your mailbox needs reconnecting')
        await enqueueRotateCredentialJob(db, identity.mail_identity_id)
        throw new PermanentJobError('SMTP_AUTHENTICATION_FAILED', 'Send-as SMTP authentication failed')
      }
      if (exhausted) {
        await failJob(classified.category, reason)
        await failMessage(reason)
        throw new PermanentJobError(mailPermanentCode(classified.category), classified.message)
      }
      // Transient: the job retries via the existing retry path; the
      // message stays visibly queued (not failed) while delivery is
      // still in flight.
      const retryingAt = new Date()
      await db
        .updateTable('greenfield_mail_jobs')
        .set({
          status: 'retrying',
          failure_category: classified.category,
          failure_message: classified.message,
          failed_at: retryingAt,
          updated_at: retryingAt,
        })
        .where('mail_job_id', '=', mailJobId)
        .execute()
      await db
        .updateTable('greenfield_conversation_messages')
        .set({send_status: 'queued', send_error: null})
        .where('message_id', '=', job.inmail_message_id!)
        .execute()
      throw new TransientJobError(mailTransientCode(classified.category), classified.message)
    }
  } finally {
    // The decrypted password is zeroed immediately after sendMail settles.
    if (password) zeroBuffer(password)
  }
}

/**
 * Rotate-repair trigger (DESIGN.md §3): one `mail.identity.rotate-credential`
 * job per identity at a time — a second one is not queued while one is
 * already pending, so repeated auth failures cannot spam rotations.
 */
async function enqueueRotateCredentialJob(db: ModulaWorkerDb, mailIdentityId: string): Promise<void> {
  const now = new Date()
  const jobId = `job-mail-rotate-${randomUUID()}`
  await sql`
    INSERT INTO background_jobs (id, job_type, payload, status, action, trace_id, priority, available_at, attempt_count, maximum_attempts, created_at, updated_at)
    SELECT ${jobId}, 'mail.identity.rotate-credential', ${JSON.stringify({mailIdentityId})}::jsonb,
      'QUEUED', 'mail.identity.rotate-credential', ${mailIdentityId}, 5, ${now}, 0, 3, ${now}, ${now}
    WHERE NOT EXISTS (
      SELECT 1 FROM background_jobs
      WHERE job_type = 'mail.identity.rotate-credential'
        AND payload->>'mailIdentityId' = ${mailIdentityId}
        AND status IN ('QUEUED', 'RETRYING', 'LEASED', 'RUNNING')
    )
  `.execute(db)
}

/** Short user-facing reason for a failed send: no credential, token, or SMTP transcript. */
function userFacingSendReason(category: MailFailureCategory): string {
  if (category === 'authentication') return 'Authentication failed — your mailbox needs reconnecting'
  if (category === 'invalid-recipient') return 'A recipient address was rejected'
  return 'Temporary delivery problem — please try again later'
}

function mailPermanentCode(category: MailFailureCategory): 'SMTP_AUTHENTICATION_FAILED' | 'SMTP_INVALID_RECIPIENT' | 'SMTP_PERMANENT_FAILURE' {
  if (category === 'authentication') return 'SMTP_AUTHENTICATION_FAILED'
  if (category === 'invalid-recipient') return 'SMTP_INVALID_RECIPIENT'
  return 'SMTP_PERMANENT_FAILURE'
}

function mailTransientCode(category: MailFailureCategory): string {
  if (category === 'rate-limit') return 'SMTP_RATE_LIMITED'
  if (category === 'DNS') return 'SMTP_DNS_FAILURE'
  if (category === 'TLS') return 'SMTP_TLS_FAILURE'
  return 'SMTP_TEMPORARY_FAILURE'
}
