import {describe, expect, it} from 'vitest'
import {
  RETRYABLE_REJECTION_REASONS,
  TERMINAL_REJECTION_REASONS,
  isRetryableRejectionReason,
  isTerminalRejectionReason,
} from '@modula/greenfield-federation-delivery'

/**
 * The wire reason, not the HTTP status alone, decides retry versus dead
 * letter (retry.ts): the delivery engine applies these predicates first
 * and only falls back to the status for a reason it does not know.
 *
 * The inbox handler and the HTTP edge answer INTERNAL with "retry" when
 * the store or handler fails, but it was unclassified, so an INTERNAL
 * carried on a 4xx would dead-letter a good envelope through the
 * unknown-4xx rule. That is the one classification this slice adds.
 *
 * Peer-state refusals stay in neither list, on purpose. A non-200
 * refusal is unsigned and unbound to the peer key, a signed directory
 * document or the transport nonce, and unknown/pending state is mutable
 * across a snapshot accepted for up to 24 hours, so reason-first
 * terminal treatment would dead-letter and cascade on an assertion.
 * Plain retryable is not a fix either: five second-scale attempts can
 * exhaust before a snapshot refreshes. Refresh-aware deferral, or an
 * authenticated refusal, is the owed policy; the engine status fallback
 * meanwhile is a residual this test does not claim to close.
 */

const PEER_STATE_REFUSALS = ['UNKNOWN_PEER', 'PEER_NOT_TRUSTED', 'PEER_REVOKED', 'PEER_RETIRED']

describe('federation retry wire reasons', () => {
  it('never makes an unsigned peer-state refusal reason-first terminal or plain retryable', () => {
    for (const reason of PEER_STATE_REFUSALS) {
      expect(isTerminalRejectionReason(reason), reason).toBe(false)
      expect(isRetryableRejectionReason(reason), reason).toBe(false)
    }
  })

  it('classifies the receiver internal failure as retryable', () => {
    expect(isRetryableRejectionReason('INTERNAL')).toBe(true)
    expect(isTerminalRejectionReason('INTERNAL')).toBe(false)
  })

  it('keeps a suspended origin retryable', () => {
    expect(isRetryableRejectionReason('PEER_SUSPENDED')).toBe(true)
    expect(isTerminalRejectionReason('PEER_SUSPENDED')).toBe(false)
  })

  it('leaves duplicate acknowledgements in neither rejection list', () => {
    // EVENT_REPLAY / SEQUENCE_REPLAY are acked duplicates in the inbox
    // store, not rejections, so neither belongs in a rejection list.
    // Honest limit: this predicate test is not engine protection — the
    // engine special-cases a non-200 EVENT_REPLAY as acked, and an
    // unclassified SEQUENCE_REPLAY still falls through to status.
    for (const reason of ['EVENT_REPLAY', 'SEQUENCE_REPLAY']) {
      expect(isTerminalRejectionReason(reason), reason).toBe(false)
      expect(isRetryableRejectionReason(reason), reason).toBe(false)
    }
  })

  it('keeps the two lists disjoint and free of duplicates', () => {
    const terminal = [...TERMINAL_REJECTION_REASONS]
    const retryable = [...RETRYABLE_REJECTION_REASONS]
    expect(new Set(terminal).size).toBe(terminal.length)
    expect(new Set(retryable).size).toBe(retryable.length)
    expect(terminal.filter(reason => (retryable as string[]).includes(reason))).toEqual([])
  })
})
