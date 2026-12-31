import {
  DELIVERY_BURST,
  DELIVERY_MAX_CONCURRENT_PER_PEER,
  DELIVERY_RATE_PER_SECOND,
  DELIVERY_RESPONSE_MAX_BYTES,
} from './quota.js'
import type {DirectoryRecordStatus} from './peer.js'

/**
 * Delivery admission decision (sender / receiver quota gate, GF-D05-01).
 *
 * PURE decision logic only. quota.ts defines the per-peer delivery
 * numbers (DELIVERY_RATE_PER_SECOND sustained, DELIVERY_BURST token
 * bucket capacity, DELIVERY_MAX_CONCURRENT_PER_PEER in-flight cap and
 * DELIVERY_RESPONSE_MAX_BYTES byte ceiling) and the single-process
 * TokenBucket that enforces them by mutation; quota-store.ts claims a
 * token atomically from the durable store. Neither gives a caller a
 * pure answer to the admission question over an already-observed
 * snapshot: given how many tokens a peer bucket currently holds, how
 * many deliveries to that peer are already in flight, how large the
 * envelope to deliver is, and what status the peer currently holds,
 * may this delivery proceed right now? This module is that layer.
 *
 * This module deliberately does NOT consume a token, mutate a bucket,
 * read or write any store, claim quota, start or track a delivery, or
 * resolve or verify a peer. Spending the token, recording the
 * in-flight delivery and acting on a refusal stay with the quota
 * store, the TokenBucket and the delivery engine; everything here is
 * decision data over a snapshot the caller already observed.
 *
 * Decision order, deliberate and matching the existing enforcement
 * order (peer resolution and trust gating first in peer.ts, then
 * frame size, then quota, then the concurrency bound the delivery
 * engine checks after its quota claim):
 * - A peer whose status is not certified is refuse-peer: only a
 *   certified peer accepts delivery (the peer.ts trust rule), whoever
 *   the other counters favour.
 * - An envelope larger than DELIVERY_RESPONSE_MAX_BYTES is
 *   refuse-oversize; exactly at the byte ceiling is admitted past
 *   this gate.
 * - Fewer than one available token is refuse-rate, with an exact
 *   retryAfterMs: the time the bucket, refilling at
 *   DELIVERY_RATE_PER_SECOND, needs to regrow the missing fraction of
 *   the one token a delivery spends (the TokenBucket spend rule in
 *   quota.ts). Exactly one token is exactly sufficient.
 * - An in-flight count already at DELIVERY_MAX_CONCURRENT_PER_PEER is
 *   refuse-concurrency; one below the cap is admitted past this gate.
 * - Only a snapshot that passes every gate is admit.
 *
 * Fail-closed rules, all deliberate:
 * - Malformed input throws DeliveryAdmissionError with reason
 *   MALFORMED_INPUT: a non-object input or snapshot, an empty peer id,
 *   an invalid injected clock, a missing snapshot field, or a counter
 *   that is not a number at all. There is no guessed decision for a
 *   snapshot that was never coherently observed.
 * - An incoherent snapshot throws DeliveryAdmissionError with reason
 *   INCOHERENT_SNAPSHOT instead of producing a decision: a negative or
 *   non-finite counter, a non-integer in-flight count or envelope
 *   size, an available-token count above DELIVERY_BURST (the bucket
 *   refill is capped at capacity, so no real bucket can hold more),
 *   an in-flight count above DELIVERY_MAX_CONCURRENT_PER_PEER (the
 *   concurrency gate can never have admitted that many), a zero-byte
 *   envelope (no delivery frame is empty), or a peer status outside
 *   the directory record statuses defined in peer.ts. A snapshot like
 *   that was not produced by the real bucket, store or directory;
 *   neither admitting nor refusing on its basis is safe.
 */

export type DeliveryAdmissionStatus =
  | 'admit'
  | 'refuse-rate'
  | 'refuse-concurrency'
  | 'refuse-oversize'
  | 'refuse-peer'

export type DeliveryAdmissionRefusalReason =
  | 'DELIVERY_RATE_LIMITED'
  | 'DELIVERY_CONCURRENCY_LIMITED'
  | 'DELIVERY_OVERSIZED'
  | 'PEER_NOT_CERTIFIED'

export type DeliveryAdmissionErrorReason = 'MALFORMED_INPUT' | 'INCOHERENT_SNAPSHOT'

export class DeliveryAdmissionError extends Error {
  constructor(
    readonly reason: DeliveryAdmissionErrorReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'DeliveryAdmissionError'
  }
}

/**
 * One observed per-peer snapshot, as read from the peer token bucket
 * (or its durable store row), the delivery engine in-flight map and
 * the peer directory record. Plain observation data; this module
 * never mutates it.
 */
export type DeliveryAdmissionSnapshot = {
  /** Tokens currently available in the peer bucket (fractional, as refilled). */
  availableTokens: number
  /** Deliveries to this peer already in flight. */
  inFlightCount: number
  /** Size in bytes of the envelope proposed for delivery. */
  envelopeBytes: number
  /** The peer current directory status (peer.ts DirectoryRecordStatus). */
  peerStatus: DirectoryRecordStatus
}

export type DeliveryAdmissionDecision = {
  status: DeliveryAdmissionStatus
  peerNodeId: string
  now: string
  availableTokens: number
  inFlightCount: number
  envelopeBytes: number
  peerStatus: DirectoryRecordStatus
  /** Set on every refusal status; null on admit. */
  refusalReason: DeliveryAdmissionRefusalReason | null
  /**
   * Set only on refuse-rate: exact milliseconds until the bucket
   * regrows the missing fraction of one token at
   * DELIVERY_RATE_PER_SECOND. Null on every other status.
   */
  retryAfterMs: number | null
  /**
   * On admit, the tokens that would remain after the one token this
   * delivery spends (availableTokens - 1); null on every refusal,
   * where nothing is spent.
   */
  tokensAfterAdmission: number | null
  ratePerSecond: number
  burst: number
  maxConcurrentPerPeer: number
  maxEnvelopeBytes: number
}

const KNOWN_PEER_STATUSES: readonly string[] = [
  'pending',
  'certified',
  'suspended',
  'revoked',
  'retired',
]

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): DeliveryAdmissionError {
  return new DeliveryAdmissionError('MALFORMED_INPUT', message)
}

function incoherent(message: string): DeliveryAdmissionError {
  return new DeliveryAdmissionError('INCOHERENT_SNAPSHOT', message)
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime())
}

/**
 * Exact milliseconds until a bucket holding availableTokens regrows
 * the one token a delivery spends, refilling at
 * DELIVERY_RATE_PER_SECOND: zero when a full token is already
 * available, otherwise the missing fraction of a token divided by
 * the refill rate, rounded up so a caller never retries before the
 * token exists. Exported so a future caller reuses the computation
 * instead of re-deriving it.
 */
export function deliveryRetryAfterMs(availableTokens: number): number {
  if (typeof availableTokens !== 'number') {
    throw malformed('availableTokens must be a number')
  }
  if (!Number.isFinite(availableTokens) || availableTokens < 0) {
    throw incoherent('availableTokens must be finite and non-negative')
  }
  if (availableTokens >= 1) return 0
  // The epsilon keeps floating point dust in the refill arithmetic
  // (for example 0.99 tokens leaving 1.0000000001ms) from rounding a
  // mathematically whole millisecond up to the next one.
  return Math.ceil(((1 - availableTokens) / DELIVERY_RATE_PER_SECOND) * 1000 - 1e-9)
}

/**
 * Decide whether one delivery to a peer may proceed at an injected
 * instant, given the observed per-peer snapshot. See the module doc
 * comment for the decision order and the fail-closed rules. Malformed
 * input and incoherent snapshots throw DeliveryAdmissionError (fail
 * closed) rather than returning a status a caller could mistake for
 * permission to deliver.
 */
export function decideDeliveryAdmission(input: {
  peerNodeId: string
  snapshot: DeliveryAdmissionSnapshot
  now: Date
}): DeliveryAdmissionDecision {
  if (!isPlainRecord(input)) {
    throw malformed('delivery admission decision input must be an object')
  }
  const {peerNodeId, snapshot, now} = input
  if (typeof peerNodeId !== 'string' || peerNodeId.length === 0) {
    throw malformed('peerNodeId must be a non-empty string')
  }
  if (!isValidDate(now)) {
    throw malformed('now must be a valid Date')
  }
  if (snapshot === undefined) {
    throw malformed('snapshot is required')
  }
  if (!isPlainRecord(snapshot)) {
    throw incoherent('snapshot must be an object')
  }
  const {availableTokens, inFlightCount, envelopeBytes, peerStatus} = snapshot
  if (
    typeof availableTokens !== 'number' ||
    typeof inFlightCount !== 'number' ||
    typeof envelopeBytes !== 'number'
  ) {
    throw malformed('snapshot availableTokens, inFlightCount and envelopeBytes must be numbers')
  }
  if (typeof peerStatus !== 'string') {
    throw malformed('snapshot peerStatus must be a string')
  }
  if (!KNOWN_PEER_STATUSES.includes(peerStatus)) {
    throw incoherent('snapshot peerStatus is not a known directory record status: ' + peerStatus)
  }
  if (!Number.isFinite(availableTokens) || availableTokens < 0) {
    throw incoherent('snapshot availableTokens must be finite and non-negative')
  }
  if (availableTokens > DELIVERY_BURST) {
    throw incoherent(
      'snapshot availableTokens ' +
        String(availableTokens) +
        ' exceeds the token bucket capacity ' +
        String(DELIVERY_BURST),
    )
  }
  if (!Number.isFinite(inFlightCount) || !Number.isInteger(inFlightCount) || inFlightCount < 0) {
    throw incoherent('snapshot inFlightCount must be a finite non-negative integer')
  }
  if (inFlightCount > DELIVERY_MAX_CONCURRENT_PER_PEER) {
    throw incoherent(
      'snapshot inFlightCount ' +
        String(inFlightCount) +
        ' exceeds the per-peer concurrency cap ' +
        String(DELIVERY_MAX_CONCURRENT_PER_PEER),
    )
  }
  if (!Number.isFinite(envelopeBytes) || !Number.isInteger(envelopeBytes) || envelopeBytes < 0) {
    throw incoherent('snapshot envelopeBytes must be a finite non-negative integer')
  }
  if (envelopeBytes === 0) {
    throw incoherent('snapshot envelopeBytes is zero; no delivery frame is empty')
  }
  const base = {
    peerNodeId,
    now: now.toISOString(),
    availableTokens,
    inFlightCount,
    envelopeBytes,
    peerStatus: peerStatus as DirectoryRecordStatus,
    ratePerSecond: DELIVERY_RATE_PER_SECOND,
    burst: DELIVERY_BURST,
    maxConcurrentPerPeer: DELIVERY_MAX_CONCURRENT_PER_PEER,
    maxEnvelopeBytes: DELIVERY_RESPONSE_MAX_BYTES,
  }
  if (peerStatus !== 'certified') {
    return {
      ...base,
      status: 'refuse-peer',
      refusalReason: 'PEER_NOT_CERTIFIED',
      retryAfterMs: null,
      tokensAfterAdmission: null,
    }
  }
  if (envelopeBytes > DELIVERY_RESPONSE_MAX_BYTES) {
    return {
      ...base,
      status: 'refuse-oversize',
      refusalReason: 'DELIVERY_OVERSIZED',
      retryAfterMs: null,
      tokensAfterAdmission: null,
    }
  }
  if (availableTokens < 1) {
    return {
      ...base,
      status: 'refuse-rate',
      refusalReason: 'DELIVERY_RATE_LIMITED',
      retryAfterMs: deliveryRetryAfterMs(availableTokens),
      tokensAfterAdmission: null,
    }
  }
  if (inFlightCount >= DELIVERY_MAX_CONCURRENT_PER_PEER) {
    return {
      ...base,
      status: 'refuse-concurrency',
      refusalReason: 'DELIVERY_CONCURRENCY_LIMITED',
      retryAfterMs: null,
      tokensAfterAdmission: null,
    }
  }
  return {
    ...base,
    status: 'admit',
    refusalReason: null,
    retryAfterMs: null,
    tokensAfterAdmission: availableTokens - 1,
  }
}
