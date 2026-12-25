import {describe, expect, it} from 'vitest'
import {
  decideAckMatching,
  AckMatchingError,
  type AckMatchingAck,
  type AckMatchingAttempt,
} from '../../../packages/greenfield-federation-delivery/src/ack-matching.js'

/**
 * Ack-to-delivery matching verdict: pure decision logic over an
 * outstanding delivery attempt, the verified ack fields being
 * matched against it, an already-settled flag and an injected
 * clock. No store, no delivery engine, no socket — the attempts
 * and acks here are plain fixtures shaped like the sender-side
 * bookkeeping and the ack.ts verified ack fields.
 */

const NOW = new Date('2026-12-23T12:00:10.000Z')
const SENT_AT = new Date('2026-12-23T12:00:00.000Z')
const DEADLINE = new Date('2026-12-23T12:00:10.000Z')
const RECEIVED_AT = new Date('2026-12-23T12:00:05.000Z')
const ENVELOPE_ID = '019b2f6a-7c1d-7000-8000-000000000001'
const OTHER_ENVELOPE_ID = '019b2f6a-7c1d-7000-8000-000000000002'
const DIGEST = 'a'.repeat(64)
const OTHER_DIGEST = `${'a'.repeat(63)}b` // differs in exactly one character

function makeAttempt(overrides: Partial<AckMatchingAttempt> = {}): AckMatchingAttempt {
  return {
    envelopeId: overrides.envelopeId !== undefined ? overrides.envelopeId : ENVELOPE_ID,
    digest: overrides.digest !== undefined ? overrides.digest : DIGEST,
    attempt: overrides.attempt ?? 2,
    sentAt: overrides.sentAt ?? SENT_AT,
    ackDeadline: overrides.ackDeadline ?? DEADLINE,
  }
}

function makeAck(overrides: Partial<AckMatchingAck> = {}): AckMatchingAck {
  return {
    envelopeId: overrides.envelopeId !== undefined ? overrides.envelopeId : ENVELOPE_ID,
    digest: overrides.digest !== undefined ? overrides.digest : DIGEST,
    attempt: overrides.attempt ?? 2,
    receivedAt: overrides.receivedAt ?? RECEIVED_AT,
    status: overrides.status ?? 'received',
    rejectionReason: overrides.rejectionReason ?? null,
  }
}

function decide(overrides: {attempt?: AckMatchingAttempt | null; ack?: AckMatchingAck; alreadySettled?: boolean; now?: Date} = {}) {
  return decideAckMatching({
    attempt: overrides.attempt === undefined ? makeAttempt() : overrides.attempt,
    ack: overrides.ack ?? makeAck(),
    alreadySettled: overrides.alreadySettled ?? false,
    now: overrides.now ?? NOW,
  })
}

function expectError(fn: () => unknown, reason: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(AckMatchingError)
    expect((error as AckMatchingError).reason).toBe(reason)
    return
  }
  throw new Error(`expected AckMatchingError (${reason}), but nothing was thrown`)
}

describe('decideAckMatching settlement outcomes', () => {
  it('settles delivered on a matching received ack inside the deadline', () => {
    const verdict = decide()
    expect(verdict.status).toBe('settles-delivered')
    expect(verdict.settles).toBe(true)
    expect(verdict.envelopeId).toBe(ENVELOPE_ID)
    expect(verdict.digest).toBe(DIGEST)
    expect(verdict.attempt).toBe(2)
    expect(verdict.ackAttempt).toBe(2)
    expect(verdict.sentAt).toBe(SENT_AT.toISOString())
    expect(verdict.ackDeadline).toBe(DEADLINE.toISOString())
    expect(verdict.ackReceivedAt).toBe(RECEIVED_AT.toISOString())
    expect(verdict.now).toBe(NOW.toISOString())
    expect(verdict.rejectionReason).toBeNull()
    expect(verdict.mismatchFields).toEqual([])
    expect(verdict.lateByMs).toBeNull()
  })

  it('settles terminally rejected on a matching ack with a terminal rejection reason', () => {
    for (const rejectionReason of ['BAD_SIGNATURE', 'DIGEST_MISMATCH', 'EXPIRED', 'NOT_ELIGIBLE']) {
      const verdict = decide({ack: makeAck({status: 'rejected', rejectionReason})})
      expect(verdict.status).toBe('settles-terminally-rejected')
      expect(verdict.settles).toBe(true)
      expect(verdict.rejectionReason).toBe(rejectionReason)
    }
  })

  it('settles delivered for the first and the last permitted attempt numbers', () => {
    expect(decide({attempt: makeAttempt({attempt: 1}), ack: makeAck({attempt: 1})}).status).toBe('settles-delivered')
    expect(decide({attempt: makeAttempt({attempt: 5}), ack: makeAck({attempt: 5})}).status).toBe('settles-delivered')
  })

  it('reports duplicate when the attempt is already settled', () => {
    const verdict = decide({alreadySettled: true})
    expect(verdict.status).toBe('duplicate')
    expect(verdict.settles).toBe(false)
    expect(verdict.alreadySettled).toBe(true)
  })

  it('reports duplicate for a terminal rejection arriving after settlement', () => {
    const verdict = decide({
      alreadySettled: true,
      ack: makeAck({status: 'rejected', rejectionReason: 'BAD_SIGNATURE'}),
    })
    expect(verdict.status).toBe('duplicate')
    expect(verdict.settles).toBe(false)
  })

  it('reports unknown-envelope when no attempt is outstanding', () => {
    const verdict = decide({attempt: null})
    expect(verdict.status).toBe('unknown-envelope')
    expect(verdict.settles).toBe(false)
    expect(verdict.envelopeId).toBe(ENVELOPE_ID)
    expect(verdict.attemptEnvelopeId).toBeNull()
    expect(verdict.digest).toBeNull()
    expect(verdict.attempt).toBeNull()
    expect(verdict.sentAt).toBeNull()
    expect(verdict.ackDeadline).toBeNull()
  })
})

describe('decideAckMatching mismatch outcomes', () => {
  it('reports a digest mismatch when the digest differs in one character', () => {
    const verdict = decide({ack: makeAck({digest: OTHER_DIGEST})})
    expect(verdict.status).toBe('digest-or-attempt-mismatch')
    expect(verdict.settles).toBe(false)
    expect(verdict.mismatchFields).toEqual(['digest'])
    expect(verdict.ackDigest).toBe(OTHER_DIGEST)
  })

  it('reports an attempt mismatch when the attempt number is off by one', () => {
    for (const attempt of [1, 3]) {
      const verdict = decide({ack: makeAck({attempt})})
      expect(verdict.status).toBe('digest-or-attempt-mismatch')
      expect(verdict.mismatchFields).toEqual(['attempt'])
    }
  })

  it('reports both fields when digest and attempt both mismatch', () => {
    const verdict = decide({ack: makeAck({digest: OTHER_DIGEST, attempt: 3})})
    expect(verdict.status).toBe('digest-or-attempt-mismatch')
    expect(verdict.mismatchFields).toEqual(['digest', 'attempt'])
  })

  it('reports a mismatch when the ack names a different envelope', () => {
    const verdict = decide({ack: makeAck({envelopeId: OTHER_ENVELOPE_ID})})
    expect(verdict.status).toBe('digest-or-attempt-mismatch')
    expect(verdict.settles).toBe(false)
    expect(verdict.ackEnvelopeId).toBe(OTHER_ENVELOPE_ID)
  })

  it('reports a mismatch even when the attempt is already settled', () => {
    const verdict = decide({alreadySettled: true, ack: makeAck({digest: OTHER_DIGEST})})
    expect(verdict.status).toBe('digest-or-attempt-mismatch')
    expect(verdict.settles).toBe(false)
  })
})

describe('decideAckMatching deadline boundaries', () => {
  it('settles when the ack is received exactly at the deadline', () => {
    const verdict = decide({ack: makeAck({receivedAt: DEADLINE}), now: DEADLINE})
    expect(verdict.status).toBe('settles-delivered')
    expect(verdict.settles).toBe(true)
    expect(verdict.lateByMs).toBeNull()
  })

  it('is late one millisecond after the deadline', () => {
    const receivedAt = new Date(DEADLINE.getTime() + 1)
    const verdict = decide({ack: makeAck({receivedAt}), now: receivedAt})
    expect(verdict.status).toBe('late-after-deadline')
    expect(verdict.settles).toBe(false)
    expect(verdict.lateByMs).toBe(1)
  })

  it('reports the full lateness well past the deadline', () => {
    const receivedAt = new Date(DEADLINE.getTime() + 60_000)
    const verdict = decide({ack: makeAck({receivedAt}), now: receivedAt})
    expect(verdict.status).toBe('late-after-deadline')
    expect(verdict.lateByMs).toBe(60_000)
  })

  it('is late for a terminal rejection received after the deadline too', () => {
    const receivedAt = new Date(DEADLINE.getTime() + 1)
    const verdict = decide({
      ack: makeAck({receivedAt, status: 'rejected', rejectionReason: 'EXPIRED'}),
      now: receivedAt,
    })
    expect(verdict.status).toBe('late-after-deadline')
    expect(verdict.settles).toBe(false)
  })

  it('settles one millisecond before the deadline', () => {
    const verdict = decide({ack: makeAck({receivedAt: new Date(DEADLINE.getTime() - 1)})})
    expect(verdict.status).toBe('settles-delivered')
  })
})

describe('decideAckMatching fail-closed inputs', () => {
  it('throws on a deadline at or before sent-at', () => {
    for (const ackDeadline of [SENT_AT, new Date(SENT_AT.getTime() - 1)]) {
      expectError(() => decide({attempt: makeAttempt({ackDeadline})}), 'INCOHERENT_ATTEMPT')
    }
  })

  it('throws on an ack received in the future relative to the injected clock', () => {
    expectError(
      () => decide({ack: makeAck({receivedAt: new Date(NOW.getTime() + 1)})}),
      'INCOHERENT_ACK',
    )
  })

  it('throws on an ack received before the attempt was sent', () => {
    expectError(
      () => decide({ack: makeAck({receivedAt: new Date(SENT_AT.getTime() - 1)})}),
      'INCOHERENT_ACK',
    )
  })

  it('throws on an attempt sent in the future relative to the injected clock', () => {
    const sentAt = new Date(NOW.getTime() + 1)
    expectError(
      () =>
        decide({
          attempt: makeAttempt({sentAt, ackDeadline: new Date(sentAt.getTime() + 10_000)}),
          ack: makeAck({receivedAt: sentAt}),
        }),
      'INCOHERENT_ATTEMPT',
    )
  })

  it('throws on malformed envelope ids and digests', () => {
    for (const envelopeId of ['', 42, null]) {
      expectError(() => decide({attempt: makeAttempt({envelopeId: envelopeId as string})}), 'MALFORMED_INPUT')
      expectError(() => decide({ack: makeAck({envelopeId: envelopeId as string})}), 'MALFORMED_INPUT')
    }
    for (const digest of ['', 'xyz', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 42]) {
      expectError(() => decide({attempt: makeAttempt({digest: digest as string})}), 'MALFORMED_INPUT')
      expectError(() => decide({ack: makeAck({digest: digest as string})}), 'MALFORMED_INPUT')
    }
  })

  it('throws on attempt numbers outside 1..DELIVERY_MAX_ATTEMPTS or non-integer', () => {
    for (const attempt of [0, 6, -1, 1.5, Number.NaN]) {
      expectError(() => decide({attempt: makeAttempt({attempt})}), 'MALFORMED_INPUT')
      expectError(() => decide({ack: makeAck({attempt})}), 'MALFORMED_INPUT')
    }
  })

  it('throws on invalid dates and a non-boolean settled flag', () => {
    expectError(() => decide({attempt: makeAttempt({sentAt: new Date('junk')})}), 'MALFORMED_INPUT')
    expectError(() => decide({attempt: makeAttempt({ackDeadline: new Date('junk')})}), 'MALFORMED_INPUT')
    expectError(() => decide({ack: makeAck({receivedAt: new Date('junk')})}), 'MALFORMED_INPUT')
    expectError(() => decide({now: new Date('junk')}), 'MALFORMED_INPUT')
    expectError(
      () =>
        decideAckMatching({
          attempt: makeAttempt(),
          ack: makeAck(),
          alreadySettled: 'yes' as unknown as boolean,
          now: NOW,
        }),
      'MALFORMED_INPUT',
    )
  })

  it('throws when the attempt field is absent rather than null', () => {
    expectError(
      () =>
        decideAckMatching({
          attempt: undefined as unknown as null,
          ack: makeAck(),
          alreadySettled: false,
          now: NOW,
        }),
      'MALFORMED_INPUT',
    )
  })

  it('throws on a received ack carrying a rejection reason', () => {
    expectError(() => decide({ack: makeAck({rejectionReason: 'BAD_SIGNATURE'})}), 'INCOHERENT_ACK')
  })

  it('throws on a rejected ack with no reason, a retryable reason, or an unknown reason', () => {
    expectError(() => decide({ack: makeAck({status: 'rejected', rejectionReason: null})}), 'INCOHERENT_ACK')
    for (const rejectionReason of ['QUOTA_EXCEEDED', 'TRANSPORT_NONCE_REPLAY', 'DIRECTORY_STALE', 'NOT_A_REAL_REASON']) {
      expectError(() => decide({ack: makeAck({status: 'rejected', rejectionReason})}), 'INCOHERENT_ACK')
    }
  })

  it('throws on an ack with an unknown status', () => {
    expectError(
      () => decide({ack: makeAck({status: 'applied' as AckMatchingAck['status']})}),
      'MALFORMED_INPUT',
    )
  })

  it('still throws on a future ack even when no attempt is outstanding', () => {
    expectError(
      () => decide({attempt: null, ack: makeAck({receivedAt: new Date(NOW.getTime() + 1)})}),
      'INCOHERENT_ACK',
    )
  })
})
