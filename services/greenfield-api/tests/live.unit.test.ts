import {createHmac} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  LIVE_TRANSITIONS, TERMINAL_LIVE_STATES, canLiveTransition, isAdult, isAllowedReaction,
  matchesKeywordFilter, mayChatInMode, parseBirthdate, roomNameFor, utcDateFromDbDate,
} from '../src/domains/live/policy.js'
import {decodeLiveKitToken, mintLiveKitToken, verifyLiveKitToken} from '../src/domains/live/livekit.js'

describe('live state machine', () => {
  it('matches the design transition table and keeps terminal states final', () => {
    expect(LIVE_TRANSITIONS.scheduled).toEqual(['live', 'cancelled'])
    expect(LIVE_TRANSITIONS.live).toEqual(['ended'])
    expect(canLiveTransition('scheduled', 'live')).toBe(true)
    expect(canLiveTransition('scheduled', 'cancelled')).toBe(true)
    expect(canLiveTransition('live', 'ended')).toBe(true)
    expect(canLiveTransition('live', 'scheduled')).toBe(false)
    expect(canLiveTransition('scheduled', 'ended')).toBe(false)
    expect(canLiveTransition('live', 'cancelled')).toBe(false)
    for (const terminal of TERMINAL_LIVE_STATES) {
      for (const to of ['scheduled', 'live', 'ended', 'cancelled'] as const) {
        expect(canLiveTransition(terminal, to)).toBe(false)
      }
    }
  })

  it('names rooms deterministically from the stream id', () => {
    expect(roomNameFor('01900000-0000-7000-8000-000000000001')).toBe('live-01900000-0000-7000-8000-000000000001')
  })
})

describe('live age gate (self-declared birthdate, honour system in v1)', () => {
  it('parses strict YYYY-MM-DD dates and rejects impossible or future ones', () => {
    expect(parseBirthdate('2000-01-01')?.toISOString()).toBe('2000-01-01T00:00:00.000Z')
    expect(parseBirthdate('2000-02-29')?.toISOString()).toBe('2000-02-29T00:00:00.000Z')
    expect(parseBirthdate('2001-02-29')).toBeNull()
    expect(parseBirthdate('2000-13-01')).toBeNull()
    expect(parseBirthdate('2000-00-10')).toBeNull()
    expect(parseBirthdate('2000-01-32')).toBeNull()
    expect(parseBirthdate('01/01/2000')).toBeNull()
    expect(parseBirthdate('2000-1-1')).toBeNull()
    expect(parseBirthdate('2999-01-01')).toBeNull()
    expect(parseBirthdate('1890-01-01')).toBeNull()
    expect(parseBirthdate(20000101)).toBeNull()
    expect(parseBirthdate(null)).toBeNull()
  })

  it('counts the birthday itself as the age threshold', () => {
    const now = new Date('2026-12-04T12:00:00Z')
    expect(isAdult(new Date('2008-12-04T00:00:00Z'), now, 18)).toBe(true)
    expect(isAdult(new Date('2008-12-05T00:00:00Z'), now, 18)).toBe(false)
    expect(isAdult(new Date('2008-12-03T00:00:00Z'), now, 18)).toBe(true)
    expect(isAdult(new Date('2008-02-29T00:00:00Z'), new Date('2026-03-01T00:00:00Z'), 18)).toBe(true)
    expect(isAdult(new Date('2013-12-04T00:00:00Z'), now, 18)).toBe(false)
    expect(isAdult(new Date('2013-12-04T00:00:00Z'), now, 13)).toBe(true)
  })

  it('recovers the stored calendar day from a DATE column read as local midnight', () => {
    // node-pg parses DATE as local midnight; on a Europe/London host a June
    // date is BST (UTC+1), so toISOString() reads the previous day. The
    // helper must return the stored day at UTC midnight regardless of host TZ.
    const fromDb = new Date(2015, 5, 1)
    expect(utcDateFromDbDate(fromDb).toISOString()).toBe('2015-06-01T00:00:00.000Z')
    expect(utcDateFromDbDate(new Date(1990, 0, 15)).toISOString()).toBe('1990-01-15T00:00:00.000Z')
  })
})

describe('live chat rules', () => {
  it('matches keywords case-insensitively by substring', () => {
    expect(matchesKeywordFilter('buy CHEAP followers now', ['cheap'])).toBe('cheap')
    expect(matchesKeywordFilter('nothing wrong here', ['cheap', 'spam'])).toBeNull()
    expect(matchesKeywordFilter('SPAMMY link', ['spam'])).toBe('spam')
    expect(matchesKeywordFilter('hello', [''])).toBeNull()
    expect(matchesKeywordFilter('hello', [])).toBeNull()
  })

  it('gates chat modes: off blocks viewers, followers mode needs a follow, host/mod always pass', () => {
    expect(mayChatInMode('open', false, false)).toBe(true)
    expect(mayChatInMode('slow', false, false)).toBe(true)
    expect(mayChatInMode('followers', false, true)).toBe(true)
    expect(mayChatInMode('followers', false, false)).toBe(false)
    expect(mayChatInMode('off', false, true)).toBe(false)
    expect(mayChatInMode('off', true, false)).toBe(true)
    expect(mayChatInMode('followers', true, false)).toBe(true)
  })

  it('allows only the free-reaction set (gifts are P2)', () => {
    for (const emoji of ['❤️', '🔥', '👏', '😂', '😮', '😢', '🎉']) expect(isAllowedReaction(emoji)).toBe(true)
    expect(isAllowedReaction('💎')).toBe(false)
    expect(isAllowedReaction('')).toBe(false)
    expect(isAllowedReaction(42)).toBe(false)
  })
})

describe('LiveKit token minting (HS256, no new dependency)', () => {
  const API_KEY = 'livekit-api-key-for-tests'
  const API_SECRET = 'livekit-api-secret-for-tests-0123456789abcdef'
  const ROOM = 'live-01900000-0000-7000-8000-000000000001'
  const NOW = new Date('2026-12-04T00:00:00Z')

  it('mints a verifiable JWT scoped to one room and one role', () => {
    const publisher = mintLiveKitToken({apiKey: API_KEY, apiSecret: API_SECRET, room: ROOM, identity: 'actor-host', name: 'Host', role: 'publisher', ttlSeconds: 14400, now: NOW})
    expect(verifyLiveKitToken(publisher.token, API_SECRET)).toBe(true)
    expect(verifyLiveKitToken(publisher.token, 'wrong-secret-0123456789abcdefghij')).toBe(false)
    expect(publisher.expiresAt.toISOString()).toBe('2026-12-04T04:00:00.000Z')
    const claims = decodeLiveKitToken(publisher.token)!
    expect(claims.iss).toBe(API_KEY)
    expect(claims.sub).toBe('actor-host')
    expect(claims.name).toBe('Host')
    expect(claims.exp).toBe(Math.floor(NOW.getTime() / 1000) + 14400)
    expect(claims.video).toMatchObject({room: ROOM, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true})

    const subscriber = mintLiveKitToken({apiKey: API_KEY, apiSecret: API_SECRET, room: ROOM, identity: 'actor-viewer', name: 'Viewer', role: 'subscriber', ttlSeconds: 14400, now: NOW})
    expect(verifyLiveKitToken(subscriber.token, API_SECRET)).toBe(true)
    expect((decodeLiveKitToken(subscriber.token)!.video as Record<string, unknown>).canPublish).toBe(false)
    expect((decodeLiveKitToken(subscriber.token)!.video as Record<string, unknown>).room).toBe(ROOM)
    // The token never carries the secret, and the two roles mint different tokens.
    expect(publisher.token).not.toBe(subscriber.token)
    expect(JSON.stringify(publisher)).not.toContain(API_SECRET)
  })

  it('rejects malformed tokens', () => {
    expect(decodeLiveKitToken('not-a-token')).toBeNull()
    expect(decodeLiveKitToken('a.b')).toBeNull()
    expect(verifyLiveKitToken('a.b.c', API_SECRET)).toBe(false)
    const tampered = mintLiveKitToken({apiKey: API_KEY, apiSecret: API_SECRET, room: ROOM, identity: 'x', name: 'X', role: 'subscriber', ttlSeconds: 60, now: NOW})
    const parts = tampered.token.split('.')
    const forged = `${parts[0]}.${parts[1]}.${Buffer.from('forged-signature').toString('base64url')}`
    expect(verifyLiveKitToken(forged, API_SECRET)).toBe(false)
    // The HMAC is a real SHA-256 HMAC, not a toy hash.
    const expected = createHmac('sha256', API_SECRET).update(`${parts[0]}.${parts[1]}`).digest('base64url')
    expect(parts[2]).toBe(expected)
  })
})
