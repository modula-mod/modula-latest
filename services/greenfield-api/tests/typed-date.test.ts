import {describe, expect, it} from 'vitest'
import {isCanonicalDate, isCanonicalDateTime} from '../src/modules/typed-date.js'

describe('canonical typed dates', () => {
  it('accepts real calendar dates, leap rule included', () => {
    for (const value of ['2026-12-13', '2024-02-29', '2000-02-29', '2026-01-31', '2026-04-30', '0001-01-01', '9999-12-31']) {
      expect(isCanonicalDate(value), value).toBe(true)
    }
  })

  it('rejects impossible, unpadded, suffixed, and non-string dates', () => {
    for (const value of [
      '2026-02-29', '1900-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-01-00',
      '2026-04-31', '2026-2-3', '2026-12-13T00:00:00.000Z', '2026-12-13Z', '2026-12-13+01:00',
      ' 2026-12-13', '2026-12-13 ', '', '13-12-2026', '20261213',
    ]) {
      expect(isCanonicalDate(value), value).toBe(false)
    }
    for (const value of [undefined, null, 20261213, true, {}, ['2026-12-13']]) {
      expect(isCanonicalDate(value)).toBe(false)
    }
  })

  it('accepts only fixed-width UTC dateTimes with milliseconds', () => {
    for (const value of ['2030-01-01T12:00:00.000Z', '2024-02-29T23:59:59.999Z', '2026-12-13T00:00:00.500Z']) {
      expect(isCanonicalDateTime(value), value).toBe(true)
    }
  })

  it('rejects offsets, naive local, missing millis, 24:00, leap seconds, and lowercase', () => {
    for (const value of [
      '2030-01-01T12:00:00.000+01:00', '2030-01-01T12:00:00.000', '2030-01-01T12:00:00Z',
      '2030-01-01T12:00:00.00Z', '2030-01-01T12:00:00.0000Z', '2030-01-01T24:00:00.000Z',
      '2030-01-01T23:59:60.000Z', '2030-01-01T12:60:00.000Z', '2030-01-01t12:00:00.000z',
      '2030-01-01 12:00:00.000Z', '2026-02-29T12:00:00.000Z', '2030-01-01', '',
    ]) {
      expect(isCanonicalDateTime(value), value).toBe(false)
    }
    for (const value of [undefined, null, 0, true, {}]) {
      expect(isCanonicalDateTime(value)).toBe(false)
    }
  })

  it('fixed width means text order is chronological order', () => {
    const instants = ['2030-01-01T12:00:00.500Z', '2030-01-01T12:00:00.000Z', '2030-01-01T12:00:01.000Z', '2029-12-31T23:59:59.999Z']
    expect([...instants].sort()).toEqual([
      '2029-12-31T23:59:59.999Z', '2030-01-01T12:00:00.000Z', '2030-01-01T12:00:00.500Z', '2030-01-01T12:00:01.000Z',
    ])
  })
})
