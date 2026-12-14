import {access} from 'node:fs/promises'
import {join} from 'node:path'
import type {ModulaDb} from '../../database/client.js'
import {generateVideoPoster} from './derivatives.js'
import {probeVideoMetadata, type VideoProbeFailure} from './video-probe.js'

/**
 * One-off, idempotent repair for ready videos stored before canonical
 * metadata was probed at upload completion (and before poster derivatives
 * existed): fill only the columns that are still null, from the stored
 * bytes, and generate the poster only when a derivative key is missing.
 *
 * This is an operator script, not a migration and not a startup task.
 * Dry-run is the default in the CLI wrapper; applying it to production is a
 * production write and needs its own explicit go. Nothing here deletes,
 * re-encodes or overwrites a value that already exists, so a second run
 * finds no candidates it can improve and changes nothing.
 */

export type VideoBackfillOutcome = {
  attachmentId: string
  action: 'would-attempt' | 'updated' | 'unchanged' | 'missing-file' | 'invalid-storage-key'
  metadata?: 'probed' | VideoProbeFailure
  poster?: 'missing' | 'generated' | 'failed' | 'present'
}

export type VideoBackfillSummary = {
  mode: 'dry-run' | 'apply'
  candidates: number
  updated: number
  outcomes: VideoBackfillOutcome[]
}

export async function backfillVideoAttachmentMetadata(
  db: ModulaDb,
  mediaRoot: string,
  options: {apply: boolean; limit?: number; attachmentIds?: string[]},
): Promise<VideoBackfillSummary> {
  let query = db.selectFrom('attachments')
    .select(['attachment_id', 'storage_key', 'mime_type', 'width', 'height', 'duration_seconds', 'thumbnail_key', 'preview_key'])
    .where('kind', '=', 'video')
    .where('status', '=', 'ready')
    .where(({eb, or}) => or([
      eb('duration_seconds', 'is', null),
      eb('width', 'is', null),
      eb('height', 'is', null),
      eb('thumbnail_key', 'is', null),
      eb('preview_key', 'is', null),
    ]))
    .orderBy('created_at', 'asc')
    .orderBy('attachment_id', 'asc')
  if (options.attachmentIds?.length) query = query.where('attachment_id', 'in', options.attachmentIds)
  if (options.limit !== undefined) query = query.limit(options.limit)
  const rows = await query.execute()
  const attachmentsDir = join(mediaRoot, 'attachments')
  const outcomes: VideoBackfillOutcome[] = []
  let updated = 0

  for (const row of rows) {
    if (!row.storage_key || !/^[0-9a-f-]{36}\.[a-z0-9]+$/i.test(row.storage_key)) {
      outcomes.push({attachmentId: row.attachment_id, action: 'invalid-storage-key'})
      continue
    }
    const sourcePath = join(attachmentsDir, row.storage_key)
    try {
      await access(sourcePath)
    } catch {
      outcomes.push({attachmentId: row.attachment_id, action: 'missing-file'})
      continue
    }
    const needsMetadata = row.duration_seconds === null || row.width === null || row.height === null
    const needsPoster = row.thumbnail_key === null || row.preview_key === null
    const probe = needsMetadata ? await probeVideoMetadata(sourcePath) : null
    const outcome: VideoBackfillOutcome = {
      attachmentId: row.attachment_id,
      action: 'unchanged',
      ...(probe ? {metadata: probe.ok ? 'probed' as const : probe.reason} : {}),
      poster: needsPoster ? 'missing' : 'present',
    }
    if (!options.apply) {
      outcome.action = (probe?.ok || needsPoster) ? 'would-attempt' : 'unchanged'
      outcomes.push(outcome)
      continue
    }
    // Only null columns are ever written, so an existing canonical value —
    // including one a concurrent upload completion just set — survives.
    const patch: {
      width?: number; height?: number; duration_seconds?: number
      thumbnail_key?: string; preview_key?: string; updated_at: Date
    } = {updated_at: new Date()}
    if (probe?.ok) {
      if (row.width === null) patch.width = probe.metadata.width
      if (row.height === null) patch.height = probe.metadata.height
      if (row.duration_seconds === null) patch.duration_seconds = probe.metadata.durationSeconds
    }
    if (needsPoster) {
      const poster = await generateVideoPoster({
        attachmentsDir, attachmentId: row.attachment_id, sourcePath, mimeType: row.mime_type,
      })
      outcome.poster = poster ? 'generated' : 'failed'
      if (poster) {
        if (row.thumbnail_key === null) patch.thumbnail_key = poster.thumbnailKey
        if (row.preview_key === null) patch.preview_key = poster.previewKey
      }
    }
    if (Object.keys(patch).length > 1) {
      await db.updateTable('attachments').set(patch)
        .where('attachment_id', '=', row.attachment_id).where('status', '=', 'ready').execute()
      outcome.action = 'updated'
      updated += 1
    }
    outcomes.push(outcome)
  }
  return {mode: options.apply ? 'apply' : 'dry-run', candidates: rows.length, updated, outcomes}
}
