import {describe, expect, it} from 'vitest'
import type {KnowledgeEvidence} from '@modula/intelligence-contracts'
import {
  assessKnowledgeClaim,
  canTransitionKnowledge,
  findClaimContradictions,
  isTerminalKnowledgeState,
  normalizeClaimKey,
  type KnowledgeAssessmentInput,
} from '../src/knowledge.js'

const owner = 'account-owner'
let sequence = 0

function evidence(patch: Partial<KnowledgeEvidence> = {}): KnowledgeEvidence {
  sequence += 1
  return {
    id: `evidence-${sequence}`,
    claimId: 'claim-1',
    relation: 'supports',
    sourceKind: 'document',
    sourceId: `source-${sequence}`,
    uri: null,
    contentHash: null,
    capturedAt: '2026-12-10T00:00:00.000Z',
    capturedByAccountId: owner,
    captureAuthority: 'owner',
    provenance: false,
    note: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    ...patch,
  }
}

const intake = () => evidence({sourceKind: 'user_input', sourceId: null, contentHash: 'a'.repeat(64), provenance: true})
/** Provenance that is not the owner stating the claim. */
const systemIntake = () => evidence({sourceKind: 'system', sourceId: null, contentHash: 'a'.repeat(64), provenance: true, captureAuthority: 'system'})

function assess(patch: Partial<KnowledgeAssessmentInput['claim']> = {}, rows: KnowledgeEvidence[] = [intake()], candidates: KnowledgeAssessmentInput['candidates'] = []) {
  return assessKnowledgeClaim({
    claim: {
      id: 'claim-1', state: 'incubating', subject: 'Tea', predicate: 'preferred',
      value: 'green', polarity: 'affirm', ownerAccountId: owner,
      scope: 'personal', kind: 'user_preference', expiresAt: null, ...patch,
    },
    evidence: rows,
    candidates,
    now: new Date('2026-12-10T12:00:00.000Z'),
  })
}

describe('knowledge normalisation and lifecycle', () => {
  it('trims, collapses whitespace and lower-cases only', () => {
    expect(normalizeClaimKey('  Green   TEA\n ')).toBe('green tea')
    expect(normalizeClaimKey('café')).toBe('café')
  })

  it('mirrors the migration transition guard', () => {
    expect(canTransitionKnowledge('observed', 'incubating')).toBe(true)
    expect(canTransitionKnowledge('observed', 'canonical')).toBe(false)
    expect(canTransitionKnowledge('hypothesised', 'validated')).toBe(false)
    expect(canTransitionKnowledge('incubating', 'validated')).toBe(true)
    expect(canTransitionKnowledge('validated', 'canonical')).toBe(true)
    expect(canTransitionKnowledge('canonical', 'incubating')).toBe(true)
    expect(canTransitionKnowledge('canonical', 'rejected')).toBe(false)
    expect(canTransitionKnowledge('quarantined', 'incubating')).toBe(true)
    expect(canTransitionKnowledge('incubating', 'incubating')).toBe(true)
    for (const terminal of ['rejected', 'superseded', 'expired'] as const) {
      expect(isTerminalKnowledgeState(terminal)).toBe(true)
      expect(canTransitionKnowledge(terminal, 'incubating')).toBe(false)
    }
  })
})

describe('deterministic contradictions', () => {
  const claim = {id: 'a', state: 'incubating' as const, subject: ' Tea ', predicate: 'Preferred', value: 'Green', polarity: 'affirm' as const}
  const candidate = (patch: object) => ({id: 'b', state: 'canonical' as const, subject: 'tea', predicate: 'preferred', value: 'green', polarity: 'affirm' as const, ...patch})

  it('finds different values and opposite polarity, not agreement', () => {
    expect(findClaimContradictions(claim, [candidate({})])).toEqual([])
    expect(findClaimContradictions(claim, [candidate({value: 'black'})])).toHaveLength(1)
    expect(findClaimContradictions(claim, [candidate({polarity: 'deny'})])).toHaveLength(1)
  })

  it('ignores other subjects, predicates, itself and non-live states', () => {
    expect(findClaimContradictions(claim, [candidate({subject: 'coffee', value: 'black'})])).toEqual([])
    expect(findClaimContradictions(claim, [candidate({predicate: 'avoided', value: 'black'})])).toEqual([])
    expect(findClaimContradictions(claim, [candidate({id: 'a', value: 'black'})])).toEqual([])
    for (const state of ['observed', 'hypothesised', 'quarantined', 'rejected', 'superseded', 'expired']) {
      expect(findClaimContradictions(claim, [candidate({state, value: 'black'})])).toEqual([])
    }
    for (const state of ['incubating', 'validated', 'canonical']) {
      expect(findClaimContradictions(claim, [candidate({state, value: 'black'})])).toHaveLength(1)
    }
  })
})

describe('AKI knowledge assessment', () => {
  it('abstains without provenance and never invents confidence', () => {
    const result = assess({}, [])
    expect(result).toMatchObject({outcome: 'insufficient', reasonCodes: ['NO_PROVENANCE'], confidence: null})
    // Corroboration alone is not provenance: two independent sources with no
    // intake row still abstain.
    expect(assess({kind: 'public_factual'}, [evidence(), evidence()]))
      .toMatchObject({outcome: 'insufficient', reasonCodes: ['NO_PROVENANCE'], independentSources: 2})
    expect(assess({}, [evidence({relation: 'contradicts'})]).reasonCodes).toEqual(['NO_PROVENANCE'])
  })

  it('owner is authoritative for a personal preference or instruction only', () => {
    expect(assess()).toMatchObject({outcome: 'eligible', reasonCodes: ['OWNER_AUTHORITATIVE_IN_PERSONAL_SCOPE']})
    expect(assess({kind: 'user_instruction'}).outcome).toBe('eligible')
    expect(assess({}, [systemIntake(), evidence()])).toMatchObject({outcome: 'insufficient', reasonCodes: ['OWNER_CONFIRMATION_REQUIRED']})
    const workspace = assess({scope: 'workspace'})
    expect(workspace).toMatchObject({outcome: 'insufficient', reasonCodes: ['WORKSPACE_CONFIRMATION_REQUIRED']})
    expect(assess({scope: 'workspace'}, [intake(), evidence({sourceKind: 'user_input', sourceId: null, capturedByAccountId: 'member', captureAuthority: 'workspace_member'})]).outcome).toBe('eligible')
    expect(assess({scope: 'workspace'}, [intake(), evidence()]).outcome).toBe('eligible')
  })

  it('personal memory needs owner confirmation', () => {
    expect(assess({kind: 'personal_memory'})).toMatchObject({outcome: 'eligible', reasonCodes: ['OWNER_CONFIRMED']})
    expect(assess({kind: 'personal_memory'}, [systemIntake(), evidence({sourceKind: 'record'})]))
      .toMatchObject({outcome: 'insufficient', reasonCodes: ['OWNER_CONFIRMATION_REQUIRED']})
  })

  it('model inference is never eligible on intake or derived evidence alone', () => {
    expect(assess({kind: 'model_inference'})).toMatchObject({outcome: 'insufficient', reasonCodes: ['MODEL_INFERENCE_NOT_AUTHORITATIVE']})
    expect(assess({kind: 'model_inference'}, [intake(), evidence({sourceKind: 'derived'})]).outcome).toBe('insufficient')
    const eligible = assess({kind: 'model_inference'}, [intake(), evidence({sourceKind: 'record'})])
    expect(eligible.outcome).toBe('eligible')
    expect(eligible.reasonCodes).toContain('HUMAN_PROMOTION_REQUIRED')
  })

  it('third-party and public claims need two independent sources; the same source twice is one', () => {
    for (const kind of ['third_party_claim', 'public_factual'] as const) {
      expect(assess({kind}, [intake(), evidence()])).toMatchObject({outcome: 'insufficient', reasonCodes: ['INSUFFICIENT_CORROBORATION'], independentSources: 1})
      expect(assess({kind}, [intake(), evidence({sourceId: 'same'}), evidence({sourceId: 'same'})]).independentSources).toBe(1)
      expect(assess({kind}, [intake(), evidence(), evidence()])).toMatchObject({outcome: 'eligible', independentSources: 2})
      // Distinct hashes count when no source id exists; intake never counts.
      expect(assess({kind}, [intake(), evidence({sourceId: null, contentHash: 'b'.repeat(64)}), evidence({sourceId: null, contentHash: 'c'.repeat(64)})]).outcome).toBe('eligible')
      expect(assess({kind}, [intake(), evidence({sourceId: null})]).independentSources).toBe(0)
    }
  })

  it('surfaces contradicting evidence and contradictory claims, never averaging them away', () => {
    expect(assess({}, [intake(), evidence({relation: 'contradicts'})]))
      .toMatchObject({outcome: 'conflicting', reasonCodes: ['CONTRADICTING_EVIDENCE'], contradicting: 1})
    const result = assess({}, [intake()], [{id: 'other', state: 'canonical', subject: 'tea', predicate: 'preferred', value: 'black', polarity: 'affirm'}])
    expect(result).toMatchObject({outcome: 'conflicting', reasonCodes: ['CONTRADICTORY_CLAIM'], conflictingClaimIds: ['other']})
  })

  it('expired claims are rejected and delegations are not knowledge', () => {
    expect(assess({expiresAt: '2026-12-10T11:59:59.000Z'})).toMatchObject({outcome: 'rejected', reasonCodes: ['CLAIM_EXPIRED']})
    expect(assess({expiresAt: '2026-12-10T12:00:01.000Z'}).outcome).toBe('eligible')
    expect(assess({kind: 'permission_delegation'})).toMatchObject({outcome: 'rejected', reasonCodes: ['AUTHORITY_RECORD_NOT_KNOWLEDGE']})
  })
})
