import type {Transaction} from 'kysely'
import type {Database} from '../../database/types.js'

/**
 * Shared attachment-binding rules for the Drafts Sync families (migration
 * 172), mirroring the checks PostDraftService.replaceDraftContent applies
 * for post drafts (domains/drafts/service.ts): the attachment must belong
 * to the actor's account, be `ready`, and be unbound (`attached_at`
 * unset); it must not be reserved by a live post draft, a pending
 * scheduled post, or a live draft of either new family. Cross-family
 * reservations are checked here because each family's own table enforces
 * its UNIQUE(attachment_id) rule only within itself.
 */
export async function actorAccountId(
  db: Transaction<Database>,
  actorId: string,
): Promise<string> {
  const actor = await db.selectFrom('actors').select('account_id').where('id', '=', actorId).executeTakeFirst()
  if (!actor?.account_id) throw domainError('Draft owner account is unavailable', 'FORBIDDEN')
  return actor.account_id
}

export async function assertAttachmentBindable(
  trx: Transaction<Database>,
  accountId: string,
  attachmentId: string,
  options: {
    expectedKind?: string
    kindMismatchMessage?: string
    unavailableMessage?: string
    notReadyMessage?: string
    excludeInMailDraftId?: string
    excludeStoryDraftId?: string
  } = {},
): Promise<void> {
  const attachment = await trx.selectFrom('attachments').selectAll()
    .where('attachment_id', '=', attachmentId).forUpdate().executeTakeFirst()
  if (!attachment) throw domainError(options.unavailableMessage ?? 'One or more draft attachments are unavailable', 'VALIDATION_FAILED')
  if (attachment.owner_account_id !== accountId) throw domainError('Cross-account attachment binding denied', 'FORBIDDEN')
  if (attachment.status !== 'ready' || attachment.attached_at) throw domainError(options.notReadyMessage ?? 'Draft attachment is not ready', 'CONFLICT')
  if (options.expectedKind && attachment.kind !== options.expectedKind) {
    throw domainError(options.kindMismatchMessage ?? 'Draft attachment type mismatch', 'VALIDATION_FAILED')
  }
  const postDraftReservation = await trx.selectFrom('greenfield_post_draft_content as content')
    .innerJoin('greenfield_post_drafts as draft', 'draft.draft_id', 'content.draft_id')
    .select('content.attachment_id')
    .where('content.attachment_id', '=', attachmentId)
    .where('draft.deleted_at', 'is', null)
    .executeTakeFirst()
  if (postDraftReservation) throw domainError('An attachment is already reserved by another draft', 'CONFLICT')
  const scheduledReservation = await trx
    .selectFrom('greenfield_scheduled_post_content as content')
    .innerJoin('greenfield_scheduled_posts as scheduled', 'scheduled.scheduled_post_id', 'content.scheduled_post_id')
    .select('content.attachment_id')
    .where('content.attachment_id', '=', attachmentId)
    .where('scheduled.state', '=', 'pending')
    .executeTakeFirst()
  if (scheduledReservation) throw domainError('An attachment is reserved by a scheduled post', 'CONFLICT')
  let inMailReservation = trx.selectFrom('greenfield_inmail_draft_attachments as bound')
    .innerJoin('greenfield_inmail_drafts as draft', 'draft.draft_id', 'bound.draft_id')
    .select('bound.attachment_id')
    .where('bound.attachment_id', '=', attachmentId)
    .where('draft.deleted_at', 'is', null)
  if (options.excludeInMailDraftId) {
    inMailReservation = inMailReservation.where('bound.draft_id', '!=', options.excludeInMailDraftId)
  }
  if (await inMailReservation.executeTakeFirst()) {
    throw domainError('An attachment is already reserved by another draft', 'CONFLICT')
  }
  let storyReservation = trx.selectFrom('greenfield_story_drafts').select('draft_id')
    .where('media_attachment_id', '=', attachmentId)
    .where('deleted_at', 'is', null)
  if (options.excludeStoryDraftId) {
    storyReservation = storyReservation.where('draft_id', '!=', options.excludeStoryDraftId)
  }
  if (await storyReservation.executeTakeFirst()) {
    throw domainError('An attachment is already reserved by another draft', 'CONFLICT')
  }
}

export function domainError(message: string, code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT', details?: Record<string, unknown>) {
  return Object.assign(new Error(message), {code, ...(details ? {details} : {})})
}
