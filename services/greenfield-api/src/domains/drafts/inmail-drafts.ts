import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {
  CreateInMailDraftInput,
  InMailDraftDto,
  UpdateInMailDraftInput,
} from '@modula/api-contracts'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'
import {
  INMAIL_BODY_MAX,
  INMAIL_SEND_MAX_RECIPIENTS,
  MESSAGE_ATTACHMENTS_MAX,
  MessagingService,
  SUBJECT_MAX,
} from '../messaging/service.js'
import {actorAccountId, assertAttachmentBindable, domainError} from './attachment-binding.js'
import type {DraftRequestContext} from './service.js'

/** Q2 (Andrei, 2026-12-09): at most 200 live In-Mail drafts per actor. */
export const INMAIL_DRAFT_CAP = 200

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

/**
 * Server-backed In-Mail drafts (Drafts Sync S1+S2, migration 173).
 * Mirrors PostDraftService exactly: owner scoping on every query,
 * idempotency-key creates, expectedVersion optimistic concurrency with
 * the current DTO carried on CONFLICT, soft-delete tombstones, audit
 * events, and an atomic send that hands the content to
 * MessagingService inside the send transaction and flips the draft to
 * its terminal state in the same commit.
 */
export class InMailDraftService {
  private readonly messaging: MessagingService

  constructor(private readonly db: ModulaDb, config: AppConfig) {
    this.messaging = new MessagingService(db, {publicApiUrl: config.publicApiUrl})
  }

  async list(actorId: string, limit: number, cursor: string | null): Promise<InMailDraftDto[]> {
    const decoded = decodeDraftCursor(cursor)
    let query = this.db.selectFrom('greenfield_inmail_drafts').selectAll()
      .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).where('state', '=', 'editing')
      .orderBy('updated_at', 'desc').orderBy('draft_id', 'desc').limit(limit + 1)
    if (decoded) {
      query = query.where(eb => eb.or([
        eb('updated_at', '<', decoded.updatedAt),
        eb.and([eb('updated_at', '=', decoded.updatedAt), eb('draft_id', '<', decoded.id)]),
      ]))
    }
    return Promise.all((await query.execute()).map(row => this.toDto(row)))
  }

  async get(actorId: string, draftId: string): Promise<InMailDraftDto> {
    const row = await this.ownedDraft(actorId, draftId)
    return this.toDto(row)
  }

  async create(actorId: string, input: CreateInMailDraftInput, context: DraftRequestContext = {}): Promise<{draft: InMailDraftDto; created: boolean}> {
    const normalized = normalizeInMailDraft(input)
    if (normalized.idempotencyKey) {
      const existing = await this.db.selectFrom('greenfield_inmail_drafts').selectAll()
        .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (existing) return {draft: await this.assertIdempotentPayload(existing, normalized), created: false}
    }
    const id = randomUUID()
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        await assertWithinCap(trx, actorId)
        await trx.insertInto('greenfield_inmail_drafts').values({
          draft_id: id, owner_actor_id: actorId, idempotency_key: normalized.idempotencyKey,
          recipients: jsonb(normalized.recipients), subject: normalized.subject, body: normalized.body,
          thread_id: normalized.threadId, reply_to_message_id: normalized.replyToMessageId,
          state: 'editing', sent_message_id: null, created_at: now, updated_at: now,
          deleted_at: null, version: 1,
        }).execute()
        await replaceInMailDraftAttachments(trx, actorId, id, normalized.attachmentIds, now)
        await new AuditRepository(trx).append('inmail-draft.created', {attachmentCount: normalized.attachmentIds.length},
          {type: 'inmailDraft', id, actorId}, auditContext(context))
      })
    } catch (error) {
      if (normalized.idempotencyKey && (error as {code?: string})?.code === '23505') {
        const existing = await this.db.selectFrom('greenfield_inmail_drafts').selectAll()
          .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
          .where('deleted_at', 'is', null).executeTakeFirst()
        if (existing) return {draft: await this.assertIdempotentPayload(existing, normalized), created: false}
      }
      if ((error as {code?: string})?.code === '23505') throw domainError('An attachment is already reserved by another draft', 'CONFLICT')
      throw error
    }
    return {draft: await this.get(actorId, id), created: true}
  }

  async update(
    actorId: string,
    draftId: string,
    input: UpdateInMailDraftInput,
    context: DraftRequestContext = {},
  ): Promise<InMailDraftDto> {
    try {
      await this.db.transaction().execute(async trx => {
        const row = await trx.selectFrom('greenfield_inmail_drafts').selectAll()
          .where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
          .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
        if (!row) throw domainError('Draft not found', 'NOT_FOUND')
        if (row.state !== 'editing') {
          throw domainError('Sent drafts cannot be edited', 'CONFLICT', {draft: await this.toDto(row, trx)})
        }
        if (row.version !== input.expectedVersion) {
          throw domainError('Draft version conflict', 'CONFLICT', {draft: await this.toDto(row, trx)})
        }
        const currentAttachments = await inMailDraftAttachmentIds(trx, draftId)
        const normalized = normalizeInMailDraft({
          recipients: input.recipients ?? readRecipients(row.recipients),
          subject: input.subject !== undefined ? input.subject : row.subject,
          body: input.body ?? row.body,
          attachments: input.attachments ?? currentAttachments.map(attachmentId => ({attachmentId})),
          threadId: input.threadId !== undefined ? input.threadId : row.thread_id,
          replyToMessageId: input.replyToMessageId !== undefined ? input.replyToMessageId : row.reply_to_message_id,
        })
        const now = new Date()
        await trx.updateTable('greenfield_inmail_drafts').set({
          recipients: jsonb(normalized.recipients), subject: normalized.subject, body: normalized.body,
          thread_id: normalized.threadId, reply_to_message_id: normalized.replyToMessageId,
          updated_at: now, version: row.version + 1,
        }).where('draft_id', '=', draftId).where('version', '=', input.expectedVersion).executeTakeFirstOrThrow()
        await replaceInMailDraftAttachments(trx, actorId, draftId, normalized.attachmentIds, now)
        await new AuditRepository(trx).append('inmail-draft.updated', {
          expectedVersion: input.expectedVersion, attachmentCount: normalized.attachmentIds.length,
        }, {type: 'inmailDraft', id: draftId, actorId}, auditContext(context))
      })
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') throw domainError('An attachment is already reserved by another draft', 'CONFLICT')
      throw error
    }
    return this.get(actorId, draftId)
  }

  async remove(
    actorId: string,
    draftId: string,
    expectedVersion: number,
    context: DraftRequestContext = {},
  ): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_inmail_drafts').selectAll()
        .where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!row) throw domainError('Draft not found', 'NOT_FOUND')
      if (row.version !== expectedVersion) {
        throw domainError('Draft version conflict', 'CONFLICT', {draft: await this.toDto(row, trx)})
      }
      const now = new Date()
      await trx.deleteFrom('greenfield_inmail_draft_attachments').where('draft_id', '=', draftId).execute()
      await trx.updateTable('greenfield_inmail_drafts')
        .set({deleted_at: now, updated_at: now, version: row.version + 1})
        .where('draft_id', '=', draftId).execute()
      await new AuditRepository(trx).append('inmail-draft.deleted', {expectedVersion},
        {type: 'inmailDraft', id: draftId, actorId}, auditContext(context))
    })
  }

  /**
   * Atomic send (S2): the draft's content is handed to the messaging send
   * service and the draft flips to `sent` inside the send transaction
   * (via the internal-only draftFinalize hook), guarded by
   * expectedVersion. A second send on a terminal draft replays the
   * recorded message id instead of sending again.
   */
  async send(
    actorId: string,
    draftId: string,
    expectedVersion: number,
    context: DraftRequestContext = {},
  ): Promise<{draft: InMailDraftDto; messageId: string; threadId: string | null; created: boolean}> {
    const draft = await this.get(actorId, draftId)
    if (draft.state === 'sent') {
      if (!draft.sentMessageId) throw new Error('Sent draft is missing its message identity')
      return {draft, messageId: draft.sentMessageId, threadId: draft.threadId, created: false}
    }
    if (draft.version !== expectedVersion) {
      throw domainError('Draft version conflict', 'CONFLICT', {draft})
    }
    let sentMessageId: string | null = null
    let finalized = false
    const draftFinalize = async (trx: Transaction<Database>, info: {threadId: string; messageId: string}) => {
      const now = new Date()
      const updated = await trx.updateTable('greenfield_inmail_drafts').set({
        state: 'sent', sent_message_id: info.messageId, updated_at: now, version: expectedVersion + 1,
      }).where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
        .where('state', '=', 'editing').where('deleted_at', 'is', null)
        .where('version', '=', expectedVersion).executeTakeFirst()
      if (updated.numUpdatedRows !== 1n) throw domainError('Draft changed before send completed', 'CONFLICT')
      await new AuditRepository(trx).append('inmail-draft.sent', {expectedVersion, messageId: info.messageId},
        {type: 'inmailDraft', id: draftId, actorId}, auditContext(context))
      sentMessageId = info.messageId
      finalized = true
    }
    const attachmentIds = draft.attachments.map(item => item.attachmentId)
    let resultThreadId: string | null = draft.threadId
    try {
      if (draft.threadId) {
        await this.messaging.replyInMail(actorId, draft.threadId, {body: draft.body}, {
          idempotencyKey: `inmail-draft-send:${draftId}`,
          draftFinalize,
          draftAttachments: attachmentIds,
          draftReplyToMessageId: draft.replyToMessageId,
        })
      } else {
        if (draft.recipients.length === 0) throw domainError('Draft has no recipients', 'VALIDATION_FAILED')
        const first = draft.recipients[0]!
        const isSingleInternalRecipient = draft.recipients.length === 1 && !first.replace(/^@/, '').includes('@')
        const composed = await this.messaging.composeInMail(actorId, isSingleInternalRecipient
          ? {to: first, subject: draft.subject ?? undefined, body: draft.body}
          : {to: draft.recipients, subject: draft.subject ?? undefined, body: draft.body}, {
          idempotencyKey: `inmail-draft-send:${draftId}`,
          draftFinalize,
          draftAttachments: attachmentIds,
        })
        resultThreadId = composed.thread.id
      }
    } catch (error) {
      // Concurrent send race: the losing transaction rolled its message
      // back when the finalize guard saw the winner's commit. If the
      // draft is now terminal, answer as a replay of the winning send.
      const current = await this.get(actorId, draftId).catch(() => null)
      if (current?.state === 'sent' && current.sentMessageId) {
        return {draft: current, messageId: current.sentMessageId, threadId: resultThreadId ?? current.threadId, created: false}
      }
      throw error
    }
    const sent = await this.get(actorId, draftId)
    if (!finalized) {
      // The send service replayed an earlier committed send (external
      // idempotency ledger) without running the finalize hook.
      if (sent.state === 'sent' && sent.sentMessageId) {
        return {draft: sent, messageId: sent.sentMessageId, threadId: resultThreadId, created: false}
      }
      throw new Error('Draft send did not commit atomically')
    }
    if (sent.state !== 'sent' || sent.sentMessageId !== sentMessageId) {
      throw new Error('Draft send did not commit atomically')
    }
    return {draft: sent, messageId: sent.sentMessageId!, threadId: resultThreadId, created: finalized}
  }

  private async ownedDraft(actorId: string, draftId: string) {
    const row = await this.db.selectFrom('greenfield_inmail_drafts').selectAll()
      .where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('Draft not found', 'NOT_FOUND')
    return row
  }

  private async toDto(
    row: Database['greenfield_inmail_drafts'],
    db: ModulaDb | Transaction<Database> = this.db,
  ): Promise<InMailDraftDto> {
    const attachments = await db.selectFrom('greenfield_inmail_draft_attachments').selectAll()
      .where('draft_id', '=', row.draft_id).orderBy('position', 'asc').execute()
    return {
      id: row.draft_id, idempotencyKey: row.idempotency_key,
      recipients: readRecipients(row.recipients), subject: row.subject, body: row.body,
      attachments: attachments.map(item => ({attachmentId: item.attachment_id, position: item.position})),
      threadId: row.thread_id, replyToMessageId: row.reply_to_message_id,
      state: row.state, sentMessageId: row.sent_message_id,
      version: row.version, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }
  }

  private async assertIdempotentPayload(row: Database['greenfield_inmail_drafts'], normalized: NormalizedInMailDraft): Promise<InMailDraftDto> {
    const draft = await this.toDto(row)
    const existing = normalizeInMailDraft(draft)
    if (JSON.stringify(payloadIdentity(existing)) !== JSON.stringify(payloadIdentity(normalized))) {
      throw domainError('Draft idempotency key was reused with different content', 'CONFLICT')
    }
    return draft
  }
}

type NormalizedInMailDraft = {
  idempotencyKey: string | null
  recipients: string[]
  subject: string | null
  body: string
  attachmentIds: string[]
  threadId: string | null
  replyToMessageId: string | null
}

function normalizeInMailDraft(input: CreateInMailDraftInput | InMailDraftDto): NormalizedInMailDraft {
  const recipients = normalizeRecipients(input.recipients)
  const subject = normalizeSubject(input.subject)
  const body = typeof input.body === 'string' ? input.body : ''
  if (body.length > INMAIL_BODY_MAX) throw domainError('Message is too long', 'VALIDATION_FAILED')
  const attachmentIds = normalizeAttachmentIds(input)
  const threadId = normalizeOptionalId(input.threadId, 'Thread id')
  const replyToMessageId = normalizeOptionalId(input.replyToMessageId, 'Reply-to message id')
  const idempotencyKey = 'idempotencyKey' in input && typeof input.idempotencyKey === 'string'
    ? input.idempotencyKey.trim() : null
  if (idempotencyKey && idempotencyKey.length > 200) throw domainError('Draft idempotency key is too long', 'VALIDATION_FAILED')
  return {idempotencyKey: idempotencyKey || null, recipients, subject, body, attachmentIds, threadId, replyToMessageId}
}

function normalizeRecipients(input: string[] | undefined): string[] {
  if (input === undefined) return []
  if (!Array.isArray(input)) throw domainError('Recipients must be a list', 'VALIDATION_FAILED')
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of input) {
    if (typeof value !== 'string') throw domainError('Recipients must be strings', 'VALIDATION_FAILED')
    const recipient = value.trim()
    if (!recipient) continue
    if (recipient.length > 320) throw domainError('Recipient is too long', 'VALIDATION_FAILED')
    if (!seen.has(recipient)) {
      seen.add(recipient)
      out.push(recipient)
    }
  }
  if (out.length > INMAIL_SEND_MAX_RECIPIENTS) {
    throw domainError(`At most ${INMAIL_SEND_MAX_RECIPIENTS} recipients per message`, 'VALIDATION_FAILED')
  }
  return out
}

function normalizeSubject(input: string | null | undefined): string | null {
  if (input === undefined || input === null) return null
  if (typeof input !== 'string') throw domainError('Subject must be a string', 'VALIDATION_FAILED')
  const subject = input.trim()
  if (!subject) return null
  if (subject.length > SUBJECT_MAX) throw domainError('Subject is too long', 'VALIDATION_FAILED')
  return subject
}

function normalizeAttachmentIds(input: CreateInMailDraftInput | InMailDraftDto): string[] {
  const raw = 'attachments' in input ? input.attachments : undefined
  if (!raw) return []
  if (!Array.isArray(raw) || raw.length > MESSAGE_ATTACHMENTS_MAX) {
    throw domainError(`A draft supports at most ${MESSAGE_ATTACHMENTS_MAX} attachments`, 'VALIDATION_FAILED')
  }
  const seen = new Set<string>()
  return raw.map(item => {
    if (!item || typeof item.attachmentId !== 'string' || !item.attachmentId) {
      throw domainError('Invalid draft attachment', 'VALIDATION_FAILED')
    }
    if (seen.has(item.attachmentId)) throw domainError('Draft attachments must be unique', 'VALIDATION_FAILED')
    seen.add(item.attachmentId)
    return item.attachmentId
  })
}

function normalizeOptionalId(input: string | null | undefined, label: string): string | null {
  if (input === undefined || input === null) return null
  if (typeof input !== 'string') throw domainError(`${label} must be a string`, 'VALIDATION_FAILED')
  const value = input.trim()
  if (!value) return null
  if (value.length > 200) throw domainError(`${label} is too long`, 'VALIDATION_FAILED')
  return value
}

function readRecipients(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

async function assertWithinCap(trx: Transaction<Database>, actorId: string): Promise<void> {
  const row = await trx.selectFrom('greenfield_inmail_drafts')
    .select(eb => eb.fn.countAll<number>().as('count'))
    .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).where('state', '=', 'editing')
    .executeTakeFirst()
  if (Number(row?.count ?? 0) >= INMAIL_DRAFT_CAP) {
    throw domainError(`In-Mail draft limit reached (${INMAIL_DRAFT_CAP} drafts per account)`, 'CONFLICT')
  }
}

async function replaceInMailDraftAttachments(
  trx: Transaction<Database>,
  actorId: string,
  draftId: string,
  attachmentIds: string[],
  now: Date,
): Promise<void> {
  const accountId = await actorAccountId(trx, actorId)
  await trx.deleteFrom('greenfield_inmail_draft_attachments').where('draft_id', '=', draftId).execute()
  for (const [position, attachmentId] of attachmentIds.entries()) {
    await assertAttachmentBindable(trx, accountId, attachmentId, {excludeInMailDraftId: draftId})
    await trx.insertInto('greenfield_inmail_draft_attachments').values({
      draft_id: draftId, attachment_id: attachmentId, position, created_at: now,
    }).execute()
  }
}

async function inMailDraftAttachmentIds(db: Transaction<Database>, draftId: string): Promise<string[]> {
  return (await db.selectFrom('greenfield_inmail_draft_attachments').select('attachment_id')
    .where('draft_id', '=', draftId).orderBy('position', 'asc').execute()).map(row => row.attachment_id)
}

function payloadIdentity(value: NormalizedInMailDraft) {
  return {
    recipients: value.recipients, subject: value.subject, body: value.body,
    attachmentIds: value.attachmentIds, threadId: value.threadId, replyToMessageId: value.replyToMessageId,
  }
}

function decodeDraftCursor(cursor: string | null): {updatedAt: Date; id: string} | null {
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  const updatedAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || Number.isNaN(updatedAt.valueOf()) || !id) throw domainError('Invalid draft cursor', 'VALIDATION_FAILED')
  return {updatedAt, id}
}

function auditContext(context: DraftRequestContext) {
  return {accountId: context.accountId ?? null, requestId: context.requestId ?? null,
    correlationId: context.correlationId ?? context.requestId ?? null}
}
