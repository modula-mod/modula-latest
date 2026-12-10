import type {
  AutonomyGrant,
  AutonomyGrantAssessment,
  GovernanceTier,
  TierDecision,
  TierInputs,
} from '@modula/intelligence-contracts'

/**
 * Deterministic T0-T4 classification. Highest applicable tier wins and
 * uncertainty escalates. The classifier only reads structured inputs derived
 * from the registered catalogue and the proposal shape; content, objectives
 * and model output are data and never inputs here.
 *
 * A tier never unblocks anything: financial exposure classifies T3 and is
 * still blocked downstream, and T4 (constitutional change) is classified
 * and blocked by default because no T4 authority holder exists.
 */
export const GOVERNANCE_POLICY_VERSION = 'tiers-v1'

const RANK: Record<GovernanceTier, number> = {T0: 0, T1: 1, T2: 2, T3: 3, T4: 4}

export function tierRank(tier: GovernanceTier): number {
  return RANK[tier]
}

export function classifyGovernanceTier(inputs: TierInputs): TierDecision {
  const escalations: {tier: GovernanceTier; code: string}[] = []
  const add = (tier: GovernanceTier, code: string) => escalations.push({tier, code})

  if (inputs.constitutional) add('T4', 'CONSTITUTIONAL_CHANGE')
  if (inputs.financialExposure || inputs.risk === 'financial') add('T3', 'FINANCIAL_EXPOSURE')
  if (
    inputs.risk === 'write_irreversible' ||
    (inputs.risk === 'write_reversible' && inputs.reversibility === 'irreversible')
  ) add('T3', 'IRREVERSIBLE')
  if (inputs.risk === 'privileged') add('T3', 'PRIVILEGED')
  if (inputs.permissionEscalation) add('T3', 'PERMISSION_ESCALATION')
  if (inputs.identityImpact) add('T3', 'IDENTITY_IMPACT')
  if (!inputs.registered || inputs.risk === 'unknown') add('T3', 'UNCERTAINTY_ESCALATES')

  if (inputs.externalImpact || inputs.risk === 'external_side_effect') add('T2', 'EXTERNAL_IMPACT')
  // Reading is not automatically T0: a sensitive read is consequential.
  // Sensitivity escalates a non-read the same way rather than dropping the
  // declaration on the floor; tiers only narrow.
  if (inputs.privacySensitivity === 'sensitive') {
    add('T2', inputs.risk === 'read_only' ? 'SENSITIVE_READ' : 'SENSITIVE_ACTION')
  }
  if (inputs.risk === 'read_only' && inputs.dataScope === 'wide') add('T2', 'WIDE_SCOPE_READ')
  if (inputs.risk === 'write_reversible' && (inputs.dataScope === 'workspace' || inputs.dataScope === 'wide')) {
    add('T2', 'SHARED_SCOPE_WRITE')
  }

  if (escalations.length > 0) {
    const tier = escalations.reduce((highest, item) => (RANK[item.tier] > RANK[highest] ? item.tier : highest), 'T0' as GovernanceTier)
    return {
      tier,
      reasonCodes: [...new Set(escalations.filter(item => item.tier === tier).map(item => item.code))],
      policyVersion: GOVERNANCE_POLICY_VERSION,
    }
  }
  if (inputs.risk === 'write_reversible') {
    return {tier: 'T1', reasonCodes: ['REVERSIBLE_WRITE'], policyVersion: GOVERNANCE_POLICY_VERSION}
  }
  if (inputs.risk === 'read_only') {
    return {tier: 'T0', reasonCodes: ['ORDINARY_READ'], policyVersion: GOVERNANCE_POLICY_VERSION}
  }
  // Every other named risk escalates above; reaching here would mean a new
  // risk value, and uncertainty escalates rather than defaulting to T0.
  return {tier: 'T3', reasonCodes: ['UNCERTAINTY_ESCALATES'], policyVersion: GOVERNANCE_POLICY_VERSION}
}

/**
 * A cited autonomy grant is a hard, narrowing-only budget: any violation is
 * named in reasonCodes and the caller blocks, never silently widens or
 * ignores the citation. A missing grant record fails closed. This function
 * grants nothing by itself; an empty assessment only says the proposal is
 * inside the budget, and AKI, the Governor, approval and Command
 * revalidation still decide whether it may run.
 */
export function evaluateAutonomyGrant(
  grant: AutonomyGrant | undefined,
  input: {
    grantId: string
    capability: string
    tier: GovernanceTier
    planSteps: number
    workspaceId?: string
    nowMs: number
  },
): AutonomyGrantAssessment {
  if (!grant || grant.id !== input.grantId) return {grantId: input.grantId, reasonCodes: ['GRANT_NOT_FOUND']}
  const reasonCodes: string[] = []
  if (grant.revokedAt) reasonCodes.push('GRANT_REVOKED')
  if (!Number.isFinite(Date.parse(grant.expiresAt)) || Date.parse(grant.expiresAt) <= input.nowMs) {
    reasonCodes.push('GRANT_EXPIRED')
  }
  if ((grant.workspaceId ?? undefined) !== (input.workspaceId ?? undefined)) reasonCodes.push('GRANT_SCOPE_MISMATCH')
  if (!grant.capabilities.includes(input.capability)) reasonCodes.push('GRANT_CAPABILITY_NOT_LISTED')
  if (RANK[input.tier] > RANK[grant.maxTier]) reasonCodes.push('GRANT_TIER_EXCEEDED')
  if (!Number.isInteger(input.planSteps) || input.planSteps < 1 || input.planSteps > grant.maxSteps) {
    reasonCodes.push('GRANT_STEP_BUDGET_EXCEEDED')
  }
  return {grantId: input.grantId, reasonCodes}
}
