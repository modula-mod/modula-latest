/**
 * Pre-resolution inbox rate limiter (GF node runtime seam, 2026-12-22).
 *
 * The inbox handler (inbox-handler.ts) resolves the frame's claimed
 * origin through the Master-signed directory snapshot (resolvePeer)
 * before the D05 store runs. Resolution is the first expensive,
 * state-touching step an unauthenticated frame can reach: it walks the
 * snapshot, checks manifest digests and builds a key directory. Nothing
 * bounded how often an arbitrary claimed origin could make this node do
 * that work. This module is that bound, intended to run BEFORE
 * resolvePeer, on the claimed origin hint alone:
 *
 * 1. The hint is validated against the exact node-id shape the handler
 *    itself accepts (gf-node:<uuidv7>). Anything else is refused here,
 *    fail-closed: a malformed hint never reaches resolution, never
 *    creates a tracked entry, and never throws — the decision is a
 *    value, not an exception, so a hostile hint cannot crash the seam.
 * 2. A per-origin fixed window caps how many frames one claimed origin
 *    may push through resolution per window, whether or not the origin
 *    turns out to exist. The claim is only a lookup key, never evidence,
 *    so the limit is keyed by the claim exactly as presented.
 * 3. A single global window caps total pre-resolution admissions across
 *    all claimed origins, so rotating claimed origins cannot multiply
 *    the work past the node's overall budget.
 * 4. The per-origin map is hard-capped. Admitting a new origin at the
 *    cap evicts the least-recently-admitted origin, whose window then
 *    restarts on its next frame — a deliberate trade: memory stays
 *    bounded no matter how many distinct origins are claimed, and the
 *    global window still caps the aggregate work an eviction cycle can
 *    cause.
 *
 * Numbers are PROPOSED, not measured — the same caveat as quota.ts.
 * They are constructor parameters so an operator (or a spec revision)
 * can change them in one place; the defaults sit above the D05
 * per-peer delivery quota (10/s sustained, burst 20 in quota.ts)
 * because most admitted frames are still refused later by resolution
 * or by the store's own quota, and this limiter's job is only to stop
 * unbounded pre-resolution work, not to be the delivery quota.
 *
 * Framework-free and pure: no I/O, no imports, no real clock. The
 * caller injects `now` (milliseconds); tests drive time explicitly.
 * A non-finite clock reading fails closed without mutating state,
 * mirroring TokenBucket in quota.ts. Single-process in-memory state,
 * like the v1.0 token bucket; a durable multi-process store is later
 * work and the interface does not change.
 *
 * NOT MOUNTED, on purpose — same standing as inbox-handler.ts. Wiring
 * it into the handler or a route is a separate, later slice.
 */

/**
 * The claimed-origin shape, identical to NODE_ID_PATTERN in
 * inbox-handler.ts: a claim that could never pass the handler's own
 * hint gate is malformed here too, so the two gates cannot drift into
 * admitting different shapes at different layers.
 */
const NODE_ID_PATTERN = /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Default per-origin admissions per window. */
export const INBOX_PRE_RESOLUTION_PER_ORIGIN_LIMIT = 120
/** Default global admissions per window, across all claimed origins. */
export const INBOX_PRE_RESOLUTION_GLOBAL_LIMIT = 1200
/** Default window length, milliseconds. */
export const INBOX_PRE_RESOLUTION_WINDOW_MS = 60_000
/** Default hard cap on simultaneously tracked claimed origins. */
export const INBOX_PRE_RESOLUTION_MAX_TRACKED_ORIGINS = 1024

export type InboxPreResolutionRefusalReason =
  | 'MALFORMED_ORIGIN'
  | 'PER_ORIGIN_LIMIT_EXCEEDED'
  | 'GLOBAL_LIMIT_EXCEEDED'
  | 'CLOCK_UNAVAILABLE'

export type InboxPreResolutionDecision =
  | {allowed: true}
  | {allowed: false; reason: InboxPreResolutionRefusalReason; retryAfterMs: number}

export type InboxPreResolutionRateLimiterOptions = {
  /** Injected clock, milliseconds since any fixed epoch. Required: this module never reads a real clock. */
  now: () => number
  perOriginLimit?: number
  globalLimit?: number
  windowMs?: number
  maxTrackedOrigins?: number
}

type WindowCounter = {
  windowStartMs: number
  count: number
}

function requirePositiveInteger(name: string, value: number): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(name + ' must be a finite positive integer')
  }
  return value
}

function requirePositiveFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(name + ' must be finite and greater than zero')
  }
  return value
}

/** Reset a fixed window in place once it has fully elapsed; a backwards clock never rewinds it. */
function currentWindow(counter: WindowCounter, nowMs: number, windowMs: number): WindowCounter {
  if (nowMs >= counter.windowStartMs + windowMs) {
    return {windowStartMs: nowMs, count: 0}
  }
  return counter
}

export class InboxPreResolutionRateLimiter {
  private readonly now: () => number
  private readonly perOriginLimit: number
  private readonly globalLimit: number
  private readonly windowMs: number
  private readonly maxTrackedOrigins: number
  /** Insertion-ordered: the first key is always the least recently admitted origin. */
  private readonly perOrigin = new Map<string, WindowCounter>()
  private global: WindowCounter | null = null

  constructor(options: InboxPreResolutionRateLimiterOptions) {
    if (typeof options?.now !== 'function') {
      throw new RangeError('InboxPreResolutionRateLimiter requires an injected now() clock')
    }
    this.now = options.now
    this.perOriginLimit = requirePositiveInteger(
      'perOriginLimit',
      options.perOriginLimit ?? INBOX_PRE_RESOLUTION_PER_ORIGIN_LIMIT,
    )
    this.globalLimit = requirePositiveInteger(
      'globalLimit',
      options.globalLimit ?? INBOX_PRE_RESOLUTION_GLOBAL_LIMIT,
    )
    this.windowMs = requirePositiveFinite('windowMs', options.windowMs ?? INBOX_PRE_RESOLUTION_WINDOW_MS)
    this.maxTrackedOrigins = requirePositiveInteger(
      'maxTrackedOrigins',
      options.maxTrackedOrigins ?? INBOX_PRE_RESOLUTION_MAX_TRACKED_ORIGINS,
    )
  }

  /** Number of claimed origins currently tracked (never exceeds maxTrackedOrigins). */
  get trackedOriginCount(): number {
    return this.perOrigin.size
  }

  /**
   * Decide whether one frame carrying this claimed origin hint may
   * proceed to peer resolution. Consumes one per-origin and one global
   * admission only when the frame is admitted; a refused frame spends
   * neither, so refusals cannot be used to burn a victim origin's
   * window or the global window.
   */
  tryAdmit(claimedOriginHint: unknown): InboxPreResolutionDecision {
    // Fail closed on a malformed hint before any state is touched and
    // without throwing: the hint is unauthenticated input by definition.
    if (typeof claimedOriginHint !== 'string' || !NODE_ID_PATTERN.test(claimedOriginHint)) {
      return {allowed: false, reason: 'MALFORMED_ORIGIN', retryAfterMs: 0}
    }
    const nowMs = this.now()
    // Fail closed on a broken clock before mutating state: every window
    // comparison against a non-finite reading is meaningless, and a
    // poisoned window start would blind later finite calls.
    if (!Number.isFinite(nowMs)) {
      return {allowed: false, reason: 'CLOCK_UNAVAILABLE', retryAfterMs: 0}
    }

    const global = currentWindow(this.global ?? {windowStartMs: nowMs, count: 0}, nowMs, this.windowMs)
    if (global.count >= this.globalLimit) {
      return {
        allowed: false,
        reason: 'GLOBAL_LIMIT_EXCEEDED',
        retryAfterMs: Math.max(0, global.windowStartMs + this.windowMs - nowMs),
      }
    }

    const existing = this.perOrigin.get(claimedOriginHint)
    const origin = existing ? currentWindow(existing, nowMs, this.windowMs) : {windowStartMs: nowMs, count: 0}
    if (origin.count >= this.perOriginLimit) {
      return {
        allowed: false,
        reason: 'PER_ORIGIN_LIMIT_EXCEEDED',
        retryAfterMs: Math.max(0, origin.windowStartMs + this.windowMs - nowMs),
      }
    }

    // Admitted: spend both admissions and mark the origin most-recent.
    // Re-inserting an existing key moves it to the newest end of the
    // map, so eviction always takes the least recently admitted origin.
    this.global = {windowStartMs: global.windowStartMs, count: global.count + 1}
    this.perOrigin.delete(claimedOriginHint)
    this.perOrigin.set(claimedOriginHint, {windowStartMs: origin.windowStartMs, count: origin.count + 1})
    if (this.perOrigin.size > this.maxTrackedOrigins) {
      const oldest = this.perOrigin.keys().next().value
      if (oldest !== undefined) this.perOrigin.delete(oldest)
    }
    return {allowed: true}
  }
}

export function createInboxPreResolutionRateLimiter(
  options: InboxPreResolutionRateLimiterOptions,
): InboxPreResolutionRateLimiter {
  return new InboxPreResolutionRateLimiter(options)
}
