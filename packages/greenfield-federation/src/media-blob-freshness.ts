import {
  MEDIA_BLOB_MAX_CLOCK_SKEW_MS,
  MEDIA_BLOB_MAX_TTL_MS,
  type SealedMediaBlobHeader,
} from './media-blob.js'

/**
 * Sealed media blob freshness decision (encrypted media).
 *
 * PURE decision logic only — the sender-side pre-flight that
 * media-blob.ts does not have. `sealMediaBlob` stamps a header with
 * `issued_at` / `expires_at` (24h default TTL, 7d maximum) and
 * `openMediaBlob` enforces those fields on the receiving side, but
 * nothing answered the sender's question before a send: is this
 * sealed blob still fresh, should it be re-sealed first, or is it
 * already unusable? This module is that decision — the media
 * analogue of the manifest renewal decision (delivery) and the
 * directory snapshot refresh decision.
 *
 * The decision reads header timing fields only. It takes no keys,
 * performs no decryption, verifies no signature and opens nothing:
 * `blob_id`, `issued_at` and `expires_at` are all it looks at, so it
 * can run anywhere a header is visible without touching key
 * material.
 *
 * Fail-closed rules, all deliberate:
 * - Malformed input throws `MediaBlobFreshnessError`: unparseable or
 *   non-string timestamps, an empty blob id, an invalid clock, or a
 *   renewal window that is not a non-negative safe integer.
 * - A TTL-incoherent header throws: `expires_at` not after
 *   `issued_at`, or a lifetime above `MEDIA_BLOB_MAX_TTL_MS` — the
 *   same coherence `openMediaBlob` enforces on receipt. A header
 *   that could never be opened must not be called fresh here.
 * - A blob issued further in the future than the tolerated clock
 *   skew (`MEDIA_BLOB_MAX_CLOCK_SKEW_MS`, the same bound
 *   `openMediaBlob` applies) is `not-yet-valid`: a receiver would
 *   reject it, so the sender must wait or re-seal, never send. An
 *   `issued_at` inside the skew is tolerated exactly as the receiver
 *   tolerates it.
 * - Expiry is a refusal, not a grace period: at or after
 *   `expires_at` the status is `expired` (the receiver's boundary is
 *   the same: a blob is expired once `expires_at` is reached).
 * - The renewal window edge is inclusive: a blob expiring exactly
 *   one window from `now` is already `renewal-due` — re-seal before
 *   sending, so the blob does not expire in flight.
 */

export type MediaBlobFreshnessStatus = 'fresh' | 'renewal-due' | 'expired' | 'not-yet-valid'

export type MediaBlobFreshnessAction =
  | 'send'
  | 'reseal-before-send'
  | 'refuse-expired'
  | 'wait-until-valid'

export type MediaBlobFreshnessErrorReason = 'MALFORMED_INPUT' | 'TTL_INCOHERENT'

export class MediaBlobFreshnessError extends Error {
  constructor(
    readonly reason: MediaBlobFreshnessErrorReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'MediaBlobFreshnessError'
  }
}

/** The header fields the freshness decision reads — nothing else. */
export type MediaBlobFreshnessHeader = Pick<
  SealedMediaBlobHeader,
  'blob_id' | 'issued_at' | 'expires_at'
>

export type MediaBlobFreshnessDecision = {
  status: MediaBlobFreshnessStatus
  action: MediaBlobFreshnessAction
  blobId: string
  issuedAt: string
  expiresAt: string
  now: string
  /** Milliseconds from `now` to `expires_at`; negative once expired. */
  msUntilExpiry: number
  renewalWindowMs: number
  /** ISO timestamp at which this blob enters its renewal window. */
  renewalDueAt: string
  maxClockSkewMs: number
  maxTtlMs: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): MediaBlobFreshnessError {
  return new MediaBlobFreshnessError('MALFORMED_INPUT', message)
}

/**
 * Decide the freshness of one sealed media blob at an injected
 * instant, from its header timing fields alone.
 *
 * Boundaries: `issued_at - now > MEDIA_BLOB_MAX_CLOCK_SKEW_MS` is
 * `not-yet-valid`; `now >= expires_at` is `expired`;
 * `expires_at - now <= renewalWindowMs` is `renewal-due`; anything
 * earlier is `fresh`. Malformed input and TTL-incoherent headers
 * throw `MediaBlobFreshnessError` (fail closed) rather than
 * returning a status a caller could mistake for permission to send.
 */
export function decideMediaBlobFreshness(input: {
  header: MediaBlobFreshnessHeader
  now: Date
  renewalWindowMs: number
}): MediaBlobFreshnessDecision {
  if (!isPlainRecord(input)) {
    throw malformed('media blob freshness input must be an object')
  }
  const {header, now, renewalWindowMs} = input
  if (!isPlainRecord(header)) {
    throw malformed('header must be an object')
  }
  if (typeof header.blob_id !== 'string' || header.blob_id.length === 0) {
    throw malformed('header blob_id must be a non-empty string')
  }
  if (typeof header.issued_at !== 'string' || typeof header.expires_at !== 'string') {
    throw malformed('header issued_at/expires_at must be ISO 8601 timestamp strings')
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw malformed('now must be a valid Date')
  }
  if (!Number.isSafeInteger(renewalWindowMs) || renewalWindowMs < 0) {
    throw malformed('renewalWindowMs must be a non-negative safe integer number of milliseconds')
  }
  const issuedMs = new Date(header.issued_at).getTime()
  const expiresMs = new Date(header.expires_at).getTime()
  if (Number.isNaN(issuedMs) || Number.isNaN(expiresMs)) {
    throw malformed('header issued_at/expires_at must be ISO 8601 timestamps')
  }
  if (expiresMs <= issuedMs) {
    throw new MediaBlobFreshnessError(
      'TTL_INCOHERENT',
      `header expires_at ${header.expires_at} is not after issued_at ${header.issued_at}`,
    )
  }
  if (expiresMs - issuedMs > MEDIA_BLOB_MAX_TTL_MS) {
    throw new MediaBlobFreshnessError(
      'TTL_INCOHERENT',
      `header lifetime ${expiresMs - issuedMs}ms exceeds the maximum ${MEDIA_BLOB_MAX_TTL_MS}ms`,
    )
  }
  const nowMs = now.getTime()
  const msUntilExpiry = expiresMs - nowMs
  const status: MediaBlobFreshnessStatus =
    issuedMs - nowMs > MEDIA_BLOB_MAX_CLOCK_SKEW_MS
      ? 'not-yet-valid'
      : msUntilExpiry <= 0
        ? 'expired'
        : msUntilExpiry <= renewalWindowMs
          ? 'renewal-due'
          : 'fresh'
  const action: MediaBlobFreshnessAction =
    status === 'fresh'
      ? 'send'
      : status === 'renewal-due'
        ? 'reseal-before-send'
        : status === 'expired'
          ? 'refuse-expired'
          : 'wait-until-valid'
  return {
    status,
    action,
    blobId: header.blob_id,
    issuedAt: header.issued_at,
    expiresAt: header.expires_at,
    now: now.toISOString(),
    msUntilExpiry,
    renewalWindowMs,
    renewalDueAt: new Date(expiresMs - renewalWindowMs).toISOString(),
    maxClockSkewMs: MEDIA_BLOB_MAX_CLOCK_SKEW_MS,
    maxTtlMs: MEDIA_BLOB_MAX_TTL_MS,
  }
}
