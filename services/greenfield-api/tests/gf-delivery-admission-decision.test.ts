import {describe, expect, it} from 'vitest'
import {
  DELIVERY_BURST,
  DELIVERY_MAX_CONCURRENT_PER_PEER,
  DELIVERY_RATE_PER_SECOND,
  DELIVERY_RESPONSE_MAX_BYTES,
} from '../../../packages/greenfield-federation-delivery/src/quota.js'
import {
  decideDeliveryAdmission,
  deliveryRetryAfterMs,
  DeliveryAdmissionError,
  type DeliveryAdmissionSnapshot,
} from '../../../packages/greenfield-federation-delivery/src/delivery-admission.js'

/**
 * Delivery admission decision: pure decision logic over an observed
 * per-peer snapshot (available tokens, in-flight count, envelope
 * bytes, peer status) and an injected clock. No bucket, no store, no
 * socket — the snapshots here are plain fixtures shaped like the
 * values the quota bucket, the in-flight map and the directory
 * record would report.
 */

const NOW = new Date('2026-12-23T12:00:00.000Z')
const PEER = 'gf-node:123e4567-e89b-77d3-a456-426614174000'

function makeSnapshot(overrides: Partial<DeliveryAdmissionSnapshot> = {}): DeliveryAdmissionSnapshot {
  return {
    availableTokens: overrides.availableTokens ?? DELIVERY_BURST,
    inFlightCount: overrides.inFlightCount ?? 0,
    envelopeBytes: overrides.envelopeBytes ?? 1024,
    peerStatus: overrides.peerStatus ?? 'certified',
  }
}

function decide(snapshot: DeliveryAdmissionSnapshot) {
  return decideDeliveryAdmission({peerNodeId: PEER, snapshot, now: NOW})
}

function expectError(fn: () => unknown, reason: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(DeliveryAdmissionError)
    expect((error as DeliveryAdmissionError).reason).toBe(reason)
    return
  }
  throw new Error('expected DeliveryAdmissionError (' + reason + '), but nothing was thrown')
}

describe('decideDeliveryAdmission admission', () => {
  it('admits a certified peer with tokens, capacity and an in-limit envelope', () => {
    const decision = decide(makeSnapshot())
    expect(decision.status).toBe('admit')
    expect(decision.refusalReason).toBeNull()
    expect(decision.retryAfterMs).toBeNull()
    expect(decision.peerNodeId).toBe(PEER)
    expect(decision.now).toBe(NOW.toISOString())
    expect(decision.tokensAfterAdmission).toBe(DELIVERY_BURST - 1)
    expect(decision.ratePerSecond).toBe(DELIVERY_RATE_PER_SECOND)
    expect(decision.burst).toBe(DELIVERY_BURST)
    expect(decision.maxConcurrentPerPeer).toBe(DELIVERY_MAX_CONCURRENT_PER_PEER)
    expect(decision.maxEnvelopeBytes).toBe(DELIVERY_RESPONSE_MAX_BYTES)
  })

  it('admits when the token count is exactly sufficient (exactly one token)', () => {
    const decision = decide(makeSnapshot({availableTokens: 1}))
    expect(decision.status).toBe('admit')
    expect(decision.tokensAfterAdmission).toBe(0)
  })

  it('admits one below the concurrency cap', () => {
    const decision = decide(makeSnapshot({inFlightCount: DELIVERY_MAX_CONCURRENT_PER_PEER - 1}))
    expect(decision.status).toBe('admit')
  })

  it('admits an envelope exactly at the byte limit', () => {
    const decision = decide(makeSnapshot({envelopeBytes: DELIVERY_RESPONSE_MAX_BYTES}))
    expect(decision.status).toBe('admit')
  })

  it('admits with a fractional token balance at or above one token', () => {
    const decision = decide(makeSnapshot({availableTokens: 1.5}))
    expect(decision.status).toBe('admit')
    expect(decision.tokensAfterAdmission).toBe(0.5)
  })
})

describe('decideDeliveryAdmission refusals', () => {
  it('refuses on rate when the bucket is empty, with the full one-token retry-after', () => {
    const decision = decide(makeSnapshot({availableTokens: 0}))
    expect(decision.status).toBe('refuse-rate')
    expect(decision.refusalReason).toBe('DELIVERY_RATE_LIMITED')
    expect(decision.retryAfterMs).toBe(1000 / DELIVERY_RATE_PER_SECOND)
    expect(decision.tokensAfterAdmission).toBeNull()
  })

  it('computes retry-after from the missing fraction of one token', () => {
    expect(decide(makeSnapshot({availableTokens: 0.5})).retryAfterMs).toBe(50)
    expect(decide(makeSnapshot({availableTokens: 0.9})).retryAfterMs).toBe(10)
    expect(decide(makeSnapshot({availableTokens: 0.99})).retryAfterMs).toBe(1)
  })

  it('rounds retry-after up so a caller never retries before the token exists', () => {
    // 0.999 tokens leaves 0.001 of a token: 0.1ms at 10 tokens/second,
    // which must round up to a whole millisecond, never down to zero.
    expect(decide(makeSnapshot({availableTokens: 0.999})).retryAfterMs).toBe(1)
  })

  it('refuses on concurrency exactly at the cap', () => {
    const decision = decide(makeSnapshot({inFlightCount: DELIVERY_MAX_CONCURRENT_PER_PEER}))
    expect(decision.status).toBe('refuse-concurrency')
    expect(decision.refusalReason).toBe('DELIVERY_CONCURRENCY_LIMITED')
    expect(decision.retryAfterMs).toBeNull()
    expect(decision.tokensAfterAdmission).toBeNull()
  })

  it('refuses an envelope one byte over the limit as oversize', () => {
    const decision = decide(makeSnapshot({envelopeBytes: DELIVERY_RESPONSE_MAX_BYTES + 1}))
    expect(decision.status).toBe('refuse-oversize')
    expect(decision.refusalReason).toBe('DELIVERY_OVERSIZED')
    expect(decision.retryAfterMs).toBeNull()
  })

  it('refuses every non-certified peer status', () => {
    for (const peerStatus of ['pending', 'suspended', 'revoked', 'retired'] as const) {
      const decision = decide(makeSnapshot({peerStatus}))
      expect(decision.status).toBe('refuse-peer')
      expect(decision.refusalReason).toBe('PEER_NOT_CERTIFIED')
      expect(decision.peerStatus).toBe(peerStatus)
    }
  })

  it('refuses a non-certified peer even when every other gate would admit', () => {
    const decision = decide(
      makeSnapshot({peerStatus: 'suspended', availableTokens: DELIVERY_BURST, inFlightCount: 0}),
    )
    expect(decision.status).toBe('refuse-peer')
  })

  it('checks peer status before oversize, and oversize before rate', () => {
    expect(
      decide(makeSnapshot({peerStatus: 'revoked', envelopeBytes: DELIVERY_RESPONSE_MAX_BYTES + 1}))
        .status,
    ).toBe('refuse-peer')
    expect(
      decide(makeSnapshot({envelopeBytes: DELIVERY_RESPONSE_MAX_BYTES + 1, availableTokens: 0}))
        .status,
    ).toBe('refuse-oversize')
  })

  it('checks rate before concurrency, matching the delivery engine order', () => {
    const decision = decide(
      makeSnapshot({availableTokens: 0, inFlightCount: DELIVERY_MAX_CONCURRENT_PER_PEER}),
    )
    expect(decision.status).toBe('refuse-rate')
  })
})

describe('decideDeliveryAdmission fail-closed inputs', () => {
  it('throws on an empty peer id or an invalid clock', () => {
    expectError(
      () => decideDeliveryAdmission({peerNodeId: '', snapshot: makeSnapshot(), now: NOW}),
      'MALFORMED_INPUT',
    )
    expectError(
      () =>
        decideDeliveryAdmission({
          peerNodeId: PEER,
          snapshot: makeSnapshot(),
          now: new Date('not a date'),
        }),
      'MALFORMED_INPUT',
    )
  })

  it('throws when the snapshot is absent rather than supplied', () => {
    expectError(
      () =>
        decideDeliveryAdmission({
          peerNodeId: PEER,
          snapshot: undefined as unknown as DeliveryAdmissionSnapshot,
          now: NOW,
        }),
      'MALFORMED_INPUT',
    )
  })

  it('throws on counters that are not numbers at all', () => {
    for (const snapshot of [
      {...makeSnapshot(), availableTokens: '10' as unknown as number},
      {...makeSnapshot(), inFlightCount: null as unknown as number},
      {...makeSnapshot(), envelopeBytes: undefined as unknown as number},
    ]) {
      expectError(() => decide(snapshot), 'MALFORMED_INPUT')
    }
  })

  it('throws on negative counters', () => {
    for (const snapshot of [
      makeSnapshot({availableTokens: -1}),
      makeSnapshot({inFlightCount: -1}),
      makeSnapshot({envelopeBytes: -1}),
    ]) {
      expectError(() => decide(snapshot), 'INCOHERENT_SNAPSHOT')
    }
  })

  it('throws on non-finite counters', () => {
    for (const snapshot of [
      makeSnapshot({availableTokens: Number.NaN}),
      makeSnapshot({availableTokens: Number.POSITIVE_INFINITY}),
      makeSnapshot({inFlightCount: Number.NaN}),
      makeSnapshot({envelopeBytes: Number.POSITIVE_INFINITY}),
    ]) {
      expectError(() => decide(snapshot), 'INCOHERENT_SNAPSHOT')
    }
  })

  it('throws on non-integer in-flight counts and envelope sizes', () => {
    expectError(() => decide(makeSnapshot({inFlightCount: 1.5})), 'INCOHERENT_SNAPSHOT')
    expectError(() => decide(makeSnapshot({envelopeBytes: 10.5})), 'INCOHERENT_SNAPSHOT')
  })

  it('throws on a token count above the bucket burst capacity', () => {
    expectError(
      () => decide(makeSnapshot({availableTokens: DELIVERY_BURST + 1})),
      'INCOHERENT_SNAPSHOT',
    )
    expectError(
      () => decide(makeSnapshot({availableTokens: DELIVERY_BURST + 0.5})),
      'INCOHERENT_SNAPSHOT',
    )
  })

  it('throws on an in-flight count above the concurrency cap', () => {
    expectError(
      () => decide(makeSnapshot({inFlightCount: DELIVERY_MAX_CONCURRENT_PER_PEER + 1})),
      'INCOHERENT_SNAPSHOT',
    )
  })

  it('throws on a zero-byte envelope', () => {
    expectError(() => decide(makeSnapshot({envelopeBytes: 0})), 'INCOHERENT_SNAPSHOT')
  })

  it('throws on an unknown peer status', () => {
    for (const peerStatus of ['banned', 'CERTIFIED', '', 'active']) {
      expectError(
        () => decide(makeSnapshot({peerStatus: peerStatus as DeliveryAdmissionSnapshot['peerStatus']})),
        'INCOHERENT_SNAPSHOT',
      )
    }
  })

  it('throws on a non-string peer status as malformed', () => {
    expectError(
      () =>
        decide(
          makeSnapshot({peerStatus: 42 as unknown as DeliveryAdmissionSnapshot['peerStatus']}),
        ),
      'MALFORMED_INPUT',
    )
  })
})

describe('deliveryRetryAfterMs', () => {
  it('is zero when a full token is already available', () => {
    expect(deliveryRetryAfterMs(1)).toBe(0)
    expect(deliveryRetryAfterMs(DELIVERY_BURST)).toBe(0)
  })

  it('derives the wait from the token bucket rate', () => {
    expect(deliveryRetryAfterMs(0)).toBe(1000 / DELIVERY_RATE_PER_SECOND)
    expect(deliveryRetryAfterMs(0.5)).toBe(50)
  })

  it('throws on a negative or non-finite token count', () => {
    expectError(() => deliveryRetryAfterMs(-1), 'INCOHERENT_SNAPSHOT')
    expectError(() => deliveryRetryAfterMs(Number.NaN), 'INCOHERENT_SNAPSHOT')
  })
})
