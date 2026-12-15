import {describe, expect, it} from 'vitest'
import {pageHoursState, pageLocalToUtc, validateAwayMessage, validatePageHours} from '../src/domains/company-pages/hours.js'
import {messagePushCopy} from '../src/domains/messaging/push-copy.js'

const shop = () => validatePageHours({
  timeZone: 'Europe/London',
  weekly: {
    mon: [{opens: '09:00', closes: '17:00'}],
    tue: [{opens: '09:00', closes: '12:30'}, {opens: '13:30', closes: '17:00'}],
    sat: [{opens: '10:00', closes: '24:00'}],
  },
  overrides: [{date: '2026-12-25', intervals: []}],
})!

describe('find 453 page hours validation', () => {
  it('keeps the page zone and fills closed days', () => {
    const hours = shop()
    expect(hours.timeZone).toBe('Europe/London')
    expect(hours.weekly.sun).toEqual([])
    expect(hours.weekly.sat).toEqual([{opens: '10:00', closes: '24:00'}])
    expect(validatePageHours(null)).toBeNull()
  })

  it('refuses a made-up zone, overlaps, wraps and unreal dates', () => {
    expect(() => validatePageHours({timeZone: 'Mars/Olympus', weekly: {}})).toThrow(/IANA/)
    expect(() => validatePageHours({timeZone: 'Europe/London', weekly: {mon: [{opens: '09:00', closes: '13:00'}, {opens: '12:00', closes: '17:00'}]}})).toThrow(/overlap/)
    expect(() => validatePageHours({timeZone: 'Europe/London', weekly: {fri: [{opens: '22:00', closes: '02:00'}]}})).toThrow(/same date/)
    expect(() => validatePageHours({timeZone: 'Europe/London', weekly: {}, overrides: [{date: '2026-02-30', intervals: []}]})).toThrow(/real/)
    expect(() => validatePageHours({timeZone: 'Europe/London', weekly: {funday: []}})).toThrow(/Unknown/)
    expect(() => validatePageHours({timeZone: 'Europe/London', weekly: {mon: [{opens: '24:00', closes: '24:00'}]}})).toThrow(/HH:MM/)
    expect(() => validateAwayMessage('x'.repeat(501))).toThrow(/500/)
    expect(validateAwayMessage('  Back at nine.  ')).toBe('Back at nine.')
    expect(validateAwayMessage('   ')).toBeNull()
  })
})

describe('find 453 open now', () => {
  it('is open inside an interval and closed in the lunch gap', () => {
    // 2026-12-14 is a Monday, 2026-12-15 a Tuesday; London is on GMT.
    expect(pageHoursState(shop(), new Date('2026-12-14T10:00:00Z')))
      .toEqual({openNow: true, closesAt: '2026-12-14T17:00:00.000Z', opensAt: null})
    expect(pageHoursState(shop(), new Date('2026-12-15T13:00:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2026-12-15T13:30:00.000Z'})
    // The closing minute itself is closed.
    expect(pageHoursState(shop(), new Date('2026-12-14T17:00:00Z')).openNow).toBe(false)
  })

  it('a holiday override closes a day the week would open', () => {
    const hours = validatePageHours({
      timeZone: 'Europe/London',
      weekly: {fri: [{opens: '09:00', closes: '17:00'}]},
      overrides: [{date: '2026-12-25', intervals: []}],
    })!
    // 2026-12-25 is a Friday.
    expect(pageHoursState(hours, new Date('2026-12-25T10:00:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2027-01-01T09:00:00.000Z'})
  })

  it('reads the page zone, not UTC, and hands back a UTC instant', () => {
    // Summer: 09:00 in London is 08:00 UTC, so 08:30 UTC is open.
    expect(pageLocalToUtc('2026-07-01', 9 * 60, 'Europe/London').toISOString()).toBe('2026-07-01T08:00:00.000Z')
    expect(pageHoursState(shop(), new Date('2026-06-29T08:30:00Z')).openNow).toBe(true)
    // The same instant for a New York page is the small hours.
    const ny = validatePageHours({timeZone: 'America/New_York', weekly: {mon: [{opens: '09:00', closes: '17:00'}]}})!
    expect(pageHoursState(ny, new Date('2026-06-29T08:30:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2026-06-29T13:00:00.000Z'})
  })

  it('a spring-forward gap never shows the page open at a time that did not happen', () => {
    // London, 2026-03-29: 01:00 GMT becomes 02:00 BST, so 01:30 never occurs.
    const instant = pageLocalToUtc('2026-03-29', 90, 'Europe/London')
    expect(instant.getTime()).toBeGreaterThanOrEqual(new Date('2026-03-29T01:00:00Z').getTime())
  })

  it('an always-closed page invents no next opening', () => {
    const hours = validatePageHours({timeZone: 'Europe/London', weekly: {}})!
    expect(pageHoursState(hours, new Date('2026-12-14T10:00:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: null})
  })
})

describe('find 455 generic message push', () => {
  const base = {
    preference: 'full' as const, isMention: false, isGroup: false, pending: false,
    groupTitle: 'Family', senderName: 'Ada Lovelace', text: 'the door code is 4412',
  }

  it('names nobody and quotes nothing, mention or not, group or not', () => {
    for (const extra of [{}, {isMention: true}, {isGroup: true}, {isGroup: true, isMention: true}, {pending: true}]) {
      const copy = messagePushCopy({...base, ...extra, level: 'generic'})
      expect(copy).toEqual({title: 'Modula', body: 'New message', preview: 'none'})
      expect(`${copy.title} ${copy.body}`).not.toContain('Ada')
      expect(`${copy.title} ${copy.body}`).not.toContain('4412')
      expect(`${copy.title} ${copy.body}`).not.toContain('Family')
    }
  })

  it('leaves every other level exactly as it was', () => {
    expect(messagePushCopy({...base, level: 'all'}))
      .toEqual({title: 'Ada Lovelace', body: 'the door code is 4412', preview: 'full'})
    expect(messagePushCopy({...base, level: 'all', isGroup: true, isMention: true}))
      .toEqual({title: 'Family', body: 'Ada Lovelace mentioned you: the door code is 4412', preview: 'full'})
    expect(messagePushCopy({...base, level: 'mentions', preference: 'name_only', isMention: true}))
      .toEqual({title: 'Ada Lovelace', body: 'Ada Lovelace mentioned you', preview: 'name_only'})
    expect(messagePushCopy({...base, level: 'all', preference: 'none', isMention: true}))
      .toEqual({title: 'Modula', body: 'You were mentioned', preview: 'none'})
    expect(messagePushCopy({...base, level: 'all', pending: true}).title).toBe('Message request from Ada Lovelace')
  })
})
