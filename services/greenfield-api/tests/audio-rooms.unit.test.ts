import {describe, expect, it} from 'vitest'
import {
  AUDIO_ROOM_MAX_CO_HOSTS,
  AUDIO_ROOM_MAX_DURATION_MS,
  AUDIO_ROOM_MAX_SPEAKERS,
  AUDIO_ROOM_REACTION_KINDS,
  canTransition,
  isReactionKind,
  isSpeakingRole,
  parseScheduledAt,
  validateClipRange,
  validateRoomDescription,
  validateRoomTitle,
} from '../src/domains/audio-rooms/policy.js'

describe('Audio rooms policy (P5)', () => {
  it('caps speaking seats at 13 with at most 3 co-hosts', () => {
    expect(AUDIO_ROOM_MAX_SPEAKERS).toBe(13)
    expect(AUDIO_ROOM_MAX_CO_HOSTS).toBe(3)
    expect(AUDIO_ROOM_MAX_DURATION_MS).toBe(4 * 60 * 60 * 1000)
  })

  it('runs scheduled -> live -> ended, and scheduled -> cancelled', () => {
    expect(canTransition('scheduled', 'live')).toBe(true)
    expect(canTransition('scheduled', 'cancelled')).toBe(true)
    expect(canTransition('live', 'ended')).toBe(true)
    expect(canTransition('live', 'scheduled')).toBe(false)
    expect(canTransition('ended', 'live')).toBe(false)
    expect(canTransition('cancelled', 'live')).toBe(false)
    expect(canTransition('scheduled', 'ended')).toBe(false)
  })

  it('counts host, co-host and speaker as speaking roles only', () => {
    expect(isSpeakingRole('host')).toBe(true)
    expect(isSpeakingRole('co_host')).toBe(true)
    expect(isSpeakingRole('speaker')).toBe(true)
    expect(isSpeakingRole('listener')).toBe(false)
  })

  it('validates titles and descriptions', () => {
    expect(validateRoomTitle('  Morning space  ')).toBe('Morning space')
    expect(() => validateRoomTitle('')).toThrow('title must contain 1-140 characters')
    expect(() => validateRoomTitle('x'.repeat(141))).toThrow('title must contain 1-140 characters')
    expect(validateRoomDescription(undefined)).toBeNull()
    expect(validateRoomDescription('')).toBeNull()
    expect(validateRoomDescription('hello')).toBe('hello')
    expect(() => validateRoomDescription('x'.repeat(501))).toThrow('description must contain 1-500 characters')
  })

  it('requires scheduled rooms to be in the future and within 30 days', () => {
    const now = new Date('2026-12-04T12:00:00.000Z')
    expect(parseScheduledAt(null, now)).toBeNull()
    expect(parseScheduledAt('2026-12-04T13:00:00.000Z', now)?.toISOString()).toBe('2026-12-04T13:00:00.000Z')
    expect(() => parseScheduledAt('2026-12-04T11:00:00.000Z', now)).toThrow('scheduledAt must be in the future')
    expect(() => parseScheduledAt('2027-01-05T12:00:00.000Z', now)).toThrow('scheduledAt must be within 30 days')
    expect(() => parseScheduledAt('not-a-date', now)).toThrow('scheduledAt must be an ISO date-time')
  })

  it('accepts the six free reaction kinds and nothing else', () => {
    expect(AUDIO_ROOM_REACTION_KINDS).toEqual(['love', 'applause', 'fire', 'celebrate', 'thumbs_up', 'laugh'])
    expect(isReactionKind('fire')).toBe(true)
    expect(isReactionKind('gift')).toBe(false)
    expect(isReactionKind(undefined)).toBe(false)
  })

  it('validates clip windows against the recording duration', () => {
    expect(validateClipRange(0, 30_000, 120_000)).toEqual({startMs: 0, endMs: 30_000})
    expect(() => validateClipRange(-1, 30_000, 120_000)).toThrow('startMs must be a non-negative integer')
    expect(() => validateClipRange(30_000, 30_000, 120_000)).toThrow('endMs must be an integer greater than startMs')
    expect(() => validateClipRange(0, 130_000, 120_000)).toThrow('endMs must not exceed the recording duration')
    expect(validateClipRange(0, 130_000, null)).toEqual({startMs: 0, endMs: 130_000})
  })
})
