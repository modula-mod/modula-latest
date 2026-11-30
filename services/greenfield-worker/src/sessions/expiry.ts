import type {ModulaWorkerDb} from '../database.js'

/**
 * Session expiry sweep: marks dead sessions expired.
 *
 * Investigation (2026-11-30) found 84 expired-but-still-'active' session rows
 * on a single account and 383 system-wide. Nothing ever wrote
 * status='expired' for greenfield_sessions — the value exists in the type
 * and the check constraint, but no code path used it — so expired rows kept
 * inflating session counts and the in-app sessions list forever.
 *
 * This sweep is deliberately narrow:
 * - one UPDATE: status 'active' -> 'expired' where expires_at < now()
 * - NO deletes, NO token revocations, NO revoked_at writes
 * - live (unexpired) rows are untouched, as are already-'revoked' and
 *   already-'expired' rows
 * - bounded per pass (batchSize, oldest first) so a large backlog cannot
 *   hold the worker loop; the next pass picks up the remainder
 * - idempotent: a second pass with nothing newly expired expires 0 rows
 *
 * It runs on the worker main loop (hourly by default, see
 * SESSION_EXPIRY_SWEEP_INTERVAL_MS and main.ts), the same interval-gated
 * pattern as the notification-rules sweep and the digest pass. No migration
 * is needed: the table, the status value and the constraint already exist.
 */
export const SESSION_EXPIRY_SWEEP_INTERVAL_MS = 60 * 60_000
export const DEFAULT_SESSION_EXPIRY_BATCH_SIZE = 200

export type SessionExpirySweepOptions = {
  now?: Date
  batchSize?: number
}

export type SessionExpirySweepResult = {
  expired: number
}

export async function runSessionExpirySweep(
  db: ModulaWorkerDb,
  options: SessionExpirySweepOptions = {},
): Promise<SessionExpirySweepResult> {
  const now = options.now ?? new Date()
  const batchSize = options.batchSize ?? DEFAULT_SESSION_EXPIRY_BATCH_SIZE
  const result = await db
    .updateTable('greenfield_sessions')
    .set({status: 'expired'})
    .where('session_id', 'in', (eb) =>
      eb
        .selectFrom('greenfield_sessions')
        .select('session_id')
        .where('status', '=', 'active')
        .where('expires_at', '<', now)
        .orderBy('expires_at', 'asc')
        .limit(batchSize),
    )
    .executeTakeFirstOrThrow()
  return {expired: Number(result.numUpdatedRows)}
}
