/**
 * Quotas and rate limits (GF-D05-01, decision D05-7).
 *
 * D01 requires per-peer quotas but sets no numbers; the only number in the
 * specs is max_envelope_bytes (default 1,048,576). The numbers below are
 * PROPOSED, not measured — the review must sanity-check them, and presenting
 * them as measured would be a defect (scope U11). They are constants so a
 * spec revision can change them in one place.
 *
 * Enforcement order on the receiver (AC6): frame size, then quota, then
 * nonce, then payload binding, then envelope verification. The expensive
 * work (signature verification) never runs for a refused request.
 */

/** Sustained deliveries per second, per peer. */
export const DELIVERY_RATE_PER_SECOND = 10
/** Burst allowance per peer (token-bucket capacity). */
export const DELIVERY_BURST = 20
/** Max concurrent in-flight deliveries to one peer (sender-side). */
export const DELIVERY_MAX_CONCURRENT_PER_PEER = 4
/** Ack wait per POST attempt, ms (matches the SSRF default timeout). */
export const ACK_TIMEOUT_MS = 10_000
/** Max bytes accepted in a delivery response (acks are small). */
export const DELIVERY_RESPONSE_MAX_BYTES = 64 * 1024

/**
 * Token bucket with an injectable clock (tests drive time explicitly).
 * Single-process in v1.0: the receiver keeps one bucket per peer node id
 * in memory. A durable, multi-process quota store is D06 work; the bucket
 * is the enforcement point either way, and the interface does not change.
 */
export class TokenBucket {
  private tokens: number
  private lastRefillMs: number

  constructor(
    readonly capacity: number,
    readonly refillPerSecond: number,
    nowMs: number = Date.now(),
  ) {
    this.tokens = capacity
    this.lastRefillMs = nowMs
  }

  /** Consume one token if available; false when the bucket is empty. */
  tryConsume(nowMs: number = Date.now()): boolean {
    const elapsedMs = Math.max(0, nowMs - this.lastRefillMs)
    this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.refillPerSecond)
    this.lastRefillMs = nowMs
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}
