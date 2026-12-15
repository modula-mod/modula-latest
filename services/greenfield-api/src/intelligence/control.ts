import {randomUUID} from 'node:crypto'
import {IntelligenceError, isTerminalMissionStatus} from '@modula/intelligence-contracts'
import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {IntelligenceRepository} from './repository.js'

/**
 * Moliboo stop ladder (find 478, migration 188): Steer / Answer now /
 * Stop this / Pause everything, with approvals never weakened.
 *
 * What is real here, against the runtime that exists: missions run
 * synchronously through MissionRuntime (deterministic planner, governed
 * dispatch, an in-process AbortController per running mission). So:
 *  - Pause everything is a durable per-account row checked fresh before
 *    start, approve and execute, and again inside the tool-execute port
 *    immediately before a tool runs. Drafts can still be created and
 *    approvals can still be rejected; nothing is approved, expired or
 *    bypassed by pausing, and there is no blanket full-auto anywhere.
 *  - Stop this is the existing cancel route (abort + cancelled commit).
 *  - Answer now cancels what remains and returns exactly the executions
 *    that completed, naming any execution still marked running: an
 *    in-flight tool call may finish after the abort, and this response
 *    says so instead of claiming it stopped.
 *  - Steer amends a DRAFT mission's objective, which the planner really
 *    reads at start. A mission already planned or running cannot be
 *    steered by this runtime -- there is no loop consuming notes -- so
 *    that is a 409 naming Answer now / Stop this, never a stored note
 *    nothing reads. A check-in-frequency preference is likewise not
 *    built: nothing emits check-ins to prefer about.
 */

export async function dispatchPausedAt(db: ModulaDb, accountId: string): Promise<Date | null> {
  const rows = await sql<any>`
    SELECT paused_at FROM intelligence_dispatch_control WHERE account_id = ${accountId}`.execute(db)
  const value = rows.rows[0]?.paused_at
  return value ? new Date(value) : null
}

export async function assertDispatchNotPaused(db: ModulaDb, accountId: string): Promise<void> {
  if (await dispatchPausedAt(db, accountId)) {
    throw new IntelligenceError('INVALID_MISSION_STATE', 'Everything is paused. Resume before anything runs.', {reasonCode: 'DISPATCH_PAUSED'})
  }
}

export class IntelligenceControlService {
  private readonly repository: IntelligenceRepository

  constructor(
    private readonly db: ModulaDb,
    private readonly cancel: (accountId: string, missionId: string) => Promise<unknown>,
  ) {
    this.repository = new IntelligenceRepository(db)
  }

  async status(accountId: string) {
    const pausedAt = await dispatchPausedAt(this.db, accountId)
    return {paused: Boolean(pausedAt), pausedAt: pausedAt?.toISOString() ?? null}
  }

  async pauseEverything(accountId: string) {
    await this.db.transaction().execute(async trx => {
      await sql`
        INSERT INTO intelligence_dispatch_control (account_id, paused_at, updated_at)
        VALUES (${accountId}, NOW(), NOW())
        ON CONFLICT (account_id) DO UPDATE
          SET paused_at = COALESCE(intelligence_dispatch_control.paused_at, NOW()), updated_at = NOW()`.execute(trx)
      await this.event(trx, accountId, null, 'pause_everything', {})
    })
    return {
      ...(await this.status(accountId)),
      honesty: 'No mission will start, be approved into dispatch, or run a tool while paused. A tool call already in flight may still finish, and a mission caught between steps will fail rather than dispatch its next tool or resume later; its record will show what actually happened. Missions not yet dispatched simply wait.',
    }
  }

  async resumeEverything(accountId: string) {
    await this.db.transaction().execute(async trx => {
      await sql`
        INSERT INTO intelligence_dispatch_control (account_id, paused_at, updated_at)
        VALUES (${accountId}, NULL, NOW())
        ON CONFLICT (account_id) DO UPDATE SET paused_at = NULL, updated_at = NOW()`.execute(trx)
      await this.event(trx, accountId, null, 'resume_everything', {})
    })
    return this.status(accountId)
  }

  async steer(accountId: string, missionId: string, input: {note?: unknown}) {
    const note = typeof input.note === 'string' ? input.note.trim() : ''
    if (!note || note.length > 1000) {
      throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'Steer note must contain 1 to 1000 characters')
    }
    const mission = await this.repository.ownedMission(accountId, missionId)
    if (mission.status !== 'draft') {
      throw new IntelligenceError('INVALID_MISSION_STATE',
        `A ${mission.status} mission cannot be steered: it is already planned and nothing would read the note. Use Answer now or Stop this, then start a new mission.`,
        {reasonCode: 'STEER_ONLY_DRAFT'})
    }
    return this.db.transaction().execute(async trx => {
      // Lock and re-read inside the transaction: two concurrent steers
      // serialise on the mission row and both notes survive, instead of
      // each writing a whole objective built from the same original.
      const locked = await sql<any>`
        SELECT objective, status FROM intelligence_missions
        WHERE mission_id = ${missionId} AND owner_account_id = ${accountId} FOR UPDATE`.execute(trx)
      if (!locked.rows[0] || locked.rows[0].status !== 'draft') {
        throw new IntelligenceError('INVALID_MISSION_STATE', 'Mission is no longer a draft', {reasonCode: 'STEER_ONLY_DRAFT'})
      }
      const objective = `${locked.rows[0].objective}\nSteer: ${note}`
      if (objective.length > 8000) {
        throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'The steered objective would exceed 8000 characters')
      }
      const rows = await sql<any>`
        UPDATE intelligence_missions SET objective = ${objective}, updated_at = NOW()
        WHERE mission_id = ${missionId} AND owner_account_id = ${accountId} AND status = 'draft'
        RETURNING mission_id, objective, status`.execute(trx)
      if (!rows.rows[0]) {
        throw new IntelligenceError('INVALID_MISSION_STATE', 'Mission is no longer a draft', {reasonCode: 'STEER_ONLY_DRAFT'})
      }
      await this.event(trx, accountId, missionId, 'steer', {noteLength: note.length})
      return {missionId, status: rows.rows[0].status, objective: rows.rows[0].objective}
    })
  }

  async answerNow(accountId: string, missionId: string) {
    const mission = await this.repository.ownedMission(accountId, missionId)
    let cancelled = false
    if (!isTerminalMissionStatus(mission.status)) {
      await this.cancel(accountId, missionId)
      cancelled = true
    }
    const tombstone = await this.repository.tombstone(missionId)
    const executions = await sql<any>`
      SELECT execution_id, proposal_id, status, result, error_code, started_at, completed_at
      FROM intelligence_runs WHERE mission_id = ${missionId} ORDER BY created_at, execution_id`.execute(this.db)
    const pendingApprovals = await sql<any>`
      SELECT count(*)::int AS count FROM intelligence_approvals
      WHERE mission_id = ${missionId} AND status = 'pending'`.execute(this.db)
    const latest = await this.repository.ownedMission(accountId, missionId)
    const inFlight = executions.rows.filter(row => row.status === 'running')
    await this.event(this.db, accountId, missionId, 'answer_now', {
      cancelled, completed: executions.rows.filter(row => row.status === 'completed').length,
      inFlight: inFlight.length,
    })
    return {
      missionId,
      status: latest.status,
      cancelledWhatRemained: cancelled,
      partialResults: executions.rows
        .filter(row => row.status === 'completed')
        .map(row => ({
          executionId: row.execution_id, proposalId: row.proposal_id,
          result: tombstone ? null : row.result,
          completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        })),
      failed: executions.rows.filter(row => row.status === 'failed')
        .map(row => ({executionId: row.execution_id, errorCode: row.error_code ?? null})),
      inFlightMayStillComplete: inFlight.map(row => row.execution_id),
      pendingApprovals: pendingApprovals.rows[0]?.count ?? 0,
      honesty: inFlight.length
        ? 'An in-flight tool call was already running and may still finish despite the stop. Check the mission record for what actually happened; nothing further will be dispatched.'
        : 'Nothing was in flight. What completed is above; nothing further will be dispatched for this mission.',
    }
  }

  private async event(db: any, accountId: string, missionId: string | null, action: string, detail: Record<string, unknown>) {
    await sql`
      INSERT INTO intelligence_control_events (id, account_id, mission_id, action, detail)
      VALUES (${randomUUID()}, ${accountId}, ${missionId}, ${action}, ${JSON.stringify(detail)}::jsonb)`.execute(db)
  }
}
