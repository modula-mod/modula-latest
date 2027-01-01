import type {ModulaWorkerDb} from '../database.js'

/**
 * Tempo Chat lifecycle sweep (migration 188). Mirrors the canonical API-side
 * implementation in services/greenfield-api/src/domains/messaging/
 * features4.ts (MessagingFeaturesService.sweepTempo):
 *
 * - Warning: a tempo conversation entering its last TEMPO_WARNING_LEAD_MS
 *   (5 minutes) is stamped tempo_warning_sent_at exactly once. The API
 *   process publishes the expiring signal when its own timer runs the
 *   canonical sweep; this worker pass only guarantees the stamp and the
 *   deletion happen even if the API timer is off — clients also read the
 *   warning state from the conversation DTO (tempoExpiresAt), so the
 *   warning never depends on one process winning the race.
 * - Expiry: a tempo conversation at or past tempo_expires_at is
 *   HARD-deleted — messages, media bindings, memberships (the read/delivery
 *   receipt state) and the conversation row. Child rows this worker does
 *   not model (reactions, edits, pins, saves, mentions, scheduled sends)
 *   are removed by the ON DELETE CASCADE foreign keys on the message and
 *   conversation rows; the API-side canonical sweep deletes them
 *   explicitly. No soft delete, no grace copy.
 *
 * Bounded per pass (batchSize, oldest first) and idempotent; rows are
 * locked FOR UPDATE SKIP LOCKED so the API timer and this pass can overlap
 * without double-processing.
 */
export const TEMPO_SWEEP_INTERVAL_MS = 60_000
export const TEMPO_WARNING_LEAD_MS = 5 * 60 * 1000
export const DEFAULT_TEMPO_SWEEP_BATCH_SIZE = 200

export type TempoSweepResult = {
  warned: number
  expired: number
}

export async function runTempoSweep(
  db: ModulaWorkerDb,
  options: {now?: Date; batchSize?: number} = {},
): Promise<TempoSweepResult> {
  const now = options.now ?? new Date()
  const limit = options.batchSize ?? DEFAULT_TEMPO_SWEEP_BATCH_SIZE
  const warnUntil = new Date(now.getTime() + TEMPO_WARNING_LEAD_MS)
  return db.transaction().execute(async trx => {
    const warnRows = await trx.selectFrom('greenfield_conversations')
      .select('conversation_id')
      .where('kind', '=', 'tempo').where('tempo_warning_sent_at', 'is', null)
      .where('tempo_expires_at', '>', now).where('tempo_expires_at', '<=', warnUntil)
      .orderBy('tempo_expires_at').limit(limit).forUpdate().skipLocked().execute()
    let warned = 0
    if (warnRows.length > 0) {
      const updated = await trx.updateTable('greenfield_conversations').set({tempo_warning_sent_at: now})
        .where('conversation_id', 'in', warnRows.map(r => r.conversation_id)).executeTakeFirst()
      warned = Number(updated.numUpdatedRows)
    }

    const expiredRows = await trx.selectFrom('greenfield_conversations')
      .select('conversation_id')
      .where('kind', '=', 'tempo').where('tempo_expires_at', '<=', now)
      .orderBy('tempo_expires_at').limit(limit).forUpdate().skipLocked().execute()
    let expired = 0
    if (expiredRows.length > 0) {
      const ids = expiredRows.map(r => r.conversation_id)
      const messages = await trx.selectFrom('greenfield_conversation_messages')
        .select('message_id').where('conversation_id', 'in', ids).execute()
      const messageIds = messages.map(m => m.message_id)
      if (messageIds.length > 0) {
        await trx.deleteFrom('greenfield_message_attachments').where('message_id', 'in', messageIds).execute()
      }
      await trx.deleteFrom('greenfield_conversation_messages').where('conversation_id', 'in', ids).execute()
      await trx.deleteFrom('greenfield_conversation_members').where('conversation_id', 'in', ids).execute()
      const deleted = await trx.deleteFrom('greenfield_conversations').where('conversation_id', 'in', ids).executeTakeFirst()
      expired = Number(deleted.numDeletedRows)
    }
    return {warned, expired}
  })
}
