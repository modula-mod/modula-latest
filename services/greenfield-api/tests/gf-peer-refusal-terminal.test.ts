import {describe, expect, it} from 'vitest'
import {
  RETRYABLE_REJECTION_REASONS,
  TERMINAL_REJECTION_REASONS,
  isRetryableRejectionReason,
  isTerminalRejectionReason,
} from '@modula/greenfield-federation-delivery'

/**
 * The inbox handler splits peer-resolution failures by whose problem they
 * are: standing refusals about the origin itself (unknown, uncertified,
 * revoked, retired) are terminal, while a stale, incomplete or
 * inconsistent receiver snapshot is retryable. The retry policy says the
 * wire reason, not the HTTP status alone, carries that distinction, so a
 * known terminal reason must dead-letter even if it arrives on a 5xx.
 * That only holds if the sender actually knows these reasons: an
 * unclassified reason falls through to the delivery engine's status
 * fallback, which retries anything that is not a 4xx.
 */
const STANDING_PEER_REFUSALS = [
  'UNKNOWN_PEER',
  'PEER_NOT_TRUSTED',
  'PEER_REVOKED',
  'PEER_RETIRED',
] as const

describe('standing peer refusals are terminal wire reasons', () => {
  it.each(STANDING_PEER_REFUSALS)('classifies %s as terminal, never retryable', reason => {
    expect(isTerminalRejectionReason(reason)).toBe(true)
    expect(isRetryableRejectionReason(reason)).toBe(false)
  })

  it('keeps receiver-snapshot and suspension reasons retryable', () => {
    for (const reason of [
      'DIRECTORY_STALE',
      'DIRECTORY_UNAVAILABLE',
      'DIRECTORY_INCONSISTENT',
      'PEER_SUSPENDED',
      'NODE_IDENTITY_EXPIRED',
    ]) {
      expect(isRetryableRejectionReason(reason), reason).toBe(true)
      expect(isTerminalRejectionReason(reason), reason).toBe(false)
    }
  })

  it('keeps the two reason sets disjoint and free of duplicates', () => {
    const terminal = new Set<string>(TERMINAL_REJECTION_REASONS)
    const retryable = new Set<string>(RETRYABLE_REJECTION_REASONS)
    expect(terminal.size).toBe(TERMINAL_REJECTION_REASONS.length)
    expect(retryable.size).toBe(RETRYABLE_REJECTION_REASONS.length)
    expect([...terminal].filter(reason => retryable.has(reason))).toEqual([])
  })

  it('leaves genuinely unknown reasons unclassified for the status fallback', () => {
    for (const reason of ['INTERNAL', 'HTTP_ERROR', 'peer_revoked', '']) {
      expect(isTerminalRejectionReason(reason), reason).toBe(false)
      expect(isRetryableRejectionReason(reason), reason).toBe(false)
    }
  })
})
