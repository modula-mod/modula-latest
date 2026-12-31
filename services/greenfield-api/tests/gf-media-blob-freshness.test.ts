import {describe, expect, it} from 'vitest'
import {
  MEDIA_BLOB_MAX_CLOCK_SKEW_MS,
  MEDIA_BLOB_MAX_TTL_MS,
} from '../../../packages/greenfield-federation/src/media-blob.js'
import {
  decideMediaBlobFreshness,
  MediaBlobFreshnessError,
  type MediaBlobFreshnessHeader,
} from '../../../packages/greenfield-federation/src/media-blob-freshness.js'

/**
 * Sealed media blob freshness decision: pure, clock-injected
 * pre-flight over a sealed blob header's timing fields only. No
 * keys, no decryption, no signature verification — the headers here
 * are plain fixtures carrying only the three fields the decision
 * reads.
 */

const NOW = new Date('2026-12-22T12:00:00.000Z')
const HOUR = 3600_000
const DAY = 24 * HOUR
const WINDOW = 2 * HOUR

function makeHeader(
  overrides: {issuedAt?: Date; expiresAt?: Date; blobId?: string} = {},
): MediaBlobFreshnessHeader {
  const issuedAt = overrides.issuedAt ?? new Date(NOW.getTime() - HOUR)
  const expiresAt = overrides.expiresAt ?? new Date(NOW.getTime() + DAY - HOUR)
  return {
    blob_id: overrides.blobId ?? 'blob-fixture-1',
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
  }
}

function expectError(fn: () => unknown, reason: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(MediaBlobFreshnessError)
    expect((error as MediaBlobFreshnessError).reason).toBe(reason)
    return
  }
  throw new Error(`expected MediaBlobFreshnessError (${reason}), but nothing was thrown`)
}

describe('decideMediaBlobFreshness temporal decision', () => {
  it('is fresh well inside its lifetime', () => {
    const decision = decideMediaBlobFreshness({header: makeHeader(), now: NOW, renewalWindowMs: WINDOW})
    expect(decision.status).toBe('fresh')
    expect(decision.action).toBe('send')
    expect(decision.msUntilExpiry).toBe(DAY - HOUR)
    expect(decision.blobId).toBe('blob-fixture-1')
    expect(decision.renewalDueAt).toBe(new Date(NOW.getTime() + DAY - HOUR - WINDOW).toISOString())
  })

  it('is renewal-due inside the renewal window: re-seal before sending', () => {
    const header = makeHeader({expiresAt: new Date(NOW.getTime() + HOUR)})
    const decision = decideMediaBlobFreshness({header, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.status).toBe('renewal-due')
    expect(decision.action).toBe('reseal-before-send')
    expect(decision.msUntilExpiry).toBe(HOUR)
  })

  it('is renewal-due exactly at the window edge and fresh one millisecond before it', () => {
    const atEdge = makeHeader({expiresAt: new Date(NOW.getTime() + WINDOW)})
    expect(decideMediaBlobFreshness({header: atEdge, now: NOW, renewalWindowMs: WINDOW}).status).toBe(
      'renewal-due',
    )
    const justOutside = makeHeader({expiresAt: new Date(NOW.getTime() + WINDOW + 1)})
    expect(
      decideMediaBlobFreshness({header: justOutside, now: NOW, renewalWindowMs: WINDOW}).status,
    ).toBe('fresh')
  })

  it('is expired at and after expires_at', () => {
    const atExpiry = makeHeader({
      issuedAt: new Date(NOW.getTime() - DAY),
      expiresAt: NOW,
    })
    const decision = decideMediaBlobFreshness({header: atExpiry, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.status).toBe('expired')
    expect(decision.action).toBe('refuse-expired')
    expect(decision.msUntilExpiry).toBe(0)
    const past = makeHeader({
      issuedAt: new Date(NOW.getTime() - DAY),
      expiresAt: new Date(NOW.getTime() - HOUR),
    })
    expect(decideMediaBlobFreshness({header: past, now: NOW, renewalWindowMs: WINDOW}).status).toBe(
      'expired',
    )
  })

  it('is not-yet-valid when issued further ahead than the tolerated clock skew', () => {
    const header = makeHeader({
      issuedAt: new Date(NOW.getTime() + MEDIA_BLOB_MAX_CLOCK_SKEW_MS + 1),
      expiresAt: new Date(NOW.getTime() + MEDIA_BLOB_MAX_CLOCK_SKEW_MS + 1 + DAY),
    })
    const decision = decideMediaBlobFreshness({header, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.status).toBe('not-yet-valid')
    expect(decision.action).toBe('wait-until-valid')
  })

  it('tolerates an issued_at exactly at the clock skew bound, as the receiver does', () => {
    const header = makeHeader({
      issuedAt: new Date(NOW.getTime() + MEDIA_BLOB_MAX_CLOCK_SKEW_MS),
      expiresAt: new Date(NOW.getTime() + MEDIA_BLOB_MAX_CLOCK_SKEW_MS + DAY),
    })
    expect(decideMediaBlobFreshness({header, now: NOW, renewalWindowMs: WINDOW}).status).toBe(
      'fresh',
    )
  })
})

describe('decideMediaBlobFreshness fail-closed inputs', () => {
  it('throws on a TTL-incoherent header: expiry not after issue', () => {
    const header = makeHeader({issuedAt: NOW, expiresAt: NOW})
    expectError(
      () => decideMediaBlobFreshness({header, now: NOW, renewalWindowMs: WINDOW}),
      'TTL_INCOHERENT',
    )
  })

  it('throws on a TTL-incoherent header: lifetime above the maximum', () => {
    const header = makeHeader({
      issuedAt: new Date(NOW.getTime() - HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR + MEDIA_BLOB_MAX_TTL_MS + 1),
    })
    expectError(
      () => decideMediaBlobFreshness({header, now: NOW, renewalWindowMs: WINDOW}),
      'TTL_INCOHERENT',
    )
  })

  it('accepts a lifetime exactly at the maximum', () => {
    const header = makeHeader({
      issuedAt: new Date(NOW.getTime() - HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR + MEDIA_BLOB_MAX_TTL_MS),
    })
    expect(decideMediaBlobFreshness({header, now: NOW, renewalWindowMs: WINDOW}).status).toBe(
      'fresh',
    )
  })

  it('throws on malformed input', () => {
    expectError(
      () => decideMediaBlobFreshness({header: makeHeader({blobId: ''}), now: NOW, renewalWindowMs: WINDOW}),
      'MALFORMED_INPUT',
    )
    expectError(
      () =>
        decideMediaBlobFreshness({
          header: {blob_id: 'b', issued_at: 'not a timestamp', expires_at: NOW.toISOString()},
          now: NOW,
          renewalWindowMs: WINDOW,
        }),
      'MALFORMED_INPUT',
    )
    expectError(
      () => decideMediaBlobFreshness({header: makeHeader(), now: new Date('junk'), renewalWindowMs: WINDOW}),
      'MALFORMED_INPUT',
    )
    expectError(
      () => decideMediaBlobFreshness({header: makeHeader(), now: NOW, renewalWindowMs: -1}),
      'MALFORMED_INPUT',
    )
  })
})
