import {DELIVERY_MAX_ATTEMPTS, isRetryableRejectionReason, isTerminalRejectionReason} from './retry.js'

/**
 * Ack-to-delivery matching verdict (sender side, GF-D05-01).
 *
 * PURE decision logic only. ack.ts builds and verifies a signed
 * delivery acknowledgement: verifyAck proves the ack was signed by
 * the receiver node's NODE_IDENTITY key and binds it to an event, a
 * receiver node and a transport nonce (the AckExpectation triple).
 * retry.ts classifies receiver rejection reasons as terminal or
 * retryable. What neither module answers is the sender-side
 * bookkeeping question that follows a verified ack: does THIS ack
 * settle THIS outstanding delivery attempt, and if not, why not?
 * That question had no pure layer a caller (or a test) could
 * exercise without a delivery engine and a store. This module is
 * that layer: given the outstanding attempt (envelope id, envelope
 * digest, attempt number, sent-at and ack deadline), the verified
 * ack fields for the ack being matched, whether the attempt is
 * already settled, and an injected clock, it returns exactly one
 * verdict.
 *
 * This module deliberately does NOT verify an ack signature or key
 * (that stays with verifyAck in ack.ts), read or write any outbox
 * or delivery store, mark anything delivered or dead-lettered,
 * schedule or cancel a retry (retry.ts owns the policy numbers),
 * or perform any I/O. Recording the settlement this verdict
 * describes stays with the caller; everything here is decision
 * data.
 *
 * Verdict rules, in the order they are applied:
 * - No outstanding attempt (attempt is null) is
 *   unknown-envelope: a verified ack for an envelope this sender
 *   has no outstanding attempt for settles nothing.
 * - A digest or attempt-number mismatch between the ack and the
 *   outstanding attempt (including an ack naming a different
 *   envelope id than the outstanding attempt) is
 *   digest-or-attempt-mismatch: the ack answers a different
 *   attempt (or a different envelope body) than the one
 *   outstanding, so it settles nothing. This verdict is a status,
 *   not a throw, so the caller can log the exact mismatched
 *   fields; it never settles.
 * - An attempt that is already settled is duplicate: a second
 *   matching ack changes nothing and settles nothing again.
 * - An ack received after the attempt ack deadline is
 *   late-after-deadline: it arrived too late to settle this
 *   attempt. The deadline boundary is inclusive: an ack received
 *   exactly at the deadline settles; one millisecond later it is
 *   late.
 * - Otherwise a received ack is settles-delivered, and an ack
 *   carrying a terminal rejection reason from retry.ts
 *   (TERMINAL_REJECTION_REASONS) is
 *   settles-terminally-rejected: retrying cannot fix the
 *   envelope, so the attempt settles into dead letters rather
 *   than delivery.
 *
 * Fail-closed rules, all deliberate (thrown, never a verdict):
 * - Malformed input throws AckMatchingError with reason
 *   MALFORMED_INPUT: a non-object input, an empty envelope id, a
 *   digest that is not a SHA-256 hex string, an attempt number
 *   that is not a safe integer in 1..DELIVERY_MAX_ATTEMPTS, a
 *   non-boolean alreadySettled flag, an ack status other than
 *   received or rejected, or a non-Date / invalid-Date field.
 * - Incoherent attempt data throws with reason
 *   INCOHERENT_ATTEMPT: an ack deadline at or before the
 *   attempt sent-at (no window in which an ack could ever be on
 *   time), or an attempt sent-at in the future relative to the
 *   injected clock.
 * - Incoherent ack data throws with reason INCOHERENT_ACK: an
 *   ack received-at in the future relative to the injected
 *   clock, an ack received-at before the attempt was sent, a
 *   received ack carrying a rejection reason, a rejected ack
 *   carrying no rejection reason, or a rejected ack whose reason
 *   is retryable or unknown in the retry.ts vocabulary — a
 *   retryable rejection by definition does not settle an
 *   attempt, so presenting one as a settling ack is a caller
 *   bug this verdict refuses to guess at.
 */

export type AckMatchingStatus =
  | 'settles-delivered'
  | 'settles-terminally-rejected'
  | 'duplicate'
  | 'unknown-envelope'
  | 'digest-or-attempt-mismatch'
  | 'late-after-deadline'

export type AckMatchingErrorReason = 'MALFORMED_INPUT' | 'INCOHERENT_ATTEMPT' | 'INCOHERENT_ACK'

export class AckMatchingError extends Error {
  constructor(
    readonly reason: AckMatchingErrorReason,
    message: string,
  ) {
    super(`${reason}: ${message}`)
    this.name = 'AckMatchingError'
  }
}

/**
 * One outstanding delivery attempt, as the sender's delivery
 * bookkeeping records it: the envelope sent, the attempt number
 * (1-based, bounded by DELIVERY_MAX_ATTEMPTS in retry.ts), when
 * it was sent and the deadline by which its ack must be received
 * for the ack to settle this attempt.
 */
export type AckMatchingAttempt = {
  envelopeId: string
  /** Lowercase hex SHA-256 digest of the envelope, as in envelope.ts. */
  digest: string
  attempt: number
  sentAt: Date
  ackDeadline: Date
}

/**
 * The fields of an already-verified ack that this verdict matches
 * on. Verification (signature, key purpose, event / receiver /
 * transport-nonce binding) has already happened in verifyAck
 * (ack.ts); these fields are its result, re-expressed against the
 * outstanding attempt: which envelope and digest the ack names,
 * which attempt number it answers, when the receiver received
 * the frame, and whether the receiver accepted it (status
 * received, mirroring FederationAck status) or rejected it with
 * a reason from the retry.ts vocabulary.
 */
export type AckMatchingAck = {
  envelopeId: string
  /** Lowercase hex SHA-256 digest the ack names for the envelope. */
  digest: string
  attempt: number
  receivedAt: Date
  status: 'received' | 'rejected'
  /** Set only on a rejected ack; null on a received ack. */
  rejectionReason: string | null
}

export type AckMatchingVerdict = {
  status: AckMatchingStatus
  /** The outstanding attempt envelope id, or the ack envelope id on unknown-envelope. */
  envelopeId: string
  /** The outstanding attempt envelope id; null on unknown-envelope. */
  attemptEnvelopeId: string | null
  ackEnvelopeId: string
  /** The outstanding attempt digest; null on unknown-envelope. */
  digest: string | null
  ackDigest: string
  /** The outstanding attempt number; null on unknown-envelope. */
  attempt: number | null
  ackAttempt: number
  sentAt: string | null
  ackDeadline: string | null
  ackReceivedAt: string
  now: string
  alreadySettled: boolean
  /** True only on the two settles statuses: this ack settles the attempt. */
  settles: boolean
  /** Set only on settles-terminally-rejected: the terminal reason from retry.ts. */
  rejectionReason: string | null
  /** Which binding fields mismatched; empty unless digest-or-attempt-mismatch. */
  mismatchFields: readonly ('digest' | 'attempt')[]
  /** Milliseconds the ack arrived after the deadline; null unless late-after-deadline. */
  lateByMs: number | null
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(message: string): AckMatchingError {
  return new AckMatchingError('MALFORMED_INPUT', message)
}

function incoherentAttempt(message: string): AckMatchingError {
  return new AckMatchingError('INCOHERENT_ATTEMPT', message)
}

function incoherentAck(message: string): AckMatchingError {
  return new AckMatchingError('INCOHERENT_ACK', message)
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime())
}

function requireEnvelopeId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw malformed(`${field} must be a non-empty string`)
  }
  return value
}

function requireDigest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw malformed(`${field} must be a SHA-256 hex string (64 lowercase hex characters)`)
  }
  return value
}

function requireAttemptNumber(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > DELIVERY_MAX_ATTEMPTS) {
    throw malformed(
      `${field} must be a safe integer between 1 and ${DELIVERY_MAX_ATTEMPTS} (DELIVERY_MAX_ATTEMPTS)`,
    )
  }
  return value as number
}

/**
 * Match a verified ack against the outstanding delivery attempt it
 * claims to answer, at an injected instant.
 *
 * Returns exactly one AckMatchingStatus (see the module doc for
 * the rule order). Malformed input and incoherent attempt or ack
 * data throw AckMatchingError (fail closed) rather than returning
 * a status a caller could mistake for a settlement.
 */
export function decideAckMatching(input: {
  attempt: AckMatchingAttempt | null
  ack: AckMatchingAck
  alreadySettled: boolean
  now: Date
}): AckMatchingVerdict {
  if (!isPlainRecord(input)) {
    throw malformed('ack matching input must be an object')
  }
  const {attempt, ack, alreadySettled, now} = input
  if (attempt === undefined) {
    throw malformed('attempt is required (null when no attempt is outstanding for the envelope)')
  }
  if (!isPlainRecord(ack)) {
    throw malformed('ack must be an object')
  }
  if (typeof alreadySettled !== 'boolean') {
    throw malformed('alreadySettled must be a boolean')
  }
  if (!isValidDate(now)) {
    throw malformed('now must be a valid Date')
  }
  const ackEnvelopeId = requireEnvelopeId(ack.envelopeId, 'ack.envelopeId')
  const ackDigest = requireDigest(ack.digest, 'ack.digest')
  const ackAttempt = requireAttemptNumber(ack.attempt, 'ack.attempt')
  if (!isValidDate(ack.receivedAt)) {
    throw malformed('ack.receivedAt must be a valid Date')
  }
  if (ack.status !== 'received' && ack.status !== 'rejected') {
    throw malformed('ack.status must be received or rejected')
  }
  if (ack.status === 'received' && ack.rejectionReason !== null) {
    throw incoherentAck('a received ack must carry a null rejectionReason')
  }
  if (ack.status === 'rejected') {
    if (typeof ack.rejectionReason !== 'string' || ack.rejectionReason.length === 0) {
      throw incoherentAck('a rejected ack must carry a non-empty rejectionReason')
    }
    if (isRetryableRejectionReason(ack.rejectionReason)) {
      throw incoherentAck(
        `rejection reason ${ack.rejectionReason} is retryable, so the ack does not settle the attempt`,
      )
    }
    if (!isTerminalRejectionReason(ack.rejectionReason)) {
      throw incoherentAck(
        `rejection reason ${ack.rejectionReason} is not in the retry.ts terminal rejection vocabulary`,
      )
    }
  }
  const nowMs = now.getTime()
  const ackReceivedMs = ack.receivedAt.getTime()
  const base = {
    ackEnvelopeId,
    ackDigest,
    ackAttempt,
    ackReceivedAt: ack.receivedAt.toISOString(),
    now: now.toISOString(),
    alreadySettled,
  }
  if (attempt === null) {
    if (ackReceivedMs > nowMs) {
      throw incoherentAck(
        `ack receivedAt ${ack.receivedAt.toISOString()} is in the future at ${now.toISOString()}`,
      )
    }
    return {
      ...base,
      status: 'unknown-envelope',
      envelopeId: ackEnvelopeId,
      attemptEnvelopeId: null,
      digest: null,
      attempt: null,
      sentAt: null,
      ackDeadline: null,
      settles: false,
      rejectionReason: null,
      mismatchFields: [],
      lateByMs: null,
    }
  }
  if (!isPlainRecord(attempt)) {
    throw malformed('attempt must be an object or null')
  }
  const attemptEnvelopeId = requireEnvelopeId(attempt.envelopeId, 'attempt.envelopeId')
  const digest = requireDigest(attempt.digest, 'attempt.digest')
  const attemptNumber = requireAttemptNumber(attempt.attempt, 'attempt.attempt')
  if (!isValidDate(attempt.sentAt) || !isValidDate(attempt.ackDeadline)) {
    throw malformed('attempt.sentAt and attempt.ackDeadline must be valid Dates')
  }
  const sentMs = attempt.sentAt.getTime()
  const deadlineMs = attempt.ackDeadline.getTime()
  if (deadlineMs <= sentMs) {
    throw incoherentAttempt(
      `attempt ackDeadline ${attempt.ackDeadline.toISOString()} is not after sentAt ${attempt.sentAt.toISOString()}`,
    )
  }
  if (sentMs > nowMs) {
    throw incoherentAttempt(
      `attempt sentAt ${attempt.sentAt.toISOString()} is in the future at ${now.toISOString()}`,
    )
  }
  if (ackReceivedMs > nowMs) {
    throw incoherentAck(
      `ack receivedAt ${ack.receivedAt.toISOString()} is in the future at ${now.toISOString()}`,
    )
  }
  if (ackReceivedMs < sentMs) {
    throw incoherentAck(
      `ack receivedAt ${ack.receivedAt.toISOString()} is before the attempt sentAt ${attempt.sentAt.toISOString()}`,
    )
  }
  const attemptFields = {
    envelopeId: attemptEnvelopeId,
    attemptEnvelopeId,
    digest,
    attempt: attemptNumber,
    sentAt: attempt.sentAt.toISOString(),
    ackDeadline: attempt.ackDeadline.toISOString(),
  }
  const mismatchFields: ('digest' | 'attempt')[] = []
  if (ackDigest !== digest) mismatchFields.push('digest')
  if (ackAttempt !== attemptNumber) mismatchFields.push('attempt')
  if (ackEnvelopeId !== attemptEnvelopeId || mismatchFields.length > 0) {
    return {
      ...base,
      ...attemptFields,
      status: 'digest-or-attempt-mismatch',
      settles: false,
      rejectionReason: null,
      mismatchFields,
      lateByMs: null,
    }
  }
  if (alreadySettled) {
    return {
      ...base,
      ...attemptFields,
      status: 'duplicate',
      settles: false,
      rejectionReason: null,
      mismatchFields: [],
      lateByMs: null,
    }
  }
  if (ackReceivedMs > deadlineMs) {
    return {
      ...base,
      ...attemptFields,
      status: 'late-after-deadline',
      settles: false,
      rejectionReason: null,
      mismatchFields: [],
      lateByMs: ackReceivedMs - deadlineMs,
    }
  }
  if (ack.status === 'rejected') {
    return {
      ...base,
      ...attemptFields,
      status: 'settles-terminally-rejected',
      settles: true,
      rejectionReason: ack.rejectionReason,
      mismatchFields: [],
      lateByMs: null,
    }
  }
  return {
    ...base,
    ...attemptFields,
    status: 'settles-delivered',
    settles: true,
    rejectionReason: null,
    mismatchFields: [],
    lateByMs: null,
  }
}
