import type {
  AkiDecision,
  AutonomyGrant,
  AutonomyGrantAssessment,
  DecisionEngine,
  GaiaAvailableAction,
  GaiaPlan,
  GaiaPlanner,
  GovernorDecision,
  IntelligenceApproval,
  IntelligenceArtifact,
  IntelligenceErrorCode,
  IntelligenceExecution,
  IntelligenceLedgerEvent,
  IntelligenceLedgerEventType,
  IntelligenceMission,
  IntelligenceMissionStatus,
  LedgerActor,
  ModulaActionProposal,
  TierDecision,
} from '@modula/intelligence-contracts'
import {IntelligenceError, isTerminalMissionStatus} from '@modula/intelligence-contracts'
import {assertCommandBoundary, classifyActionRisk, classifyGovernanceTier, evaluateAutonomyGrant, evaluateCommandTier, validateGaiaPlan} from '@modula/intelligence-governance'
import {assertVerifiedPrincipal, parseMissionRequest, type MissionRequest, type VerifiedPrincipal} from './identity.js'
import {assessProposal, isProposalRejection} from './proposal.js'
import {redact, redactRecord} from './redact.js'
import type {MissionRuntimeStore} from './store.js'
import {commitMissionStatus} from './transition.js'

export type MissionRuntimeBudget = {
  maxPlanSteps: number
  maxIterations: number
  maxDurationMs: number
}

export const DEFAULT_MISSION_RUNTIME_BUDGET: MissionRuntimeBudget = {
  // GAI-02: multi-step plans. 8 steps x 2 phase iterations + planning = 17,
  // inside the 32-iteration budget; the 30s duration budget is unchanged.
  maxPlanSteps: 8,
  maxIterations: 32,
  maxDurationMs: 30_000,
}

// Approvals expire 24h after request. requestApproval sets expiresAt to
// requestedAt + APPROVAL_EXPIRY_MS, and decideApproval enforces it on the
// live approve/reject path: a decision on an expired approval marks the
// approval expired, blocks the mission, and throws APPROVAL_REJECTED —
// before anything is written, so no false `approved` row or
// approval.approved event can land. Rows stored without expiresAt
// (pre-fix rows with expires_at NULL) fall back to requestedAt + 24h, so
// they expire too. The repository's resolveApproval has the same expired
// branch but currently has no callers; it is not the enforcement point.
export const APPROVAL_EXPIRY_MS = 24 * 60 * 60_000

export type CapabilityCatalog = {
  list(accountId: string, workspaceId?: string): Promise<GaiaAvailableAction[]>
}

export type MissionToolGateway = {
  revalidate(
    accountId: string,
    workspaceId: string | undefined,
    proposal: ModulaActionProposal,
  ): Promise<{
    registered: boolean
    schemaValid: boolean
    permissionGranted: boolean
    workspaceAccess: boolean
    /**
     * GAI-02: the matched advertised capability descriptor, when the proposal
     * is registered. verifyPhase turns it into AKI evidence (source + hash),
     * so verification no longer records NO_EVIDENCE for registered actions.
     */
    descriptor?: GaiaAvailableAction
    descriptorHash?: string
  }>
  execute(input: {accountId: string; proposal: ModulaActionProposal; signal: AbortSignal}): Promise<unknown>
}

/** Fresh read of a cited autonomy grant, owner-scoped by the adapter. */
export type AutonomyGrantPort = {
  read(accountId: string, grantId: string): Promise<AutonomyGrant | undefined>
}

export type MissionRuntimeDependencies = {
  store: MissionRuntimeStore
  planner: GaiaPlanner
  decisions: DecisionEngine
  governor: {
    decide(input: {id: string; proposal: ModulaActionProposal; aki: AkiDecision; tier?: TierDecision; autonomyGrant?: AutonomyGrantAssessment; createdAt?: string}): GovernorDecision
  }
  capabilities: CapabilityCatalog
  tools: MissionToolGateway
  ids?: () => string
  clock?: {nowIso(): string; nowMs(): number}
  budget?: Partial<MissionRuntimeBudget>
  /**
   * How a proposal for a capability missing from the catalog is handled.
   * `block` (default) blocks at planning. `verify` records the raw proposal and
   * routes it through AKI and the Governor so they record a fail-closed
   * decision; the runtime still blocks it with CAPABILITY_UNKNOWN after
   * authorization, whatever those decisions say, so it can never be approved
   * or dispatched. CAPABILITY_DENIED and INVALID_ACTION_SCHEMA always block.
   */
  unregisteredCapabilities?: 'block' | 'verify'
  /**
   * Cited autonomy grants. Absent port plus a cited grant fails closed:
   * the citation is never silently ignored.
   */
  autonomyGrants?: AutonomyGrantPort
}

type Cycle = {
  principal: VerifiedPrincipal
  missionId: string
  signal: AbortSignal
  startedMs: number
}

type PhaseStop = 'stop' | 'continue'

/**
 * Original MAR kernel.
 * Status changes go through `assertMissionTransition`. Planning, verification,
 * authorization, and tool dispatch are injected. This module does not implement
 * Nodus, AKI, or a product module.
 */
export class MissionRuntime {
  private readonly store: MissionRuntimeStore
  private readonly planner: GaiaPlanner
  private readonly decisions: DecisionEngine
  private readonly governor: MissionRuntimeDependencies['governor']
  private readonly capabilities: CapabilityCatalog
  private readonly tools: MissionToolGateway
  private readonly ids: () => string
  private readonly clock: {nowIso(): string; nowMs(): number}
  private readonly budget: MissionRuntimeBudget
  private readonly unregisteredCapabilities: 'block' | 'verify'
  private readonly autonomyGrants?: AutonomyGrantPort
  private readonly controllers = new Map<string, AbortController>()
  private readonly locks = new Map<string, Promise<void>>()

  constructor(dependencies: MissionRuntimeDependencies) {
    this.store = dependencies.store
    this.planner = dependencies.planner
    this.decisions = dependencies.decisions
    this.governor = dependencies.governor
    this.capabilities = dependencies.capabilities
    this.tools = dependencies.tools
    this.ids = dependencies.ids ?? (() => crypto.randomUUID())
    this.clock = dependencies.clock ?? {nowIso: () => new Date().toISOString(), nowMs: () => Date.now()}
    this.budget = {...DEFAULT_MISSION_RUNTIME_BUDGET, ...dependencies.budget}
    this.unregisteredCapabilities = dependencies.unregisteredCapabilities ?? 'block'
    this.autonomyGrants = dependencies.autonomyGrants
    if (this.budget.maxPlanSteps < 1 || this.budget.maxIterations < 1 || this.budget.maxDurationMs < 0) {
      throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'Mission runtime budget is invalid')
    }
  }

  async createMission(principal: VerifiedPrincipal, body: unknown): Promise<IntelligenceMission> {
    assertVerifiedPrincipal(principal)
    const request = parseMissionRequest(body)
    return this.withKey(correlationLock(principal.accountId, request.correlationId), async () => {
      const existing = await this.store.findMissionByCorrelation(principal.accountId, request.correlationId)
      if (existing) {
        if (
          existing.objective !== request.objective ||
          (existing.workspaceId ?? undefined) !== principal.workspaceId ||
          (existing.objectiveId ?? undefined) !== request.objectiveId ||
          (existing.grantId ?? undefined) !== request.grantId
        ) {
          throw new IntelligenceError('INVALID_MISSION_STATE', 'Idempotency key already belongs to another mission', {reason: 'IDEMPOTENCY_CONFLICT'})
        }
        return existing
      }
      const now = this.clock.nowIso()
      const mission: IntelligenceMission = {
        id: this.ids(),
        userId: principal.accountId,
        workspaceId: principal.workspaceId,
        objectiveId: request.objectiveId,
        grantId: request.grantId,
        objective: request.objective,
        status: 'draft',
        correlationId: request.correlationId,
        createdAt: now,
        updatedAt: now,
      }
      await this.store.insertMission(mission)
      await this.append(mission, 'mission.created', {objective: request.objective}, actorFor('mission.created', principal.accountId))
      return mission
    })
  }

  async start(principal: VerifiedPrincipal, missionId: string): Promise<IntelligenceMission> {
    assertVerifiedPrincipal(principal)
    const mission = await this.owned(principal, missionId)
    if (mission.status !== 'draft') {
      throw new IntelligenceError('INVALID_MISSION_STATE', 'Only a draft mission can start planning')
    }
    return this.run(principal, missionId, async cycle => {
      if (await this.wasCancelled(cycle)) return this.owned(principal, missionId)
      try {
        await this.commit(cycle, 'planning', {type: 'mission.planning_started', payload: {planner: 'injected'}})
      } catch (error) {
        const latest = await this.owned(principal, missionId)
        if (latest.status === 'cancelled') return latest
        throw error
      }
      return this.drive(cycle)
    })
  }

  /**
   * Reload a persisted mission and continue only from a non-terminal status.
   * Completed, failed, cancelled, and blocked missions throw and are not resumed.
   * An in-flight execution is not dispatched again.
   */
  async recover(principal: VerifiedPrincipal, missionId: string): Promise<IntelligenceMission> {
    assertVerifiedPrincipal(principal)
    const mission = await this.owned(principal, missionId)
    if (isTerminalMissionStatus(mission.status)) {
      throw new IntelligenceError('INVALID_MISSION_STATE', `Mission cannot resume from ${mission.status}`)
    }
    if (mission.status === 'draft') return this.start(principal, missionId)
    if (mission.status === 'running' || mission.status === 'awaiting_approval') return mission
    return this.run(principal, missionId, cycle => this.drive(cycle))
  }

  async cancel(principal: VerifiedPrincipal, missionId: string): Promise<IntelligenceMission> {
    assertVerifiedPrincipal(principal)
    const mission = await this.owned(principal, missionId)
    if (mission.status === 'cancelled') return mission
    if (isTerminalMissionStatus(mission.status)) {
      throw new IntelligenceError('INVALID_MISSION_STATE', `Mission cannot transition from ${mission.status} to cancelled`)
    }
    this.controllers.get(missionId)?.abort()
    const cycle = this.cycleFor(principal, missionId, this.controllers.get(missionId)?.signal ?? new AbortController().signal)
    return this.commit(cycle, 'cancelled', {type: 'mission.cancelled', payload: {reason: 'cancelled'}})
  }

  async decideApproval(
    principal: VerifiedPrincipal,
    missionId: string,
    approvalId: string,
    decision: 'approved' | 'rejected',
  ): Promise<IntelligenceMission> {
    assertVerifiedPrincipal(principal)
    const mission = await this.owned(principal, missionId)
    if (mission.status !== 'awaiting_approval') {
      throw new IntelligenceError('INVALID_MISSION_STATE', 'Mission is not awaiting approval')
    }
    const approval = await this.store.readApproval(approvalId)
    if (!approval || approval.missionId !== missionId) throw new IntelligenceError('MISSION_NOT_FOUND', 'Approval not found')
    if (approval.requestedUserId !== principal.accountId) {
      throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Cannot resolve another account approval')
    }
    if (approval.status !== 'pending') throw new IntelligenceError('INVALID_MISSION_STATE', 'Approval is not pending')
    // Expiry fires here, before anything is written: an approval past its
    // 24h TTL is expired, never approved or rejected. (The repository's
    // resolveApproval has the same branch but no callers, so this is the
    // enforcement point; assertCommandBoundary re-checks expiry in
    // dispatch with the same clock as a second gate, but without the
    // check here it would refuse only after decideApproval had already
    // written `approved` + approval.approved and stranded the mission
    // in awaiting_approval.) A missing expiresAt falls back to
    // requestedAt + 24h so pre-fix rows stored with expires_at NULL
    // expire too instead of sitting pending forever.
    const expiresMs = approval.expiresAt ? Date.parse(approval.expiresAt) : Date.parse(approval.requestedAt) + APPROVAL_EXPIRY_MS
    if (expiresMs <= this.clock.nowMs()) {
      const expired: IntelligenceApproval = {...approval, status: 'expired', resolvedAt: this.clock.nowIso()}
      await this.store.writeApproval(expired)
      const cycle = this.cycleFor(principal, missionId, new AbortController().signal)
      await this.record(cycle, mission, 'approval.expired', {status: 'expired', approvalWaitDurationMs: this.clock.nowMs() - Date.parse(approval.requestedAt)}, {proposalId: approval.proposalId, approvalId})
      const blocked = await this.commit(cycle, 'blocked')
      await this.record(cycle, blocked, 'execution.blocked', {reasonCode: 'APPROVAL_REJECTED'}, {proposalId: approval.proposalId, approvalId})
      await this.record(cycle, blocked, 'mission.blocked', {reasonCode: 'APPROVAL_REJECTED'}, {proposalId: approval.proposalId, approvalId})
      throw new IntelligenceError('APPROVAL_REJECTED', 'Approval has expired')
    }
    const resolved: IntelligenceApproval = {
      ...approval,
      status: decision,
      resolverUserId: principal.accountId,
      resolvedAt: this.clock.nowIso(),
    }
    await this.store.writeApproval(resolved)
    const cycle = this.cycleFor(principal, missionId, new AbortController().signal)
    await this.record(cycle, mission, decision === 'approved' ? 'approval.approved' : 'approval.rejected', {status: decision}, {proposalId: approval.proposalId, approvalId})
    if (decision === 'rejected') {
      const blocked = await this.commit(cycle, 'blocked')
      await this.record(cycle, blocked, 'execution.blocked', {reasonCode: 'APPROVAL_REJECTED'}, {proposalId: approval.proposalId, approvalId})
      await this.record(cycle, blocked, 'mission.blocked', {reasonCode: 'APPROVAL_REJECTED'}, {proposalId: approval.proposalId, approvalId})
      return blocked
    }
    // GAI-02: an approved step may leave more steps. Keep driving so the
    // mission does not park in awaiting_verification with no driver.
    return this.run(principal, missionId, async active => {
      const after = await this.dispatch(active, await this.owned(principal, missionId))
      if (after.status === 'awaiting_verification') return this.drive(active)
      return after
    })
  }

  async execute(principal: VerifiedPrincipal, missionId: string, proposalId: string): Promise<IntelligenceMission> {
    assertVerifiedPrincipal(principal)
    const owned = await this.owned(principal, missionId)
    if (owned.status === 'cancelled') {
      throw new IntelligenceError('INVALID_MISSION_STATE', 'Mission cannot execute from cancelled')
    }
    const existing = await this.store.readExecution(proposalId)
    if (existing) {
      if (existing.missionId !== missionId) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Execution belongs to another mission')
      return this.settleExisting(existing)
    }
    const mission = await this.owned(principal, missionId)
    if (mission.status !== 'awaiting_authorization' && mission.status !== 'awaiting_approval') {
      throw new IntelligenceError('INVALID_MISSION_STATE', `Mission cannot execute from ${mission.status}`)
    }
    // GAI-02: dispatch the named proposal (only the current step may run)
    // and keep driving when more steps remain.
    return this.run(principal, missionId, async cycle => {
      const after = await this.dispatch(cycle, mission, proposalId)
      if (after.status === 'awaiting_verification') return this.drive(cycle)
      return after
    })
  }

  async events(principal: VerifiedPrincipal, missionId: string): Promise<readonly IntelligenceLedgerEvent[]> {
    assertVerifiedPrincipal(principal)
    await this.owned(principal, missionId)
    return this.store.listEvents(missionId)
  }

  private async run(
    principal: VerifiedPrincipal,
    missionId: string,
    body: (cycle: Cycle) => Promise<IntelligenceMission>,
  ): Promise<IntelligenceMission> {
    const controller = new AbortController()
    this.controllers.set(missionId, controller)
    const cycle = this.cycleFor(principal, missionId, controller.signal)
    try {
      return await body(cycle)
    } finally {
      if (this.controllers.get(missionId) === controller) this.controllers.delete(missionId)
    }
  }

  private cycleFor(principal: VerifiedPrincipal, missionId: string, signal: AbortSignal): Cycle {
    return {principal, missionId, signal, startedMs: this.clock.nowMs()}
  }

  private async drive(cycle: Cycle): Promise<IntelligenceMission> {
    for (let iteration = 0; iteration < this.budget.maxIterations; iteration += 1) {
      if (await this.wasCancelled(cycle)) return this.owned(cycle.principal, cycle.missionId)
      const mission = await this.owned(cycle.principal, cycle.missionId)
      if (isTerminalMissionStatus(mission.status) || mission.status === 'awaiting_approval' || mission.status === 'running') {
        return mission
      }
      await this.enforceDeadline(cycle, mission)
      let outcome: PhaseStop
      if (mission.status === 'planning') outcome = await this.planPhase(cycle, mission)
      else if (mission.status === 'awaiting_verification') outcome = await this.verifyPhase(cycle, mission)
      else if (mission.status === 'awaiting_authorization') outcome = await this.authorizePhase(cycle, mission)
      else throw new IntelligenceError('INVALID_MISSION_STATE', `Runtime cannot continue from ${mission.status}`)
      if (outcome === 'stop') return this.owned(cycle.principal, cycle.missionId)
    }
    await this.fail(cycle, await this.owned(cycle.principal, cycle.missionId), new IntelligenceError(
      'EXECUTION_FAILED',
      'Execution iteration budget exceeded',
      {reason: 'BUDGET_EXCEEDED', maxIterations: this.budget.maxIterations},
    ))
    throw new Error('unreachable')
  }

  private async planPhase(cycle: Cycle, mission: IntelligenceMission): Promise<PhaseStop> {
    const stored = await this.store.readPlan(mission.id)
    if (stored && stored.steps.length > 0) {
      await this.commit(cycle, 'awaiting_verification')
      return 'continue'
    }
    const actions = await this.capabilities.list(cycle.principal.accountId, cycle.principal.workspaceId)
    if (await this.wasCancelled(cycle)) return 'stop'
    let plan: GaiaPlan | undefined
    try {
      plan = await this.planner.plan({mission, availableActions: actions, now: this.clock.nowIso()})
    } catch (error) {
      if (await this.wasCancelled(cycle)) return 'stop'
      if (actions.length === 0 && error instanceof IntelligenceError && error.code === 'CAPABILITY_UNKNOWN') return 'stop'
      if (error instanceof IntelligenceError) await this.fail(cycle, mission, error)
      await this.fail(cycle, mission, new IntelligenceError('EXECUTION_FAILED', 'Planner failed', {cause: errorText(error)}))
      throw new Error('unreachable')
    }
    if (!plan) throw new Error('unreachable')
    if (await this.wasCancelled(cycle)) return 'stop'
    await this.enforceDeadline(cycle, mission)
    if (actions.length === 0 && plan.steps.length === 0) {
      // Module absence as a waiting planning state, not a plan: nothing is
      // persisted, so recovery replans against the live catalogue and no
      // unvalidated plan ever reaches the store.
      return 'stop'
    }
    if (plan.steps.length > this.budget.maxPlanSteps) {
      await this.fail(cycle, mission, new IntelligenceError('EXECUTION_FAILED', 'Plan exceeds the step budget', {
        reason: 'BUDGET_EXCEEDED',
        maxPlanSteps: this.budget.maxPlanSteps,
        planSteps: plan.steps.length,
      }))
      throw new Error('unreachable')
    }
    if (plan.steps.length === 0) {
      await this.fail(cycle, mission, new IntelligenceError('EXECUTION_FAILED', 'Planner returned no proposal', {reason: 'EMPTY_PLAN'}))
      throw new Error('unreachable')
    }
    // The plan-validation boundary: whoever produced the plan, it must
    // match the advertised catalogue exactly (or be the single named
    // declined step) before anything is persisted. An invalid plan blocks
    // the mission with the validation reason codes in the Ledger and zero
    // executions — a later step can no longer be discovered invalid after
    // an earlier one has already run.
    const validation = validateGaiaPlan(plan, actions, mission)
    if (!validation.valid) {
      const denied = validation.reasonCodes.some(code => code === 'FORBIDDEN_CAPABILITY' || code === 'FORBIDDEN_INPUT_FIELD')
      await this.block(
        cycle,
        denied ? 'CAPABILITY_DENIED' : 'INVALID_ACTION_SCHEMA',
        'Planner output failed the plan-validation boundary',
        undefined,
        {reasonCodes: validation.reasonCodes},
      )
      throw new Error('unreachable')
    }
    // GAI-02: bind every step before any of them runs. A hard refusal
    // (shell/SQL, malformed schema) blocks the whole mission with zero
    // executions; an unregistered capability is kept as a raw proposal so
    // AKI and the Governor record its fail-closed denial at its turn.
    const boundSteps: GaiaPlan['steps'] = []
    for (const step of plan.steps) {
      const assessed = assessProposal({...step.actionProposal, missionId: mission.id}, actions)
      const routeUnregistered = isProposalRejection(assessed) &&
        assessed.code === 'CAPABILITY_UNKNOWN' &&
        this.unregisteredCapabilities === 'verify'
      if (isProposalRejection(assessed) && !routeUnregistered) {
        await this.block(cycle, assessed.code, assessed.message)
        throw new Error('unreachable')
      }
      const bound = isProposalRejection(assessed) ? step.actionProposal : assessed.proposal
      const proposal: ModulaActionProposal = {
        ...bound,
        missionId: mission.id,
        idempotencyKey: bound.idempotencyKey ?? `mission:${mission.id}:proposal:${bound.id}`,
      }
      boundSteps.push({...step, actionProposal: proposal, capability: proposal.capability})
    }
    const boundPlan: GaiaPlan = {...plan, missionId: mission.id, steps: boundSteps}
    for (const step of boundSteps) {
      await this.store.writeProposal(step.actionProposal)
      await this.record(cycle, mission, 'proposal.created', {family: step.actionProposal.family, capability: step.actionProposal.capability}, {proposalId: step.actionProposal.id})
    }
    await this.rememberPlan(cycle, mission, boundPlan, stored ? 'plan.revised' : 'plan.created')
    await this.commit(cycle, 'awaiting_verification')
    return 'continue'
  }

  private async verifyPhase(cycle: Cycle, mission: IntelligenceMission): Promise<PhaseStop> {
    if (await this.wasCancelled(cycle)) return 'stop'
    const proposal = await this.currentProposal(mission.id)
    const boundary = await this.tools.revalidate(cycle.principal.accountId, mission.workspaceId, proposal)
    const {risk, reversibility} = classifyActionRisk(proposal.family)
    // Governance tier from what verification actually knows. The Governor
    // recomputes it from a fresh revalidation at authorisation and dispatch
    // recomputes it again at Command revalidation, so a descriptor that
    // gains sensitivity between any of the phases is honoured; this record
    // shows the classification AKI verification saw.
    const tier = tierForProposal(mission, proposal, boundary)
    // GAI-02: AKI gets real evidence — the live catalog descriptor for the
    // proposal's capability, with its content hash. Evidence is supplied,
    // never required: gateways that cannot provide a descriptor (in-memory
    // test tools, older adapters) must keep verifying exactly as before,
    // and AKI must not abstain a valid read for lack of it. Whether AKI
    // should ever *require* evidence is a separate policy decision.
    // "Model reasoning" is still not evidence; this is the registered
    // descriptor itself, verified live at revalidation time.
    const evidence = boundary.descriptor && boundary.descriptorHash
      ? [{id: this.ids(), kind: 'derived' as const, sourceId: `catalog:${proposal.capability}`, hash: boundary.descriptorHash, capturedAt: this.clock.nowIso()}]
      : []
    const decisionResult = await this.decisions.evaluate({
      mission,
      proposal,
      registered: boundary.registered,
      schemaValid: boundary.schemaValid,
      permissionGranted: boundary.permissionGranted,
      risk,
      reversibility,
      evidence,
      policyAllowed: risk !== 'financial',
    })
    if (await this.wasCancelled(cycle)) return 'stop'
    const decision: AkiDecision = {...decisionResult, id: this.ids(), createdAt: this.clock.nowIso()}
    await this.store.writeDecision(decision)
    await this.record(cycle, mission, 'aki.verification_started', {}, {proposalId: proposal.id})
    await this.record(cycle, mission, 'aki.decision_created', {
      verdict: decision.verdict,
      risk: decision.risk,
      reversibility: decision.reversibility,
      checks: decision.checks,
      evidenceState: decision.evidenceState,
      tier: tier.tier,
      tierReasonCodes: tier.reasonCodes,
      policyVersion: tier.policyVersion,
    }, {proposalId: proposal.id, akiDecisionId: decision.id})
    await this.commit(cycle, 'awaiting_authorization')
    return 'continue'
  }

  private async authorizePhase(cycle: Cycle, mission: IntelligenceMission): Promise<PhaseStop> {
    if (await this.wasCancelled(cycle)) return 'stop'
    const proposal = await this.currentProposal(mission.id)
    const aki = await this.store.readDecision(proposal.id)
    if (!aki) {
      await this.fail(cycle, mission, new IntelligenceError('EXECUTION_FAILED', 'Verification decision is missing'))
      throw new Error('unreachable')
    }
    const boundary = await this.tools.revalidate(cycle.principal.accountId, mission.workspaceId, proposal)
    const tier = tierForProposal(mission, proposal, boundary)
    const autonomyGrant = await this.grantAssessment(cycle, mission, proposal, tier)
    const governor = this.governor.decide({id: this.ids(), proposal, aki, tier, autonomyGrant, createdAt: this.clock.nowIso()})
    await this.store.writeAuthorization(governor)
    await this.record(cycle, mission, 'governor.authorization_created', {
      authorization: governor.authorization,
      allowedCapabilities: governor.allowedCapabilities,
      constraints: governor.constraints,
      tier: tier.tier,
      tierReasonCodes: tier.reasonCodes,
      policyVersion: tier.policyVersion,
      ...(autonomyGrant ? {grantId: autonomyGrant.grantId, grantReasonCodes: autonomyGrant.reasonCodes} : {}),
    }, {proposalId: proposal.id, akiDecisionId: aki.id, governorDecisionId: governor.id})
    if (aki.verdict === 'deny' || governor.authorization === 'blocked') {
      await this.block(cycle, aki.verdict === 'deny' ? 'AKI_DENIED' : 'GOVERNOR_BLOCKED', 'Authorization refused the proposal', proposal.id)
      throw new Error('unreachable')
    }
    if (!boundary.registered) {
      await this.block(cycle, 'CAPABILITY_UNKNOWN', 'Proposal does not match a registered capability', proposal.id)
      throw new Error('unreachable')
    }
    if (aki.verdict === 'abstain' && governor.authorization === 'autonomous') {
      await this.block(cycle, 'AKI_ABSTAINED', 'An abstention cannot dispatch a tool', proposal.id)
      throw new Error('unreachable')
    }
    if (governor.authorization === 'human_required' || governor.authorization === 'supervised' || aki.verdict === 'require_approval' || aki.verdict === 'abstain') {
      await this.requestApproval(cycle, mission, proposal, `${governor.authorization}:${aki.risk}`)
      return 'stop'
    }
    if (governor.authorization !== 'autonomous' || (aki.verdict !== 'allow' && aki.verdict !== 'allow_with_conditions')) {
      await this.block(cycle, 'GOVERNOR_BLOCKED', 'Proposal is not authorized for dispatch', proposal.id)
      throw new Error('unreachable')
    }
    // GAI-02: dispatch may leave more steps. A mission that returns to
    // awaiting_verification keeps driving through the next step; otherwise
    // the mission is complete and the cycle stops.
    const dispatched = await this.dispatch(cycle, await this.owned(cycle.principal, cycle.missionId))
    return dispatched.status === 'awaiting_verification' ? 'continue' : 'stop'
  }

  private async grantAssessment(
    cycle: Cycle,
    mission: IntelligenceMission,
    proposal: ModulaActionProposal,
    tier: TierDecision,
  ): Promise<AutonomyGrantAssessment | undefined> {
    if (!mission.grantId) return undefined
    const plan = await this.store.readPlan(mission.id)
    const grant = this.autonomyGrants
      ? await this.autonomyGrants.read(cycle.principal.accountId, mission.grantId)
      : undefined
    return evaluateAutonomyGrant(grant, {
      grantId: mission.grantId,
      capability: proposal.capability,
      tier: tier.tier,
      planSteps: plan?.steps.length ?? 0,
      workspaceId: mission.workspaceId,
      nowMs: this.clock.nowMs(),
    })
  }

  private async requestApproval(cycle: Cycle, mission: IntelligenceMission, proposal: ModulaActionProposal, reason: string, details: Record<string, unknown> = {}): Promise<void> {
    const now = this.clock.nowIso()
    const approval: IntelligenceApproval = {
      id: this.ids(),
      missionId: mission.id,
      proposalId: proposal.id,
      requestedUserId: mission.userId,
      reason,
      status: 'pending',
      requestedAt: now,
      expiresAt: new Date(this.clock.nowMs() + APPROVAL_EXPIRY_MS).toISOString(),
    }
    await this.store.writeApproval(approval)
    await this.record(cycle, mission, 'approval.requested', {reason, status: 'pending', ...details}, {proposalId: proposal.id, approvalId: approval.id})
    // Normally awaiting_authorization; a mission already parked in
    // awaiting_approval (an inconsistent resume) stays there rather than
    // attempting a transition the frozen graph does not contain.
    if ((await this.owned(cycle.principal, cycle.missionId)).status !== 'awaiting_approval') {
      await this.commit(cycle, 'awaiting_approval')
    }
  }

  private async dispatch(cycle: Cycle, mission: IntelligenceMission, onlyProposalId?: string): Promise<IntelligenceMission> {
    if (await this.wasCancelled(cycle)) return this.owned(cycle.principal, cycle.missionId)
    const proposal = onlyProposalId
      ? await this.namedProposal(mission.id, onlyProposalId)
      : await this.currentProposal(mission.id)
    const existing = await this.store.readExecution(proposal.id)
    if (existing) return this.settleExisting(existing)
    const authorization = await this.store.readAuthorization(proposal.id)
    const approval = await this.store.readApprovalForProposal(proposal.id)
    if (!authorization) {
      await this.fail(cycle, mission, new IntelligenceError('EXECUTION_FAILED', 'Governor authorization is missing'))
      throw new Error('unreachable')
    }
    const boundary = await this.tools.revalidate(cycle.principal.accountId, mission.workspaceId, proposal)
    // Command-time fresh tier, for every mission. The stored Governor
    // decision records the tier authorisation saw; the live descriptor may
    // have gained sensitivity since, in-cycle or across a crash and an
    // execute() resume, and a stale autonomous decision must not carry it.
    // A fresh T4 blocks outright here. A fresh T2/T3 without a current
    // approval is parked for approval below, but only after the cited
    // grant and assertCommandBoundary have had their say, so a grant
    // violation, a blocked decision, a revoked permission or an
    // unregistered capability still blocks rather than becoming an
    // approval request. assertCommandBoundary is unchanged and unweakened.
    const freshTier = tierForProposal(mission, proposal, boundary)
    const tierGate = evaluateCommandTier({tier: freshTier, proposal, approval, nowMs: this.clock.nowMs()})
    if (tierGate.outcome === 'blocked') {
      await this.block(cycle, 'GOVERNOR_BLOCKED', 'Fresh governance tier can never dispatch', proposal.id, {
        tier: freshTier.tier,
        policyVersion: freshTier.policyVersion,
        reasonCodes: tierGate.reasonCodes,
      })
      throw new Error('unreachable')
    }
    // Command-time grant revalidation: revocation, expiry or a descriptor
    // that now classifies above the cited budget stops dispatch even after
    // authorisation and approval.
    const grant = await this.grantAssessment(cycle, mission, proposal, freshTier)
    if (grant && grant.reasonCodes.length > 0) {
      await this.block(cycle, 'GOVERNOR_BLOCKED', 'Cited autonomy grant no longer covers this proposal', proposal.id, {
        grantId: grant.grantId,
        reasonCodes: grant.reasonCodes,
      })
      throw new Error('unreachable')
    }
    try {
      assertCommandBoundary({
        proposal,
        authorization,
        approval,
        permissionGranted: boundary.permissionGranted,
        workspaceAccess: boundary.workspaceAccess,
        schemaValid: boundary.registered && boundary.schemaValid,
        executionCompleted: false,
        nowMs: this.clock.nowMs(),
      })
    } catch (error) {
      if (error instanceof IntelligenceError && error.code !== 'APPROVAL_REQUIRED') {
        await this.block(cycle, error.code, error.message, proposal.id)
      }
      throw error
    }
    // The boundary passed, so a human_required or supervised decision
    // already holds a current approval; what remains is a stored autonomous
    // decision the fresh T2/T3 tier has outgrown. Park it for a real
    // approval instead of dispatching, and record the fresh classification
    // in the Ledger: the Governor row stays the decision that was made.
    if (tierGate.outcome === 'approval_required') {
      return this.parkForFreshTierApproval(cycle, mission, proposal, authorization, approval, freshTier, tierGate.reasonCodes)
    }
    if (await this.wasCancelled(cycle)) return this.owned(cycle.principal, cycle.missionId)
    const execution: IntelligenceExecution = {
      id: this.ids(),
      missionId: mission.id,
      proposalId: proposal.id,
      authorizationId: authorization.id,
      approvalId: approval?.id,
      status: 'running',
      idempotencyKey: proposal.idempotencyKey,
      startedAt: this.clock.nowIso(),
      createdAt: this.clock.nowIso(),
    }
    await this.store.writeExecution(execution)
    let running: IntelligenceMission
    try {
      running = await this.commit(cycle, 'running')
    } catch (error) {
      const latest = await this.owned(cycle.principal, cycle.missionId)
      if (latest.status === 'cancelled') return this.cancelDispatch(cycle, execution)
      throw error
    }
    await this.record(cycle, running, 'execution.started', {capability: proposal.capability}, {
      proposalId: proposal.id,
      governorDecisionId: authorization.id,
      approvalId: approval?.id,
      executionId: execution.id,
    })
    if (cycle.signal.aborted || (await this.owned(cycle.principal, cycle.missionId)).status === 'cancelled') {
      return this.cancelDispatch(cycle, execution)
    }
    let output: unknown
    try {
      output = await this.tools.execute({accountId: cycle.principal.accountId, proposal, signal: cycle.signal})
    } catch (error) {
      const latest = await this.owned(cycle.principal, cycle.missionId)
      if (latest.status === 'cancelled' || cycle.signal.aborted) return this.cancelDispatch(cycle, execution)
      const causeCode = error instanceof IntelligenceError ? error.code : 'EXECUTION_FAILED'
      await this.store.writeExecution({...execution, status: 'failed', errorCode: causeCode, completedAt: this.clock.nowIso()})
      await this.record(cycle, latest, 'execution.failed', {errorCode: causeCode}, {proposalId: proposal.id, executionId: execution.id})
      await this.fail(cycle, latest, new IntelligenceError('EXECUTION_FAILED', 'Governed runtime execution failed', {causeCode}))
    }
    if (cycle.signal.aborted || (await this.owned(cycle.principal, cycle.missionId)).status === 'cancelled') {
      return this.cancelDispatch(cycle, execution)
    }
    const redacted = redact(output)
    const completedExecution: IntelligenceExecution = {...execution, status: 'completed', result: redacted, completedAt: this.clock.nowIso()}
    await this.store.writeExecution(completedExecution)
    const artifact: IntelligenceArtifact = {
      id: this.ids(),
      missionId: mission.id,
      executionId: execution.id,
      kind: 'runtime.result',
      mediaType: 'application/json',
      metadata: {result: redactedRecord(redacted)},
      createdAt: this.clock.nowIso(),
    }
    await this.store.writeArtifact(artifact)
    const current = await this.owned(cycle.principal, cycle.missionId)
    await this.record(cycle, current, 'execution.completed', {result: redactedRecord(redacted)}, {proposalId: proposal.id, executionId: execution.id})
    await this.record(cycle, current, 'artifact.created', {kind: artifact.kind, mediaType: artifact.mediaType}, {proposalId: proposal.id, executionId: execution.id, artifactId: artifact.id})
    // GAI-02: a multi-step mission returns to awaiting_verification for the
    // next step instead of completing. The drive loop (or the approval /
    // execute entry that dispatched) continues from there.
    if (await this.hasRemainingSteps(mission.id)) {
      return this.commit(cycle, 'awaiting_verification')
    }
    return this.commit(cycle, 'completed', {type: 'mission.completed', payload: {status: 'completed'}, refs: {proposalId: proposal.id, executionId: execution.id, artifactId: artifact.id}})
  }

  /**
   * A fresh T2/T3 tier with no current approval. With no approval row the
   * mission parks in awaiting_approval behind a real, expiring approval
   * naming the fresh tier; approving it re-enters dispatch, where the tier
   * is computed fresh again. A live pending approval is never duplicated
   * (approvals are unique per proposal) and the mission simply stays
   * parked. A recorded approval that is no longer current or pending —
   * expired, rejected, cancelled, or approved past its expiry — cannot be
   * re-requested for the same proposal, so the mission blocks visibly
   * rather than dispatching or stranding.
   */
  private async parkForFreshTierApproval(
    cycle: Cycle,
    mission: IntelligenceMission,
    proposal: ModulaActionProposal,
    authorization: GovernorDecision,
    approval: IntelligenceApproval | undefined,
    freshTier: TierDecision,
    reasonCodes: string[],
  ): Promise<IntelligenceMission> {
    const details = {
      tier: freshTier.tier,
      tierReasonCodes: freshTier.reasonCodes,
      policyVersion: freshTier.policyVersion,
      reasonCodes,
      storedDecision: authorization.authorization,
      authorizedTier: authorization.tier ?? null,
    }
    if (approval) {
      const expiresMs = approval.expiresAt ? Date.parse(approval.expiresAt) : undefined
      const pending = approval.status === 'pending' &&
        (expiresMs === undefined || (Number.isFinite(expiresMs) && expiresMs > this.clock.nowMs()))
      if (!pending) {
        await this.block(cycle, 'GOVERNOR_BLOCKED', 'Fresh governance tier requires a current approval and the recorded approval is no longer current', proposal.id, {
          ...details,
          reasonCodes: [...reasonCodes, 'APPROVAL_NOT_CURRENT'],
        })
        throw new Error('unreachable')
      }
      if ((await this.owned(cycle.principal, cycle.missionId)).status === 'awaiting_authorization') {
        await this.commit(cycle, 'awaiting_approval')
      }
      return this.owned(cycle.principal, cycle.missionId)
    }
    await this.requestApproval(
      cycle,
      mission,
      proposal,
      `fresh_tier:${freshTier.tier}:${freshTier.reasonCodes.join(',')}`,
      details,
    )
    return this.owned(cycle.principal, cycle.missionId)
  }

  private settleExisting(existing: IntelligenceExecution): Promise<IntelligenceMission> {
    if (existing.status === 'completed') return this.readOwnedExecution(existing)
    if (existing.status === 'failed') {
      throw new IntelligenceError('EXECUTION_FAILED', 'Execution failed', {executionId: existing.id, reason: 'FAILED_STAYS_FAILED'})
    }
    throw new IntelligenceError('EXECUTION_ALREADY_COMPLETED', `Execution is already ${existing.status}`, {executionId: existing.id})
  }

  private async readOwnedExecution(existing: IntelligenceExecution): Promise<IntelligenceMission> {
    const mission = await this.store.readMission(existing.missionId)
    if (!mission) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission not found')
    return mission
  }

  private async cancelDispatch(cycle: Cycle, execution: IntelligenceExecution): Promise<IntelligenceMission> {
    await this.store.writeExecution({...execution, status: 'failed', errorCode: 'EXECUTION_FAILED', completedAt: this.clock.nowIso(), result: undefined})
    const latest = await this.owned(cycle.principal, cycle.missionId)
    await this.record(cycle, latest, 'execution.failed', {errorCode: 'EXECUTION_FAILED', reason: 'cancelled'}, {proposalId: execution.proposalId, executionId: execution.id})
    if (latest.status === 'running') {
      return this.commit(cycle, 'cancelled', {type: 'mission.cancelled', payload: {reason: 'cancelled'}})
    }
    return latest
  }

  private async rememberPlan(cycle: Cycle, mission: IntelligenceMission, plan: GaiaPlan, event: 'plan.created' | 'plan.revised'): Promise<void> {
    await this.store.writePlan(plan)
    await this.record(cycle, mission, event, {
      planId: plan.id,
      version: plan.version,
      summary: plan.summary,
      steps: plan.steps.map(step => ({id: step.id, order: step.order, capability: step.capability})),
    })
  }

  private async primaryProposal(missionId: string): Promise<ModulaActionProposal> {
    return this.currentProposal(missionId)
  }

  /**
   * GAI-02: the step the mission is on — the first plan step, in order,
   * whose proposal has no completed execution. Every phase operates on this
   * proposal, so each step is independently verified, authorized, approved,
   * and revalidated before its own execution.
   */
  private async currentProposal(missionId: string): Promise<ModulaActionProposal> {
    const plan = await this.store.readPlan(missionId)
    if (plan) {
      for (const step of plan.steps) {
        const execution = await this.store.readExecution(step.actionProposal.id)
        if (!execution || execution.status !== 'completed') return step.actionProposal
      }
    }
    const proposals = await this.store.listProposals(missionId)
    const proposal = proposals[0]
    if (!proposal) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission proposal not found')
    return proposal
  }

  /**
   * GAI-02: the governed re-execution entry may only dispatch the current
   * step. Executing a later step out of order would skip the earlier steps'
   * verification and authorization.
   */
  private async namedProposal(missionId: string, proposalId: string): Promise<ModulaActionProposal> {
    const current = await this.currentProposal(missionId)
    if (current.id !== proposalId) {
      throw new IntelligenceError('INVALID_MISSION_STATE', 'Proposal is not the current plan step')
    }
    return current
  }

  private async hasRemainingSteps(missionId: string): Promise<boolean> {
    const plan = await this.store.readPlan(missionId)
    if (!plan) return false
    for (const step of plan.steps) {
      const execution = await this.store.readExecution(step.actionProposal.id)
      if (!execution || execution.status !== 'completed') return true
    }
    return false
  }

  private async enforceDeadline(cycle: Cycle, mission: IntelligenceMission): Promise<void> {
    if (this.clock.nowMs() - cycle.startedMs > this.budget.maxDurationMs) {
      await this.fail(cycle, mission, new IntelligenceError('EXECUTION_FAILED', 'Execution duration budget exceeded', {
        reason: 'BUDGET_EXCEEDED',
        maxDurationMs: this.budget.maxDurationMs,
      }))
    }
  }

  private async wasCancelled(cycle: Cycle): Promise<boolean> {
    const mission = await this.owned(cycle.principal, cycle.missionId)
    if (mission.status === 'cancelled') return true
    if (cycle.signal.aborted && !isTerminalMissionStatus(mission.status)) {
      await this.commit(cycle, 'cancelled', {type: 'mission.cancelled', payload: {reason: 'cancelled'}})
      return true
    }
    return false
  }

  private async fail(cycle: Cycle, mission: IntelligenceMission, error: IntelligenceError): Promise<never> {
    const latest = await this.owned(cycle.principal, cycle.missionId)
    if (latest.status === 'failed') throw error
    if (latest.status === 'cancelled') {
      throw new IntelligenceError('INVALID_MISSION_STATE', 'Mission was cancelled', {status: 'cancelled'})
    }
    if (!isTerminalMissionStatus(latest.status)) {
      const failed = await this.commit(cycle, 'failed', {
        type: 'mission.failed',
        payload: {errorCode: error.code, ...error.details},
      })
      void failed
    }
    throw error
  }

  private async block(cycle: Cycle, code: IntelligenceErrorCode, message: string, proposalId?: string, details: Record<string, unknown> = {}): Promise<never> {
    const latest = await this.owned(cycle.principal, cycle.missionId)
    if (!isTerminalMissionStatus(latest.status)) {
      const blocked = await this.commit(cycle, 'blocked')
      await this.record(cycle, blocked, 'execution.blocked', {reasonCode: code, ...details}, {proposalId})
      await this.record(cycle, blocked, 'mission.blocked', {reasonCode: code, ...details}, {proposalId})
    }
    throw new IntelligenceError(code, message, {...(proposalId ? {proposalId} : {}), ...details})
  }

  private async owned(principal: VerifiedPrincipal, missionId: string): Promise<IntelligenceMission> {
    const mission = await this.store.readMission(missionId)
    if (!mission) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission not found')
    if (mission.userId !== principal.accountId) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Mission belongs to another account')
    return mission
  }

  private async commit(
    cycle: Cycle,
    to: IntelligenceMissionStatus,
    event?: {type: IntelligenceLedgerEventType; payload: Record<string, unknown>; refs?: EventRefs},
  ): Promise<IntelligenceMission> {
    return this.withMission(cycle.missionId, async () => {
      const current = await this.store.readMission(cycle.missionId)
      if (!current) throw new IntelligenceError('MISSION_NOT_FOUND', 'Mission not found')
      if (current.userId !== cycle.principal.accountId) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Mission belongs to another account')
      const next = commitMissionStatus(current, to, this.clock.nowIso())
      await this.store.writeMission(next)
      if (event) await this.append(next, event.type, event.payload, actorFor(event.type, cycle.principal.accountId), event.refs)
      return next
    })
  }

  private async record(
    cycle: Cycle,
    mission: IntelligenceMission,
    type: IntelligenceLedgerEventType,
    payload: Record<string, unknown>,
    refs: EventRefs = {},
  ): Promise<void> {
    await this.withMission(mission.id, async () => {
      const current = await this.store.readMission(mission.id)
      // mission.cancelled is the last ledger event: an in-flight cycle that
      // returns or throws after a cancel records nothing further.
      if (current?.status === 'cancelled') return
      await this.append(current ?? mission, type, payload, actorFor(type, cycle.principal.accountId), refs)
    })
  }

  private async append(
    mission: IntelligenceMission,
    type: IntelligenceLedgerEventType,
    payload: Record<string, unknown>,
    actor: LedgerActor,
    refs: EventRefs = {},
  ): Promise<void> {
    const sequence = (await this.store.listEvents(mission.id)).length + 1
    const event: IntelligenceLedgerEvent = {
      id: this.ids(),
      schemaVersion: '1.0.0',
      type,
      timestamp: this.clock.nowIso(),
      actor,
      missionId: mission.id,
      correlationId: mission.correlationId,
      userId: mission.userId,
      workspaceId: mission.workspaceId,
      proposalId: refs.proposalId,
      akiDecisionId: refs.akiDecisionId,
      governorDecisionId: refs.governorDecisionId,
      approvalId: refs.approvalId,
      executionId: refs.executionId,
      artifactId: refs.artifactId,
      payload: redactRecord({...payload, sequence}),
    }
    await this.store.appendEvent(event)
  }

  private async withMission<T>(missionId: string, fn: () => Promise<T>): Promise<T> {
    return this.withKey(`mission:${missionId}`, fn)
  }

  private async withKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    this.locks.set(key, previous.then(() => gate, () => gate))
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

type EventRefs = {
  proposalId?: string
  akiDecisionId?: string
  governorDecisionId?: string
  approvalId?: string
  executionId?: string
  artifactId?: string
}

/** A query asking for this many rows or more is wide-scope (T2). */
export const WIDE_QUERY_LIMIT = 100

/**
 * Tier inputs from what the runtime actually knows: family risk and
 * reversibility, live registration, the descriptor sensitivity upgrade,
 * workspace presence and the query limit. Wide is one rule: an effective
 * query limit of 100 or more. Constitutional change, permission escalation
 * and identity impact are false for record families; they are exercised by
 * the pure classifier, not invented for missions.
 */
function tierForProposal(
  mission: IntelligenceMission,
  proposal: ModulaActionProposal,
  boundary: {registered: boolean; descriptor?: GaiaAvailableAction},
): TierDecision {
  const {risk, reversibility} = classifyActionRisk(proposal.family)
  const input = proposal.input && typeof proposal.input === 'object' && !Array.isArray(proposal.input)
    ? proposal.input as Record<string, unknown>
    : {}
  const limit = Number.isInteger(input.limit) ? Number(input.limit) : boundary.descriptor?.limits?.default ?? 25
  const wide = risk === 'read_only' && limit >= WIDE_QUERY_LIMIT
  return classifyGovernanceTier({
    risk,
    reversibility,
    registered: boundary.registered,
    privacySensitivity: boundary.descriptor?.sensitivity === 'sensitive' ? 'sensitive' : 'ordinary',
    dataScope: wide ? 'wide' : mission.workspaceId ? 'workspace' : boundary.descriptor?.collection ? 'collection' : 'single',
    externalImpact: risk === 'external_side_effect',
    financialExposure: risk === 'financial',
    permissionEscalation: false,
    identityImpact: false,
    constitutional: false,
  })
}

function correlationLock(accountId: string, correlationId: string): string {
  return `correlation:${accountId}:${correlationId}`
}

function actorFor(type: IntelligenceLedgerEventType, accountId: string): LedgerActor {
  switch (type) {
    case 'mission.created':
    case 'approval.approved':
    case 'approval.rejected':
      return {type: 'user', id: accountId}
    case 'mission.planning_started':
    case 'plan.created':
    case 'plan.revised':
    case 'proposal.created':
      return {type: 'gaia'}
    case 'aki.verification_started':
    case 'aki.decision_created':
      return {type: 'aki'}
    case 'governor.authorization_created':
    case 'approval.requested':
      return {type: 'governor'}
    case 'execution.started':
    case 'execution.blocked':
      return {type: 'command'}
    case 'execution.completed':
    case 'execution.failed':
    case 'artifact.created':
      return {type: 'runtime'}
    case 'mission.cancelled':
      return {type: 'system', id: accountId}
    default:
      return {type: 'system'}
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown'
}

function redactedRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {value}
}

export type {MissionRequest}
