import type {
  AkiDecision,
  GaiaPlanStep,
  GovernorDecision,
  IntelligenceMission,
  ModulaActionProposal,
} from '@modula/intelligence-contracts'

/**
 * Plan claims: every step of a GAIA plan, restated as a claim with its
 * AKI status.
 *
 * The Python AKI router exposed a verify-plan shape — a plan comes in,
 * its claims come back verified or not — but the implementation behind
 * it ran on the mock-auth governance surface and never touched a real
 * plan record. Here the input is the mission's own record: the plan
 * steps and proposals GAIA actually produced, and the AKI decisions and
 * Governor authorisations actually recorded against them. Each step
 * becomes one claim:
 *
 *   subject   — the module the step acts through (or `gaia.plan` for a
 *               step that was declined before any module was bound)
 *   predicate — the proposal family (or `declined`)
 *   value     — the capability + action + input the step proposes, or
 *               the decline text for a declined step
 *
 * and its status is read off the governance record, never re-derived:
 *
 *   AKI allow                                  -> supported
 *   AKI allow_with_conditions / require_approval / abstain -> contested
 *        (conditions outstanding, a human decision outstanding, or AKI
 *        could not decide — in each case the claim is not settled)
 *   AKI deny, Governor blocked, or a step declined at plan time
 *        (no AKI decision exists)              -> rejected
 *
 * The projection is pure and total: a mission in any state yields one
 * claim per plan step, so a caller can render the plan's proof state
 * without a second source of truth.
 */

export type PlanClaimStatus = 'supported' | 'contested' | 'rejected'

export type PlanClaim = {
  stepId: string
  order: number
  claim: {subject: string; predicate: string; value: string}
  status: PlanClaimStatus
  /** AKI check reason codes behind the status, when a decision exists. */
  reasonCodes: string[]
  akiDecisionId?: string
  governorAuthorization?: GovernorDecision['authorization']
}

export type PlanClaimsDetail = {
  mission: IntelligenceMission
  /** Runtime plan steps (GaiaPlanStep carries the step's actionProposal). */
  steps: GaiaPlanStep[]
  proposals: ModulaActionProposal[]
  akiDecisions: AkiDecision[]
  governorDecisions: GovernorDecision[]
}

/**
 * The planner's decline families: proposals that record GAIA declining
 * to act (no capability bound, a policy denial, a financial fixture)
 * rather than a module action. Their claim is GAIA's own statement —
 * subject `gaia.plan`, the family as predicate, and the step's decline
 * text (which carries the reason codes) as the value.
 */
const DECLINE_FAMILIES = new Set(['capability.unavailable', 'financial.fixture', 'capability.policy_denied'])

function claimValue(proposal: ModulaActionProposal): string {
  const value = JSON.stringify({capability: proposal.capability, actionId: proposal.actionId ?? null, input: proposal.input})
  return value.length > 500 ? `${value.slice(0, 497)}...` : value
}

function statusFor(decision: AkiDecision | undefined, governor: GovernorDecision | undefined): PlanClaimStatus {
  if (!decision) return 'rejected'
  if (governor?.authorization === 'blocked') return 'rejected'
  switch (decision.verdict) {
    case 'allow':
      return 'supported'
    case 'allow_with_conditions':
    case 'require_approval':
    case 'abstain':
      return 'contested'
    case 'deny':
      return 'rejected'
  }
}

export function projectPlanClaims(detail: PlanClaimsDetail): PlanClaim[] {
  const decisionsByProposal = new Map(detail.akiDecisions.map(decision => [decision.proposalId, decision]))
  const governorByProposal = new Map(detail.governorDecisions.map(decision => [decision.proposalId, decision]))
  return [...detail.steps]
    .sort((a, b) => a.order - b.order)
    .map(step => {
      const proposal = step.actionProposal
      const decision = proposal ? decisionsByProposal.get(proposal.id) : undefined
      const governor = proposal ? governorByProposal.get(proposal.id) : undefined
      const reasonCodes = decision
        ? [...new Set(decision.checks.map(check => check.reasonCode))]
        : []
      return {
        stepId: step.id,
        order: step.order,
        claim: proposal && !DECLINE_FAMILIES.has(proposal.family)
          ? {
              subject: proposal.moduleId ?? 'modula',
              predicate: proposal.family,
              value: claimValue(proposal),
            }
          : {subject: 'gaia.plan', predicate: proposal?.family ?? 'declined', value: step.description},
        status: statusFor(decision, governor),
        reasonCodes,
        ...(decision ? {akiDecisionId: decision.id} : {}),
        ...(governor ? {governorAuthorization: governor.authorization} : {}),
      }
    })
}
