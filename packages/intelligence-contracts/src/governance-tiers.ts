import type {ActionRisk, Reversibility} from './domain.js'

/**
 * Risk-based governance tiers (docs/intelligence/INTELLIGENCE_CONSTITUTION.md).
 * Tiers scale rigour to risk, never to verbs: reading is not automatically
 * T0, and a tier can only narrow autonomy. T4 is classified and blocked by
 * default; no T4 authority holder exists in code. Tiers are not AKI verdicts
 * and never substitute for them: AKI verifies, the Governor authorises, and
 * the Governor never overrides an AKI rejection.
 */
export type GovernanceTier = 'T0' | 'T1' | 'T2' | 'T3' | 'T4'

export type TierInputs = {
  risk: ActionRisk
  reversibility: Reversibility
  registered: boolean
  privacySensitivity: 'ordinary' | 'sensitive'
  dataScope: 'single' | 'collection' | 'workspace' | 'wide'
  externalImpact: boolean
  financialExposure: boolean
  permissionEscalation: boolean
  identityImpact: boolean
  constitutional: boolean
}

export type TierDecision = {
  tier: GovernanceTier
  reasonCodes: string[]
  policyVersion: string
}

export type IntelligenceObjectiveStatus = 'active' | 'paused' | 'completed' | 'archived'

/**
 * A durable, user-owned objective statement missions can cite. Persistence
 * and attribution only: no scheduling, no autonomous pursuit, no background
 * execution.
 */
export type IntelligenceObjective = {
  id: string
  userId: string
  workspaceId?: string
  title: string
  objective: string
  status: IntelligenceObjectiveStatus
  createdAt: string
  updatedAt: string
}

/**
 * An autonomy budget a mission may cite. This is the delegation record the
 * knowledge service refuses to store as knowledge, and it can only narrow:
 * exact capabilities, T0 or T1 at most, a bounded step budget, a mandatory
 * expiry and revocation. A grant never makes a write, a sensitive read or an
 * unknown action autonomous, and it is unrelated to signing or publication
 * authorisation.
 */
export type AutonomyGrant = {
  id: string
  userId: string
  workspaceId?: string
  capabilities: string[]
  maxTier: 'T0' | 'T1'
  maxSteps: number
  expiresAt: string
  revokedAt?: string
  createdAt: string
}

/** Empty reasonCodes means the proposal is inside the cited budget. */
export type AutonomyGrantAssessment = {
  grantId: string
  reasonCodes: string[]
}
