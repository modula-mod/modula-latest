import {describe, expect, it} from 'vitest'
import {TokenBucket} from '@modula/greenfield-federation-delivery'

/**
 * Federation inbox quota (D05-7). tryConsume spends exactly one token and
 * refill is capped at capacity, so a capacity below one can never admit a
 * delivery however long the peer waits. Accepting it would turn a
 * misconfiguration into a silent permanent rate limit; the constructor
 * must refuse it, like the other unusable configurations. Pure tests, no
 * database, no peers.
 */

describe('federation quota bucket capacity', () => {
  it('refuses a finite capacity below one token', () => {
    for (const capacity of [Number.MIN_VALUE, 0.25, 0.5, 0.999999]) {
      expect(() => new TokenBucket(capacity, 10, 0)).toThrow(RangeError)
    }
  })

  it('keeps a capacity of exactly one usable and refilling', () => {
    const bucket = new TokenBucket(1, 1, 0)
    expect(bucket.tryConsume(0)).toBe(true)
    expect(bucket.tryConsume(0)).toBe(false)
    expect(bucket.tryConsume(1000)).toBe(true)
  })

  it('keeps fractional capacities of one or more and the production burst usable', () => {
    const fractional = new TokenBucket(1.5, 1, 0)
    expect(fractional.tryConsume(0)).toBe(true)
    expect(fractional.tryConsume(0)).toBe(false)
    expect(fractional.tryConsume(500)).toBe(true)

    const burst = new TokenBucket(20, 10, 0)
    for (let i = 0; i < 20; i += 1) expect(burst.tryConsume(0)).toBe(true)
    expect(burst.tryConsume(0)).toBe(false)
  })
})
