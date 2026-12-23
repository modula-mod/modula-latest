import {TRANSPORT_NONCE_RETENTION_MS} from './frame.js'
import {TRANSPORT_NONCE_PATTERN} from './nonce.js'

/**
 * Transport nonce retention / replay-window decision (inbox, GF-D05-01).
 *
 * PURE decision logic only. `nonce.ts` generates a transport nonce and
 * defines its pattern; the durable inbox store
 * (services/greenfield-api/src/federation/inbox-store.ts) applies the
 * 48h retention (`TRANSPORT_NONCE_RETENTION_MS`, frame.ts) directly as
 * SQL: prune rows whose `expires_at <= now`, insert-or-conflict, and a
 * conflict means TRANSPORT_NONCE_REPLAY. That behaviour had no pure
 * decision layer a caller (or a test) could exercise without a
 * database. This module is that layer: given the nonce presented on a
 * frame, the presenting peer, the stored record for that nonce (or
 * null) and an injected clock, it answers exactly one question — may
 * this nonce be accepted, and what must happen to the stored record?
 *
 * This module deliberately does NOT read or write any store, generate
 * a nonce, or verify a frame or envelope. Recording, pruning and the
 * replay rejection itself stay with the inbox store; everything here
 * is decision data.
 *
 * Fail-closed rules, all deliberate:
 * - A malformed presented nonce (not a string, or not matching
 *   `TRANSPORT_NONCE_PATTERN`) throws `TransportNonceRetentionError`;
 *   there is no guessed decision for a nonce that could never have
 *   been issued.
 * - A stored record that is incoherent throws instead of producing a
 *   decision: a record for a different nonce than the one presented, a
 *   record whose `expiresAt` is not exactly `receivedAt +
 *   TRANSPORT_NONCE_RETENTION_MS` (the only expiry the store ever
 *   writes), a record received in the future relative to the injected
 *   clock, non-Date or invalid-Date fields, or an empty peer id. A
 *   store that returns such a row is corrupt or was written by
 *   something else; neither accepting nor replay-refusing on its basis
 *   is safe.
 * - A record still inside its retention window is a replay: the
 *   decision is `replay-refuse` with refusal reason
 *   `TRANSPORT_NONCE_REPLAY`, whoever presents it — the store keys
 *   records by nonce alone, so reuse by a different peer is still
 *   reuse.
 * - The expiry boundary matches the store's prune exactly: at
 *   `now >= expiresAt` the record is prunable and the nonce may be
 *   accepted again (`accept-and-prune`); one millisecond earlier it
 *   is still a replay.
 */

export type TransportNonceRetentionStatus =
  | 'accept-and-record'
  | 'replay-refuse'
  | 'accept-and-prune'

export type TransportNonceRetentionErrorReason = 'MALFORMED_INPUT' | 'INCOHERENT_RECORD'

export class TransportNonceRetentionError extends Error {
  constructor(
    readonly reason: TransportNonceRetentionErrorReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'TransportNonceRetentionError'
  }
}

/**
 * One stored transport nonce record, mirroring the
 * `federation_transport_nonces` row the inbox store writes:
 * (nonce, peer_node_id, received_at, expires_at).
 */
export type TransportNonceRecord = {
  nonce: string
  peerNodeId: string
  receivedAt: Date
  expiresAt: Date
}

export type TransportNonceRetentionDecision = {
  status: TransportNonceRetentionStatus
  nonce: string
  /** The peer presenting the nonce on this frame. */
  peerNodeId: string
  now: string
  /** Set only on `replay-refuse`: the store's replay rejection reason. */
  refusalReason: 'TRANSPORT_NONCE_REPLAY' | null
  /** The stored record's peer, when a record was supplied. */
  recordPeerNodeId: string | null
  recordReceivedAt: string | null
  recordExpiresAt: string | null
  /**
   * True on `accept-and-prune`: the supplied record is past expiry and
   * must be pruned as part of accepting.
   */
  prunable: boolean
  /**
   * On either accept status, the `expiresAt` a fresh record for this
   * acceptance must carry (`now + TRANSPORT_NONCE_RETENTION_MS`);
   * null on `replay-refuse`, where nothing is recorded.
   */
  newRecordExpiresAt: string | null
  retentionMs: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): TransportNonceRetentionError {
  return new TransportNonceRetentionError('MALFORMED_INPUT', message)
}

function incoherent(message: string): TransportNonceRetentionError {
  return new TransportNonceRetentionError('INCOHERENT_RECORD', message)
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime())
}

/**
 * The only expiry a record written at `receivedAt` may carry:
 * `receivedAt + TRANSPORT_NONCE_RETENTION_MS`, exactly as the inbox
 * store computes it. Exported so a future store-side caller reuses
 * the coherence rule instead of re-deriving it.
 */
export function transportNonceExpiryFor(receivedAt: Date): Date {
  if (!isValidDate(receivedAt)) {
    throw malformed('receivedAt must be a valid Date')
  }
  return new Date(receivedAt.getTime() + TRANSPORT_NONCE_RETENTION_MS)
}

/**
 * Decide whether a presented transport nonce may be accepted at an
 * injected instant, given the record stored for it (or null).
 *
 * Boundaries: no record is `accept-and-record`; a record with
 * `now < expiresAt` is `replay-refuse`; a record with
 * `now >= expiresAt` is `accept-and-prune`. Malformed input and
 * incoherent records throw `TransportNonceRetentionError` (fail
 * closed) rather than returning a status a caller could mistake for
 * permission to accept.
 */
export function decideTransportNonceRetention(input: {
  nonce: string
  peerNodeId: string
  record: TransportNonceRecord | null
  now: Date
}): TransportNonceRetentionDecision {
  if (!isPlainRecord(input)) {
    throw malformed('nonce retention decision input must be an object')
  }
  const {nonce, peerNodeId, record, now} = input
  if (typeof nonce !== 'string' || !TRANSPORT_NONCE_PATTERN.test(nonce)) {
    throw malformed('nonce must be a transport nonce string (22 base64url characters)')
  }
  if (typeof peerNodeId !== 'string' || peerNodeId.length === 0) {
    throw malformed('peerNodeId must be a non-empty string')
  }
  if (!isValidDate(now)) {
    throw malformed('now must be a valid Date')
  }
  if (record === undefined) {
    throw malformed('record is required (null when no record is stored for the nonce)')
  }
  const nowMs = now.getTime()
  const base = {
    nonce,
    peerNodeId,
    now: now.toISOString(),
    retentionMs: TRANSPORT_NONCE_RETENTION_MS,
  }
  if (record === null) {
    return {
      ...base,
      status: 'accept-and-record',
      refusalReason: null,
      recordPeerNodeId: null,
      recordReceivedAt: null,
      recordExpiresAt: null,
      prunable: false,
      newRecordExpiresAt: transportNonceExpiryFor(now).toISOString(),
    }
  }
  if (!isPlainRecord(record)) {
    throw incoherent('stored nonce record must be an object')
  }
  if (typeof record.nonce !== 'string' || !TRANSPORT_NONCE_PATTERN.test(record.nonce)) {
    throw incoherent('stored nonce record nonce is not a transport nonce string')
  }
  if (record.nonce !== nonce) {
    throw incoherent(
      `stored nonce record is for nonce ${record.nonce}, not the presented nonce ${nonce}`,
    )
  }
  if (typeof record.peerNodeId !== 'string' || record.peerNodeId.length === 0) {
    throw incoherent('stored nonce record peerNodeId must be a non-empty string')
  }
  if (!isValidDate(record.receivedAt) || !isValidDate(record.expiresAt)) {
    throw incoherent('stored nonce record receivedAt/expiresAt must be valid Dates')
  }
  const receivedMs = record.receivedAt.getTime()
  const expiresMs = record.expiresAt.getTime()
  if (expiresMs !== receivedMs + TRANSPORT_NONCE_RETENTION_MS) {
    throw incoherent(
      `stored nonce record expiry ${record.expiresAt.toISOString()} is not receivedAt + ${TRANSPORT_NONCE_RETENTION_MS}ms retention`,
    )
  }
  if (receivedMs > nowMs) {
    throw incoherent(
      `stored nonce record receivedAt ${record.receivedAt.toISOString()} is in the future at ${now.toISOString()}`,
    )
  }
  const recordFields = {
    recordPeerNodeId: record.peerNodeId,
    recordReceivedAt: record.receivedAt.toISOString(),
    recordExpiresAt: record.expiresAt.toISOString(),
  }
  if (nowMs < expiresMs) {
    return {
      ...base,
      ...recordFields,
      status: 'replay-refuse',
      refusalReason: 'TRANSPORT_NONCE_REPLAY',
      prunable: false,
      newRecordExpiresAt: null,
    }
  }
  return {
    ...base,
    ...recordFields,
    status: 'accept-and-prune',
    refusalReason: null,
    prunable: true,
    newRecordExpiresAt: transportNonceExpiryFor(now).toISOString(),
  }
}
