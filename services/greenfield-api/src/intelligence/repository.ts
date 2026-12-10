import type {
  AkiCheck,
  AkiDecision,
  ApprovalStatus,
  EvidenceReference,
  GaiaPlan,
  GovernorDecision,
  IntelligenceApproval,
  IntelligenceApprovalQueueItem,
  IntelligenceArtifact,
  IntelligenceExecution,
  IntelligenceLedgerEvent,
  IntelligenceLedgerEventType,
  IntelligenceListPage,
  IntelligenceMission,
  IntelligenceMissionStatus,
  LedgerActor,
  ModulaActionProposal,
} from '@modula/intelligence-contracts'
import {assertMissionTransition, IntelligenceError} from '@modula/intelligence-contracts'
import {sql, type Transaction} from 'kysely'
import type {Database} from '../database/types.js'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {
  redactAkiDecision, redactApproval, redactArtifact, redactEvidence,
  redactExecution, redactGovernorDecision, redactLedgerEvent, redactMission,
  redactPlan, redactPlanStep, redactProposal, REDACTED_TEXT, type LedgerTombstone,
} from './ledger-privacy/redact.js'
import {toTombstone} from './ledger-privacy/service.js'

type DbExecutor = ModulaDb | Transaction<Database>

export class IntelligenceRepository {
  constructor(private readonly db: ModulaDb) {}

  async createMission(input: {accountId: string; workspaceId?: string; objectiveId?: string; grantId?: string; objective: string; correlationId: string}): Promise<IntelligenceMission> {
    return this.db.transaction().execute(trx => this.createMissionInTransaction(trx, input))
  }

  /**
   * The same mission row plus mission.created Ledger event, written in the
   * caller's transaction. Circuit reuse uses this so the mission, the reuse
   * reference and the Circuit audit event commit or roll back together, and
   * no failure after the mission insert can leave an unrecorded mission.
   * The caller owns the transaction; this never commits or rolls back.
   */
  async createMissionInTransaction(trx: Transaction<Database>, input: {accountId: string; workspaceId?: string; objectiveId?: string; grantId?: string; objective: string; correlationId: string}): Promise<IntelligenceMission> {
    const now = new Date()
    const mission: IntelligenceMission = {id: uuidv7(), userId: input.accountId, workspaceId: input.workspaceId, objectiveId: input.objectiveId, grantId: input.grantId, objective: input.objective, status: 'draft', correlationId: input.correlationId, createdAt: now.toISOString(), updatedAt: now.toISOString()}
    await trx.insertInto('intelligence_missions').values({mission_id: mission.id, owner_account_id: input.accountId, workspace_id: input.workspaceId ?? null, objective_id: input.objectiveId ?? null, grant_id: input.grantId ?? null, objective: input.objective, status: 'draft', correlation_id: input.correlationId, created_at: now, updated_at: now, completed_at: null}).execute()
    await this.append(trx, mission, 'mission.created', {type: 'user', id: input.accountId}, {objective: input.objective, ...(input.objectiveId ? {objectiveId: input.objectiveId} : {}), ...(input.grantId ? {grantId: input.grantId} : {})})
    return mission
  }

  /**
   * Tombstones for missions whose content has just been read, inside the
   * caller's transaction. The mission rows are locked FOR SHARE first, in
   * mission-id order: erasure locks its mission FOR UPDATE, so either the
   * tombstone is already committed and visible here, or erasure waits until
   * this read commits. A read and an erasure can never interleave into
   * serving content the tombstone already covers. Redaction is never
   * behind the ledger-privacy flag: the flag gates creating tombstones,
   * and turning it off must not un-redact a person's content.
   */
  private async tombstones(trx: Transaction<Database>, missionIds: readonly string[]): Promise<Map<string, LedgerTombstone>> {
    const ids = [...new Set(missionIds)].sort()
    if (ids.length === 0) return new Map()
    await trx.selectFrom('intelligence_missions').select('mission_id')
      .where('mission_id', 'in', ids).orderBy('mission_id').forShare().execute()
    const rows = await trx.selectFrom('intelligence_ledger_tombstones').selectAll()
      .where('mission_id', 'in', ids).where('scope', '=', 'mission_payloads').execute()
    return new Map(rows.map(row => [row.mission_id, toTombstone(row)]))
  }

  /** One mission's tombstone, read after its content (see tombstones()). */
  async tombstone(missionId: string): Promise<LedgerTombstone | null> {
    return this.db.transaction().execute(async trx =>
      (await this.tombstones(trx, [missionId])).get(missionId) ?? null)
  }

  async listMissions(accountId: string): Promise<IntelligenceMission[]> {
    return this.db.transaction().execute(async trx => {
      const rows = await trx.selectFrom('intelligence_missions').selectAll().where('owner_account_id', '=', accountId).orderBy('created_at', 'desc').execute()
      const tombstones = await this.tombstones(trx, rows.map(row => row.mission_id))
      return rows.map(row => tombstones.has(row.mission_id) ? redactMission(toMission(row)) : toMission(row))
    })
  }

  /**
   * Cursor-paginated missions list for the native missions screen.
   * Index-backed: `intelligence_missions_owner_status_idx`
   * (owner_account_id, status, created_at DESC). Reads one page past the
   * limit to detect the next page; `total` counts the filtered set.
   */
  async listMissionsPage(accountId: string, input: {status?: IntelligenceMissionStatus; limit: number; offset: number}): Promise<IntelligenceListPage<IntelligenceMission>> {
    return this.db.transaction().execute(async trx => {
      let countQuery = trx.selectFrom('intelligence_missions').select(sql<number>`count(*)::int`.as('count')).where('owner_account_id', '=', accountId)
      if (input.status) countQuery = countQuery.where('status', '=', input.status)
      const totalRow = await countQuery.executeTakeFirstOrThrow()
      let rowsQuery = trx.selectFrom('intelligence_missions').selectAll().where('owner_account_id', '=', accountId)
      if (input.status) rowsQuery = rowsQuery.where('status', '=', input.status)
      const rows = await rowsQuery.orderBy('created_at', 'desc').limit(input.limit + 1).offset(input.offset).execute()
      const page = rows.slice(0, input.limit)
      const tombstones = await this.tombstones(trx, page.map(row => row.mission_id))
      const items = page.map(row => tombstones.has(row.mission_id) ? redactMission(toMission(row)) : toMission(row))
      return {items, nextCursor: rows.length > input.limit ? String(input.offset + input.limit) : null, limit: input.limit, total: Number(totalRow.count)}
    })
  }
  /**
   * Cross-mission approvals queue for the native approvals screen:
   * every approval belonging to the account, oldest first (most urgent —
   * approvals expire 24h after request). One row carries the mission
   * objective/status and the proposal family/capability so the queue
   * renders from this one call. The account+status filter is served by
   * `intelligence_approvals_owner_status_idx`
   * (requested_account_id, status, requested_at DESC); the oldest-first
   * sort (requested_at ASC) is not index-served by that DESC index —
   * irrelevant at current scale, no dedicated index.
   */
  async listApprovalsQueue(accountId: string, input: {status: ApprovalStatus; limit: number; offset: number}): Promise<IntelligenceListPage<IntelligenceApprovalQueueItem>> {
    return this.db.transaction().execute(async trx => {
      const totalRow = await trx.selectFrom('intelligence_approvals').select(sql<number>`count(*)::int`.as('count')).where('requested_account_id', '=', accountId).where('status', '=', input.status).executeTakeFirstOrThrow()
      const rows = await trx
        .selectFrom('intelligence_approvals as approval')
        .innerJoin('intelligence_missions as mission', 'mission.mission_id', 'approval.mission_id')
        .innerJoin('intelligence_proposals as proposal', 'proposal.proposal_id', 'approval.proposal_id')
        .select([
          'approval.approval_id as approval_id',
          'approval.mission_id as mission_id',
          'approval.proposal_id as proposal_id',
          'approval.requested_account_id as requested_account_id',
          'approval.resolver_account_id as resolver_account_id',
          'approval.reason as reason',
          'approval.status as status',
          'approval.requested_at as requested_at',
          'approval.resolved_at as resolved_at',
          'approval.expires_at as expires_at',
          'mission.objective as mission_objective',
          'mission.status as mission_status',
          'proposal.family as proposal_family',
          'proposal.capability as proposal_capability',
          'proposal.module_id as proposal_module_id',
        ])
        .where('approval.requested_account_id', '=', accountId)
        .where('approval.status', '=', input.status)
        .orderBy('approval.requested_at', 'asc')
        .limit(input.limit + 1)
        .offset(input.offset)
        .execute()
      const page = rows.slice(0, input.limit)
      const tombstones = await this.tombstones(trx, page.map(row => row.mission_id))
      return {
        items: page.map(row => ({
          approval: {
            id: row.approval_id,
            missionId: row.mission_id,
            proposalId: row.proposal_id,
            requestedUserId: row.requested_account_id,
            resolverUserId: row.resolver_account_id ?? undefined,
            reason: tombstones.has(row.mission_id) ? REDACTED_TEXT : row.reason,
            status: row.status as ApprovalStatus,
            requestedAt: row.requested_at.toISOString(),
            resolvedAt: row.resolved_at?.toISOString(),
            expiresAt: row.expires_at?.toISOString(),
          },
          mission: {id: row.mission_id, objective: tombstones.has(row.mission_id) ? REDACTED_TEXT : row.mission_objective, status: row.mission_status as IntelligenceMissionStatus},
          proposal: {id: row.proposal_id, family: row.proposal_family, capability: row.proposal_capability, moduleId: row.proposal_module_id ?? undefined},
        })),
        nextCursor: rows.length > input.limit ? String(input.offset + input.limit) : null,
        limit: input.limit,
        total: Number(totalRow.count),
      }
    })
  }
  async ownedMission(accountId: string, missionId: string, db: DbExecutor = this.db): Promise<IntelligenceMission> {
    const row = await db.selectFrom('intelligence_missions').selectAll().where('mission_id', '=', missionId).executeTakeFirst()
    if (!row) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission not found')
    if (row.owner_account_id !== accountId) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Mission belongs to another account')
    return toMission(row)
  }

  async transition(accountId: string, missionId: string, to: IntelligenceMissionStatus, event?: IntelligenceLedgerEventType, payload: Record<string, unknown> = {}): Promise<IntelligenceMission> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('intelligence_missions').selectAll().where('mission_id', '=', missionId).forUpdate().executeTakeFirst()
      if (!row) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission not found')
      if (row.owner_account_id !== accountId) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Mission belongs to another account')
      assertMissionTransition(row.status, to)
      const now = new Date()
      const completedAt = ['completed', 'failed', 'cancelled', 'blocked'].includes(to) ? now : null
      const updated = await trx.updateTable('intelligence_missions').set({status: to, updated_at: now, completed_at: completedAt}).where('mission_id', '=', missionId).returningAll().executeTakeFirstOrThrow()
      const mission = toMission(updated)
      if (event) await this.append(trx, mission, event, actorFor(event, accountId), payload)
      return mission
    })
  }

  async savePlan(mission: IntelligenceMission, plan: GaiaPlan, planningDurationMs?: number): Promise<void> {
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_plans').values({plan_id: plan.id, mission_id: mission.id, version: plan.version, summary: plan.summary, created_at: new Date(plan.createdAt)}).execute()
      for (const step of plan.steps) {
        await trx.insertInto('intelligence_plan_steps').values({step_id: step.id, plan_id: plan.id, mission_id: mission.id, order_index: step.order, description: step.description, capability: step.capability, dependencies: jsonb(step.dependencies), state: step.state, created_at: new Date(plan.createdAt), updated_at: new Date(plan.createdAt)}).execute()
        const proposal = step.actionProposal
        await trx.insertInto('intelligence_proposals').values({proposal_id: proposal.id, mission_id: mission.id, plan_id: plan.id, step_id: step.id, module_id: proposal.moduleId ?? null, family: proposal.family, capability: proposal.capability, action_id: proposal.actionId ?? null, input: proposal.input, requested_by: 'gaia', idempotency_key: proposal.idempotencyKey ?? null, created_at: new Date(plan.createdAt)}).execute()
        await this.append(trx, mission, 'proposal.created', {type: 'gaia'}, {family: proposal.family, capability: proposal.capability, input: proposal.input}, {proposalId: proposal.id})
      }
      await this.append(trx, mission, plan.version === 1 ? 'plan.created' : 'plan.revised', {type: 'gaia'}, {planId: plan.id, version: plan.version, summary: plan.summary, planningDurationMs, steps: plan.steps.map(step => ({id: step.id, order: step.order, capability: step.capability, dependencies: step.dependencies}))})
    })
  }

  async saveAki(mission: IntelligenceMission, decision: AkiDecision, durationMs?: number): Promise<void> {
    await this.db.transaction().execute(async trx => {
      await this.append(trx, mission, 'aki.verification_started', {type: 'aki'}, {}, {proposalId: decision.proposalId})
      await trx.insertInto('intelligence_aki_decisions').values({decision_id: decision.id, mission_id: decision.missionId, proposal_id: decision.proposalId, verdict: decision.verdict, risk: decision.risk, reversibility: decision.reversibility, checks: jsonb(decision.checks), evidence_state: decision.evidenceState, conflicts: jsonb(decision.conflicts), conditions: jsonb(decision.conditions), confidence: decision.confidence ?? null, created_at: new Date(decision.createdAt)}).execute()
      for (const evidence of decision.evidence) {
        await trx.insertInto('intelligence_evidence').values({evidence_id: evidence.id, mission_id: mission.id, proposal_id: decision.proposalId, kind: evidence.kind, source_id: evidence.sourceId ?? null, uri: evidence.uri ?? null, content_hash: evidence.hash ?? null, captured_at: evidence.capturedAt ? new Date(evidence.capturedAt) : null, metadata: {}, created_at: new Date()}).onConflict(oc => oc.column('evidence_id').doNothing()).execute()
      }
      await this.append(trx, mission, 'aki.decision_created', {type: 'aki'}, {verdict: decision.verdict, risk: decision.risk, reversibility: decision.reversibility, checks: decision.checks, evidenceState: decision.evidenceState, conditions: decision.conditions, conflicts: decision.conflicts, durationMs}, {proposalId: decision.proposalId, akiDecisionId: decision.id})
    })
  }

  async saveGovernor(mission: IntelligenceMission, decision: GovernorDecision, durationMs?: number): Promise<void> {
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_governor_decisions').values({governor_decision_id: decision.id, mission_id: decision.missionId, proposal_id: decision.proposalId, aki_decision_id: decision.akiDecisionId, authorization_state: decision.authorization, allowed_capabilities: jsonb(decision.allowedCapabilities), constraints: jsonb(decision.constraints), tier: decision.tier ?? null, policy_version: decision.policyVersion ?? null, created_at: new Date(decision.createdAt)}).execute()
      await this.append(trx, mission, 'governor.authorization_created', {type: 'governor'}, {authorization: decision.authorization, allowedCapabilities: decision.allowedCapabilities, constraints: decision.constraints, durationMs}, {proposalId: decision.proposalId, akiDecisionId: decision.akiDecisionId, governorDecisionId: decision.id})
    })
  }

  async createApproval(mission: IntelligenceMission, proposalId: string, reason: string): Promise<IntelligenceApproval> {
    const now = new Date()
    const approval: IntelligenceApproval = {id: uuidv7(), missionId: mission.id, proposalId, requestedUserId: mission.userId, reason, status: 'pending', requestedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString()}
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_approvals').values({approval_id: approval.id, mission_id: mission.id, proposal_id: proposalId, requested_account_id: mission.userId, resolver_account_id: null, reason, status: 'pending', requested_at: now, resolved_at: null, expires_at: new Date(approval.expiresAt!)}).execute()
      await this.append(trx, mission, 'approval.requested', {type: 'governor'}, {reason, status: 'pending', expiresAt: approval.expiresAt}, {proposalId, approvalId: approval.id})
    })
    return approval
  }

  async resolveApproval(accountId: string, missionId: string, approvalId: string, status: 'approved' | 'rejected'): Promise<IntelligenceApproval> {
    const outcome = await this.db.transaction().execute(async trx => {
      const missionRow = await trx.selectFrom('intelligence_missions').selectAll().where('mission_id', '=', missionId).forUpdate().executeTakeFirst()
      if (!missionRow) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission not found')
      if (missionRow.owner_account_id !== accountId) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Cannot resolve another account approval')
      const row = await trx.selectFrom('intelligence_approvals').selectAll().where('approval_id', '=', approvalId).where('mission_id', '=', missionId).forUpdate().executeTakeFirst()
      if (!row) throw new IntelligenceError('MISSION_NOT_FOUND', 'Approval not found')
      if (row.requested_account_id !== accountId) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Cannot resolve another account approval')
      if (row.status !== 'pending') throw new IntelligenceError('INVALID_MISSION_STATE', 'Approval is not pending')
      const now = new Date()
      // Same TTL as the live decideApproval path: rows stored without
      // expires_at (pre-fix rows) fall back to requestedAt + 24h instead
      // of never expiring.
      const expiresMs = row.expires_at ? row.expires_at.getTime() : row.requested_at.getTime() + 24 * 60 * 60_000
      if (expiresMs <= now.getTime()) {
        assertMissionTransition(missionRow.status, 'blocked')
        const expired = await trx.updateTable('intelligence_approvals').set({status: 'expired', resolved_at: now}).where('approval_id', '=', approvalId).where('status', '=', 'pending').returningAll().executeTakeFirstOrThrow()
        await trx.updateTable('intelligence_missions').set({status: 'blocked', updated_at: now, completed_at: now}).where('mission_id', '=', missionId).executeTakeFirstOrThrow()
        const mission = toMission(missionRow)
        await this.append(trx, mission, 'approval.expired', {type: 'system'}, {status: 'expired', approvalWaitDurationMs: now.getTime() - row.requested_at.getTime()}, {proposalId: row.proposal_id, approvalId})
        await this.append(trx, {...mission, status: 'blocked', updatedAt: now.toISOString(), completedAt: now.toISOString()}, 'mission.blocked', {type: 'system'}, {reasonCode: 'APPROVAL_REJECTED'}, {proposalId: row.proposal_id, approvalId})
        return {expired: true as const, approval: toApproval(expired)}
      }
      const updated = await trx.updateTable('intelligence_approvals').set({status, resolver_account_id: accountId, resolved_at: now}).where('approval_id', '=', approvalId).where('status', '=', 'pending').returningAll().executeTakeFirstOrThrow()
      const mission = toMission(missionRow)
      await this.append(trx, mission, status === 'approved' ? 'approval.approved' : 'approval.rejected', {type: 'user', id: accountId}, {status, approvalWaitDurationMs: now.getTime() - row.requested_at.getTime()}, {proposalId: row.proposal_id, approvalId})
      return {expired: false as const, approval: toApproval(updated)}
    })
    if (outcome.expired) throw new IntelligenceError('APPROVAL_REJECTED', 'Approval has expired')
    return outcome.approval
  }

  async proposal(missionId: string, proposalId: string): Promise<ModulaActionProposal> {
    const row = await this.db.selectFrom('intelligence_proposals').selectAll().where('mission_id', '=', missionId).where('proposal_id', '=', proposalId).executeTakeFirst()
    if (!row) throw new IntelligenceError('MISSION_NOT_FOUND', 'Proposal not found')
    return toProposal(row)
  }

  async latestProposal(missionId: string): Promise<ModulaActionProposal> {
    const row = await this.db.selectFrom('intelligence_proposals').selectAll().where('mission_id', '=', missionId).orderBy('created_at', 'desc').executeTakeFirst()
    if (!row) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission proposal not found')
    return toProposal(row)
  }

  async latestGovernor(missionId: string, proposalId: string): Promise<GovernorDecision> {
    const row = await this.db.selectFrom('intelligence_governor_decisions').selectAll().where('mission_id', '=', missionId).where('proposal_id', '=', proposalId).orderBy('created_at', 'desc').executeTakeFirst()
    if (!row) throw new IntelligenceError('MISSION_NOT_FOUND', 'Governor decision not found')
    return {id: row.governor_decision_id, missionId: row.mission_id, proposalId: row.proposal_id, authorization: row.authorization_state, allowedCapabilities: strings(row.allowed_capabilities), constraints: strings(row.constraints), akiDecisionId: row.aki_decision_id, tier: row.tier ?? undefined, policyVersion: row.policy_version ?? undefined, createdAt: row.created_at.toISOString()}
  }

  async approvalForProposal(missionId: string, proposalId: string): Promise<IntelligenceApproval | undefined> {
    const row = await this.db.selectFrom('intelligence_approvals').selectAll().where('mission_id', '=', missionId).where('proposal_id', '=', proposalId).executeTakeFirst()
    return row ? toApproval(row) : undefined
  }

  async getExecution(proposalId: string) {
    return this.db.selectFrom('intelligence_runs').selectAll().where('proposal_id', '=', proposalId).executeTakeFirst()
  }

  async claimExecution(mission: IntelligenceMission, proposal: ModulaActionProposal, governor: GovernorDecision, approval?: IntelligenceApproval) {
    return this.db.transaction().execute(async trx => {
      const existing = await trx.selectFrom('intelligence_runs').selectAll().where('proposal_id', '=', proposal.id).forUpdate().executeTakeFirst()
      if (existing) return {claimed: false as const, row: existing}
      const missionRow = await trx.selectFrom('intelligence_missions').selectAll().where('mission_id', '=', mission.id).forUpdate().executeTakeFirstOrThrow()
      assertMissionTransition(missionRow.status, 'running')
      const now = new Date()
      const executionId = uuidv7()
      const step = await trx.selectFrom('intelligence_proposals').select('step_id').where('proposal_id', '=', proposal.id).executeTakeFirstOrThrow()
      const row = await trx.insertInto('intelligence_runs').values({execution_id: executionId, mission_id: mission.id, proposal_id: proposal.id, governor_decision_id: governor.id, approval_id: approval?.id ?? null, status: 'running', idempotency_key: proposal.idempotencyKey ?? null, result: null, error_code: null, started_at: now, completed_at: null, created_at: now}).returningAll().executeTakeFirstOrThrow()
      await trx.insertInto('intelligence_run_steps').values({run_step_id: uuidv7(), execution_id: executionId, plan_step_id: step.step_id, status: 'running', started_at: now, completed_at: null, error_code: null}).execute()
      await trx.updateTable('intelligence_missions').set({status: 'running', updated_at: now}).where('mission_id', '=', mission.id).execute()
      await trx.updateTable('intelligence_plan_steps').set({state: 'running', updated_at: now}).where('step_id', '=', step.step_id).execute()
      await this.append(trx, {...mission, status: 'running', updatedAt: now.toISOString()}, 'execution.started', {type: 'command'}, {capability: proposal.capability}, {proposalId: proposal.id, governorDecisionId: governor.id, approvalId: approval?.id, executionId})
      return {claimed: true as const, row}
    })
  }

  async completeExecution(mission: IntelligenceMission, proposal: ModulaActionProposal, executionId: string, result: unknown): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const now = new Date()
      const artifactId = uuidv7()
      const currentRun = await trx.selectFrom('intelligence_runs').select('started_at').where('execution_id', '=', executionId).forUpdate().executeTakeFirstOrThrow()
      const executionDurationMs = currentRun.started_at ? now.getTime() - currentRun.started_at.getTime() : undefined
      const missionDurationMs = now.getTime() - Date.parse(mission.createdAt)
      await trx.updateTable('intelligence_runs').set({status: 'completed', result: json(result), completed_at: now}).where('execution_id', '=', executionId).where('status', '=', 'running').executeTakeFirstOrThrow()
      await trx.updateTable('intelligence_run_steps').set({status: 'completed', completed_at: now}).where('execution_id', '=', executionId).execute()
      await trx.updateTable('intelligence_plan_steps').set({state: 'completed', updated_at: now}).where('step_id', '=', trx.selectFrom('intelligence_proposals').select('step_id').where('proposal_id', '=', proposal.id)).execute()
      await trx.insertInto('intelligence_artifacts').values({artifact_id: artifactId, mission_id: mission.id, execution_id: executionId, kind: 'runtime.result', media_type: 'application/json', uri: null, content_hash: null, metadata: {result: json(result)}, created_at: now}).execute()
      await trx.updateTable('intelligence_missions').set({status: 'completed', updated_at: now, completed_at: now}).where('mission_id', '=', mission.id).where('status', '=', 'running').executeTakeFirstOrThrow()
      const completed = {...mission, status: 'completed' as const, updatedAt: now.toISOString(), completedAt: now.toISOString()}
      await this.append(trx, completed, 'execution.completed', {type: 'runtime'}, {result: json(result), executionDurationMs}, {proposalId: proposal.id, executionId})
      await this.append(trx, completed, 'artifact.created', {type: 'runtime'}, {kind: 'runtime.result', mediaType: 'application/json'}, {proposalId: proposal.id, executionId, artifactId})
      await this.append(trx, completed, 'mission.completed', {type: 'system'}, {status: 'completed', missionDurationMs}, {proposalId: proposal.id, executionId, artifactId})
    })
  }

  async failExecution(mission: IntelligenceMission, proposal: ModulaActionProposal, executionId: string, errorCode: string): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const now = new Date()
      await trx.updateTable('intelligence_runs').set({status: 'failed', error_code: errorCode, completed_at: now}).where('execution_id', '=', executionId).execute()
      await trx.updateTable('intelligence_run_steps').set({status: 'failed', error_code: errorCode, completed_at: now}).where('execution_id', '=', executionId).execute()
      await trx.updateTable('intelligence_missions').set({status: 'failed', updated_at: now, completed_at: now}).where('mission_id', '=', mission.id).where('status', '=', 'running').execute()
      const failed = {...mission, status: 'failed' as const, updatedAt: now.toISOString(), completedAt: now.toISOString()}
      await this.append(trx, failed, 'execution.failed', {type: 'runtime'}, {errorCode}, {proposalId: proposal.id, executionId})
      await this.append(trx, failed, 'mission.failed', {type: 'system'}, {errorCode}, {proposalId: proposal.id, executionId})
    })
  }

  async blockedExecution(mission: IntelligenceMission, proposal: ModulaActionProposal, reasonCode: string): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('intelligence_missions').selectAll().where('mission_id', '=', mission.id).forUpdate().executeTakeFirstOrThrow()
      if (row.status !== 'blocked') {
        assertMissionTransition(row.status, 'blocked')
        await trx.updateTable('intelligence_missions').set({status: 'blocked', updated_at: new Date(), completed_at: new Date()}).where('mission_id', '=', mission.id).execute()
      }
      const blocked = {...mission, status: 'blocked' as const}
      await this.append(trx, blocked, 'execution.blocked', {type: 'command'}, {reasonCode}, {proposalId: proposal.id})
      await this.append(trx, blocked, 'mission.blocked', {type: 'system'}, {reasonCode}, {proposalId: proposal.id})
    })
  }

  async detail(accountId: string, missionId: string) {
    return this.db.transaction().execute(async trx => {
      const mission = await this.ownedMission(accountId, missionId, trx)
            const plans = await trx.selectFrom('intelligence_plans').selectAll().where('mission_id', '=', missionId).orderBy('version').execute()
      const steps = await trx.selectFrom('intelligence_plan_steps').selectAll().where('mission_id', '=', missionId).orderBy('order_index').execute()
      const proposals = await trx.selectFrom('intelligence_proposals').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const evidence = await trx.selectFrom('intelligence_evidence').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const aki = await trx.selectFrom('intelligence_aki_decisions').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const governor = await trx.selectFrom('intelligence_governor_decisions').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const approvals = await trx.selectFrom('intelligence_approvals').selectAll().where('mission_id', '=', missionId).orderBy('requested_at').execute()
      const runs = await trx.selectFrom('intelligence_runs').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const artifacts = await trx.selectFrom('intelligence_artifacts').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const tombstone = (await this.tombstones(trx, [missionId])).get(missionId) ?? null
      const detail = {
        mission,
        plans: plans.map(toPlan),
        steps: steps.map(toPlanStep),
        proposals: proposals.map(toProposal),
        akiDecisions: aki.map(row => toAkiDecision(row, evidence.filter(item => item.proposal_id === row.proposal_id).map(toEvidence))),
        governorDecisions: governor.map(toGovernorDecision),
        approvals: approvals.map(toApproval),
        executions: runs.map(toExecution),
        artifacts: artifacts.map(toArtifact),
        erasure: tombstone,
      }
      if (!tombstone) return detail
      return {
        mission: redactMission(detail.mission),
        plans: detail.plans.map(redactPlan),
        steps: detail.steps.map(redactPlanStep),
        proposals: detail.proposals.map(proposal => redactProposal(proposal, tombstone)),
        akiDecisions: detail.akiDecisions.map(redactAkiDecision),
        governorDecisions: detail.governorDecisions.map(redactGovernorDecision),
        approvals: detail.approvals.map(redactApproval),
        executions: detail.executions.map(execution => redactExecution(execution, tombstone)),
        artifacts: detail.artifacts.map(artifact => redactArtifact(artifact, tombstone)),
        erasure: tombstone,
      }
    })
  }

  async ledger(accountId: string, missionId: string) {
    return this.db.transaction().execute(async trx => {
      await this.ownedMission(accountId, missionId, trx)
      const events = (await trx.selectFrom('intelligence_ledger_events').selectAll().where('mission_id', '=', missionId).orderBy('occurred_at').orderBy('event_id').execute()).map(toLedgerEvent)
      const tombstone = (await this.tombstones(trx, [missionId])).get(missionId)
      return tombstone ? events.map(event => redactLedgerEvent(event, tombstone)) : events
    })
  }

  /**
   * Cursor-paginated Ledger for the native Ledger view. Default order is
   * chronological ascending (the pre-existing order); `order=desc` gives
   * newest-first for infinite scroll. Index-backed:
   * `intelligence_ledger_mission_time_idx`
   * (mission_id, occurred_at, event_id).
   */
  async ledgerPage(accountId: string, missionId: string, input: {limit: number; offset: number; order: 'asc' | 'desc'}): Promise<IntelligenceListPage<IntelligenceLedgerEvent>> {
    return this.db.transaction().execute(async trx => {
      await this.ownedMission(accountId, missionId, trx)
      const totalRow = await trx.selectFrom('intelligence_ledger_events').select(sql<number>`count(*)::int`.as('count')).where('mission_id', '=', missionId).executeTakeFirstOrThrow()
      let rowsQuery = trx.selectFrom('intelligence_ledger_events').selectAll().where('mission_id', '=', missionId)
      rowsQuery = input.order === 'desc'
        ? rowsQuery.orderBy('occurred_at', 'desc').orderBy('event_id', 'desc')
        : rowsQuery.orderBy('occurred_at', 'asc').orderBy('event_id', 'asc')
      const rows = await rowsQuery.limit(input.limit + 1).offset(input.offset).execute()
      const events = rows.slice(0, input.limit).map(toLedgerEvent)
      const tombstone = (await this.tombstones(trx, [missionId])).get(missionId)
      const items = tombstone ? events.map(event => redactLedgerEvent(event, tombstone)) : events
      return {items, nextCursor: rows.length > input.limit ? String(input.offset + input.limit) : null, limit: input.limit, total: Number(totalRow.count)}
    })
  }

  async decisions(accountId: string, missionId: string) {
    return this.db.transaction().execute(async trx => {
      await this.ownedMission(accountId, missionId, trx)
            const evidence = await trx.selectFrom('intelligence_evidence').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const aki = await trx.selectFrom('intelligence_aki_decisions').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const governor = await trx.selectFrom('intelligence_governor_decisions').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()
      const decisions = {
        aki: aki.map(row => toAkiDecision(row, evidence.filter(item => item.proposal_id === row.proposal_id).map(toEvidence))),
        governor: governor.map(toGovernorDecision),
      }
      if (!(await this.tombstones(trx, [missionId])).has(missionId)) return decisions
      return {aki: decisions.aki.map(redactAkiDecision), governor: decisions.governor.map(redactGovernorDecision)}
    })
  }

  async approvals(accountId: string, missionId: string) {
    return this.db.transaction().execute(async trx => {
      await this.ownedMission(accountId, missionId, trx)
      const approvals = (await trx.selectFrom('intelligence_approvals').selectAll().where('mission_id', '=', missionId).orderBy('requested_at').execute()).map(toApproval)
      return (await this.tombstones(trx, [missionId])).has(missionId) ? approvals.map(redactApproval) : approvals
    })
  }

  async evidence(accountId: string, missionId: string) {
    return this.db.transaction().execute(async trx => {
      await this.ownedMission(accountId, missionId, trx)
      const evidence = (await trx.selectFrom('intelligence_evidence').selectAll().where('mission_id', '=', missionId).orderBy('created_at').execute()).map(toEvidence)
      return (await this.tombstones(trx, [missionId])).has(missionId) ? evidence.map(redactEvidence) : evidence
    })
  }

  private async append(db: DbExecutor, mission: IntelligenceMission, type: IntelligenceLedgerEventType, actor: LedgerActor, payload: Record<string, unknown>, refs: {proposalId?: string; akiDecisionId?: string; governorDecisionId?: string; approvalId?: string; executionId?: string; artifactId?: string} = {}) {
    await db.insertInto('intelligence_ledger_events').values({event_id: uuidv7(), schema_version: '1.0.0', event_type: type, occurred_at: new Date(), actor_type: actor.type, actor_id: actor.id ?? null, mission_id: mission.id, correlation_id: mission.correlationId, owner_account_id: mission.userId, workspace_id: mission.workspaceId ?? null, proposal_id: refs.proposalId ?? null, aki_decision_id: refs.akiDecisionId ?? null, governor_decision_id: refs.governorDecisionId ?? null, approval_id: refs.approvalId ?? null, execution_id: refs.executionId ?? null, artifact_id: refs.artifactId ?? null, payload: sanitize(payload)}).execute()
  }
}

function toMission(row: Database['intelligence_missions']): IntelligenceMission {
  return {id: row.mission_id, userId: row.owner_account_id, workspaceId: row.workspace_id ?? undefined, objectiveId: row.objective_id ?? undefined, grantId: row.grant_id ?? undefined, objective: row.objective, status: row.status, correlationId: row.correlation_id, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), completedAt: row.completed_at?.toISOString()}
}

function toProposal(row: Database['intelligence_proposals']): ModulaActionProposal {
  return {id: row.proposal_id, missionId: row.mission_id, moduleId: row.module_id ?? undefined, family: row.family, capability: row.capability, actionId: row.action_id ?? undefined, input: row.input, requestedBy: 'gaia', idempotencyKey: row.idempotency_key ?? undefined}
}

function toPlan(row: Database['intelligence_plans']) {
  return {id: row.plan_id, missionId: row.mission_id, version: row.version, summary: row.summary, createdAt: row.created_at.toISOString()}
}

function toPlanStep(row: Database['intelligence_plan_steps']) {
  return {id: row.step_id, planId: row.plan_id, missionId: row.mission_id, order: row.order_index, description: row.description, capability: row.capability, dependencies: strings(row.dependencies), state: row.state, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}

function toEvidence(row: Database['intelligence_evidence']): EvidenceReference {
  return {id: row.evidence_id, kind: row.kind, sourceId: row.source_id ?? undefined, uri: row.uri ?? undefined, hash: row.content_hash ?? undefined, capturedAt: row.captured_at?.toISOString()}
}

function toAkiDecision(row: Database['intelligence_aki_decisions'], evidence: EvidenceReference[]): AkiDecision {
  return {id: row.decision_id, missionId: row.mission_id, proposalId: row.proposal_id, verdict: row.verdict, risk: row.risk, reversibility: row.reversibility, checks: akiChecks(row.checks), evidence, evidenceState: row.evidence_state, conflicts: strings(row.conflicts), conditions: strings(row.conditions), confidence: row.confidence ?? undefined, createdAt: row.created_at.toISOString()}
}

function toGovernorDecision(row: Database['intelligence_governor_decisions']): GovernorDecision {
  return {id: row.governor_decision_id, missionId: row.mission_id, proposalId: row.proposal_id, authorization: row.authorization_state, allowedCapabilities: strings(row.allowed_capabilities), constraints: strings(row.constraints), akiDecisionId: row.aki_decision_id, tier: row.tier ?? undefined, policyVersion: row.policy_version ?? undefined, createdAt: row.created_at.toISOString()}
}

function toExecution(row: Database['intelligence_runs']): IntelligenceExecution {
  return {id: row.execution_id, missionId: row.mission_id, proposalId: row.proposal_id, authorizationId: row.governor_decision_id, approvalId: row.approval_id ?? undefined, status: row.status, idempotencyKey: row.idempotency_key ?? undefined, result: row.result ?? undefined, errorCode: row.error_code ?? undefined, startedAt: row.started_at?.toISOString(), completedAt: row.completed_at?.toISOString(), createdAt: row.created_at.toISOString()}
}

function toArtifact(row: Database['intelligence_artifacts']): IntelligenceArtifact {
  return {id: row.artifact_id, missionId: row.mission_id, executionId: row.execution_id, kind: row.kind, mediaType: row.media_type, uri: row.uri ?? undefined, hash: row.content_hash ?? undefined, metadata: record(row.metadata), createdAt: row.created_at.toISOString()}
}

function toLedgerEvent(row: Database['intelligence_ledger_events']): IntelligenceLedgerEvent {
  return {id: row.event_id, schemaVersion: row.schema_version, type: row.event_type as IntelligenceLedgerEventType, timestamp: row.occurred_at.toISOString(), actor: {type: row.actor_type, id: row.actor_id ?? undefined}, missionId: row.mission_id, correlationId: row.correlation_id, userId: row.owner_account_id ?? undefined, workspaceId: row.workspace_id ?? undefined, proposalId: row.proposal_id ?? undefined, akiDecisionId: row.aki_decision_id ?? undefined, governorDecisionId: row.governor_decision_id ?? undefined, approvalId: row.approval_id ?? undefined, executionId: row.execution_id ?? undefined, artifactId: row.artifact_id ?? undefined, payload: record(row.payload)}
}

function toApproval(row: Database['intelligence_approvals']): IntelligenceApproval {
  return {id: row.approval_id, missionId: row.mission_id, proposalId: row.proposal_id, requestedUserId: row.requested_account_id, resolverUserId: row.resolver_account_id ?? undefined, reason: row.reason, status: row.status, requestedAt: row.requested_at.toISOString(), resolvedAt: row.resolved_at?.toISOString(), expiresAt: row.expires_at?.toISOString()}
}

function actorFor(event: IntelligenceLedgerEventType, accountId: string): LedgerActor {
  if (event.startsWith('mission.')) return {type: event === 'mission.planning_started' ? 'gaia' : 'system', id: event === 'mission.cancelled' ? accountId : undefined}
  return {type: 'system'}
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function akiChecks(value: unknown): AkiCheck[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is AkiCheck => Boolean(item && typeof item === 'object' && typeof (item as AkiCheck).id === 'string' && typeof (item as AkiCheck).reasonCode === 'string'))
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function json(value: unknown): any {
  return JSON.parse(JSON.stringify(value ?? null))
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function sanitize(value: unknown): any {
  if (Array.isArray(value)) return value.map(sanitize)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, /(?:secret|token|password|credential|apiKey)/i.test(key) ? REDACTED_TEXT : sanitize(item)]))
}
