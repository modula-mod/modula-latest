/**
 * Goals domain contracts (migration 175; DESIGN ~/workspace/modula-goals/
 * DESIGN.md §2.1). Personal goals owned by the caller's personal actor.
 *
 * Progress is a server fact, never a client assertion: `currentAmount`,
 * `progressPercent`, `progressUpdatedAt`, `streakCurrentDays`, `status`
 * and `completedAt` are computed by the server from the recorded progress
 * history and appear in NO input type — there is no wire shape a client
 * can use to set them. Progress is recorded as signed amount entries
 * (`amountDelta`) against an immutable `targetAmount` in a named `unit`;
 * a binary goal is simply `targetAmount: 1, unit: 'times'`.
 */

export type GoalStatus = 'active' | 'completed' | 'archived'

export type GoalDto = {
  id: string
  idempotencyKey: string | null
  title: string
  /** Display label only (e.g. 'km', 'pages', 'times'); never enters the math. */
  unit: string
  /** > 0, set at create, immutable in v1. */
  targetAmount: number
  /** SERVER-computed: sum of progress entries, clamped at 0. */
  currentAmount: number
  /** SERVER-computed: floor(100 * currentAmount / targetAmount), capped at 100. */
  progressPercent: number
  /** SERVER-computed: max(entry.recordedAt), or null before any progress. */
  progressUpdatedAt: string | null
  deadlineAt: string | null
  status: GoalStatus
  /** Stamped exactly once, at the active -> completed flip. */
  completedAt: string | null
  /** SERVER-computed from entry history in the actor's timezone. */
  streakCurrentDays: number
  /**
   * SERVER-computed history facts (find 58, forgiveness without
   * falsification): distinct local days with positive progress, and the
   * longest consecutive run of such days ever recorded. A missed day
   * ends streakCurrentDays truthfully, but never erases these — a client
   * can show what was built instead of only what was lost. Same positive-
   * entry day set and actor timezone as streakCurrentDays; corrections
   * (negative entries) neither add nor remove a progress day, exactly as
   * the current streak already behaves. No habit cadence exists in
   * Modula, so no grace/freeze day is invented here.
   */
  progressDays: number
  streakLongestDays: number
  version: number
  createdAt: string
  updatedAt: string
}

export type GoalProgressEntryDto = {
  id: string
  goalId: string
  /** Signed; positive progress, negative = correction. */
  amountDelta: number
  note: string | null
  /** Server timestamp, never client-supplied. */
  recordedAt: string
}

export type CreateGoalInput = {
  idempotencyKey?: string
  title: string
  unit?: string
  targetAmount: number
  deadlineAt?: string | null
}

/** Title/deadline ONLY — the type is the fence (target/unit are immutable). */
export type UpdateGoalInput = {
  title?: string
  deadlineAt?: string | null
  expectedVersion: number
}

export type RecordGoalProgressInput = {
  amountDelta: number
  note?: string | null
  /** Per-entry idempotency key: a retried record never double-counts. */
  idempotencyKey?: string
}
