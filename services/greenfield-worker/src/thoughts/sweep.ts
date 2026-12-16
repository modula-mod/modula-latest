import {sql} from 'kysely'

import type {ModulaWorkerDb} from '../database.js'

/**
 * Thought retention sweep (Thoughts domain, provisional migration 188).
 * Mirrors the canonical API-side implementation in
 * services/greenfield-api/src/domains/thoughts/sweeps.ts:
 *   - a thought is absent from every read the moment it expires or is
 *     deleted, but the row is kept 30 days past that moment so a report
 *     filed while it was live can be triaged, then hard-deleted;
 *   - reactions cascade from the thought row;
 *   - nothing live is ever touched.
 *
 * Bounded per pass (batchSize, oldest first); idempotent — a second
 * pass with nothing newly stale changes 0 rows.
 */
export const THOUGHT_SWEEP_INTERVAL_MS = 6 * 60 * 60_000
export const THOUGHT_RETENTION_DAYS = 30
export const DEFAULT_THOUGHT_SWEEP_BATCH_SIZE = 500

const DAY_MS = 24 * 60 * 60 * 1000

export type ThoughtSweepResult = {
  purgedThoughts: number
}

export async function runThoughtRetentionSweep(
  db: ModulaWorkerDb,
  options: {now?: Date; batchSize?: number} = {},
): Promise<ThoughtSweepResult> {
  const now = options.now ?? new Date()
  const limit = options.batchSize ?? DEFAULT_THOUGHT_SWEEP_BATCH_SIZE
  const cutoff = new Date(now.getTime() - THOUGHT_RETENTION_DAYS * DAY_MS)
  return db.transaction().execute(async trx => {
    const stale = await trx.selectFrom('greenfield_thoughts').select('thought_id')
      // least() ignores a null deleted_at, and a thought deleted after
      // it had already expired still ages from its expiry.
      .where(sql<boolean>`least(deleted_at, expires_at) < ${cutoff}
        and (deleted_at is not null or expires_at <= ${now})`)
      .orderBy(sql`least(deleted_at, expires_at)`, 'asc')
      .limit(limit)
      .execute()
    let purgedThoughts = 0
    if (stale.length > 0) {
      const deleted = await trx.deleteFrom('greenfield_thoughts')
        .where('thought_id', 'in', stale.map(row => row.thought_id)).executeTakeFirst()
      purgedThoughts = Number(deleted.numDeletedRows)
    }
    return {purgedThoughts}
  })
}
