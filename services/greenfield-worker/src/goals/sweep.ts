import type {ModulaWorkerDb} from '../database.js'

/**
 * Goal retention sweep (Goals domain, migration 175; DESIGN
 * ~/workspace/modula-goals/DESIGN.md §4). Mirrors the canonical API-side
 * implementation in services/greenfield-api/src/domains/goals/sweeps.ts:
 *
 * - Tombstone purge ONLY: goals soft-deleted more than 30 days ago are
 *   hard-deleted; progress entries cascade from the goal row.
 * - Deliberately NO abandoned-expiry (unlike drafts): inactivity is not
 *   abandonment for goals.
 *
 * Bounded per pass (batchSize, oldest first); idempotent — a second
 * pass with nothing newly stale changes 0 rows.
 */
export const GOAL_SWEEP_INTERVAL_MS = 6 * 60 * 60_000
export const GOAL_TOMBSTONE_RETENTION_DAYS = 30
export const DEFAULT_GOAL_SWEEP_BATCH_SIZE = 500

const DAY_MS = 24 * 60 * 60 * 1000

export type GoalSweepResult = {
  purgedGoals: number
}

export async function runGoalRetentionSweep(
  db: ModulaWorkerDb,
  options: {now?: Date; batchSize?: number} = {},
): Promise<GoalSweepResult> {
  const now = options.now ?? new Date()
  const limit = options.batchSize ?? DEFAULT_GOAL_SWEEP_BATCH_SIZE
  const tombstoneCutoff = new Date(now.getTime() - GOAL_TOMBSTONE_RETENTION_DAYS * DAY_MS)
  return db.transaction().execute(async trx => {
    const stale = await trx.selectFrom('greenfield_goals').select('goal_id')
      .where('deleted_at', 'is not', null).where('deleted_at', '<', tombstoneCutoff)
      .orderBy('deleted_at', 'asc').limit(limit).execute()
    let purgedGoals = 0
    if (stale.length > 0) {
      const deleted = await trx.deleteFrom('greenfield_goals')
        .where('goal_id', 'in', stale.map(row => row.goal_id)).executeTakeFirst()
      purgedGoals = Number(deleted.numDeletedRows)
    }
    return {purgedGoals}
  })
}
