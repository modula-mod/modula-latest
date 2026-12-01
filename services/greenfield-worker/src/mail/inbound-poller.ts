import {createHash, randomUUID} from 'node:crypto'
import {mkdir, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {sql, type Transaction} from 'kysely'
import type {WorkerConfig} from '../config.js'
import type {Database, ModulaWorkerDb} from '../database.js'
import {PermanentJobError, TransientJobError} from '../jobs/errors.js'
import {decryptMailboxSecret, MailboxCredentialUnavailableError, zeroBuffer} from './credential-crypto.js'
import {
  createImapFlowClient,
  ImapAuthenticationError,
  ImapTransientError,
  type ImapFetchMessage,
  type InboundImapClient,
} from './imap-client.js'
import {
  applyAttachmentCaps,
  buildExcerpt,
  correspondentSet,
  correspondentSetsOverlap,
  InboundParseError,
  normalizeSubject,
  parseInboundMessage,
  type ParsedInboundMessage,
} from './inbound-parse.js'

/**
 * Inbound IMAP poller (DESIGN.md §2, §4.3, §4.4).
 *
 * - Sweeper: every 60 s (main loop), active identities whose last poll is
 *   older than the effective interval (60 s, jittered ±15 s; auth failures
 *   back off to 5 min, then 15 min) get one `mail.inbound.poll` job each.
 *   Identities with no usable encrypted credential are skipped silently —
 *   the ~20 pre-rotation identities cannot be polled until rotated, and
 *   that is expected, not a failure.
 * - Poll job: decrypt the credential in memory (zeroed afterwards) → IMAPS
 *   → UID-window fetch → parse → one transaction per message → sync state.
 *   The server is the source of truth: the poller never deletes, moves, or
 *   flags mail, and never sets `\Seen` (imapflow fetches with BODY.PEEK).
 * - The poller never logs a password, an address list, or a message body.
 *   Job payloads carry the identity id only.
 */

export const INBOUND_POLL_JOB_TYPE = 'mail.inbound.poll'
export const INBOUND_MAIL_SWEEP_INTERVAL_MS = 60_000
export const INBOUND_POLL_JITTER_MS = 15_000
export const MAX_MESSAGES_PER_POLL = 50
export const FIRST_POLL_MAX_MESSAGES = 100
export const FIRST_POLL_MAX_AGE_DAYS = 30
export const SUBJECT_MAX_CHARS = 180

const BACKOFF_AFTER_ONE_FAILURE_MS = 5 * 60_000
const BACKOFF_AFTER_MANY_FAILURES_MS = 15 * 60_000

/** DESIGN.md §2: 60 s → 5 min after one failure → 15 min after two or more. */
export function effectivePollIntervalMs(consecutiveFailures: number): number {
  if (consecutiveFailures >= 2) return BACKOFF_AFTER_MANY_FAILURES_MS
  if (consecutiveFailures === 1) return BACKOFF_AFTER_ONE_FAILURE_MS
  return INBOUND_MAIL_SWEEP_INTERVAL_MS
}

export type InboundMailSweepResult = {
  considered: number
  queued: number
  /** Active identities with no usable encrypted credential (expected, not an error). */
  skippedNoCredential: number
}

type SweepCandidate = {
  mail_identity_id: string
  last_polled_at: Date | null
  consecutive_failures: number | null
}

/**
 * One sweep tick: enqueue a `mail.inbound.poll` job per due mailbox. A
 * mailbox with an already-outstanding poll job is not enqueued again.
 */
export async function runInboundMailSweep(
  db: ModulaWorkerDb,
  options: {now?: Date; random?: () => number} = {},
): Promise<InboundMailSweepResult> {
  const now = options.now ?? new Date()
  const random = options.random ?? Math.random
  const candidates = await sql<SweepCandidate>`
    SELECT i.mail_identity_id, s.last_polled_at, s.consecutive_failures
    FROM greenfield_mail_identities i
    JOIN greenfield_mailbox_credentials c
      ON c.mail_identity_id = i.mail_identity_id
      AND c.credential_kind = 'imap_smtp_password'
      AND c.revoked_at IS NULL
      AND c.encrypted_secret IS NOT NULL
    LEFT JOIN greenfield_mail_sync_state s ON s.mail_identity_id = i.mail_identity_id
    WHERE i.state = 'active'
  `.execute(db)
  const skipped = await sql<{count: string}>`
    SELECT count(*)::text AS count
    FROM greenfield_mail_identities i
    WHERE i.state = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM greenfield_mailbox_credentials c
        WHERE c.mail_identity_id = i.mail_identity_id
          AND c.credential_kind = 'imap_smtp_password'
          AND c.revoked_at IS NULL
          AND c.encrypted_secret IS NOT NULL
      )
  `.execute(db)
  const result: InboundMailSweepResult = {
    considered: candidates.rows.length,
    queued: 0,
    skippedNoCredential: Number(skipped.rows[0]?.count ?? 0),
  }
  for (const candidate of candidates.rows) {
    const interval = effectivePollIntervalMs(candidate.consecutive_failures ?? 0)
    const jitterMs = (random() * 2 - 1) * INBOUND_POLL_JITTER_MS
    const lastPolledAt = candidate.last_polled_at
    if (lastPolledAt && lastPolledAt.getTime() + interval + jitterMs > now.getTime()) continue
    const jobId = `job-mail-inbound-${candidate.mail_identity_id}-${now.getTime()}`
    const inserted = await sql<{inserted: number}>`
      INSERT INTO background_jobs (id, job_type, payload, status, action, trace_id, priority, available_at, attempt_count, maximum_attempts, created_at, updated_at)
      SELECT ${jobId}, ${INBOUND_POLL_JOB_TYPE}, ${JSON.stringify({mailIdentityId: candidate.mail_identity_id})}::jsonb,
        'QUEUED', ${INBOUND_POLL_JOB_TYPE}, ${jobId}, 20, ${now}, 0, 5, ${now}, ${now}
      WHERE NOT EXISTS (
        SELECT 1 FROM background_jobs
        WHERE job_type = ${INBOUND_POLL_JOB_TYPE}
          AND payload->>'mailIdentityId' = ${candidate.mail_identity_id}
          AND status IN ('QUEUED', 'RETRYING', 'LEASED', 'RUNNING')
      )
      RETURNING 1 AS inserted
    `.execute(db)
    if (inserted.rows.length > 0) result.queued += 1
  }
  return result
}

export type InboundPollResult = {
  imported: number
  deduped: number
  skipped: number
  /** True when the stored UIDVALIDITY no longer matched the mailbox (reset to a first poll). */
  uidvalidityReset: boolean
  lastUid: number | null
}

export type InboundPollDeps = {
  createImapClient?: (options: {host: string; port: number; username: string; password: string}) => InboundImapClient
  now?: Date
}

/** `mail.inbound.poll`: poll one mailbox and import new mail into In-Mail. */
export async function handleMailInboundPoll(
  db: ModulaWorkerDb,
  config: WorkerConfig,
  payload: unknown,
  deps: InboundPollDeps = {},
): Promise<InboundPollResult> {
  const mailIdentityId = (payload as {mailIdentityId?: unknown} | null)?.mailIdentityId
  if (typeof mailIdentityId !== 'string' || !mailIdentityId) {
    throw new PermanentJobError('VALIDATION_FAILED', 'mail.inbound.poll payload missing mailIdentityId')
  }
  const now = deps.now ?? new Date()
  const identity = await db
    .selectFrom('greenfield_mail_identities')
    .selectAll()
    .where('mail_identity_id', '=', mailIdentityId)
    .executeTakeFirst()
  if (!identity) throw new PermanentJobError('MAIL_IDENTITY_NOT_FOUND', 'Mail identity not found')
  if (identity.state !== 'active') throw new PermanentJobError('MAIL_IDENTITY_NOT_ACTIVE', 'Active mail identity not found')
  const credential = await db
    .selectFrom('greenfield_mailbox_credentials')
    .select(['credential_id', 'encrypted_secret', 'encryption_key_version'])
    .where('mail_identity_id', '=', mailIdentityId)
    .where('credential_kind', '=', 'imap_smtp_password')
    .where('revoked_at', 'is', null)
    .executeTakeFirst()
  if (!credential || !credential.encrypted_secret || credential.encryption_key_version === null) {
    throw new PermanentJobError('MAILBOX_CREDENTIAL_UNAVAILABLE', 'No encrypted mailbox credential stored for this identity')
  }
  const storedVersion = Number(credential.encryption_key_version)
  if (!Number.isInteger(storedVersion)) {
    throw new PermanentJobError('MAILBOX_CREDENTIAL_UNAVAILABLE', 'Stored mailbox credential has an invalid encryption key version')
  }
  const ownerActor = await db
    .selectFrom('actors')
    .select('id')
    .where('account_id', '=', identity.account_id)
    .where('deleted_at', 'is', null)
    .orderBy('created_at', 'asc')
    .executeTakeFirst()
  if (!ownerActor) throw new PermanentJobError('MAIL_OWNER_ACTOR_NOT_FOUND', 'No actor found for the mailbox owner account')

  const syncState = await db
    .selectFrom('greenfield_mail_sync_state')
    .selectAll()
    .where('mail_identity_id', '=', mailIdentityId)
    .executeTakeFirst()
  // pg returns BIGINT columns as strings at runtime (the Kysely types say
  // number); coerce before any comparison or arithmetic, or every poll
  // would look like a UIDVALIDITY reset and the UID window would corrupt.
  const storedUidvalidity = syncState?.uidvalidity == null ? null : Number(syncState.uidvalidity)
  const storedLastUid = syncState?.last_uid == null ? null : Number(syncState.last_uid)

  let password: Buffer | null = null
  let client: InboundImapClient | null = null
  try {
    try {
      password = decryptMailboxSecret(config.mailboxCredentialKeysByVersion, credential.encrypted_secret, storedVersion)
    } catch (error) {
      if (error instanceof MailboxCredentialUnavailableError) {
        await recordPollFailure(db, mailIdentityId, 'MAILBOX_CREDENTIAL_UNAVAILABLE', 'Stored mailbox credential cannot be decrypted', now).catch(
          () => undefined,
        )
        throw new PermanentJobError('MAILBOX_CREDENTIAL_UNAVAILABLE', 'Stored mailbox credential cannot be decrypted')
      }
      throw error
    }
    const createClient = deps.createImapClient ?? createImapFlowClient
    client = createClient({
      host: config.mailImapHost,
      port: config.mailImapPort,
      username: identity.address,
      password: password.toString('utf8'),
    })
    // The password string now lives inside the client for the IMAP session;
    // the Buffer is zeroed immediately so the secret does not linger.
    zeroBuffer(password)
    password = null

    let fetched: ImapFetchMessage[]
    let uidvalidity: number
    try {
      await client.connect()
      const inbox = await client.openInbox()
      uidvalidity = inbox.uidvalidity
      const uidvalidityReset = storedUidvalidity !== null && storedUidvalidity !== uidvalidity
      const firstPoll = storedLastUid === null || uidvalidityReset
      // On a caught-up mailbox the fetch window (storedLastUid+1):* is an
      // invalid IMAP sequence set (e.g. 2:1 when the highest UID is 1 and
      // uidNext is 2) and the server answers BAD, so every empty poll fails
      // and backs off. Skip the fetch; importFetched with zero messages
      // still records a successful poll. uidNext null (unknown) falls
      // through to the fetch as before.
      const caughtUp =
        storedLastUid !== null && inbox.uidNext !== null && storedLastUid + 1 >= inbox.uidNext
      fetched = firstPoll
        ? await client.fetchRecent(FIRST_POLL_MAX_MESSAGES)
        : caughtUp
          ? []
          : await client.fetchAfter(storedLastUid, MAX_MESSAGES_PER_POLL)
      return await importFetched(db, {
        identity,
        ownerActorId: ownerActor.id,
        mailIdentityId,
        mediaRoot: config.mediaRoot,
        now,
        fetched,
        uidvalidity,
        firstPoll,
        uidvalidityReset,
        previousLastUid: storedLastUid,
      })
    } catch (error) {
      if (error instanceof ImapAuthenticationError) {
        await recordPollFailure(db, mailIdentityId, 'MAIL_IMAP_AUTHENTICATION_FAILED', redactErrorMessage(error.message), now).catch(
          () => undefined,
        )
        throw new PermanentJobError('MAIL_IMAP_AUTHENTICATION_FAILED', redactErrorMessage(error.message))
      }
      if (error instanceof ImapTransientError) {
        await recordPollFailure(db, mailIdentityId, 'MAIL_IMAP_TRANSIENT_FAILURE', redactErrorMessage(error.message), now).catch(
          () => undefined,
        )
        throw new TransientJobError('MAIL_IMAP_TRANSIENT_FAILURE', redactErrorMessage(error.message))
      }
      throw error
    }
  } finally {
    if (password) zeroBuffer(password)
    if (client) await client.logout()
  }
}

type ImportContext = {
  identity: {address: string; account_id: string}
  ownerActorId: string
  mailIdentityId: string
  mediaRoot: string
  now: Date
  fetched: ImapFetchMessage[]
  uidvalidity: number
  firstPoll: boolean
  uidvalidityReset: boolean
  previousLastUid: number | null
}

async function importFetched(db: ModulaWorkerDb, ctx: ImportContext): Promise<InboundPollResult> {
  const firstPollCutoff = new Date(ctx.now.getTime() - FIRST_POLL_MAX_AGE_DAYS * 86_400_000)
  // After a UIDVALIDITY reset the old cursor belongs to a dead epoch: the
  // new epoch's UIDs start over, so the cursor restarts from null — keeping
  // the old value would skip every re-fetched message.
  const result: InboundPollResult = {imported: 0, deduped: 0, skipped: 0, uidvalidityReset: ctx.uidvalidityReset, lastUid: ctx.uidvalidityReset ? null : ctx.previousLastUid}
  for (const item of ctx.fetched) {
    if (item.uid > (result.lastUid ?? 0)) result.lastUid = item.uid
    let parsed: ParsedInboundMessage
    try {
      parsed = await parseInboundMessage(item.source)
    } catch (error) {
      // Unparseable mail (e.g. no From) can never be imported; count it and
      // move the cursor past it rather than blocking the queue forever.
      if (error instanceof InboundParseError) {
        result.skipped += 1
        continue
      }
      throw error
    }
    if (ctx.firstPoll && parsed.receivedAt && parsed.receivedAt < firstPollCutoff) {
      result.skipped += 1
      continue
    }
    const outcome = await importOneMessage(db, ctx, item.uid, parsed)
    if (outcome === 'imported') result.imported += 1
    else if (outcome === 'deduped') result.deduped += 1
    else result.skipped += 1
  }
  await recordPollSuccess(db, ctx.mailIdentityId, ctx.uidvalidity, result.lastUid, ctx.now)
  return result
}

type ImportOutcome = 'imported' | 'deduped' | 'skipped'

async function importOneMessage(
  db: ModulaWorkerDb,
  ctx: ImportContext,
  uid: number,
  parsed: ParsedInboundMessage,
): Promise<ImportOutcome> {
  // Fast-path dedup before opening a transaction; the sidecar uniques are
  // the final guard (a 23505 inside the transaction is also a dedup).
  if (parsed.messageId) {
    const existing = await db
      .selectFrom('greenfield_mail_messages')
      .select('message_id')
      .where('mail_identity_id', '=', ctx.mailIdentityId)
      .where('rfc822_message_id', '=', parsed.messageId)
      .executeTakeFirst()
    if (existing) return 'deduped'
  }
  const existingUid = await db
    .selectFrom('greenfield_mail_messages')
    .select('message_id')
    .where('mail_identity_id', '=', ctx.mailIdentityId)
    .where('imap_uidvalidity', '=', ctx.uidvalidity)
    .where('imap_uid', '=', uid)
    .executeTakeFirst()
  if (existingUid) return 'deduped'

  const caps = applyAttachmentCaps(parsed.attachments)
  const notes: string[] = []
  if (caps.oversize) notes.push('message too large to import fully — attachments were not imported')
  else if (caps.skippedCount > 0) notes.push(`${caps.skippedCount} more attachment${caps.skippedCount === 1 ? '' : 's'} not imported`)
  const excerpt = buildExcerpt(parsed.textBody, notes)
  const subject = parsed.subject ? parsed.subject.slice(0, SUBJECT_MAX_CHARS) : null
  const createdAt =
    parsed.receivedAt && parsed.receivedAt.getTime() <= ctx.now.getTime() ? parsed.receivedAt : ctx.now
  const folder = parsed.spam ? 'spam' : 'inbox'

  // Attachment bytes are written to the filesystem before the transaction;
  // if the transaction fails they are removed again (best effort), so a
  // failed import never leaves orphaned stored bytes behind.
  const storedAttachments = caps.oversize ? [] : await storeAttachments(ctx.mediaRoot, caps.imported)
  try {
    await db.transaction().execute(async trx => {
      const conversationId = await resolveConversationId(trx, ctx, parsed, subject, folder, createdAt)
      const messageId = randomUUID()
      await trx
        .insertInto('greenfield_conversation_messages')
        .values({
          message_id: messageId,
          conversation_id: conversationId,
          sender_actor_id: null,
          sender_mail_address: parsed.fromAddress.slice(0, 320),
          subject,
          body: excerpt,
          created_at: createdAt,
          reply_to_message_id: null,
          message_kind: 'text',
          client_message_id: null,
        })
        .execute()
      await trx
        .insertInto('greenfield_mail_messages')
        .values({
          message_id: messageId,
          mail_identity_id: ctx.mailIdentityId,
          direction: 'inbound',
          rfc822_message_id: parsed.messageId?.slice(0, 1000) ?? null,
          in_reply_to: parsed.inReplyTo?.slice(0, 1000) ?? null,
          references_header: parsed.referencesHeader?.slice(0, 4000) ?? null,
          thread_root_message_id: parsed.threadRoot?.slice(0, 1000) ?? null,
          from_address: parsed.fromAddress.slice(0, 320),
          from_display_name: parsed.fromDisplayName?.replace(/[\r\n]+/g, ' ').slice(0, 200) ?? null,
          to_addresses: parsed.toAddresses.slice(0, 50).map(address => address.slice(0, 320)),
          cc_addresses: parsed.ccAddresses.slice(0, 50).map(address => address.slice(0, 320)),
          subject_raw: parsed.subject?.slice(0, 2000) ?? null,
          text_body_full: parsed.textBody,
          html_body_sanitized: null,
          has_attachments: parsed.attachments.length > 0,
          imap_uidvalidity: ctx.uidvalidity,
          imap_uid: uid,
          imap_folder: 'INBOX',
          received_at: parsed.receivedAt,
        })
        .execute()
      for (const [position, attachment] of storedAttachments.entries()) {
        await trx
          .insertInto('attachments')
          .values({
            attachment_id: attachment.attachmentId,
            owner_account_id: ctx.identity.account_id,
            kind: attachment.kind,
            mime_type: attachment.mimeType,
            original_filename: attachment.filename.slice(0, 240),
            byte_size: String(attachment.size),
            checksum: attachment.checksum,
            storage_key: attachment.storageKey,
            storage_provider: 'filesystem',
            status: 'ready',
            width: null,
            height: null,
            duration_seconds: null,
            page_count: null,
            thumbnail_key: null,
            preview_key: null,
            metadata: sql`'{}'::jsonb`,
            attached_at: ctx.now,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute()
        await trx
          .insertInto('greenfield_message_attachments')
          .values({
            message_id: messageId,
            attachment_id: attachment.attachmentId,
            position,
            duration_ms: null,
            waveform: null,
            created_at: ctx.now,
          })
          .execute()
      }
      await trx
        .updateTable('greenfield_conversations')
        .set({
          last_message_at: sql`GREATEST(greenfield_conversations.last_message_at, ${createdAt})`,
          updated_at: ctx.now,
        })
        .where('conversation_id', '=', conversationId)
        .execute()
    })
  } catch (error) {
    await Promise.all(storedAttachments.map(item => rm(item.path, {force: true}).catch(() => undefined)))
    if ((error as {code?: unknown} | null)?.code === '23505') return 'deduped'
    throw error
  }
  return 'imported'
}

/**
 * Thread resolution (DESIGN.md §4.3): the RFC thread root first
 * (first References id, else In-Reply-To, else Message-ID); when no
 * threading headers exist, the most recent thread for the same identity
 * with the same normalised subject and an overlapping correspondent set
 * within 30 days; otherwise a new thread.
 */
async function resolveConversationId(
  trx: Transaction<Database>,
  ctx: ImportContext,
  parsed: ParsedInboundMessage,
  subject: string | null,
  folder: string,
  createdAt: Date,
): Promise<string> {
  if (parsed.threadRoot) {
    const existing = await trx
      .selectFrom('greenfield_mail_messages as mm')
      .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'mm.message_id')
      .select('cm.conversation_id')
      .where('mm.mail_identity_id', '=', ctx.mailIdentityId)
      .where('mm.thread_root_message_id', '=', parsed.threadRoot)
      .orderBy('mm.created_at', 'asc')
      .executeTakeFirst()
    if (existing) return existing.conversation_id
  } else {
    const fallback = await findFallbackThread(trx, ctx, parsed)
    if (fallback) return fallback
  }
  const conversationId = randomUUID()
  await trx
    .insertInto('greenfield_conversations')
    .values({
      conversation_id: conversationId,
      kind: 'inmail',
      subject,
      title: null,
      description: null,
      direct_key: null,
      created_by_actor_id: ctx.ownerActorId,
      created_at: ctx.now,
      updated_at: ctx.now,
      last_message_at: createdAt,
    })
    .execute()
  await trx
    .insertInto('greenfield_conversation_members')
    .values({
      conversation_id: conversationId,
      actor_id: ctx.ownerActorId,
      state: 'active',
      last_read_at: null,
      joined_at: ctx.now,
      updated_at: ctx.now,
      inmail_folder: folder,
    })
    .execute()
  return conversationId
}

async function findFallbackThread(
  trx: Transaction<Database>,
  ctx: ImportContext,
  parsed: ParsedInboundMessage,
): Promise<string | null> {
  const wantedSubject = normalizeSubject(parsed.subject)
  if (!wantedSubject) return null
  const since = new Date(ctx.now.getTime() - FIRST_POLL_MAX_AGE_DAYS * 86_400_000)
  const candidates = await trx
    .selectFrom('greenfield_mail_messages as mm')
    .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'mm.message_id')
    .select([
      'cm.conversation_id',
      'mm.from_address',
      'mm.to_addresses',
      'mm.cc_addresses',
      'mm.subject_raw',
    ])
    .where('mm.mail_identity_id', '=', ctx.mailIdentityId)
    .where('mm.created_at', '>=', since)
    .orderBy('mm.created_at', 'desc')
    .limit(25)
    .execute()
  const mine = correspondentSet(parsed, ctx.identity.address)
  if (mine.size === 0) return null
  for (const candidate of candidates) {
    if (normalizeSubject(candidate.subject_raw) !== wantedSubject) continue
    const theirs = correspondentSet(
      {fromAddress: candidate.from_address, toAddresses: candidate.to_addresses, ccAddresses: candidate.cc_addresses},
      ctx.identity.address,
    )
    if (correspondentSetsOverlap(mine, theirs)) return candidate.conversation_id
  }
  return null
}

type StoredAttachment = {
  attachmentId: string
  filename: string
  mimeType: string
  kind: string
  size: number
  checksum: string
  storageKey: string
  path: string
}

async function storeAttachments(
  mediaRoot: string,
  attachments: ParsedInboundMessage['attachments'],
): Promise<StoredAttachment[]> {
  if (attachments.length === 0) return []
  const directory = join(mediaRoot, 'attachments')
  await mkdir(directory, {recursive: true})
  const stored: StoredAttachment[] = []
  for (const attachment of attachments) {
    const attachmentId = randomUUID()
    const extension = extensionFor(attachment.filename, attachment.mimeType)
    const storageKey = `${attachmentId}.${extension}`
    const path = join(directory, storageKey)
    await writeFile(path, attachment.content, {mode: 0o600})
    stored.push({
      attachmentId,
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      kind: kindFor(attachment.mimeType),
      size: attachment.content.length,
      checksum: createHash('sha256').update(attachment.content).digest('hex'),
      storageKey,
      path,
    })
  }
  return stored
}

function kindFor(mimeType: string): string {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.startsWith('audio/')) return 'audio'
  if (mimeType === 'application/pdf') return 'pdf'
  return 'document'
}

function extensionFor(filename: string, mimeType: string): string {
  const fromName = filename.split('.').pop()?.toLowerCase() ?? ''
  if (/^[a-z0-9]{1,10}$/.test(fromName)) return fromName
  const byMime: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
  }
  return byMime[mimeType] ?? 'bin'
}

async function recordPollSuccess(
  db: ModulaWorkerDb,
  mailIdentityId: string,
  uidvalidity: number,
  lastUid: number | null,
  now: Date,
): Promise<void> {
  await db
    .insertInto('greenfield_mail_sync_state')
    .values({
      mail_identity_id: mailIdentityId,
      uidvalidity,
      last_uid: lastUid,
      last_polled_at: now,
      last_success_at: now,
      consecutive_failures: 0,
      last_error_code: null,
      last_error_message: null,
      updated_at: now,
    })
    .onConflict(oc =>
      oc.column('mail_identity_id').doUpdateSet({
        uidvalidity,
        last_uid: lastUid,
        last_polled_at: now,
        last_success_at: now,
        consecutive_failures: 0,
        last_error_code: null,
        last_error_message: null,
        updated_at: now,
      }),
    )
    .execute()
}

async function recordPollFailure(
  db: ModulaWorkerDb,
  mailIdentityId: string,
  code: string,
  message: string,
  now: Date,
): Promise<void> {
  await db
    .insertInto('greenfield_mail_sync_state')
    .values({
      mail_identity_id: mailIdentityId,
      uidvalidity: null,
      last_uid: null,
      last_polled_at: now,
      last_success_at: null,
      consecutive_failures: 1,
      last_error_code: code,
      last_error_message: message,
      updated_at: now,
    })
    .onConflict(oc =>
      oc.column('mail_identity_id').doUpdateSet({
        consecutive_failures: sql`greenfield_mail_sync_state.consecutive_failures + 1`,
        last_polled_at: now,
        last_error_code: code,
        last_error_message: message,
        updated_at: now,
      }),
    )
    .execute()
}

/** Redacts addresses and long tokens from an operator-visible error message. */
export function redactErrorMessage(message: string): string {
  return message
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[address]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    .slice(0, 500)
}
