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
    // tryConsume spends exactly one token and refill is capped at
    // capacity, so a capacity below one could never admit a delivery:
    // refuse the misconfiguration instead of rate-limiting a peer forever.
    if (!Number.isFinite(capacity) || capacity < 1) {
      throw new RangeError('TokenBucket capacity must be finite and at least one token')
    }
    if (!Number.isFinite(refillPerSecond) || refillPerSecond < 0) {
      throw new RangeError('TokenBucket refillPerSecond must be finite and non-negative')
    }
    if (!Number.isFinite(nowMs)) {
      throw new RangeError('TokenBucket nowMs must be finite')
    }
    this.tokens = capacity
    this.lastRefillMs = nowMs
  }

  /** Consume one token if available; false when the bucket is empty. */
  tryConsume(nowMs: number = Date.now()): boolean {
    // Fail closed before mutating state: a non-finite clock must neither
    // spend a token nor poison the refill mark for later finite calls.
    if (!Number.isFinite(nowMs)) return false
    const elapsedMs = Math.max(0, nowMs - this.lastRefillMs)
    if (elapsedMs > 0 && this.refillPerSecond > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.refillPerSecond)
    }
    // Never move the refill mark backwards, or a backwards clock could
    // earn the same interval twice. Tokens already present may still spend.
    this.lastRefillMs = Math.max(this.lastRefillMs, nowMs)
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}
