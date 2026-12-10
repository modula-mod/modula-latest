import type {ModulaWorkerDb} from '../database.js'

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
 * Idempotent: a second pass with nothing newly expired deletes 0 rows.
 */
export const E2EE_ENVELOPE_SWEEP_INTERVAL_MS = 60_000

export type E2eeEnvelopeSweepResult = {
  deleted: number
}

export async function runE2eeEnvelopeSweepPass(
  db: ModulaWorkerDb,
  options: {now?: Date} = {},
): Promise<E2eeEnvelopeSweepResult> {
  const now = options.now ?? new Date()
  const result = await db
    .deleteFrom('e2ee_envelopes')
    .where('expires_at', 'is not', null)
    .where('expires_at', '<=', now)
    .executeTakeFirst()
  return {deleted: Number(result.numDeletedRows ?? 0)}
}
