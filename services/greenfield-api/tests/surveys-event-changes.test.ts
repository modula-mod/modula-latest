import {describe, expect, it} from 'vitest'
import {changeWindowOpen, validateChangePolicy} from '../src/domains/communities/event-changes.js'
import {aggregateSurveys, surveyEligible, validateSurvey, type SurveyRow} from '../src/domains/monetisation/surveys.js'

const now = new Date('2026-12-15T12:00:00Z')
const rows = (kind: 'join' | 'leave', count: number, daysAgo: number, reason = 'content'): SurveyRow[] =>
  Array.from({length: count}, () => ({
    kind, tier_id: 'fan', reason_code: reason,
    created_at: new Date(now.getTime() - daysAgo * 24 * 60 * 60 * 1000),
  }))

describe('find 602 creator surveys', () => {
  it('only accepts listed reason codes per kind', () => {
    expect(validateSurvey('join', 'content')).toEqual({kind: 'join', reasonCode: 'content'})
    expect(() => validateSurvey('join', 'price')).toThrow()
    expect(() => validateSurvey('leave', 'free text')).toThrow()
    expect(() => validateSurvey('upgrade', 'content')).toThrow()
  })

  it('needs a real active subscription, and cancellation completes first', () => {
    expect(surveyEligible('join', 'pending_payment')).toBe(false)
    expect(surveyEligible('join', 'active')).toBe(true)
    expect(surveyEligible('leave', 'active')).toBe(false)
    expect(surveyEligible('leave', 'cancelling')).toBe(true)
    expect(surveyEligible('leave', 'cancelled')).toBe(true)
  })

  it('suppresses groups under five and delays leaving reasons seven days', () => {
    const summary = aggregateSurveys([
      ...rows('join', 6, 0), ...rows('join', 4, 0, 'community'),
      ...rows('leave', 9, 2, 'price'), ...rows('leave', 5, 8, 'not_using'),
    ], now)
    expect(summary.groups).toEqual([
      {kind: 'join', tierId: 'fan', reasonCode: 'content', count: 6},
      {kind: 'leave', tierId: 'fan', reasonCode: 'not_using', count: 5},
    ])
    expect(summary.suppressedGroups).toBe(1)
  })
})

describe('find 603 event changes', () => {
  it('validates the organiser policy', () => {
    expect(validateChangePolicy({selfServiceEnabled: true})).toEqual({selfServiceEnabled: true, closesHoursBefore: 0})
    expect(() => validateChangePolicy({selfServiceEnabled: 'yes'})).toThrow()
    expect(() => validateChangePolicy({selfServiceEnabled: true, closesHoursBefore: 721})).toThrow()
    expect(() => validateChangePolicy({selfServiceEnabled: true, closesHoursBefore: 1.5})).toThrow()
  })

  it('is off by default and honours the closing window', () => {
    const starts = new Date(now.getTime() + 48 * 60 * 60 * 1000)
    expect(changeWindowOpen(null, starts, now)).toBe(false)
    expect(changeWindowOpen({self_service_enabled: false, closes_hours_before: 0}, starts, now)).toBe(false)
    expect(changeWindowOpen({self_service_enabled: true, closes_hours_before: 24}, starts, now)).toBe(true)
    expect(changeWindowOpen({self_service_enabled: true, closes_hours_before: 48}, starts, now)).toBe(false)
    expect(changeWindowOpen({self_service_enabled: true, closes_hours_before: 0}, now, now)).toBe(false)
  })
})
