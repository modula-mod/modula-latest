import {describe, expect, it} from 'vitest'
import {blockedByPattern, handleInvalidReason} from '../src/accounts/handle.js'
import {handleRarity, handleRarityTier} from '../src/accounts/handle-rarity.js'

/**
 * Handles v1 design 2.4: the worked-examples table IS the golden test,
 * plus tier boundaries and the blocked-pattern near-misses (2.3).
 * Structure only — no dictionary, so `sunshine` is Common on purpose.
 */
describe('handle rarity v1 (structure only, versioned)', () => {
  const golden: Array<[string, number, string]> = [
    ['aaa', 128, 'legend'],
    ['xqz', 108, 'legend'],
    ['1234', 96, 'legend'],
    ['abcd', 102, 'legend'],
    ['a1b', 94, 'epic'],
    ['nova', 88, 'epic'],
    ['pixel', 70, 'rare'],
    ['andrei', 54, 'rare'],
    ['racecar', 52, 'rare'],
    ['kestrel', 42, 'rare'], // moliboo-shaped 7 letters: the threshold case
    ['sunshine', 32, 'common'],
    ['nova123', 22, 'common'],
    ['a.b', 101, 'legend'],
  ]
  it.each(golden)('%s scores %i (%s), factors sum to the score', (handle, score, tier) => {
    const rarity = handleRarity(handle)
    expect(rarity.score).toBe(score)
    expect(rarity.tier).toBe(tier)
    expect(rarity.rarityVersion).toBe(1)
    expect(rarity.factors.reduce((sum, factor) => sum + factor.points, 0)).toBe(score)
  })

  it('tier boundaries are exact, with reachable strings where they exist', () => {
    expect(handleRarityTier(41)).toBe('common')
    expect(handleRarityTier(42)).toBe('rare')
    expect(handleRarityTier(71)).toBe('rare')
    expect(handleRarityTier(72)).toBe('epic')
    expect(handleRarityTier(94)).toBe('epic')
    expect(handleRarityTier(95)).toBe('legend')
    expect(handleRarity('1.2345')).toMatchObject({score: 41, tier: 'common'})
    expect(handleRarity('kestrel')).toMatchObject({score: 42, tier: 'rare'})
    expect(handleRarity('abaaba')).toMatchObject({score: 72, tier: 'epic'})
    expect(handleRarity('a1b')).toMatchObject({score: 94, tier: 'epic'})
  })

  it('patterns: all-same excludes the rest, separators and pattern bonuses are capped', () => {
    expect(handleRarity('7777').factors.map(f => f.code)).toEqual(['length', 'digits_only', 'all_same'])
    expect(handleRarity('zyx').factors).toContainEqual({code: 'sequence', points: 14})
    expect(handleRarity('abab').factors).toContainEqual({code: 'repeated_unit', points: 8})
    expect(handleRarity('a.b.c.d').factors).toContainEqual({code: 'separators', points: -14})
    // No wrap: xyz is a sequence, yza is not.
    expect(handleRarity('yza').factors.map(f => f.code)).not.toContain('sequence')
  })
})

describe('handle invalid reasons + blocked patterns', () => {
  it('splits the one rule into stable codes', () => {
    expect(handleInvalidReason('ab')).toBe('too_short')
    expect(handleInvalidReason('a'.repeat(31))).toBe('too_long')
    expect(handleInvalidReason('nova!')).toBe('bad_characters')
    expect(handleInvalidReason('nova..x')).toBe('bad_separators')
    expect(handleInvalidReason('-nova')).toBe('bad_separators')
    expect(handleInvalidReason('123')).toBeNull()
    expect(handleInvalidReason('7nova')).toBeNull()
  })

  it('blocks brand-official compounds and leet variants, not fan names or the reserved word itself', () => {
    const reserved = new Set(['admin', 'support', 'modula', 'moliboo', 'no-reply'])
    expect(blockedByPattern('modula.support', reserved)).toBe(true)
    expect(blockedByPattern('m0dula0fficial', reserved)).toBe(true)
    expect(blockedByPattern('moliboo-team', reserved)).toBe(true)
    expect(blockedByPattern('m0dula', reserved)).toBe(true)
    expect(blockedByPattern('a.d.m.i.n', reserved)).toBe(true)
    expect(blockedByPattern('supp0rt', reserved)).toBe(true)
    // Legitimate near-misses stay available; the reserved word itself
    // resolves reserved, never blocked.
    expect(blockedByPattern('modulafan', reserved)).toBe(false)
    expect(blockedByPattern('moliboolover', reserved)).toBe(false)
    expect(blockedByPattern('supportive', reserved)).toBe(false)
    expect(blockedByPattern('modula', reserved)).toBe(false)
    expect(blockedByPattern('admin', reserved)).toBe(false)
  })
})
