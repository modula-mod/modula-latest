import {describe, expect, it} from 'vitest'
import type {AkiDecision, AutonomyGrant, ModulaActionProposal, TierInputs} from '@modula/intelligence-contracts'
import {
  GOVERNANCE_POLICY_VERSION,
  GovernorV0,
  assertCommandBoundary,
  classifyGovernanceTier,
  evaluateAutonomyGrant,
  evaluateCommandTier,
} from '../src/index.js'

const base: TierInputs = {
  risk: 'read_only',
  reversibility: 'reversible',
  registered: true,
  privacySensitivity: 'ordinary',
  dataScope: 'collection',
  externalImpact: false,
  financialExposure: false,
  permissionEscalation: false,
  identityImpact: false,
  constitutional: false,
}
const tier = (patch: Partial<TierInputs> = {}) => classifyGovernanceTier({...base, ...patch})

const proposal: ModulaActionProposal = {
  id: 'proposal', missionId: 'mission', family: 'record.query',
  capability: 'records:test:read', input: {collection: 'item', limit: 5}, requestedBy: 'gaia',
}

function aki(patch: Partial<AkiDecision> = {}): AkiDecision {
  return {
    id: 'aki', missionId: 'mission', proposalId: 'proposal', verdict: 'allow',
    risk: 'read_only', reversibility: 'reversible', checks: [], evidence: [],
    evidenceState: 'EVIDENCE_PRESENT', conflicts: [], conditions: [],
    createdAt: '2026-01-01T00:00:00.000Z', ...patch,
  }
}

const decide = (patch: Partial<Parameters<GovernorV0['decide']>[0]> = {}) =>
  new GovernorV0().decide({id: 'gov', proposal, aki: aki(), createdAt: '2026-01-01T00:00:00.000Z', ...patch})

describe('T0-T4 classification', () => {
  it('classifies an ordinary read T0 and a personal reversible write T1', () => {
    expect(tier()).toEqual({tier: 'T0', reasonCodes: ['ORDINARY_READ'], policyVersion: GOVERNANCE_POLICY_VERSION})
    expect(tier({dataScope: 'workspace'}).tier).toBe('T0')
    expect(tier({risk: 'write_reversible', reversibility: 'compensatable'}))
      .toMatchObject({tier: 'T1', reasonCodes: ['REVERSIBLE_WRITE']})
  })

  it('reading is not automatically T0: sensitive and wide reads are T2', () => {
    expect(tier({privacySensitivity: 'sensitive'})).toMatchObject({tier: 'T2', reasonCodes: ['SENSITIVE_READ']})
    expect(tier({dataScope: 'wide'})).toMatchObject({tier: 'T2', reasonCodes: ['WIDE_SCOPE_READ']})
    expect(tier({privacySensitivity: 'sensitive', dataScope: 'wide'}).reasonCodes)
      .toEqual(['SENSITIVE_READ', 'WIDE_SCOPE_READ'])
  })

  it('classifies external impact and shared-scope writes T2', () => {
    expect(tier({risk: 'external_side_effect', reversibility: 'irreversible'}))
      .toMatchObject({tier: 'T2', reasonCodes: ['EXTERNAL_IMPACT']})
    expect(tier({externalImpact: true}).tier).toBe('T2')
    expect(tier({risk: 'write_reversible', reversibility: 'compensatable', dataScope: 'workspace'}))
      .toMatchObject({tier: 'T2', reasonCodes: ['SHARED_SCOPE_WRITE']})
    expect(tier({risk: 'write_reversible', reversibility: 'compensatable', privacySensitivity: 'sensitive'}).tier).toBe('T2')
  })

  it('classifies financial, irreversible, privileged, escalation and identity impact T3', () => {
    expect(tier({risk: 'financial', reversibility: 'irreversible'})).toMatchObject({tier: 'T3', reasonCodes: ['FINANCIAL_EXPOSURE']})
    expect(tier({financialExposure: true}).tier).toBe('T3')
    expect(tier({risk: 'write_irreversible', reversibility: 'irreversible'}))
      .toMatchObject({tier: 'T3', reasonCodes: ['IRREVERSIBLE']})
    expect(tier({risk: 'privileged', reversibility: 'compensatable'}))
      .toMatchObject({tier: 'T3', reasonCodes: ['PRIVILEGED']})
    expect(tier({permissionEscalation: true})).toMatchObject({tier: 'T3', reasonCodes: ['PERMISSION_ESCALATION']})
    expect(tier({identityImpact: true})).toMatchObject({tier: 'T3', reasonCodes: ['IDENTITY_IMPACT']})
  })

  it('uncertainty escalates: unknown risk and unregistered capabilities are T3', () => {
    expect(tier({risk: 'unknown', reversibility: 'irreversible'}))
      .toMatchObject({tier: 'T3', reasonCodes: ['UNCERTAINTY_ESCALATES']})
    expect(tier({registered: false}).tier).toBe('T3')
  })

  it('constitutional change is T4 and the highest applicable tier wins', () => {
    expect(tier({constitutional: true})).toMatchObject({tier: 'T4', reasonCodes: ['CONSTITUTIONAL_CHANGE']})
    expect(tier({constitutional: true, risk: 'financial', privacySensitivity: 'sensitive'}).tier).toBe('T4')
    expect(tier({risk: 'privileged', privacySensitivity: 'sensitive'}).tier).toBe('T3')
  })
})

describe('Governor with tiers', () => {
  it('preserves exact v0 behaviour when no tier is supplied', () => {
    expect(decide()).toEqual({
      id: 'gov', missionId: 'mission', proposalId: 'proposal', authorization: 'autonomous',
      allowedCapabilities: ['records:test:read'], constraints: ['AKI_DECISION:aki', 'RISK:read_only'],
      akiDecisionId: 'aki', createdAt: '2026-01-01T00:00:00.000Z',
    })
    expect(decide({aki: aki({verdict: 'require_approval', risk: 'write_reversible'})}).authorization).toBe('human_required')
    expect(decide({aki: aki({verdict: 'abstain'})}).authorization).toBe('human_required')
    expect(decide({aki: aki({verdict: 'deny'})}).authorization).toBe('blocked')
  })

  it('leaves T0 and T1 mappings untouched and records the tier', () => {
    const read = decide({tier: tier()})
    expect(read).toMatchObject({authorization: 'autonomous', tier: 'T0', policyVersion: 'tiers-v1'})
    expect(read.constraints).toContain('TIER:T0')
    expect(read.constraints).toContain('POLICY:tiers-v1')
    expect(decide({
      aki: aki({verdict: 'require_approval', risk: 'write_reversible'}),
      tier: tier({risk: 'write_reversible', reversibility: 'compensatable'}),
    }).authorization).toBe('human_required')
  })

  it('a sensitive read AKI allowed now requires approval, and cannot dispatch without one', () => {
    const decision = decide({tier: tier({privacySensitivity: 'sensitive'})})
    expect(decision).toMatchObject({authorization: 'human_required', tier: 'T2'})
    expect(decision.constraints).toContain('SENSITIVE_READ')
    expect(decision.constraints).toContain('VALID_APPROVAL_REQUIRED')
    const boundary = {
      proposal, authorization: decision, permissionGranted: true,
      workspaceAccess: true, schemaValid: true, executionCompleted: false,
    }
    expect(() => assertCommandBoundary(boundary)).toThrow(/current approval/)
    expect(() => assertCommandBoundary({
      ...boundary,
      approval: {
        id: 'approval', missionId: 'mission', proposalId: 'proposal', requestedUserId: 'user',
        reason: 'human_required:read_only', status: 'approved' as const,
        requestedAt: '2026-01-01T00:00:00.000Z',
      },
    })).not.toThrow()
  })

  it('T4 is blocked by default and can never dispatch', () => {
    const decision = decide({tier: tier({constitutional: true})})
    expect(decision).toMatchObject({authorization: 'blocked', tier: 'T4', allowedCapabilities: []})
    expect(decision.constraints).toContain('T4_CONSTITUTIONAL_BLOCKED')
    expect(decision.constraints).toContain('EXECUTION_PROHIBITED')
    expect(() => assertCommandBoundary({
      proposal, authorization: decision, permissionGranted: true,
      workspaceAccess: true, schemaValid: true, executionCompleted: false,
      approval: {
        id: 'approval', missionId: 'mission', proposalId: 'proposal', requestedUserId: 'user',
        reason: 'x', status: 'approved', requestedAt: '2026-01-01T00:00:00.000Z',
      },
    })).toThrow(/blocked/)
  })

  it('never overrides AKI: deny and financial block first, abstain requires a human', () => {
    expect(decide({aki: aki({verdict: 'deny'}), tier: tier()}).authorization).toBe('blocked')
    expect(decide({aki: aki({verdict: 'allow', risk: 'financial'}), tier: tier({risk: 'financial'})}).authorization).toBe('blocked')
    expect(decide({aki: aki({verdict: 'abstain', risk: 'unknown'}), tier: tier({risk: 'unknown'})}).authorization).toBe('human_required')
    // A tier never widens a v0 block into an approval.
    expect(decide({aki: aki({verdict: 'allow_with_conditions'}), tier: tier({privacySensitivity: 'sensitive'})}).authorization).toBe('blocked')
  })

  it('emits no reserved values', () => {
    for (const decision of [
      decide({tier: tier()}),
      decide({tier: tier({privacySensitivity: 'sensitive'})}),
      decide({tier: tier({constitutional: true})}),
    ]) {
      expect(decision.authorization).not.toBe('supervised')
    }
  })
})

describe('autonomy grants narrow only', () => {
  const grant: AutonomyGrant = {
    id: 'grant', userId: 'user', capabilities: ['records:test:read'], maxTier: 'T0',
    maxSteps: 2, expiresAt: '2026-02-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
  }
  const check = (patch: Partial<Parameters<typeof evaluateAutonomyGrant>[1]> = {}, record: AutonomyGrant | null | 'default' = 'default') =>
    evaluateAutonomyGrant(record === 'default' ? grant : record ?? undefined, {
      grantId: 'grant', capability: 'records:test:read', tier: 'T0', planSteps: 1,
      nowMs: Date.parse('2026-01-15T00:00:00.000Z'), ...patch,
    })

  it('an in-budget proposal has no violations', () => {
    expect(check()).toEqual({grantId: 'grant', reasonCodes: []})
  })

  it('names every violation and fails closed on a missing record', () => {
    expect(check({}, null).reasonCodes).toEqual(['GRANT_NOT_FOUND'])
    expect(check({capability: 'records:test:write'}).reasonCodes).toEqual(['GRANT_CAPABILITY_NOT_LISTED'])
    expect(check({tier: 'T2'}).reasonCodes).toEqual(['GRANT_TIER_EXCEEDED'])
    expect(check({planSteps: 3}).reasonCodes).toEqual(['GRANT_STEP_BUDGET_EXCEEDED'])
    expect(check({planSteps: 0}).reasonCodes).toEqual(['GRANT_STEP_BUDGET_EXCEEDED'])
    expect(check({workspaceId: 'workspace'}).reasonCodes).toEqual(['GRANT_SCOPE_MISMATCH'])
    expect(check({nowMs: Date.parse('2026-02-01T00:00:00.000Z')}).reasonCodes).toEqual(['GRANT_EXPIRED'])
    expect(check({}, {...grant, revokedAt: '2026-01-10T00:00:00.000Z'}).reasonCodes).toEqual(['GRANT_REVOKED'])
  })

  it('a violated grant blocks in the Governor; an in-budget grant changes nothing', () => {
    const blocked = decide({tier: tier(), autonomyGrant: check({capability: 'records:test:write'})})
    expect(blocked).toMatchObject({authorization: 'blocked', allowedCapabilities: []})
    expect(blocked.constraints).toContain('GRANT:grant')
    expect(blocked.constraints).toContain('GRANT_CAPABILITY_NOT_LISTED')
    expect(decide({tier: tier(), autonomyGrant: check()}).authorization).toBe('autonomous')
    // A grant never makes a write autonomous.
    expect(decide({
      aki: aki({verdict: 'require_approval', risk: 'write_reversible'}),
      tier: tier({risk: 'write_reversible', reversibility: 'compensatable'}),
      autonomyGrant: {grantId: 'grant', reasonCodes: []},
    }).authorization).toBe('human_required')
  })
})

describe('fresh tier at Command revalidation', () => {
  const nowMs = Date.parse('2026-01-15T00:00:00.000Z')
  const approval = (patch: object = {}) => ({
    id: 'approval', missionId: 'mission', proposalId: 'proposal', requestedUserId: 'user',
    reason: 'fresh_tier:T2:SENSITIVE_READ', status: 'approved' as const,
    requestedAt: '2026-01-14T00:00:00.000Z', expiresAt: '2026-01-16T00:00:00.000Z', ...patch,
  })
  const gate = (decision: ReturnType<typeof tier>, record?: ReturnType<typeof approval>) =>
    evaluateCommandTier({tier: decision, proposal, approval: record, nowMs})

  it('T0 and T1 add nothing', () => {
    expect(gate(tier())).toEqual({outcome: 'dispatch', reasonCodes: []})
    expect(gate(tier({risk: 'write_reversible', reversibility: 'compensatable'})).outcome).toBe('dispatch')
  })

  it('a fresh T2 or T3 needs a current approval for this exact proposal', () => {
    expect(gate(tier({privacySensitivity: 'sensitive'})))
      .toEqual({outcome: 'approval_required', reasonCodes: ['FRESH_TIER_APPROVAL_REQUIRED', 'SENSITIVE_READ']})
    expect(gate(tier({risk: 'privileged', reversibility: 'compensatable'})))
      .toEqual({outcome: 'approval_required', reasonCodes: ['FRESH_TIER_APPROVAL_REQUIRED', 'PRIVILEGED']})
    expect(gate(tier({privacySensitivity: 'sensitive'}), approval()).outcome).toBe('dispatch')
    expect(gate(tier({risk: 'privileged', reversibility: 'compensatable'}), approval()).outcome).toBe('dispatch')
  })

  it('pending, expired, foreign and unparseable approvals are not current', () => {
    const sensitive = tier({privacySensitivity: 'sensitive'})
    for (const record of [
      approval({status: 'pending'}),
      approval({status: 'rejected'}),
      approval({expiresAt: '2026-01-15T00:00:00.000Z'}),
      approval({expiresAt: 'not-a-timestamp'}),
      approval({proposalId: 'another-proposal'}),
      approval({missionId: 'another-mission'}),
    ]) expect(gate(sensitive, record).outcome).toBe('approval_required')
  })

  it('a fresh T4 never dispatches, even with a current approval', () => {
    // Record families never classify constitutional in MAR today, so the
    // T4 arm is proven here on the exact gate dispatch calls, rather than
    // by inventing a constitutional mission input.
    expect(gate(tier({constitutional: true}), approval()))
      .toEqual({outcome: 'blocked', reasonCodes: ['T4_CONSTITUTIONAL_BLOCKED', 'CONSTITUTIONAL_CHANGE']})
    expect(gate(tier({constitutional: true})).outcome).toBe('blocked')
  })
})
