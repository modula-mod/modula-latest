import {describe, expect, it} from 'vitest'
import type {SocialPostDto} from '@modula/api-contracts'
import {decodeRankedCursor, encodeRankedCursor, rankingV1Score} from '../src/domains/posts/ranked-cursor.js'

// Ranked-cursor drift fix: the v2 cursor freezes the reference time the
// ranking is computed against, so a post cannot drift across the page
// boundary while the client pages. These tests pin the cursor contract
// (format, legacy compat, validation) without needing a database.

function expectInvalidCursor(raw: string): void {
  let error: unknown
  try {
    decodeRankedCursor(raw)
  } catch (caught) {
    error = caught
  }
  expect(error).toMatchObject({code: 'VALIDATION_FAILED'})
}

describe('ranked cursor (frozen reference time)', () => {
  it('round-trips a v2 cursor with its frozen ref', () => {
    const ref = new Date('2026-12-01T12:00:00.000Z')
    const encoded = encodeRankedCursor({score: 57.25, createdAt: '2026-12-01T10:00:00.000Z', id: 'post-1', ref})
    expect(encoded).not.toContain('|')
    const decoded = decodeRankedCursor(encoded)
    expect(decoded).toEqual({kind: 'ranked', score: 57.25, createdAt: '2026-12-01T10:00:00.000Z', id: 'post-1', ref})
    // The wire shape is base64url JSON with v:2 and the ref.
    const wire = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {v?: number; ref?: string}
    expect(wire.v).toBe(2)
    expect(wire.ref).toBe('2026-12-01T12:00:00.000Z')
  })

  it('decodes a legacy pipe cursor with ref ~= decode time', () => {
    const before = Date.now()
    const decoded = decodeRankedCursor('12.5|2026-12-01T00:00:00.000Z|post-1')
    expect(decoded?.kind).toBe('ranked')
    if (decoded?.kind !== 'ranked') throw new Error('expected ranked cursor')
    expect(decoded.score).toBe(12.5)
    expect(decoded.createdAt).toBe('2026-12-01T00:00:00.000Z')
    expect(decoded.id).toBe('post-1')
    expect(decoded.ref.getTime()).toBeGreaterThanOrEqual(before)
    expect(decoded.ref.getTime()).toBeLessThanOrEqual(Date.now())
  })

  it('decodes a chrono pipe cursor as chrono', () => {
    expect(decodeRankedCursor('2026-12-01T00:00:00.000Z|post-1')).toEqual({
      kind: 'chrono',
      createdAt: '2026-12-01T00:00:00.000Z',
      id: 'post-1',
    })
    expect(decodeRankedCursor(null)).toBeNull()
    expect(decodeRankedCursor('')).toBeNull()
  })

  it('rejects garbage cursors with VALIDATION_FAILED', () => {
    for (const raw of [
      'bogus',
      '1|2|3|4',
      'NaN|2026-12-01T00:00:00.000Z|post-1',
      '12.5|not-a-date|post-1',
      '12.5|2026-12-01T00:00:00.000Z|',
      '2026-12-01T00:00:00.000Z|',
      Buffer.from(JSON.stringify({v: 1, score: 1, createdAt: '2026-12-01T00:00:00.000Z', id: 'x', ref: '2026-12-01T00:00:00.000Z'}), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({v: 2, score: 'high', createdAt: '2026-12-01T00:00:00.000Z', id: 'x', ref: '2026-12-01T00:00:00.000Z'}), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({v: 2, score: 1, createdAt: '2026-12-01T00:00:00.000Z', id: 'x'}), 'utf8').toString('base64url'),
      Buffer.from('not json', 'utf8').toString('base64url'),
    ]) {
      expectInvalidCursor(raw)
    }
  })

  it('scores deterministically against the frozen ref', () => {
    const post = {
      createdAt: '2026-12-01T02:00:00.000Z',
      likeCount: 3,
      replyCount: 1,
      repostCount: 0,
      reactionCount: 2,
    } as SocialPostDto
    // Age 10h at the ref: 3*2 + 1*3 + 0*4 + 2*2 + (48 - 10) = 51.
    expect(rankingV1Score(post, new Date('2026-12-01T12:00:00.000Z'))).toBe(51)
    // Two hours later the recency term has decayed by exactly 2.
    expect(rankingV1Score(post, new Date('2026-12-01T14:00:00.000Z'))).toBe(49)
    // Past the 48h clamp the recency term is 0 and the score stops moving.
    expect(rankingV1Score(post, new Date('2026-12-03T02:00:00.000Z'))).toBe(13)
    expect(rankingV1Score(post, new Date('2026-12-04T02:00:00.000Z'))).toBe(13)
  })
})
