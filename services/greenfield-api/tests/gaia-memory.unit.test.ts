import {describe, expect, it} from 'vitest'
import {IntelligenceError} from '@modula/intelligence-contracts'
import {isGaiaMemoryKind, validateGaiaMemoryKey, validateGaiaMemoryValue} from '../src/intelligence/gaia-memory.js'

describe('GAIA memory validation', () => {
  it('accepts the two kinds and rejects everything else', () => {
    expect(isGaiaMemoryKind('short_term')).toBe(true)
    expect(isGaiaMemoryKind('long_term')).toBe(true)
    expect(isGaiaMemoryKind('medium_term')).toBe(false)
    expect(isGaiaMemoryKind('')).toBe(false)
    expect(isGaiaMemoryKind(undefined)).toBe(false)
  })

  it('trims and bounds keys', () => {
    expect(validateGaiaMemoryKey('  favourite-colour  ')).toBe('favourite-colour')
    expect(() => validateGaiaMemoryKey('')).toThrow(IntelligenceError)
    expect(() => validateGaiaMemoryKey('   ')).toThrow(IntelligenceError)
    expect(() => validateGaiaMemoryKey('x'.repeat(201))).toThrow(IntelligenceError)
    expect(() => validateGaiaMemoryKey(42)).toThrow(IntelligenceError)
  })

  it('requires JSON-serialisable, bounded values', () => {
    expect(validateGaiaMemoryValue({colour: 'teal'})).toEqual({colour: 'teal'})
    expect(validateGaiaMemoryValue('plain string')).toBe('plain string')
    expect(validateGaiaMemoryValue(null)).toBeNull()
    expect(() => validateGaiaMemoryValue(undefined)).toThrow(IntelligenceError)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => validateGaiaMemoryValue(circular)).toThrow(IntelligenceError)
    expect(() => validateGaiaMemoryValue('x'.repeat(20_000))).toThrow(IntelligenceError)
  })
})
