/**
 * Fill canonical duration/dimensions and poster derivatives for ready videos
 * stored before upload completion probed them. Dry-run is the default and
 * writes nothing (it only probes); --apply is a production write when pointed
 * at production and needs its own explicit go. Idempotent: only null columns
 * are filled, nothing is deleted or re-encoded.
 *
 * Usage:
 *   MODULA_DATABASE_URL=... MODULA_MEDIA_ROOT=... \
 *     tsx scripts/backfill-video-attachment-metadata.ts [--apply] \
 *     [--limit N] [--attachment-id UUID ...]
 */
import {createDb} from '../src/database/client.js'
import {backfillVideoAttachmentMetadata} from '../src/domains/attachments/video-metadata-backfill.js'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const limitIndex = args.indexOf('--limit')
const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) : undefined
if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
  throw new Error('--limit must be a positive integer')
}
const attachmentIds = args.flatMap((arg, index) => {
  if (arg !== '--attachment-id') return []
  const value = args[index + 1]
  if (!value) throw new Error('--attachment-id requires a value')
  return [value]
})
const databaseUrl = process.env.MODULA_DATABASE_MIGRATOR_URL ?? process.env.MODULA_DATABASE_URL
if (!databaseUrl) throw new Error('MODULA_DATABASE_MIGRATOR_URL or MODULA_DATABASE_URL is required')
const mediaRoot = process.env.MODULA_MEDIA_ROOT
if (!mediaRoot) throw new Error('MODULA_MEDIA_ROOT is required (no default: the wrong root would report every file missing)')

const db = createDb(databaseUrl)
try {
  const summary = await backfillVideoAttachmentMetadata(db, mediaRoot, {apply, limit, attachmentIds})
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
} finally {
  await db.destroy()
}
