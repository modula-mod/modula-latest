import type {ModulaDb} from '../../database/client.js'

/**
 * Draft retention sweeps (Drafts Sync, DESIGN §3 + Q1). The worker runs
 * the same rules on its timer (services/greenfield-worker/src/drafts/
 * sweep.ts); this API-side implementation is the canonical, testable
 * form, following the In-Mail trash-purge pattern
 * (domains/messaging/inmail-folders.ts purgeTrashedInMail).
 *
 * - Tombstone purge: drafts soft-deleted more than 30 days ago are
 *   hard-deleted (both new families; In-Mail attachment bindings cascade).
 * - Abandoned-draft expiry (Q1, one rule for all three families):
 *   drafts still `editing` and untouched (updated_at) for 180 days are
 *   soft-deleted, which starts their 30-day tombstone clock (210 days
 *   total horizon). Attachment bindings of expired drafts are released,
 *   exactly as a manual delete releases them.
 */
export const DRAFT_TOMBSTONE_RETENTION_DAYS = 30
export const DRAFT_ABANDONED_EXPIRY_DAYS = 180

const DAY_MS = 24 * 60 * 60 * 1000

export type DraftSweepResult = {
  purgedInMailDrafts: number
  purgedStoryDrafts: number
  expiredInMailDrafts: number
  expiredStoryDrafts: number
  expiredPostDrafts: number
}

export async function runDraftRetentionSweeps(
  db: ModulaDb,
  now: Date = new Date(),
  limit = 500,
): Promise<DraftSweepResult> {
  const tombstoneCutoff = new Date(now.getTime() - DRAFT_TOMBSTONE_RETENTION_DAYS * DAY_MS)
  const expiryCutoff = new Date(now.getTime() - DRAFT_ABANDONED_EXPIRY_DAYS * DAY_MS)
  return db.transaction().execute(async trx => {
    const staleInMail = await trx.selectFrom('greenfield_inmail_drafts').select('draft_id')
      .where('deleted_at', 'is not', null).where('deleted_at', '<', tombstoneCutoff)
      .orderBy('deleted_at', 'asc').limit(limit).execute()
    let purgedInMailDrafts = 0
    if (staleInMail.length > 0) {
      const deleted = await trx.deleteFrom('greenfield_inmail_drafts')
        .where('draft_id', 'in', staleInMail.map(row => row.draft_id)).executeTakeFirst()
      purgedInMailDrafts = Number(deleted.numDeletedRows)
    }
    const staleStory = await trx.selectFrom('greenfield_story_drafts').select('draft_id')
      .where('deleted_at', 'is not', null).where('deleted_at', '<', tombstoneCutoff)
      .orderBy('deleted_at', 'asc').limit(limit).execute()
    let purgedStoryDrafts = 0
    if (staleStory.length > 0) {
      const deleted = await trx.deleteFrom('greenfield_story_drafts')
        .where('draft_id', 'in', staleStory.map(row => row.draft_id)).executeTakeFirst()
      purgedStoryDrafts = Number(deleted.numDeletedRows)
    }

    const staleInMailDrafts = await trx.selectFrom('greenfield_inmail_drafts').select('draft_id')
      .where('deleted_at', 'is', null).where('state', '=', 'editing').where('updated_at', '<', expiryCutoff)
      .orderBy('updated_at', 'asc').limit(limit).execute()
    let expiredInMailDrafts = 0
    if (staleInMailDrafts.length > 0) {
      const ids = staleInMailDrafts.map(row => row.draft_id)
      await trx.deleteFrom('greenfield_inmail_draft_attachments').where('draft_id', 'in', ids).execute()
      const updated = await trx.updateTable('greenfield_inmail_drafts')
        .set({deleted_at: now, updated_at: now})
        .where('draft_id', 'in', ids).executeTakeFirst()
      expiredInMailDrafts = Number(updated.numUpdatedRows)
    }
    const staleStoryDrafts = await trx.selectFrom('greenfield_story_drafts').select('draft_id')
      .where('deleted_at', 'is', null).where('state', '=', 'editing').where('updated_at', '<', expiryCutoff)
      .orderBy('updated_at', 'asc').limit(limit).execute()
    let expiredStoryDrafts = 0
    if (staleStoryDrafts.length > 0) {
      const updated = await trx.updateTable('greenfield_story_drafts')
        .set({deleted_at: now, updated_at: now})
        .where('draft_id', 'in', staleStoryDrafts.map(row => row.draft_id)).executeTakeFirst()
      expiredStoryDrafts = Number(updated.numUpdatedRows)
    }
    const stalePostDrafts = await trx.selectFrom('greenfield_post_drafts').select('draft_id')
      .where('deleted_at', 'is', null).where('state', '=', 'editing').where('updated_at', '<', expiryCutoff)
      .orderBy('updated_at', 'asc').limit(limit).execute()
    let expiredPostDrafts = 0
    if (stalePostDrafts.length > 0) {
      const ids = stalePostDrafts.map(row => row.draft_id)
      await trx.deleteFrom('greenfield_post_draft_content').where('draft_id', 'in', ids).execute()
      const updated = await trx.updateTable('greenfield_post_drafts')
        .set({deleted_at: now, updated_at: now})
        .where('draft_id', 'in', ids).executeTakeFirst()
      expiredPostDrafts = Number(updated.numUpdatedRows)
    }
    return {
      purgedInMailDrafts,
      purgedStoryDrafts,
      expiredInMailDrafts,
      expiredStoryDrafts,
      expiredPostDrafts,
    }
  })
}
