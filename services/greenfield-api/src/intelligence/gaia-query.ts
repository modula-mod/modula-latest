import type {
  AkiDecision,
  GovernorDecision,
  IntelligenceApproval,
  IntelligenceExecution,
  IntelligenceMission,
  IntelligenceMissionStatus,
  ModulaActionProposal,
} from '@modula/intelligence-contracts'
import type {ModulaDb} from '../database/client.js'
import {IntelligenceActionBoundary} from './action-boundary.js'
import {GaiaMemoryService, type GaiaMemoryContextItem} from './gaia-memory.js'
import {IntelligenceRepository} from './repository.js'

/**
 * The GAIA query loop's context bundle and output projection.
 *
 * The Python fork's GAIA (open_webui/gaia) had the right loop shape —
 * build context, produce, prove, govern, propose with confirmation —
 * over stub internals: its agent panel was hardcoded at 0.9 confidence,
 * its AKI debate almost never reached its own approval threshold, its
 * memory lived in /tmp JSON files, and its action handlers returned
 * fabricated values. This module is the same loop shape over Greenfield's
 * real machinery: the context is assembled from the account's actual
 * identity, module installations, objectives and mission history, and
 * the output is a projection of the governed mission record — every
 * number and string below is derived from AKI decisions, Governor
 * authorisations, plan steps and executions that actually happened.
 * Nothing here invents a confidence, a fact, or an action.
 */

export type GaiaContextBundle = {
  userId: string
  contextSource: string
  identity: {accountId: string; handle: string | null; status: string | null}
  /** Distinct module ids with an enabled installation for this account. */
  installedModules: string[]
  /** Capability strings advertised by the account's action catalogue. */
  capabilities: string[]
  /** Active intelligence objectives (the Greenfield goals surface). */
  goals: Array<{id: string; title: string; objective: string; status: string}>
  /** Most recent missions, newest first (at most 5). */
  recentActivity: Array<{missionId: string; objective: string; status: IntelligenceMissionStatus; updatedAt: string}>
  /**
   * GAIA memory items for this account from the DB-backed store (port
   * slice 3): long-term items plus the most recent short-term items,
   * bounded by GaiaMemoryService.contextItems.
   */
  memory: GaiaMemoryContextItem[]
  uiLocation: string
  /** Unix seconds, matching the Python bundle's timestamp convention. */
  timestamp: number
}

export async function buildGaiaContext(
  db: ModulaDb,
  boundary: IntelligenceActionBoundary,
  repository: IntelligenceRepository,
  memory: GaiaMemoryService,
  accountId: string,
  contextSource?: string,
): Promise<GaiaContextBundle> {
  const account = await db
    .selectFrom('greenfield_accounts')
    .select(['primary_handle', 'status'])
    .where('account_id', '=', accountId)
    .executeTakeFirst()
  const actions = await boundary.availableActions(accountId)
  const objectives = await db
    .selectFrom('intelligence_objectives')
    .select(['objective_id', 'title', 'objective', 'status'])
    .where('owner_account_id', '=', accountId)
    .where('status', '=', 'active')
    .orderBy('updated_at', 'desc')
    .limit(20)
    .execute()
  const missions = await repository.listMissions(accountId)
  const memoryItems = await memory.contextItems(accountId)
  return {
    userId: accountId,
    contextSource: contextSource || 'unknown',
    identity: {accountId, handle: account?.primary_handle ?? null, status: account?.status ?? null},
    installedModules: [...new Set(actions.map(action => action.moduleId).filter((id): id is string => Boolean(id)))],
    capabilities: [...new Set(actions.map(action => action.capability))],
    goals: objectives.map(row => ({id: row.objective_id, title: row.title, objective: row.objective, status: row.status})),
    recentActivity: missions.slice(0, 5).map(mission => ({
      missionId: mission.id,
      objective: mission.objective,
      status: mission.status,
      updatedAt: mission.updatedAt,
    })),
    memory: memoryItems,
    uiLocation: contextSource || 'unknown',
    timestamp: Math.floor(Date.now() / 1000),
  }
}

export type GaiaMissionDetail = {
  mission: IntelligenceMission
  /** Structural subset of the repository's plan-step DTO: the projection reads only state and description. */
  steps: Array<{state: string; description: string}>
  proposals: ModulaActionProposal[]
  akiDecisions: AkiDecision[]
  governorDecisions: GovernorDecision[]
  approvals: IntelligenceApproval[]
  executions: IntelligenceExecution[]
}

export type GaiaProposedAction = {
  action: string
  preview: {
    proposalId: string
    missionId: string
    capability: string
    moduleId?: string
    actionId?: string
    input: unknown
    authorization?: string
    approvalId?: string
  }
}

export type GaiaQueryOutput = {
  intent: string
  confidence: number
  assumptions: string[]
  validatedFacts: string[]
  rejectedOptions: string[]
  proposedActions: GaiaProposedAction[]
  requiresConfirmation: boolean
  missionId: string
  status: IntelligenceMissionStatus
  context: GaiaContextBundle
}

/**
 * Per-proposal confidence from the AKI record. A stored AKI confidence
 * wins when the decision carries one; otherwise the verdict maps to a
 * fixed weight (allow 1, allow_with_conditions 0.75, require_approval
 * 0.5, abstain 0.25, deny 0). A proposal with no AKI decision — declined
 * at plan time before verification — scores 0. The output confidence is
 * the plain mean over proposals, and 0 when there are none. This is a
 * deterministic projection of the governance record, not a model
 * confidence, and it is documented as such wherever the shape is used.
 */
const VERDICT_WEIGHTS: Record<string, number> = {
  allow: 1,
  allow_with_conditions: 0.75,
  require_approval: 0.5,
  abstain: 0.25,
  deny: 0,
}

function proposalScore(decision: AkiDecision | undefined): number {
  if (!decision) return 0
  if (typeof decision.confidence === 'number' && Number.isFinite(decision.confidence)) {
    return Math.min(1, Math.max(0, decision.confidence))
  }
  return VERDICT_WEIGHTS[decision.verdict] ?? 0
}

export function projectGaiaQueryOutput(input: {message: string; context: GaiaContextBundle; detail: GaiaMissionDetail}): GaiaQueryOutput {
  const {message, context, detail} = input
  const decisionsByProposal = new Map(detail.akiDecisions.map(decision => [decision.proposalId, decision]))
  const governorByProposal = new Map(detail.governorDecisions.map(decision => [decision.proposalId, decision]))

  const confidence = detail.proposals.length === 0
    ? 0
    : Math.round((detail.proposals.reduce((sum, proposal) => sum + proposalScore(decisionsByProposal.get(proposal.id)), 0) / detail.proposals.length) * 10_000) / 10_000

  const validatedFacts: string[] = []
  for (const decision of detail.akiDecisions) {
    for (const check of decision.checks) {
      if (check.status === 'pass') validatedFacts.push(`check:${check.source}:${check.reasonCode}`)
    }
    if (decision.evidenceState === 'EVIDENCE_PRESENT') validatedFacts.push(`evidence:present:${decision.proposalId}`)
  }

  const rejectedOptions: string[] = []
  for (const step of detail.steps) {
    if (step.state === 'blocked') rejectedOptions.push(step.description)
  }
  for (const decision of detail.akiDecisions) {
    if (decision.verdict === 'deny') {
      const failed = decision.checks.filter(check => check.status === 'fail').map(check => check.reasonCode)
      rejectedOptions.push(`aki:deny:${decision.proposalId}${failed.length ? `:${failed.join(',')}` : ''}`)
    }
  }
  for (const decision of detail.governorDecisions) {
    if (decision.authorization === 'blocked') rejectedOptions.push(`governor:blocked:${decision.proposalId}`)
  }

  const completedProposalIds = new Set(detail.executions.filter(execution => execution.status === 'completed').map(execution => execution.proposalId))
  const terminal = detail.mission.status === 'blocked' || detail.mission.status === 'failed' || detail.mission.status === 'cancelled' || detail.mission.status === 'completed'
  const proposedActions: GaiaProposedAction[] = terminal
    ? []
    : detail.proposals
        .filter(proposal => !completedProposalIds.has(proposal.id))
        .map(proposal => {
          const approval = detail.approvals.find(item => item.proposalId === proposal.id && item.status === 'pending')
          return {
            action: proposal.family,
            preview: {
              proposalId: proposal.id,
              missionId: proposal.missionId,
              capability: proposal.capability,
              ...(proposal.moduleId ? {moduleId: proposal.moduleId} : {}),
              ...(proposal.actionId ? {actionId: proposal.actionId} : {}),
              input: proposal.input,
              ...(governorByProposal.get(proposal.id) ? {authorization: governorByProposal.get(proposal.id)!.authorization} : {}),
              ...(approval ? {approvalId: approval.id} : {}),
            },
          }
        })

  const requiresConfirmation =
    detail.governorDecisions.some(decision => decision.authorization === 'human_required') ||
    detail.approvals.some(approval => approval.status === 'pending')

  return {
    intent: message,
    confidence,
    // Greenfield's governed path records no free-floating assumptions in
    // v0; the Python shape's field is answered honestly with the empty
    // list rather than invented entries.
    assumptions: [],
    validatedFacts: [...new Set(validatedFacts)],
    rejectedOptions,
    proposedActions,
    requiresConfirmation,
    missionId: detail.mission.id,
    status: detail.mission.status,
    context,
  }
}
