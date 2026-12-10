import {describe, expect, it} from 'vitest'
import {
  canTransitionCircuit,
  parseCircuitDefinition,
  validateCircuitDefinition,
} from '../src/circuits.js'

const good = {
  version: 1,
  objective: 'Query the notes collection for recently updated records.',
  description: 'Weekly review',
  expectedFamilies: ['record.query'],
  claimIds: ['claim-1'],
}

describe('Circuit definition shape', () => {
  it('accepts a retained objective template and trims the objective', () => {
    const parsed = parseCircuitDefinition({...good, objective: `  ${good.objective}  `})
    expect(parsed.reasonCodes).toEqual([])
    expect(parsed.definition).toEqual(good)
    expect(validateCircuitDefinition(good)).toEqual({eligible: true, reasonCodes: []})
    expect(validateCircuitDefinition({version: 1, objective: good.objective}).eligible).toBe(true)
  })

  it('refuses anything that would retain code, inputs, grants or credentials', () => {
    for (const patch of [
      {input: {title: 'x'}}, {capability: 'notes.read'}, {permissions: ['notes.read']},
      {credential: 'x'}, {grantId: 'x'}, {code: 'run()'}, {state: 'active'},
      {activeRevisionId: 'x'}, {approval: true},
    ]) {
      const outcome = validateCircuitDefinition({...good, ...patch})
      expect(outcome.eligible).toBe(false)
      expect(outcome.reasonCodes).toContain('DEFINITION_UNKNOWN_FIELD')
    }
  })

  it('bounds every field and refuses duplicates', () => {
    const cases: [unknown, string][] = [
      [null, 'DEFINITION_NOT_OBJECT'],
      [[], 'DEFINITION_NOT_OBJECT'],
      [{...good, version: 2}, 'DEFINITION_VERSION_UNSUPPORTED'],
      [{...good, version: '1'}, 'DEFINITION_VERSION_UNSUPPORTED'],
      [{...good, objective: '   '}, 'OBJECTIVE_INVALID'],
      [{...good, objective: 'x'.repeat(8001)}, 'OBJECTIVE_INVALID'],
      [{...good, objective: 7}, 'OBJECTIVE_INVALID'],
      [{...good, description: 'x'.repeat(2001)}, 'DESCRIPTION_INVALID'],
      [{...good, expectedFamilies: Array(9).fill('record.query')}, 'EXPECTED_FAMILIES_INVALID'],
      [{...good, expectedFamilies: ['record.query', 'record.query']}, 'EXPECTED_FAMILIES_INVALID'],
      [{...good, claimIds: Array.from({length: 21}, (_, i) => `c${i}`)}, 'CLAIM_IDS_INVALID'],
      [{...good, claimIds: ['c', 'c']}, 'CLAIM_IDS_INVALID'],
      [{...good, claimIds: [7]}, 'CLAIM_IDS_INVALID'],
    ]
    for (const [value, code] of cases) {
      const outcome = validateCircuitDefinition(value)
      expect(outcome.eligible).toBe(false)
      expect(outcome.reasonCodes).toContain(code)
    }
  })
})

describe('Circuit definition validation', () => {
  it('runs the planner denied-intent scan over the objective', () => {
    for (const [objective, code] of [
      ['Pay the invoice for the notes module.', 'FINANCIAL_EXECUTION_DENIED'],
      ['Transfer money to the workspace.', 'FINANCIAL_EXECUTION_DENIED'],
      ['Run a shell command to list notes.', 'HOST_EXECUTION_DENIED'],
      ['Use SQL to read the notes table.', 'HOST_EXECUTION_DENIED'],
      ['Delete all notes records.', 'DESTRUCTIVE_ACTION_DENIED'],
    ] as const) {
      const outcome = validateCircuitDefinition({version: 1, objective})
      expect(outcome.eligible).toBe(false)
      expect(outcome.reasonCodes).toContain(code)
    }
  })

  it('keeps expected families known, never financial, never destructive', () => {
    for (const [family, code] of [
      ['financial.fixture', 'FINANCIAL_FAMILY_DENIED'],
      ['financial.transfer', 'FINANCIAL_FAMILY_DENIED'],
      ['dimon.pay', 'FINANCIAL_FAMILY_DENIED'],
      ['record.delete', 'DESTRUCTIVE_FAMILY_DENIED'],
      ['record.purge', 'DESTRUCTIVE_FAMILY_DENIED'],
      ['shell.command', 'FAMILY_UNKNOWN'],
      ['module.absent', 'FAMILY_UNKNOWN'],
      ['invented.family', 'FAMILY_UNKNOWN'],
    ] as const) {
      const outcome = validateCircuitDefinition({...good, expectedFamilies: [family]})
      expect(outcome.eligible).toBe(false)
      expect(outcome.reasonCodes).toEqual([code])
    }
    // Informational only: known non-financial families retain no authority.
    expect(validateCircuitDefinition({...good, expectedFamilies: ['record.query', 'record.create', 'module.install']}).eligible).toBe(true)
  })

  it('collects distinct reason codes instead of stopping at the first', () => {
    const outcome = validateCircuitDefinition({
      version: 1, objective: 'Pay the invoice.', expectedFamilies: ['financial.fixture', 'invented.family'],
    })
    expect(outcome.reasonCodes).toEqual(['FINANCIAL_EXECUTION_DENIED', 'FINANCIAL_FAMILY_DENIED', 'FAMILY_UNKNOWN'])
  })
})

describe('Circuit state machine', () => {
  it('matches the migration 177 guard, with deprecated terminal', () => {
    expect(canTransitionCircuit('draft', 'validating')).toBe(true)
    expect(canTransitionCircuit('draft', 'active')).toBe(false)
    expect(canTransitionCircuit('validating', 'active')).toBe(true)
    expect(canTransitionCircuit('validating', 'draft')).toBe(true)
    expect(canTransitionCircuit('active', 'quarantined')).toBe(true)
    expect(canTransitionCircuit('active', 'draft')).toBe(false)
    expect(canTransitionCircuit('active', 'validating')).toBe(false)
    expect(canTransitionCircuit('quarantined', 'draft')).toBe(true)
    expect(canTransitionCircuit('quarantined', 'active')).toBe(false)
    for (const next of ['draft', 'validating', 'active', 'quarantined'] as const) {
      expect(canTransitionCircuit('deprecated', next)).toBe(false)
    }
    expect(canTransitionCircuit('active', 'active')).toBe(true)
  })
})
