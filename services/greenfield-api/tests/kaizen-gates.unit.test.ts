import {describe, expect, it} from 'vitest'
import {
  EVOLUTION_EVIDENCE_THRESHOLDS,
  EVOLUTION_RISK_LIMITS,
  evaluateEvolutionGate,
  parseEvolutionGateInput,
} from '../src/intelligence/kaizen/gates.js'
import {KaizenError} from '../src/intelligence/kaizen/service.js'

describe('evolution gate thresholds (ported from the Python governor)', () => {
  it('carries the exact Python threshold table', () => {
    expect(EVOLUTION_EVIDENCE_THRESHOLDS).toEqual({ui: 0.3, logic: 0.7, agi: 0.85})
    expect(EVOLUTION_RISK_LIMITS).toEqual({ui: 0.8, logic: 0.5, agi: 0.3})
  })

  it('promotes a ui candidate at its low bar with the automatic posture', () => {
    const verdict = evaluateEvolutionGate({domain: 'ui', evidenceScore: 0.3, riskScore: 0.8})
    expect(verdict.outcome).toBe('promote_eligible')
    expect(verdict.approval).toBe('automatic')
    expect(verdict.reasonCodes).toEqual(['GATE_PASSED'])
  })

  it('keeps a logic candidate testing when evidence is short, with admin posture withheld', () => {
    const verdict = evaluateEvolutionGate({domain: 'logic', evidenceScore: 0.69, riskScore: 0.5})
    expect(verdict.outcome).toBe('keep_testing')
    expect(verdict.approval).toBeNull()
    expect(verdict.reasonCodes).toEqual(['EVIDENCE_BELOW_THRESHOLD'])
    expect(verdict.checks.find(check => check.id === 'evidence_threshold')?.status).toBe('fail')
  })

  it('recommends rollback when risk exceeds the limit, whatever the evidence', () => {
    const verdict = evaluateEvolutionGate({domain: 'agi', evidenceScore: 0.99, riskScore: 0.31})
    expect(verdict.outcome).toBe('rollback_recommended')
    expect(verdict.reasonCodes).toEqual(['RISK_LIMIT_EXCEEDED'])
    expect(verdict.checks.find(check => check.id === 'risk_limit')?.status).toBe('fail')
  })

  it('requires manual approval posture for an eligible agi candidate', () => {
    const verdict = evaluateEvolutionGate({domain: 'agi', evidenceScore: 0.85, riskScore: 0.3})
    expect(verdict.outcome).toBe('promote_eligible')
    expect(verdict.approval).toBe('manual')
  })

  it('always reports the two unevaluated Python checks', () => {
    for (const domain of ['ui', 'logic', 'agi'] as const) {
      const verdict = evaluateEvolutionGate({domain, evidenceScore: 1, riskScore: 0})
      expect(verdict.notEvaluated).toEqual(['key_registration', 'value_bounds'])
    }
  })
})

describe('parseEvolutionGateInput', () => {
  it('accepts a well-formed candidate', () => {
    expect(parseEvolutionGateInput({domain: 'logic', evidenceScore: 0.7, riskScore: 0.2})).toEqual({
      domain: 'logic', evidenceScore: 0.7, riskScore: 0.2,
    })
  })

  it('rejects unknown domains, out-of-range scores, and extra fields', () => {
    expect(() => parseEvolutionGateInput({domain: 'web', evidenceScore: 0.5, riskScore: 0.5})).toThrow(KaizenError)
    expect(() => parseEvolutionGateInput({domain: 'ui', evidenceScore: 1.2, riskScore: 0.5})).toThrow(KaizenError)
    expect(() => parseEvolutionGateInput({domain: 'ui', evidenceScore: 0.5, riskScore: -0.1})).toThrow(KaizenError)
    expect(() => parseEvolutionGateInput({domain: 'ui', evidenceScore: 0.5, riskScore: 0.5, autoApply: true})).toThrow(KaizenError)
    expect(() => parseEvolutionGateInput({evidenceScore: 0.5, riskScore: 0.5})).toThrow(KaizenError)
  })
})
