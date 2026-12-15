import {describe, expect, it} from 'vitest'
import {defaultAppPreferences, isValidTimeZone, resolveAppPreferences, validateAppPreferencePatch} from '../src/settings-v2/preferences.js'
import {maskEmail, parseRelationListQuery, validateImpressionEvents} from '../src/settings-v2/service.js'
import {duePeriod, inQuietHours, isoWeekKey, isQuiet, localClock} from '../../greenfield-worker/src/digests/digests.js'
import {renderDigestPaper} from '../../greenfield-worker/src/newsroom/paper.js'

describe('app preferences', () => {
  it('has defaults for every synced key', () => {
    const defaults = defaultAppPreferences()
    expect(defaults['feed.defaultMode']).toBe('following')
    expect(defaults['digests.weekly']).toBe(false)
    expect(defaults['digests.timeZone']).toBe('UTC')
  })

  it('accepts valid patches, with or without a preferences wrapper', () => {
    expect(validateAppPreferencePatch({'digests.weekly': true, 'digests.timeZone': 'Europe/London'})).toEqual({'digests.weekly': true, 'digests.timeZone': 'Europe/London'})
    expect(validateAppPreferencePatch({preferences: {'feed.defaultMode': 'modules'}})).toEqual({'feed.defaultMode': 'modules'})
  })

  it('rejects unknown keys, wrong types and bad zones', () => {
    expect(() => validateAppPreferencePatch({'feed.secret': true})).toThrow(/Unknown preference/)
    expect(() => validateAppPreferencePatch({'digests.weekly': 'yes'})).toThrow(/true or false/)
    expect(() => validateAppPreferencePatch({'feed.defaultMode': 'random'})).toThrow(/one of/)
    expect(() => validateAppPreferencePatch({'digests.timeZone': 'Mars/Olympus'})).toThrow(/time zone/)
    expect(() => validateAppPreferencePatch({})).toThrow(/Nothing/)
    expect(isValidTimeZone('America/New_York')).toBe(true)
    expect(isValidTimeZone('../etc')).toBe(false)
  })

  it('rejects unsupported wrapper fields instead of silently ignoring target identifiers', () => {
    expect(() => validateAppPreferencePatch({
      preferences: {'feed.defaultMode': 'modules'},
      accountId: 'another-account',
    })).toThrow(/Unknown field accountId/)
  })

  it('falls back to defaults for stale stored values', () => {
    const resolved = resolveAppPreferences({'feed.defaultMode': 'gone', 'digests.morning': true, junk: 1})
    expect(resolved['feed.defaultMode']).toBe('following')
    expect(resolved['digests.morning']).toBe(true)
    expect('junk' in resolved).toBe(false)
  })

  it('masks digest addresses', () => {
    expect(maskEmail('andy@example.com')).toBe('an***@example.com')
  })
})

describe('digest schedule', () => {
  it('computes local clocks and ISO weeks', () => {
    const clock = localClock(new Date('2026-10-05T07:30:00Z'), 'Europe/London')
    expect(clock).toMatchObject({date: '2026-10-05', hour: 8, weekday: 1})
    expect(isoWeekKey('2026-10-05')).toBe('2026-W41')
    expect(isoWeekKey('2027-01-01')).toBe('2026-W53')
    expect(localClock(new Date('2026-10-05T07:30:00Z'), 'Not/AZone').hour).toBe(7)
  })

  it('is due only inside the delivery windows', () => {
    const mondayMorning = localClock(new Date('2026-10-05T07:30:00Z'), 'Europe/London')
    expect(duePeriod('morning', mondayMorning)).toBe('2026-10-05')
    expect(duePeriod('weekly', mondayMorning)).toBe('2026-W41')
    const tuesdayEvening = localClock(new Date('2026-10-06T19:00:00Z'), 'Europe/London')
    expect(duePeriod('morning', tuesdayEvening)).toBeNull()
    expect(duePeriod('weekly', tuesdayEvening)).toBeNull()
  })

  it('skips quiet periods and renders escaped mail', () => {
    expect(isQuiet({likes: 0, reactions: 0, comments: 0, newFollowers: 0, mentions: 0, unreadNotifications: 0})).toBe(true)
    const mail = renderDigestPaper('weekly', {displayName: '<Andy>', summary: {likes: 2, reactions: 1, comments: 1, newFollowers: 1, mentions: 0, unreadNotifications: 4}, webUrl: 'https://modula.digital', periodLabel: '2026-W41'})
    expect(mail.subject).toContain('2026-W41')
    expect(mail.textBody).toContain('1 new follower')
    expect(mail.textBody).toContain('3 likes and reactions on your posts')
    expect(mail.textBody).not.toContain('mention')
    expect(mail.htmlBody).toContain('&lt;Andy&gt;')
    expect(mail.htmlBody).not.toContain('<Andy>')
  })

  it('holds digests during quiet hours, including windows across midnight', () => {
    const at = new Date('2026-10-05T07:30:00Z') // 08:30 London
    expect(inQuietHours({enabled: true, start: '22:00', end: '09:00', timezone: 'Europe/London'}, at)).toBe(true)
    expect(inQuietHours({enabled: true, start: '22:00', end: '08:00', timezone: 'Europe/London'}, at)).toBe(false)
    expect(inQuietHours({enabled: false, start: '00:00', end: '23:59', timezone: 'Europe/London'}, at)).toBe(false)
    expect(inQuietHours({enabled: true, start: '07:00', end: '08:00', timezone: 'Bad/Zone'}, at)).toBe(true)
    expect(inQuietHours(null, at)).toBe(false)
  })
})

describe('creator impression events', () => {
  it('accepts post and profile events', () => {
    expect(validateImpressionEvents({events: [{kind: 'post', postId: 'post-1'}, {kind: 'profile', profileId: 'profile-1'}]})).toEqual([
      {kind: 'post', postId: 'post-1'},
      {kind: 'profile', profileId: 'profile-1'},
    ])
  })

  it('rejects empty, oversized and malformed batches', () => {
    expect(() => validateImpressionEvents({})).toThrow(/at least one/)
    expect(() => validateImpressionEvents({events: []})).toThrow(/at least one/)
    expect(() => validateImpressionEvents({events: 'nope'})).toThrow(/at least one/)
    expect(() => validateImpressionEvents({events: Array.from({length: 101}, (_, i) => ({kind: 'post', postId: `p${i}`}))})).toThrow(/at most 100/)
    expect(() => validateImpressionEvents({events: [{kind: 'story', postId: 'x'}]})).toThrow(/post or profile/)
    expect(() => validateImpressionEvents({events: [{kind: 'post', profileId: 'x'}]})).toThrow(/Unknown field profileId/)
    expect(() => validateImpressionEvents({events: [{kind: 'post', postId: ''}]})).toThrow(/non-empty/)
    expect(() => validateImpressionEvents({events: [{kind: 'profile'}]})).toThrow(/non-empty/)
    // No client timestamp is accepted: the server dates every view itself.
    expect(() => validateImpressionEvents({events: [{kind: 'post', postId: 'x', viewedAt: '2026-01-01'}]})).toThrow(/Unknown field viewedAt/)
    expect(() => validateImpressionEvents({events: [{kind: 'post', postId: 'x'}], accountId: 'other'})).toThrow(/Unknown field accountId/)
  })
})

describe('mute and block list query', () => {
  it('keeps the old no-query behaviour and parses bounded pages', () => {
    expect(parseRelationListQuery('mutes', undefined)).toEqual({limit: 500, cursor: null, search: null})
    expect(parseRelationListQuery('blocks', {})).toEqual({limit: 500, cursor: null, search: null})
    expect(parseRelationListQuery('mutes', {limit: '25', q: '  @Ada '})).toEqual({limit: 25, cursor: null, search: 'Ada'})
    expect(parseRelationListQuery('mutes', {q: '  '}).search).toBeNull()
  })

  it('refuses unbounded pages, foreign fields and forged cursors', () => {
    expect(() => parseRelationListQuery('mutes', {limit: '0'})).toThrow(/between 1 and 500/)
    expect(() => parseRelationListQuery('mutes', {limit: '501'})).toThrow(/between 1 and 500/)
    expect(() => parseRelationListQuery('mutes', {limit: '1e9'})).toThrow(/whole number/)
    expect(() => parseRelationListQuery('mutes', {accountId: 'other'})).toThrow(/Unknown field accountId/)
    const forged = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    expect(() => parseRelationListQuery('mutes', {cursor: forged({v: 1, k: 'blocks', s: '2026-01-01T00:00:00.123456Z', i: 'x'})})).toThrow(/Invalid cursor/)
    expect(() => parseRelationListQuery('mutes', {cursor: forged({v: 1, k: 'mutes', s: '2026-01-01', i: 'x'})})).toThrow(/Invalid cursor/)
    expect(() => parseRelationListQuery('mutes', {cursor: forged({v: 1, k: 'mutes', s: '2026-13-01T00:00:00.123456Z', i: 'x'})})).toThrow(/Invalid cursor/)
    expect(parseRelationListQuery('mutes', {cursor: forged({v: 1, k: 'mutes', s: '2026-01-01T00:00:00.123456Z', i: 'mute-1'})}).cursor)
      .toEqual({since: '2026-01-01T00:00:00.123456Z', id: 'mute-1'})
  })

  it('refuses calendar-invalid cursor timestamps before any SQL cast', () => {
    const forged = (s: string) => Buffer.from(JSON.stringify({v: 1, k: 'mutes', s, i: 'x'})).toString('base64url')
    // Date.parse rolls 2026-02-30 into March and accepts year 0000;
    // Postgres refuses both at the timestamptz cast, so the components
    // themselves must be refused here as a validation error.
    const invalidTimestamps = [
      '2026-02-30T00:00:00.000000Z',
      '0000-01-01T00:00:00.123456Z',
      '2026-02-29T00:00:00.000000Z',
      '1900-02-29T00:00:00.000000Z',
      '2026-04-31T00:00:00.000000Z',
      '2026-01-32T00:00:00.000000Z',
      '2026-00-01T00:00:00.000000Z',
      '2026-01-00T00:00:00.000000Z',
      '2026-01-01T24:00:00.000000Z',
      '2026-01-01T23:60:00.000000Z',
      '2026-01-01T23:59:60.000000Z',
    ]
    for (const s of invalidTimestamps) {
      let error: unknown
      try {
        parseRelationListQuery('mutes', {cursor: forged(s)})
      } catch (caught) {
        error = caught
      }
      expect(error, s).toMatchObject({code: 'VALIDATION_FAILED', field: 'cursor'})
    }
    // Real leap days and the edges of the four-digit range still pass,
    // microsecond precision intact.
    for (const s of ['2024-02-29T23:59:59.999999Z', '2000-02-29T12:00:00.123456Z', '0001-01-01T00:00:00.000000Z', '9999-12-31T23:59:59.999999Z']) {
      expect(parseRelationListQuery('mutes', {cursor: forged(s)}).cursor, s).toEqual({since: s, id: 'x'})
    }
  })
})
