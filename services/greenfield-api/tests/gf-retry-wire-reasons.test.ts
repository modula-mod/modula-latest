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
 * and only falls back to the status for a reason it does not know. That
 * contract only holds for reasons the lists actually name.
 *
 * The inbox handler documents its peer-resolution split: standing
 * refusals about the origin itself (unknown, uncertified, revoked,
 * retired) are terminal 403s, while a suspended origin and this node's
 * own stale/incomplete snapshot are retryable. The handler and the HTTP
 * edge also answer INTERNAL with "retry" when the store or handler
 * fails. None of those five reasons was classified, so each fell through
 * to status guessing: a standing refusal carried on a 5xx would burn
 * every attempt, and an INTERNAL carried on a 4xx would dead-letter a
 * good envelope.
 */

const STANDING_REFUSALS = ['UNKNOWN_PEER', 'PEER_NOT_TRUSTED', 'PEER_REVOKED', 'PEER_RETIRED']

describe('federation retry wire reasons', () => {
  it('classifies the documented standing peer refusals as terminal', () => {
    for (const reason of STANDING_REFUSALS) {
      expect(isTerminalRejectionReason(reason), reason).toBe(true)
      expect(isRetryableRejectionReason(reason), reason).toBe(false)
    }
  })

  it('classifies the receiver internal failure as retryable', () => {
    expect(isRetryableRejectionReason('INTERNAL')).toBe(true)
    expect(isTerminalRejectionReason('INTERNAL')).toBe(false)
  })

  it('keeps a suspended origin retryable, unlike the standing refusals', () => {
    expect(isRetryableRejectionReason('PEER_SUSPENDED')).toBe(true)
    expect(isTerminalRejectionReason('PEER_SUSPENDED')).toBe(false)
  })

  it('leaves duplicate acknowledgements in neither rejection list', () => {
    // EVENT_REPLAY / SEQUENCE_REPLAY are acked duplicates in the inbox
    // store, not rejections; classifying them either way would let a
    // rejection-shaped copy dead-letter or loop an applied envelope.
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
