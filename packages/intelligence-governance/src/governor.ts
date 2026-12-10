import type {
  AkiDecision,
  AutonomyGrantAssessment,
  GovernorAuthorization,
  GovernorDecision,
  ModulaActionProposal,
  TierDecision,
} from '@modula/intelligence-contracts'

/**
 * The Governor authorises; it never overrides an AKI rejection, escalates
 * its own permissions or conceals actions. A governance tier and a cited
 * autonomy grant can only narrow the v0 mapping:
 *
 * - T4 is blocked (no T4 authority holder exists);
 * - T2/T3 raise an otherwise autonomous proposal to human_required, so a
 *   sensitive read AKI allowed still requires approval;
 * - a cited grant with any violation blocks, with the reason codes named;
 * - deny and financial still block first, abstain still requires a human,
 *   and an absent tier preserves exact v0 behaviour for older callers.
 *
 * The reserved supervised and allow_with_conditions values still have no
 * producer; tiers are not a reason to emit them.
 */
export class GovernorV0 {
  decide(input: {
    id: string
    proposal: ModulaActionProposal
    aki: AkiDecision
    tier?: TierDecision
    autonomyGrant?: AutonomyGrantAssessment
    createdAt?: string
  }): GovernorDecision {
    const authorization = authorize(input.aki, input.tier, input.autonomyGrant)
    return {
      id: input.id,
      missionId: input.proposal.missionId,
      proposalId: input.proposal.id,
      authorization,
      allowedCapabilities: authorization === 'blocked' ? [] : [input.proposal.capability],
      constraints: constraints(authorization, input.aki, input.tier, input.autonomyGrant),
      akiDecisionId: input.aki.id,
      ...(input.tier ? {tier: input.tier.tier, policyVersion: input.tier.policyVersion} : {}),
      createdAt: input.createdAt ?? new Date().toISOString(),
    }
  }
}

function authorize(aki: AkiDecision, tier?: TierDecision, grant?: AutonomyGrantAssessment): GovernorAuthorization {
  if (aki.verdict === 'deny' || aki.risk === 'financial') return 'blocked'
  if (grant && grant.reasonCodes.length > 0) return 'blocked'
  if (tier?.tier === 'T4') return 'blocked'
  const base = authorizeV0(aki)
  if (base === 'autonomous' && (tier?.tier === 'T2' || tier?.tier === 'T3')) return 'human_required'
  return base
}

function authorizeV0(aki: AkiDecision): GovernorAuthorization {
  if (aki.verdict === 'deny' || aki.risk === 'financial') return 'blocked'
  if (aki.verdict === 'abstain') return 'human_required'
  if (aki.risk === 'read_only' && aki.verdict === 'allow') return 'autonomous'
  if (aki.risk === 'write_reversible') return 'human_required'
  if (aki.risk === 'write_irreversible' || aki.risk === 'external_side_effect' || aki.risk === 'privileged' || aki.risk === 'unknown') return 'human_required'
  return 'blocked'
}

function constraints(
  authorization: GovernorAuthorization,
  aki: AkiDecision,
  tier?: TierDecision,
  grant?: AutonomyGrantAssessment,
): string[] {
  const values = [`AKI_DECISION:${aki.id}`, `RISK:${aki.risk}`]
  if (tier) {
    values.push(`TIER:${tier.tier}`, `POLICY:${tier.policyVersion}`, ...tier.reasonCodes)
    if (tier.tier === 'T4') values.push('T4_CONSTITUTIONAL_BLOCKED')
  }
  if (grant) values.push(`GRANT:${grant.grantId}`, ...grant.reasonCodes)
  if (authorization === 'human_required') values.push('VALID_APPROVAL_REQUIRED')
  if (authorization === 'blocked') values.push('EXECUTION_PROHIBITED')
  return [...new Set(values)]
}
