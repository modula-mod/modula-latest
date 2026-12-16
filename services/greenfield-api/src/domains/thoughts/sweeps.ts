import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'

/**
 * Thought retention sweep. The worker runs the same rule on its timer
 * (services/greenfield-worker/src/thoughts/sweep.ts); this API-side
 * implementation is the canonical, testable form, following
 * runGoalRetentionSweeps.
 *
 * A thought is absent from every read the moment it expires or is
 * deleted. The row itself is kept for 30 days after that moment so a
 * report filed while it was live can still be triaged against real
 * content, then hard-deleted; reactions cascade. Nothing live is ever
 * touched, and the batch is bounded oldest-first.
 */
export const THOUGHT_RETENTION_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

export type ThoughtSweepResult = {
  purgedThoughts: number
}

export async function runThoughtRetentionSweeps(
  db: ModulaDb,
  now: Date = new Date(),
  limit = 500,
): Promise<ThoughtSweepResult> {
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
