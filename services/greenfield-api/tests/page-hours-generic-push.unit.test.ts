import {describe, expect, it} from 'vitest'
import {pageHoursState, pageLocalToUtc, validateAwayMessage, validatePageHours} from '../src/domains/company-pages/hours.js'
import {messagePushCopy, messagePushDelivery} from '../src/domains/messaging/push-copy.js'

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
    // A bare offset names no place and follows no daylight-saving rules.
    expect(() => validatePageHours({timeZone: '+01:00', weekly: {}})).toThrow(/IANA/)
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

  it('spring forward: the jump itself is the change, pinned to the exact instant', () => {
    // London, Sunday 2026-03-29: 01:00 GMT becomes 02:00 BST at 01:00Z,
    // so 01:00-01:59 never occurs.
    const sunday = (intervals: {opens: string; closes: string}[]) =>
      validatePageHours({timeZone: 'Europe/London', weekly: {sun: intervals}})!
    expect(pageLocalToUtc('2026-03-29', 90, 'Europe/London').toISOString()).toBe('2026-03-29T01:00:00.000Z')
    // A closing time inside the gap closes when the clocks jump, not
    // an hour later at 02:30 BST.
    expect(pageHoursState(sunday([{opens: '00:00', closes: '01:30'}]), new Date('2026-03-29T00:30:00Z')))
      .toEqual({openNow: true, closesAt: '2026-03-29T01:00:00.000Z', opensAt: null})
    // An opening time inside the gap is already open at the jump.
    const afterGap = sunday([{opens: '01:30', closes: '03:00'}])
    expect(pageHoursState(afterGap, new Date('2026-03-29T00:30:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2026-03-29T01:00:00.000Z'})
    expect(pageHoursState(afterGap, new Date('2026-03-29T01:00:00Z')))
      .toEqual({openNow: true, closesAt: '2026-03-29T02:00:00.000Z', opensAt: null})
    // An interval entirely inside the gap never opens that Sunday.
    expect(pageHoursState(sunday([{opens: '01:00', closes: '01:30'}]), new Date('2026-03-29T00:30:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2026-04-05T00:00:00.000Z'})
  })

  it('fall back: the repeated hour reopens, pinned to the exact instant', () => {
    // London, Sunday 2026-10-25: 02:00 BST becomes 01:00 GMT at 01:00Z,
    // so 01:00-01:59 happens twice.
    const sunday = (intervals: {opens: string; closes: string}[]) =>
      validatePageHours({timeZone: 'Europe/London', weekly: {sun: intervals}})!
    expect(pageLocalToUtc('2026-10-25', 90, 'Europe/London').toISOString()).toBe('2026-10-25T00:30:00.000Z')
    const early = sunday([{opens: '00:30', closes: '01:30'}])
    // First pass: 00:45 BST is open and closes at the first 01:30.
    expect(pageHoursState(early, new Date('2026-10-24T23:45:00Z')))
      .toEqual({openNow: true, closesAt: '2026-10-25T00:30:00.000Z', opensAt: null})
    // 01:45 BST is closed, but the clocks going back reopen it at
    // 01:00 GMT the same date, not a later day.
    expect(pageHoursState(early, new Date('2026-10-25T00:45:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2026-10-25T01:00:00.000Z'})
    expect(pageHoursState(early, new Date('2026-10-25T01:15:00Z')))
      .toEqual({openNow: true, closesAt: '2026-10-25T01:30:00.000Z', opensAt: null})
    // An interval inside the repeated hour opens on both passes.
    const repeated = sunday([{opens: '01:00', closes: '01:30'}])
    expect(pageHoursState(repeated, new Date('2026-10-25T00:15:00Z')))
      .toEqual({openNow: true, closesAt: '2026-10-25T00:30:00.000Z', opensAt: null})
    expect(pageHoursState(repeated, new Date('2026-10-25T00:45:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2026-10-25T01:00:00.000Z'})
  })

  it('contiguous intervals across midnight invent no closing, and a far override is found', () => {
    const late = validatePageHours({
      timeZone: 'Europe/London',
      weekly: {mon: [{opens: '10:00', closes: '24:00'}], tue: [{opens: '00:00', closes: '02:00'}]},
    })!
    expect(pageHoursState(late, new Date('2026-12-14T23:00:00Z')))
      .toEqual({openNow: true, closesAt: '2026-12-15T02:00:00.000Z', opensAt: null})
    const far = validatePageHours({
      timeZone: 'Europe/London', weekly: {},
      overrides: [{date: '2028-06-01', intervals: [{opens: '09:00', closes: '17:00'}]}],
    })!
    expect(pageHoursState(far, new Date('2026-12-14T10:00:00Z')))
      .toEqual({openNow: false, closesAt: null, opensAt: '2028-06-01T08:00:00.000Z'})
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

describe('find 455 generic push delivery fields', () => {
  const ids = {senderActorId: 'sender-1', conversationId: 'chat-9', messageId: 'msg-7'}

  it('generic carries no sender, chat, message, thread, link or mention', () => {
    const delivery = messagePushDelivery(
      {generic: true, title: 'Modula', body: 'New message', mention: true, preview: 'none'}, ids)
    expect(delivery).toEqual({
      actorId: null, title: 'Modula', body: 'New message',
      deepLink: null, threadId: null, data: {type: 'message', preview: 'none'},
    })
    const serialised = JSON.stringify(delivery)
    for (const leaked of ['sender-1', 'chat-9', 'msg-7', 'mention', 'modula://']) {
      expect(serialised).not.toContain(leaked)
    }
  })

  it('other levels keep their exact routing fields', () => {
    expect(messagePushDelivery(
      {generic: false, title: 'Ada Lovelace', body: 'hi', mention: true, preview: 'full'}, ids)).toEqual({
      actorId: 'sender-1', title: 'Ada Lovelace', body: 'hi',
      deepLink: 'modula://messages/chat-9', threadId: 'messages:chat-9',
      data: {conversationId: 'chat-9', messageId: 'msg-7', type: 'mention', preview: 'full'},
    })
  })
})
