import {describe, expect, it} from 'vitest'
import {hashReviewToken, reviewLinkExpiry, reviewLinkPermissions, validateNoteOffset} from '../src/domains/review-links/service.js'
import {listProgressTotals} from '../src/gubic/list-progress-service.js'
import {eventCsvCell, validateEventAnswers, validateEventQuestions} from '../src/domains/communities/event-questions.js'

describe('find 555 review link rules', () => {
  it('defaults download, approval and earlier versions off', () => {
    expect(reviewLinkPermissions({})).toEqual({
      canComment: true, canDownload: false, canApprove: false, canSeeEarlierVersions: false,
    })
    expect(reviewLinkPermissions({canDownload: true, canComment: 'yes'})).toMatchObject({canDownload: true, canComment: true})
  })
  it('stores only a hash and bounds expiry', () => {
    expect(hashReviewToken('token')).toMatch(/^[0-9a-f]{64}$/)
    expect(hashReviewToken('token')).not.toContain('token')
    const now = new Date('2026-12-15T00:00:00Z')
    expect(reviewLinkExpiry(undefined, now).toISOString()).toBe('2026-12-22T00:00:00.000Z')
    expect(() => reviewLinkExpiry(31, now)).toThrow()
    expect(() => reviewLinkExpiry(0, now)).toThrow()
  })
  it('keeps notes inside the real duration', () => {
    expect(validateNoteOffset(12.5, 60)).toBe(12.5)
    expect(() => validateNoteOffset(61, 60)).toThrow()
    expect(() => validateNoteOffset(-1, null)).toThrow()
  })
})

describe('find 558 list progress', () => {
  it('counts a game once, labels plainly, never invents a percent', () => {
    expect(listProgressTotals([])).toEqual({total: 0, done: 0, withdrawn: 0, percent: null, label: '0 of 0'})
    expect(listProgressTotals([
      {done: true, withdrawn: false}, {done: true, withdrawn: true},
      {done: false, withdrawn: false}, {done: false, withdrawn: false},
    ])).toEqual({total: 4, done: 2, withdrawn: 1, percent: 50, label: '2 of 4'})
  })
})

describe('find 559 versioned event questions', () => {
  it('caps questions, keeps ids unique, answers only known questions', () => {
    const questions = validateEventQuestions([{id: 'diet', label: 'Dietary needs?', required: true}, {id: 'plus', label: 'Plus one?'}])
    expect(questions).toHaveLength(2)
    expect(() => validateEventQuestions([{id: 'a', label: 'A'}, {id: 'a', label: 'B'}])).toThrow()
    expect(() => validateEventQuestions(Array.from({length: 11}, (_, i) => ({id: `q${i}`, label: 'Q'})))).toThrow()
    expect(validateEventAnswers(questions, {diet: ' none '})).toEqual({diet: 'none'})
    expect(() => validateEventAnswers(questions, {})).toThrow()
    expect(() => validateEventAnswers(questions, {diet: 'x', secret: 'y'})).toThrow()
  })
  it('neutralises spreadsheet formulas in exports', () => {
    expect(eventCsvCell('=2+2')).toBe('"\'=2+2"')
    expect(eventCsvCell('a,b')).toBe('"a,b"')
  })
})
