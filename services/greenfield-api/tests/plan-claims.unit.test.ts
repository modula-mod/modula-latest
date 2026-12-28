import {describe, expect, it} from 'vitest'
import type {AkiDecision, GovernorDecision, IntelligenceMission, ModulaActionProposal} from '@modula/intelligence-contracts'
import {projectPlanClaims, type PlanClaimsDetail} from '../src/intelligence/plan-claims.js'

const NOW = '2026-01-01T00:00:00.000Z'
const mission: IntelligenceMission = {id: 'mission-1', userId: 'account-1', objective: 'Find and create.', status: 'awaiting_approval', correlationId: 'corr-1', createdAt: NOW, updatedAt: NOW}

function proposal(id: string, family = 'record.query'): ModulaActionProposal {
  return {id, missionId: 'mission-1', moduleId: 'module:notes', family, capability: 'records:module:notes.note:read', actionId: 'notes.query', input: {collection: 'note', limit: 3}, requestedBy: 'gaia'}
}

function aki(proposalId: string, verdict: AkiDecision['verdict']): AkiDecision {
  return {
    id: `aki-${proposalId}`, missionId: 'mission-1', proposalId, verdict, risk: 'read_only', reversibility: 'reversible',
    checks: [{id: 'schema', source: 'schema', status: 'pass', reasonCode: 'ACTION_SCHEMA_VALID'}],
    evidence: [], evidenceState: 'EVIDENCE_PRESENT', conflicts: [], conditions: [], createdAt: NOW,
  }
}

function governor(proposalId: string, authorization: GovernorDecision['authorization']): GovernorDecision {
  return {id: `gov-${proposalId}`, missionId: 'mission-1', proposalId, authorization, allowedCapabilities: [], constraints: [], akiDecisionId: `aki-${proposalId}`, createdAt: NOW}
}

function detail(overrides: Partial<PlanClaimsDetail>): PlanClaimsDetail {
  return {mission, steps: [], proposals: [], akiDecisions: [], governorDecisions: [], ...overrides}
}

describe('projectPlanClaims', () => {
  it('maps an AKI allow to a supported claim carrying the proposal as its value', () => {
    const p = proposal('p1')
    const claims = projectPlanClaims(detail({
      steps: [{id: 's1', order: 1, description: 'Query the note records.', state: 'completed', actionProposal: p}],
      proposals: [p],
      akiDecisions: [aki('p1', 'allow')],
      governorDecisions: [governor('p1', 'autonomous')],
    }))
    expect(claims).toHaveLength(1)
    expect(claims[0]).toMatchObject({
      stepId: 's1',
      claim: {subject: 'module:notes', predicate: 'record.query'},
      status: 'supported',
      akiDecisionId: 'aki-p1',
      governorAuthorization: 'autonomous',
    })
    expect(claims[0]?.claim.value).toContain('records:module:notes.note:read')
    expect(claims[0]?.reasonCodes).toContain('ACTION_SCHEMA_VALID')
  })

  it('maps require_approval and abstain to contested, deny and governor-block to rejected', () => {
    const p1 = proposal('p1')
    const p2 = proposal('p2')
    const p3 = proposal('p3')
    const p4 = proposal('p4')
    const claims = projectPlanClaims(detail({
      steps: [
        {id: 's1', order: 1, description: 'a', state: 'pending', actionProposal: p1},
        {id: 's2', order: 2, description: 'b', state: 'pending', actionProposal: p2},
        {id: 's3', order: 3, description: 'c', state: 'blocked', actionProposal: p3},
        {id: 's4', order: 4, description: 'd', state: 'blocked', actionProposal: p4},
      ],
      proposals: [p1, p2, p3, p4],
      akiDecisions: [aki('p1', 'require_approval'), aki('p2', 'abstain'), aki('p3', 'deny'), aki('p4', 'allow')],
      governorDecisions: [governor('p1', 'human_required'), governor('p4', 'blocked')],
    }))
    expect(claims.map(claim => claim.status)).toEqual(['contested', 'contested', 'rejected', 'rejected'])
  })

  it('projects a plan-time decline as a rejected gaia.plan claim with the decline text', () => {
    const claims = projectPlanClaims(detail({
      steps: [{id: 's1', order: 1, description: 'Declined [FINANCIAL_EXECUTION_DENIED]: financial execution is never authorized.', state: 'blocked'}],
    }))
    expect(claims[0]).toMatchObject({
      claim: {subject: 'gaia.plan', predicate: 'declined', value: 'Declined [FINANCIAL_EXECUTION_DENIED]: financial execution is never authorized.'},
      status: 'rejected',
      reasonCodes: [],
    })
    expect(claims[0]?.akiDecisionId).toBeUndefined()
  })

  it('projects a decline-family proposal as a gaia.plan claim, not a module action', () => {
    const decline = proposal('p9', 'financial.fixture')
    const claims = projectPlanClaims(detail({
      steps: [{id: 's9', order: 1, description: 'Declined [FINANCIAL_EXECUTION_DENIED]: never authorized.', state: 'blocked', actionProposal: decline}],
      proposals: [decline],
      akiDecisions: [aki('p9', 'deny')],
      governorDecisions: [governor('p9', 'blocked')],
    }))
    expect(claims[0]).toMatchObject({
      claim: {subject: 'gaia.plan', predicate: 'financial.fixture', value: 'Declined [FINANCIAL_EXECUTION_DENIED]: never authorized.'},
      status: 'rejected',
    })
  })

  it('orders claims by step order regardless of input order', () => {
    const claims = projectPlanClaims(detail({
      steps: [
        {id: 's2', order: 2, description: 'second', state: 'blocked'},
        {id: 's1', order: 1, description: 'first', state: 'blocked'},
      ],
    }))
    expect(claims.map(claim => claim.stepId)).toEqual(['s1', 's2'])
  })
})
