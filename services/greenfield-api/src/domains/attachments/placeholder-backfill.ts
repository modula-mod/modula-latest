import {access} from 'node:fs/promises'
import {join} from 'node:path'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {derivativeKey} from './derivatives.js'
import {generatePlaceholder} from './placeholder.js'

/**
 * One-off, idempotent repair for ready images and videos stored before
 * find 992 placeholders existed: fill only a missing placeholder, from
 * the stored pixels. A still the server can decode directly is read from
 * the original, so alpha survives; HEIC and video are read from the
 * thumbnail derivative that already exists for them, and a row without
 * that derivative is left alone rather than re-deriving anything here.
 *
 * This is an operator script, not a migration and not a startup task.
 * Dry-run is the default in the CLI wrapper; applying it to production is
 * a production write and needs its own explicit go. Nothing here deletes,
 * re-encodes or overwrites a placeholder that already exists, opaque
 * (E2EE) blobs are never candidates, and a second run changes nothing.
 */

export type PlaceholderBackfillOutcome = {
  attachmentId: string
  action: 'would-update' | 'updated' | 'unchanged' | 'missing-file' | 'invalid-storage-key' | 'no-still'
}

export type PlaceholderBackfillSummary = {
  mode: 'dry-run' | 'apply'
  candidates: number
  updated: number
  outcomes: PlaceholderBackfillOutcome[]
}

export async function backfillAttachmentPlaceholders(
  db: ModulaDb,
  mediaRoot: string,
  options: {apply: boolean; limit?: number; attachmentIds?: string[]},
): Promise<PlaceholderBackfillSummary> {
  let query = db.selectFrom('attachments')
    .select(['attachment_id', 'kind', 'mime_type', 'storage_key', 'thumbnail_key'])
    .where('kind', 'in', ['image', 'video'])
    .where('status', '=', 'ready')
    .where(sql<boolean>`not (coalesce(metadata, '{}'::jsonb) ? 'placeholder')`)
    .orderBy('created_at', 'asc')
    .orderBy('attachment_id', 'asc')
  if (options.attachmentIds?.length) query = query.where('attachment_id', 'in', options.attachmentIds)
  if (options.limit !== undefined) query = query.limit(options.limit)
  const rows = await query.execute()
  const attachmentsDir = join(mediaRoot, 'attachments')
  const outcomes: PlaceholderBackfillOutcome[] = []
  let updated = 0

  for (const row of rows) {
    const fromOriginal = row.kind === 'image' && row.mime_type !== 'image/heic'
    const key = fromOriginal ? row.storage_key : row.thumbnail_key
    if (!fromOriginal && key !== derivativeKey(row.attachment_id, 'thumbnail')) {
      outcomes.push({attachmentId: row.attachment_id, action: key ? 'invalid-storage-key' : 'no-still'})
      continue
    }
    if (!key || !/^[0-9a-f-]{36}\.[a-z0-9.]+$/i.test(key) || key.includes('..')) {
      outcomes.push({attachmentId: row.attachment_id, action: 'invalid-storage-key'})
      continue
    }
    const stillPath = join(attachmentsDir, key)
    try {
      await access(stillPath)
    } catch {
      outcomes.push({attachmentId: row.attachment_id, action: 'missing-file'})
      continue
    }
    const placeholder = await generatePlaceholder(stillPath)
    if (!placeholder) {
      outcomes.push({attachmentId: row.attachment_id, action: 'unchanged'})
      continue
    }
    if (!options.apply) {
      outcomes.push({attachmentId: row.attachment_id, action: 'would-update'})
      continue
    }
    // Still missing at write time, so a placeholder a concurrent run just
    // set is never overwritten. Other metadata keys beside it survive.
    const result = await db.updateTable('attachments').set({
      metadata: sql<unknown>`(case when jsonb_typeof(metadata) = 'object' then metadata else '{}'::jsonb end) || ${JSON.stringify({placeholder})}::jsonb`,
      updated_at: new Date(),
    })
      .where('attachment_id', '=', row.attachment_id)
      .where('status', '=', 'ready')
      .where(sql<boolean>`not (coalesce(metadata, '{}'::jsonb) ? 'placeholder')`)
      .executeTakeFirst()
    if (result.numUpdatedRows === 1n) {
      updated += 1
      outcomes.push({attachmentId: row.attachment_id, action: 'updated'})
    } else {
      outcomes.push({attachmentId: row.attachment_id, action: 'unchanged'})
    }
  }
  return {mode: options.apply ? 'apply' : 'dry-run', candidates: rows.length, updated, outcomes}
}
