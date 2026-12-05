import {describe, expect, it} from 'vitest'
import {validateEffectSpec} from '../src/effects.js'

// P9 Stage 1: the effect spec validator is the closed-set gate — the op
// set is closed and fails closed, which is what justifies Stage 1 needing
// no signing ceremony. Prototype-chain member names must not pass as ops.
describe('validateEffectSpec', () => {
  it('accepts a real adjustment op', () => {
    expect(validateEffectSpec({version: 1, steps: [{op: 'brightness', value: 0.5}]})).toEqual([])
  })

  it('rejects Object.prototype member names as adjustment ops', () => {
    for (const op of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__']) {
      const issues = validateEffectSpec({version: 1, steps: [{op, value: 0.5}]})
      expect(issues).toContain(`$.spec.steps[0].op: unknown effect op ${op}`)
    }
  })

  it('rejects an unknown op', () => {
    const issues = validateEffectSpec({version: 1, steps: [{op: 'explode', value: 1}]})
    expect(issues).toContain('$.spec.steps[0].op: unknown effect op explode')
  })
})
