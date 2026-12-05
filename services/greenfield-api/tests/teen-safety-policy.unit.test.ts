import {describe, expect, it} from 'vitest'
import {
  ageGroupForDateOfBirth,
  ageOn,
  defaultTeenSettingsValues,
  heartbeatCreditMinutes,
  isMessagingModeAtLeastAsStrict,
  isQuietHours,
  isUsableDateOfBirth,
  isValidTimeZone,
  parseDateOfBirth,
  quietWindowCovers,
  utcDayString,
} from '../src/domains/teen-safety/policy.js'

const config = {teenAge: 18, youngTeenAge: 16}
const noon = (iso: string) => new Date(iso)

// P17 policy helpers: pure functions, no database.
describe('P17 teen-safety policy', () => {
  it('parses strict YYYY-MM-DD dates and rejects impossible ones', () => {
    expect(parseDateOfBirth('2013-06-15')?.toISOString()).toBe('2013-06-15T00:00:00.000Z')
    expect(parseDateOfBirth('2020-02-29')?.toISOString()).toBe('2020-02-29T00:00:00.000Z')
    expect(parseDateOfBirth('2021-02-29')).toBeNull()
    expect(parseDateOfBirth('2020-13-01')).toBeNull()
    expect(parseDateOfBirth('15/06/2013')).toBeNull()
    expect(parseDateOfBirth('2013-6-5')).toBeNull()
    expect(parseDateOfBirth(123)).toBeNull()
    expect(parseDateOfBirth(null)).toBeNull()
  })

  it('computes whole years, with a birthday today counting', () => {
    expect(ageOn(new Date('2008-12-04T00:00:00.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(18)
    expect(ageOn(new Date('2008-12-05T00:00:00.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(17)
    expect(ageOn(new Date('2010-06-15T00:00:00.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(16)
  })

  it('derives the age group from the config thresholds', () => {
    const now = noon('2026-12-04T12:00:00.000Z')
    expect(ageGroupForDateOfBirth(null, now, config)).toBe('unknown')
    expect(ageGroupForDateOfBirth(new Date('2013-01-01T00:00:00.000Z'), now, config)).toBe('young-teen')
    expect(ageGroupForDateOfBirth(new Date('2010-12-04T00:00:00.000Z'), now, config)).toBe('teen')
    expect(ageGroupForDateOfBirth(new Date('2008-12-04T00:00:00.000Z'), now, config)).toBe('adult')
  })

  it('rejects future dates and ages over 120', () => {
    const now = noon('2026-12-04T12:00:00.000Z')
    expect(isUsableDateOfBirth(new Date('2027-01-01T00:00:00.000Z'), now)).toBe(false)
    expect(isUsableDateOfBirth(new Date('1905-12-04T00:00:00.000Z'), now)).toBe(false)
    expect(isUsableDateOfBirth(new Date('1906-12-04T00:00:00.000Z'), now)).toBe(true)
  })

  it('evaluates quiet hours across midnight, in UTC and in a named zone', () => {
    // 22:00-07:00 UTC: 23:00 is quiet, 12:00 is not, 07:00 is not (end is exclusive).
    expect(isQuietHours(noon('2026-12-04T23:00:00.000Z'), {enabled: true, start: 22, end: 7, timeZone: null})).toBe(true)
    expect(isQuietHours(noon('2026-12-04T12:00:00.000Z'), {enabled: true, start: 22, end: 7, timeZone: null})).toBe(false)
    expect(isQuietHours(noon('2026-12-04T07:00:00.000Z'), {enabled: true, start: 22, end: 7, timeZone: null})).toBe(false)
    expect(isQuietHours(noon('2026-12-04T22:00:00.000Z'), {enabled: true, start: 22, end: 7, timeZone: null})).toBe(true)
    // Disabled quiet hours never suppress.
    expect(isQuietHours(noon('2026-12-04T23:00:00.000Z'), {enabled: false, start: 22, end: 7, timeZone: null})).toBe(false)
    // Daytime window: 09:00-17:00.
    expect(isQuietHours(noon('2026-12-04T10:00:00.000Z'), {enabled: true, start: 9, end: 17, timeZone: null})).toBe(true)
    expect(isQuietHours(noon('2026-12-04T18:00:00.000Z'), {enabled: true, start: 9, end: 17, timeZone: null})).toBe(false)
    // start === end covers the whole day.
    expect(isQuietHours(noon('2026-12-04T12:00:00.000Z'), {enabled: true, start: 8, end: 8, timeZone: null})).toBe(true)
    // 23:00 UTC is 01:00 in Europe/Bucharest (UTC+2 in December): inside a 01:00-02:00 window there, outside it in UTC.
    expect(isQuietHours(noon('2026-12-04T23:00:00.000Z'), {enabled: true, start: 1, end: 2, timeZone: 'Europe/Bucharest'})).toBe(true)
    expect(isQuietHours(noon('2026-12-04T23:00:00.000Z'), {enabled: true, start: 1, end: 2, timeZone: null})).toBe(false)
  })

  it('validates IANA time zones', () => {
    expect(isValidTimeZone('Europe/Bucharest')).toBe(true)
    expect(isValidTimeZone('America/New_York')).toBe(true)
    expect(isValidTimeZone('Not/AZone')).toBe(false)
    expect(isValidTimeZone(null)).toBe(false)
    expect(isValidTimeZone('')).toBe(false)
  })

  it('orders messaging modes by strictness', () => {
    expect(isMessagingModeAtLeastAsStrict('off', 'followed-only')).toBe(true)
    expect(isMessagingModeAtLeastAsStrict('parents-only', 'followed-only')).toBe(true)
    expect(isMessagingModeAtLeastAsStrict('followed-only', 'parents-only')).toBe(false)
    expect(isMessagingModeAtLeastAsStrict('parents-only', 'parents-only')).toBe(true)
  })

  it('only lets a teen widen quiet hours', () => {
    expect(quietWindowCovers({start: 21, end: 7}, {start: 22, end: 7})).toBe(true)
    expect(quietWindowCovers({start: 23, end: 7}, {start: 22, end: 7})).toBe(false)
    expect(quietWindowCovers({start: 22, end: 8}, {start: 22, end: 7})).toBe(true)
    expect(quietWindowCovers({start: 22, end: 6}, {start: 22, end: 7})).toBe(false)
    expect(quietWindowCovers({start: 20, end: 9}, {start: 22, end: 7})).toBe(true)
  })

  it('credits heartbeat minutes with the 5-minute quantum', () => {
    expect(heartbeatCreditMinutes(null, noon('2026-12-04T12:00:00.000Z'))).toBe(1)
    expect(heartbeatCreditMinutes(noon('2026-12-04T11:59:00.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(1)
    expect(heartbeatCreditMinutes(noon('2026-12-04T11:56:00.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(4)
    expect(heartbeatCreditMinutes(noon('2026-12-04T11:00:00.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(5)
    expect(heartbeatCreditMinutes(noon('2026-12-04T12:00:30.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(0)
    expect(heartbeatCreditMinutes(noon('2026-12-04T12:00:00.000Z'), noon('2026-12-04T12:00:00.000Z'))).toBe(0)
  })

  it('buckets activity by UTC day', () => {
    expect(utcDayString(noon('2026-12-04T23:59:59.000Z'))).toBe('2026-12-04')
    expect(utcDayString(noon('2026-12-05T00:00:01.000Z'))).toBe('2026-12-05')
  })

  it('gives young teens parents-only messaging and teens followed-only by default', () => {
    expect(defaultTeenSettingsValues({quietHoursStart: 22, quietHoursEnd: 7}, 'young-teen').messaging_mode).toBe('parents-only')
    expect(defaultTeenSettingsValues({quietHoursStart: 22, quietHoursEnd: 7}, 'teen').messaging_mode).toBe('followed-only')
    expect(defaultTeenSettingsValues({quietHoursStart: 22, quietHoursEnd: 7}, 'young-teen').sensitive_content_limited).toBe(true)
    expect(defaultTeenSettingsValues({quietHoursStart: 22, quietHoursEnd: 7}, 'young-teen').downloads_enabled).toBe(false)
  })
})
