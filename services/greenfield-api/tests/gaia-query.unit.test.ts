import {describe, expect, it} from 'vitest'
import type {AkiDecision, GaiaPlanStep, GovernorDecision, IntelligenceApproval, IntelligenceExecution, IntelligenceMission, ModulaActionProposal} from '@modula/intelligence-contracts'
import {projectGaiaQueryOutput, type GaiaContextBundle, type GaiaMissionDetail} from '../src/intelligence/gaia-query.js'

const NOW = '2026-01-01T00:00:00.000Z'
const context: GaiaContextBundle = {
  userId: 'account-1',
  contextSource: 'test',
  identity: {accountId: 'account-1', handle: 'tester', status: 'active'},
  installedModules: ['module:notes'],
  capabilities: ['records:module:notes.note:read'],
  goals: [],
  recentActivity: [],
  memory: [],
  uiLocation: 'test',
  timestamp: 1_767_225_600,
}

function mission(status: IntelligenceMission['status']): IntelligenceMission {
  return {id: 'mission-1', userId: 'account-1', objective: 'Find my items.', status, correlationId: 'corr-1', createdAt: NOW, updatedAt: NOW}
}

function proposal(id: string, family = 'record.query'): ModulaActionProposal {
  return {id, missionId: 'mission-1', moduleId: 'module:notes', family, capability: 'records:module:notes.note:read', actionId: 'notes.query', input: {collection: 'note', limit: 5}, requestedBy: 'gaia'}
}

function aki(proposalId: string, verdict: AkiDecision['verdict'], overrides: Partial<AkiDecision> = {}): AkiDecision {
  return {
    id: `aki-${proposalId}`,
    missionId: 'mission-1',
    proposalId,
    verdict,
    risk: 'read_only',
    reversibility: 'reversible',
    checks: [
      {id: 'schema', source: 'schema', status: 'pass', reasonCode: 'ACTION_SCHEMA_VALID'},
      {id: 'permission', source: 'permission', status: verdict === 'deny' ? 'fail' : 'pass', reasonCode: verdict === 'deny' ? 'PERMISSION_DENIED' : 'PERMISSION_GRANTED'},
    ],
    evidence: [],
    evidenceState: 'EVIDENCE_PRESENT',
    conflicts: [],
    conditions: [],
    createdAt: NOW,
    ...overrides,
  }
}

function governor(proposalId: string, authorization: GovernorDecision['authorization']): GovernorDecision {
  return {id: `gov-${proposalId}`, missionId: 'mission-1', proposalId, authorization, allowedCapabilities: [], constraints: [], akiDecisionId: `aki-${proposalId}`, createdAt: NOW}
}

function step(state: GaiaPlanStep['state'], description: string, proposalId: string): GaiaPlanStep {
  return {id: `step-${proposalId}`, order: 1, description, capability: 'records:module:notes.note:read', actionProposal: proposal(proposalId), dependencies: [], state}
}

function detail(overrides: Partial<GaiaMissionDetail>): GaiaMissionDetail {
  return {mission: mission('completed'), steps: [], proposals: [], akiDecisions: [], governorDecisions: [], approvals: [], executions: [], ...overrides}
}

describe('projectGaiaQueryOutput', () => {
  it('projects an autonomously completed read: confidence 1, facts from passed checks, nothing proposed', () => {
    const output = projectGaiaQueryOutput({
      message: 'Find my items.',
      context,
      detail: detail({
        proposals: [proposal('p1')],
        akiDecisions: [aki('p1', 'allow')],
        governorDecisions: [governor('p1', 'autonomous')],
        executions: [{id: 'exec-1', missionId: 'mission-1', proposalId: 'p1', authorizationId: 'gov-p1', status: 'completed', createdAt: NOW} as IntelligenceExecution],
      }),
    })
    expect(output.confidence).toBe(1)
    expect(output.validatedFacts).toContain('check:schema:ACTION_SCHEMA_VALID')
    expect(output.validatedFacts).toContain('evidence:present:p1')
    expect(output.proposedActions).toEqual([])
    expect(output.requiresConfirmation).toBe(false)
    expect(output.status).toBe('completed')
    expect(output.assumptions).toEqual([])
  })

  it('projects a parked write: half confidence, confirmation required, proposal carries its approval', () => {
    const approval: IntelligenceApproval = {id: 'approval-1', missionId: 'mission-1', proposalId: 'p1', requestedUserId: 'account-1', reason: 'approval required', status: 'pending', requestedAt: NOW}
    const output = projectGaiaQueryOutput({
      message: 'Create an item.',
      context,
      detail: detail({
        mission: mission('awaiting_approval'),
        proposals: [proposal('p1', 'record.create')],
        akiDecisions: [aki('p1', 'require_approval')],
        governorDecisions: [governor('p1', 'human_required')],
        approvals: [approval],
      }),
    })
    expect(output.confidence).toBe(0.5)
    expect(output.requiresConfirmation).toBe(true)
    expect(output.proposedActions).toHaveLength(1)
    expect(output.proposedActions[0]?.preview.approvalId).toBe('approval-1')
    expect(output.proposedActions[0]?.preview.authorization).toBe('human_required')
  })

  it('projects a blocked plan: zero confidence, blocked step text and governor block are the rejected options', () => {
    const output = projectGaiaQueryOutput({
      message: 'Pay the invoice.',
      context,
      detail: detail({
        mission: mission('blocked'),
        steps: [step('blocked', 'Declined [FINANCIAL_EXECUTION_DENIED]: financial execution is never authorized.', 'p1')],
        proposals: [proposal('p1', 'financial.fixture')],
        governorDecisions: [governor('p1', 'blocked')],
      }),
    })
    expect(output.confidence).toBe(0)
    expect(output.rejectedOptions).toContain('Declined [FINANCIAL_EXECUTION_DENIED]: financial execution is never authorized.')
    expect(output.rejectedOptions).toContain('governor:blocked:p1')
    expect(output.proposedActions).toEqual([])
  })

  it('surfaces an AKI deny with its failed check codes and scores it zero', () => {
    const output = projectGaiaQueryOutput({
      message: 'Do the thing.',
      context,
      detail: detail({
        mission: mission('blocked'),
        proposals: [proposal('p1')],
        akiDecisions: [aki('p1', 'deny')],
        governorDecisions: [governor('p1', 'blocked')],
      }),
    })
    expect(output.confidence).toBe(0)
    expect(output.rejectedOptions).toContain('aki:deny:p1:PERMISSION_DENIED')
  })

  it('prefers a stored AKI confidence over the verdict weight', () => {
    const output = projectGaiaQueryOutput({
      message: 'Find my items.',
      context,
      detail: detail({
        proposals: [proposal('p1'), proposal('p2')],
        akiDecisions: [aki('p1', 'allow', {confidence: 0.4}), aki('p2', 'allow')],
      }),
    })
    expect(output.confidence).toBe(0.7)
  })
})
