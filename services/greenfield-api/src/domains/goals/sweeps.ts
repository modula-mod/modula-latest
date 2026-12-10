import type {ModulaDb} from '../../database/client.js'

/**
 * Goal retention sweep (DESIGN ~/workspace/modula-goals/DESIGN.md §4).
 * The worker runs the same rule on its timer
 * (services/greenfield-worker/src/goals/sweep.ts); this API-side
 * implementation is the canonical, testable form, following
 * runDraftRetentionSweeps.
 *
 * - Tombstone purge ONLY: goals soft-deleted more than 30 days ago are
 *   hard-deleted; their progress entries cascade from the goal row.
 * - There is deliberately NO abandoned-expiry for goals (a divergence
 *   from drafts, decided in DESIGN §4): a goal untouched for 180 days
 *   may be a marathon or a house deposit — inactivity is not
 *   abandonment, and expiring a goal could eat a completion fact.
 */
export const GOAL_TOMBSTONE_RETENTION_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

export type GoalSweepResult = {
  purgedGoals: number
}

export async function runGoalRetentionSweeps(
  db: ModulaDb,
  now: Date = new Date(),
  limit = 500,
): Promise<GoalSweepResult> {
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
