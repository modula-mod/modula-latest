import {rm} from 'node:fs/promises'
import {join} from 'node:path'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'
import {validatedAttachmentsRoot} from '../media/cleanup.js'

/**
 * P14 E2EE disappearing-message sweep (audit R7): physically delete
 * envelope ciphertext whose disappearing timer has elapsed.
 *
 * The API's E2eeService.sweepExpired implemented exactly this delete but
 * had no caller anywhere in the API or the worker, so expired ciphertext
 * was only filtered out of list responses and persisted in the live table
 * (and in backups) indefinitely. This pass is the production caller: it
 * runs on its own timer in main.ts (MODULA_WORKER_E2EE_SWEEP_INTERVAL_MS,
 * default 60 s), GF-OPS-01(c) shape like the live sweep.
 *
 * The delete is a hard DELETE of the row, matching the API sweep's
 * semantics — not a soft mark — so the ciphertext leaves the live table.
 * Rows deleted here still exist in any backup taken before the deletion
 * until that backup rotates out; the disappearing promise is enforced at
 * rest in the live database, and backup rotation bounds the tail.
 *
 * Encrypted media blobs follow their envelope. The API download gate
 * denies a blob the moment its bound envelope is deleted or expires, and
 * this pass then deletes the bytes and the row of any bound blob whose
 * envelope no longer exists — which covers delete-for-everyone as well as
 * expiry, including envelopes removed by an older sweep. A blob is only
 * touched when its JSONB binding is well formed, its kind is the opaque
 * octet-stream kind, and its storage key is the safe filesystem shape;
 * anything else is left in place and stays denied at the gate.
 *
 * Idempotent: a second pass with nothing newly expired deletes 0 rows.
 */
export const E2EE_ENVELOPE_SWEEP_INTERVAL_MS = 60_000

const SAFE_STORAGE_KEY = /^[0-9a-f-]{36}\.[a-z0-9]+$/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BLOB_BATCH = 500

export type E2eeEnvelopeSweepResult = {
  deleted: number
  deletedBlobs: number
}

function boundEnvelopeId(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const raw = (metadata as Record<string, unknown>).e2eeAttachment
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const binding = raw as Record<string, unknown>
  if (binding.v !== 1 || typeof binding.envelopeId !== 'string' || !UUID_RE.test(binding.envelopeId)) return null
  if (typeof binding.conversationId !== 'string' || !UUID_RE.test(binding.conversationId)) return null
  if (!Number.isInteger(binding.position) || (binding.position as number) < 0 || (binding.position as number) > 3) return null
  return binding.envelopeId
}

export async function runE2eeEnvelopeSweepPass(
  db: ModulaWorkerDb,
  options: {now?: Date; mediaRoot?: string} = {},
): Promise<E2eeEnvelopeSweepResult> {
  const now = options.now ?? new Date()
  const result = await db
    .deleteFrom('e2ee_envelopes')
    .where('expires_at', 'is not', null)
    .where('expires_at', '<=', now)
    .executeTakeFirst()
  const deleted = Number(result.numDeletedRows ?? 0)
  if (!options.mediaRoot) return {deleted, deletedBlobs: 0}

  const candidates = await db
    .selectFrom('attachments')
    .select(['attachment_id', 'storage_key', 'storage_provider', 'metadata'])
    .where('kind', '=', 'unknown')
    .where('mime_type', '=', 'application/octet-stream')
    .where('attached_at', 'is not', null)
    .where(sql<boolean>`metadata -> 'e2eeAttachment' is not null`)
    .where(sql<boolean>`not exists (select 1 from e2ee_envelopes e where e.envelope_id::text = attachments.metadata -> 'e2eeAttachment' ->> 'envelopeId')`)
    .orderBy('attached_at', 'asc')
    .limit(BLOB_BATCH)
    .execute()
  const bound = candidates
    .map(row => ({row, envelopeId: boundEnvelopeId(row.metadata)}))
    .filter((item): item is {row: (typeof candidates)[number]; envelopeId: string} => item.envelopeId !== null)
  if (bound.length === 0) return {deleted, deletedBlobs: 0}
  const live = new Set(
    (await db
      .selectFrom('e2ee_envelopes')
      .select('envelope_id')
      .where('envelope_id', 'in', [...new Set(bound.map(item => item.envelopeId))])
      .execute()).map(row => row.envelope_id),
  )
  const orphaned = bound.filter(item => !live.has(item.envelopeId))
  if (orphaned.length === 0) return {deleted, deletedBlobs: 0}

  const attachmentsRoot = await validatedAttachmentsRoot(options.mediaRoot)
  let deletedBlobs = 0
  for (const {row, envelopeId} of orphaned) {
    if (row.storage_provider !== 'filesystem') continue
    if (row.storage_key !== null && !SAFE_STORAGE_KEY.test(row.storage_key)) continue
    const removed = await db.transaction().execute(async trx => {
      // Re-check under the row lock: the binding must still be the same and
      // the envelope must still be gone, so a blob can never be deleted
      // from under a live envelope.
      const current = await trx
        .selectFrom('attachments')
        .select(['storage_key', 'storage_provider', 'metadata'])
        .where('attachment_id', '=', row.attachment_id)
        .forUpdate()
        .executeTakeFirst()
      if (!current || boundEnvelopeId(current.metadata) !== envelopeId) return false
      if (current.storage_provider !== 'filesystem') return false
      if (current.storage_key !== null && !SAFE_STORAGE_KEY.test(current.storage_key)) return false
      const envelope = await trx
        .selectFrom('e2ee_envelopes')
        .select('envelope_id')
        .where('envelope_id', '=', envelopeId)
        .executeTakeFirst()
      if (envelope) return false
      // Bytes before the row: a filesystem error rolls back and keeps the
      // storage key for a later retry.
      if (current.storage_key) await rm(join(attachmentsRoot, current.storage_key), {force: true})
      await trx.deleteFrom('attachments').where('attachment_id', '=', row.attachment_id).execute()
      return true
    })
    if (removed) deletedBlobs += 1
  }
  return {deleted, deletedBlobs}
}
