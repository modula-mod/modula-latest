import {describe, expect, it} from 'vitest'
import {
  applyRelevanceFeedback,
  normaliseFeedbackQuery,
  validateDeclaredLabel,
  validateRules,
} from '../src/domains/transparency/service.js'

describe('find 419 community rules', () => {
  it('accepts authored rules and trims them', () => {
    expect(validateRules([{title: ' Be kind ', body: ' No harassment. '}])).toEqual([{title: 'Be kind', body: 'No harassment.'}])
  })
  it('rejects empty, oversized and untitled rule sets', () => {
    expect(() => validateRules([])).toThrow()
    expect(() => validateRules(Array.from({length: 21}, () => ({title: 'x'})))).toThrow()
    expect(() => validateRules([{title: '  '}])).toThrow()
  })
})

describe('find 422 search relevance feedback', () => {
  const results = ['a', 'b', 'c', 'd', 'e'].map(entityId => ({entityType: 'post', entityId}))
  it('moves a relevant result up at most two places, only for the giver', () => {
    expect(applyRelevanceFeedback(results, new Map([['post:d', true]])).map(r => r.entityId)).toEqual(['a', 'd', 'b', 'c', 'e'])
  })
  it('moves a not-relevant result down at most two places', () => {
    expect(applyRelevanceFeedback(results, new Map([['post:a', false]])).map(r => r.entityId)).toEqual(['b', 'c', 'a', 'd', 'e'])
  })
  it('is a no-op without feedback and normalises queries consistently', () => {
    expect(applyRelevanceFeedback(results, new Map())).toBe(results)
    expect(normaliseFeedbackQuery('  Modula   Modules ')).toBe('modula modules')
  })
})

describe('find 423 declared labels', () => {
  it('accepts fan and parody declarations only', () => {
    expect(validateDeclaredLabel('parody', ' a football club ')).toEqual({label: 'parody', subject: 'a football club'})
    expect(validateDeclaredLabel('fan', null)).toEqual({label: 'fan', subject: null})
    expect(() => validateDeclaredLabel('verified', null)).toThrow()
    expect(() => validateDeclaredLabel('official', null)).toThrow()
  })
})
