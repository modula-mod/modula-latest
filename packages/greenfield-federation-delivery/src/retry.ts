/**
 * Retry policy (GF-D05-01, decision D05-5 / U7).
 *
 * Ack timeout 10s per attempt; at most 5 attempts; exponential backoff
 * 1s, 2s, 4s, 8s, 16s (proposed, not measured — same caveat as the quota
 * numbers). Only transport failures (no response, 5xx, ack timeout, ack
 * mismatch, quota/oversize refusals) are retried. A receiver rejection
 * that proves OUR envelope is bad (bad signature, bad digest, bad payload
 * binding, ineligible, expired) is terminal: retrying cannot fix it, so
 * the envelope goes straight to dead letters.
 *
 * EVENT_REPLAY is not a failure at all: the receiver already has the
 * envelope, so the sender marks it acked (idempotent delivery).
 *
 * The wire reason, not the HTTP status alone, carries that distinction:
 * a known terminal reason dead-letters even on a 5xx, and a known
 * retryable reason retries even on a 4xx. Receiver-side directory
 * failures therefore need their own retryable reasons
 * (DIRECTORY_STALE / DIRECTORY_UNAVAILABLE / DIRECTORY_INCONSISTENT) and
 * must never reuse envelope-terminal reasons such as EXPIRED or
 * BAD_SIGNATURE for a snapshot this node has not refreshed.
 * The delivery engine applies these predicates first, then treats an
 * unknown 4xx as terminal and anything else as retryable.
 */

export const DELIVERY_MAX_ATTEMPTS = 5
export const DELIVERY_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000] as const

/** Milliseconds to wait before attempt N (1-based) after a retryable failure, or null when exhausted. */
export function backoffMsForAttempt(attempt: number): number | null {
  if (attempt < 1 || attempt >= DELIVERY_MAX_ATTEMPTS) return null
  return DELIVERY_BACKOFF_MS[attempt - 1] ?? null
}

/**
 * Receiver rejection reasons retrying cannot fix: never retry. These prove
 * the sender's envelope is bad.
 *
 * Peer-state refusals (UNKNOWN_PEER / PEER_NOT_TRUSTED / PEER_REVOKED /
 * PEER_RETIRED) are deliberately NOT here. A non-200 refusal body is
 * unsigned — unlike the signed 200 ack it is bound to neither the peer
 * key, a signed directory document, nor the transport nonce — and the
 * receiver state behind it is mutable (a directory snapshot is accepted
 * for up to 24 hours, so unknown/pending can simply predate registration
 * or certification). Reason-first terminal treatment would let that
 * assertion dead-letter, and cascade the aggregate, on any non-200.
 * They are not flipped to the retryable list either: five attempts with
 * second-scale backoff can exhaust long before a snapshot refreshes, so
 * they need refresh-aware deferral, or an authenticated refusal, as its
 * own decided policy. Until then they keep the engine's pre-existing
 * status fallback, which is a known residual, not a fix.
 */
export const TERMINAL_REJECTION_REASONS = [
  'MALFORMED',
  'UNSUPPORTED_VERSION',
  'NODE_MISMATCH',
  'UNKNOWN_KEY',
  'WRONG_KEY_PURPOSE',
  'KEY_REVOKED',
  'KEY_ROTATED_EXPIRED',
  'BAD_SIGNATURE',
  'DIGEST_MISMATCH',
  'EXPIRED',
  'BAD_PRIVACY',
  'NOT_ELIGIBLE',
  'PAYLOAD_DIGEST_MISMATCH',
  'PAYLOAD_SIGNATURE_INVALID',
] as const

export type TerminalRejectionReason = (typeof TERMINAL_REJECTION_REASONS)[number]

export function isTerminalRejectionReason(reason: string): boolean {
  return (TERMINAL_REJECTION_REASONS as readonly string[]).includes(reason)
}

/** Receiver rejection reasons that are transient: safe to retry. */
export const RETRYABLE_REJECTION_REASONS = [
  'OVERSIZED',
  'QUOTA_EXCEEDED',
  'TRANSPORT_NONCE_REPLAY',
  'SEQUENCE_GAP',
  // Receiver-side directory/identity state, not a verdict on the envelope.
  'DIRECTORY_STALE',
  'DIRECTORY_UNAVAILABLE',
  'DIRECTORY_INCONSISTENT',
  'PEER_SUSPENDED',
  'NODE_IDENTITY_EXPIRED',
  // The edge deadline (inbox-http.ts): the body was slow, not bad.
  'BODY_TIMEOUT',
  // The receiver's own store/handler failure, answered "retry" on the
  // wire: a verdict on that node, never on the envelope.
  'INTERNAL',
] as const

export function isRetryableRejectionReason(reason: string): boolean {
  return (RETRYABLE_REJECTION_REASONS as readonly string[]).includes(reason)
}
