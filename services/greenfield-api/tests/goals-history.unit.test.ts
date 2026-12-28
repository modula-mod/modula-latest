import {describe, expect, it} from 'vitest'
import {computeGoalProgressHistory, computeGoalStreak} from '../src/domains/goals/service.js'

/**
 * Find 58 (habits forgiveness), goals slice: there is no habit entity
 * or declared cadence in Modula, so no grace/freeze day is invented.
 * What is real is that a missed day must not erase recorded history.
 */
describe('computeGoalProgressHistory', () => {
  it('no progress is honestly zero', () => {
    expect(computeGoalProgressHistory([])).toEqual({progressDays: 0, streakLongestDays: 0})
  })
  it('duplicate entries on one local day count once', () => {
    expect(computeGoalProgressHistory(['2026-12-01', '2026-12-01', '2026-12-01']))
      .toEqual({progressDays: 1, streakLongestDays: 1})
  })
  it('a miss ends the current streak but history survives it', () => {
    const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-05']
    expect(computeGoalStreak(days, '2026-12-09')).toBe(0)
    expect(computeGoalProgressHistory(days)).toEqual({progressDays: 4, streakLongestDays: 3})
  })
  it('runs cross month, year and leap boundaries, in any input order', () => {
    expect(computeGoalProgressHistory(['2027-01-01', '2026-12-30', '2026-12-31']))
      .toEqual({progressDays: 3, streakLongestDays: 3})
    expect(computeGoalProgressHistory(['2028-02-28', '2028-02-29', '2028-03-01', '2028-03-03']))
      .toEqual({progressDays: 4, streakLongestDays: 3})
  })
  it('longest is the best run, not the latest', () => {
    const days = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-12-10', '2026-12-11']
    expect(computeGoalProgressHistory(days)).toEqual({progressDays: 6, streakLongestDays: 4})
    expect(computeGoalStreak(days, '2026-12-11')).toBe(2)
  })
})
