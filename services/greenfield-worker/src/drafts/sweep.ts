import type {ModulaWorkerDb} from '../database.js'

/**
 * Draft retention sweep (Drafts Sync, migration 173; DESIGN §3 + Q1).
 * Mirrors the canonical API-side implementation in
 * services/greenfield-api/src/domains/drafts/sweeps.ts:
 *
 * - Tombstone purge: drafts soft-deleted more than 30 days ago are
 *   hard-deleted (In-Mail and Story drafts; In-Mail attachment bindings
 *   cascade from the draft row).
 * - Abandoned-draft expiry (Q1 — one rule, all three families): drafts
 *   still `editing` and untouched (updated_at) for 180 days are
 *   soft-deleted, starting their 30-day tombstone clock. Attachment
 *   bindings of expired drafts are released, exactly as a manual delete
 *   releases them.
 *
 * Bounded per pass (batchSize, oldest first) so a backlog cannot hold
 * the worker loop; idempotent — a second pass with nothing newly stale
 * changes 0 rows.
 */
export const DRAFT_SWEEP_INTERVAL_MS = 6 * 60 * 60_000
export const DRAFT_TOMBSTONE_RETENTION_DAYS = 30
export const DRAFT_ABANDONED_EXPIRY_DAYS = 180
export const DEFAULT_DRAFT_SWEEP_BATCH_SIZE = 500

const DAY_MS = 24 * 60 * 60 * 1000

export type DraftSweepResult = {
  purgedInMailDrafts: number
  purgedStoryDrafts: number
  expiredInMailDrafts: number
  expiredStoryDrafts: number
  expiredPostDrafts: number
}

export async function runDraftRetentionSweep(
  db: ModulaWorkerDb,
  options: {now?: Date; batchSize?: number} = {},
): Promise<DraftSweepResult> {
  const now = options.now ?? new Date()
  const limit = options.batchSize ?? DEFAULT_DRAFT_SWEEP_BATCH_SIZE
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
    return {purgedInMailDrafts, purgedStoryDrafts, expiredInMailDrafts, expiredStoryDrafts, expiredPostDrafts}
  })
}
