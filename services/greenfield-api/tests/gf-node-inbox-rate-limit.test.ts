import {describe, expect, it} from 'vitest'
import {
  createInboxPreResolutionRateLimiter,
  InboxPreResolutionRateLimiter,
} from '../../../packages/greenfield-federation-delivery/src/inbox-rate-limit.js'

/**
 * Pre-resolution inbox rate limiter (2026-12-22).
 *
 * Pure tests for the framework-free limiter in
 * packages/greenfield-federation-delivery/src/inbox-rate-limit.ts,
 * imported directly from source: the module is deliberately not wired
 * into the package index yet. The limiter is the bound that would run
 * BEFORE resolvePeer crypto on the claimed origin hint alone, so these
 * tests pin: under-limit admission, the per-origin window, the global
 * window, window reset by advancing the injected clock (no real clock
 * anywhere), fail-closed refusal of malformed hints without throwing,
 * the hard cap on tracked origins with least-recent eviction, and
 * independence between origins. No database, no socket, no I/O.
 */

const WINDOW_MS = 60_000

/** Distinct, well-formed gf-node:<uuidv7> hints: only the final group varies. */
function origin(index: number): string {
  const suffix = index.toString(16).padStart(12, '0')
  return 'gf-node:018f0000-0000-7000-8000-' + suffix
}

function makeLimiter(overrides: Partial<Parameters<typeof createInboxPreResolutionRateLimiter>[0]> = {}) {
  let nowMs = 1_000_000
  const limiter = createInboxPreResolutionRateLimiter({
    now: () => nowMs,
    perOriginLimit: 3,
    globalLimit: 5,
    windowMs: WINDOW_MS,
    maxTrackedOrigins: 4,
    ...overrides,
  })
  return {
    limiter,
    advance(ms: number) {
      nowMs += ms
    },
  }
}

describe('inbox pre-resolution rate limiter', () => {
  it('admits frames under both limits', () => {
    const {limiter} = makeLimiter()
    expect(limiter.tryAdmit(origin(1))).toEqual({allowed: true})
    expect(limiter.tryAdmit(origin(1))).toEqual({allowed: true})
    expect(limiter.tryAdmit(origin(2))).toEqual({allowed: true})
    expect(limiter.trackedOriginCount).toBe(2)
  })

  it('refuses once the per-origin limit is hit, with the window remainder as retryAfterMs', () => {
    const {limiter, advance} = makeLimiter()
    for (let i = 0; i < 3; i += 1) expect(limiter.tryAdmit(origin(1)).allowed).toBe(true)
    advance(15_000)
    const refused = limiter.tryAdmit(origin(1))
    expect(refused).toEqual({
      allowed: false,
      reason: 'PER_ORIGIN_LIMIT_EXCEEDED',
      retryAfterMs: WINDOW_MS - 15_000,
    })
    // A refusal spends nothing: the next origin is still admitted
    // against the global window, and origin(1) stays refused.
    expect(limiter.tryAdmit(origin(2)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(false)
  })

  it('refuses on the global bucket even when each origin is under its own limit', () => {
    const {limiter} = makeLimiter()
    // globalLimit is 5, perOriginLimit is 3: spread admissions so no
    // single origin trips its own window first.
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(2)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(3)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(2)).allowed).toBe(true)
    const refused = limiter.tryAdmit(origin(3))
    expect(refused.allowed).toBe(false)
    if (!refused.allowed) expect(refused.reason).toBe('GLOBAL_LIMIT_EXCEEDED')
    // Even a brand-new origin is refused while the global window is full.
    expect(limiter.tryAdmit(origin(4)).allowed).toBe(false)
  })

  it('resets both windows once the injected clock advances past the window', () => {
    const {limiter, advance} = makeLimiter()
    for (let i = 0; i < 3; i += 1) limiter.tryAdmit(origin(1))
    limiter.tryAdmit(origin(2))
    limiter.tryAdmit(origin(3))
    // Per-origin (origin 1) and global (5 spent) windows are both full.
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(false)
    expect(limiter.tryAdmit(origin(4)).allowed).toBe(false)
    advance(WINDOW_MS - 1)
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(false)
    advance(1)
    expect(limiter.tryAdmit(origin(1))).toEqual({allowed: true})
    expect(limiter.tryAdmit(origin(4))).toEqual({allowed: true})
  })

  it('refuses malformed origin hints fail-closed, without throwing or tracking them', () => {
    const {limiter} = makeLimiter()
    const malformed: unknown[] = [
      undefined,
      null,
      42,
      {},
      '',
      'gf-node:not-a-uuid',
      'gf-node:018f0000-0000-4000-8000-000000000001', // version nibble must be 7
      'gf-node:018f0000-0000-7000-8000-00000000001', // too short
      'gf-node:018F0000-0000-7000-8000-000000000001', // uppercase hex is not the wire shape
      'https://attacker.example/gf-node:018f0000-0000-7000-8000-000000000001',
      ' gf-node:018f0000-0000-7000-8000-000000000001',
    ]
    for (const hint of malformed) {
      expect(() => limiter.tryAdmit(hint)).not.toThrow()
      const decision = limiter.tryAdmit(hint)
      expect(decision.allowed).toBe(false)
      if (!decision.allowed) expect(decision.reason).toBe('MALFORMED_ORIGIN')
    }
    // Malformed hints create no tracked entries and spend no global
    // admission: a well-formed origin is still admitted afterwards.
    expect(limiter.trackedOriginCount).toBe(0)
    expect(limiter.tryAdmit(origin(1))).toEqual({allowed: true})
  })

  it('evicts the least recently admitted origin when the tracked-origin cap is reached', () => {
    const {limiter} = makeLimiter({perOriginLimit: 2, globalLimit: 100, maxTrackedOrigins: 3})
    // Fill origin(1) to its per-origin limit, then touch two more origins.
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(false)
    expect(limiter.tryAdmit(origin(2)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(3)).allowed).toBe(true)
    expect(limiter.trackedOriginCount).toBe(3)
    // Admitting a fourth origin evicts origin(1), the least recent.
    expect(limiter.tryAdmit(origin(4)).allowed).toBe(true)
    expect(limiter.trackedOriginCount).toBe(3)
    // origin(1) was evicted, so its window restarted: it is admitted
    // again instead of hitting the limit it had reached before eviction.
    // (Re-admitting origin(1) in turn evicts origin(2), now the least
    // recent of the three survivors.)
    expect(limiter.tryAdmit(origin(1))).toEqual({allowed: true})
    // Origins that were not evicted keep their counts: origin(3) has
    // one admission left before its limit of 2.
    expect(limiter.tryAdmit(origin(3)).allowed).toBe(true)
    expect(limiter.tryAdmit(origin(3)).allowed).toBe(false)
  })

  it('keeps origins independent: one origin at its limit does not block another', () => {
    const {limiter} = makeLimiter({globalLimit: 100})
    for (let i = 0; i < 3; i += 1) limiter.tryAdmit(origin(1))
    expect(limiter.tryAdmit(origin(1)).allowed).toBe(false)
    expect(limiter.tryAdmit(origin(2))).toEqual({allowed: true})
    expect(limiter.tryAdmit(origin(2))).toEqual({allowed: true})
    expect(limiter.tryAdmit(origin(2))).toEqual({allowed: true})
    expect(limiter.tryAdmit(origin(2)).allowed).toBe(false)
    expect(limiter.tryAdmit(origin(3))).toEqual({allowed: true})
  })

  it('fails closed without mutating state when the injected clock is not finite', () => {
    let nowMs = Number.NaN
    const limiter = new InboxPreResolutionRateLimiter({now: () => nowMs, perOriginLimit: 1, globalLimit: 10})
    const decision = limiter.tryAdmit(origin(1))
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) expect(decision.reason).toBe('CLOCK_UNAVAILABLE')
    expect(limiter.trackedOriginCount).toBe(0)
    // Once the clock recovers, the same origin is admitted: the broken
    // reading spent nothing and poisoned no window.
    nowMs = 5_000
    expect(limiter.tryAdmit(origin(1))).toEqual({allowed: true})
  })

  it('rejects invalid configuration at construction instead of limiting forever', () => {
    const now = () => 0
    expect(() => createInboxPreResolutionRateLimiter({now, perOriginLimit: 0})).toThrow(RangeError)
    expect(() => createInboxPreResolutionRateLimiter({now, globalLimit: -1})).toThrow(RangeError)
    expect(() => createInboxPreResolutionRateLimiter({now, windowMs: 0})).toThrow(RangeError)
    expect(() => createInboxPreResolutionRateLimiter({now, maxTrackedOrigins: 1.5})).toThrow(RangeError)
    expect(
      () => new InboxPreResolutionRateLimiter({} as Parameters<typeof createInboxPreResolutionRateLimiter>[0]),
    ).toThrow(RangeError)
  })
})
