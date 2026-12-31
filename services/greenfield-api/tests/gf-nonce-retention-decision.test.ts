import {describe, expect, it} from 'vitest'
import {TRANSPORT_NONCE_RETENTION_MS} from '../../../packages/greenfield-federation-delivery/src/frame.js'
import {
  decideTransportNonceRetention,
  transportNonceExpiryFor,
  TransportNonceRetentionError,
  type TransportNonceRecord,
} from '../../../packages/greenfield-federation-delivery/src/nonce-retention.js'

/**
 * Transport nonce retention / replay-window decision (inbox): pure
 * decision logic over a presented nonce, its stored record (or null)
 * and an injected clock. No store, no database, no socket — the
 * records here are plain fixtures shaped like the
 * federation_transport_nonces rows the inbox store writes.
 */

const NOW = new Date('2026-12-22T12:00:00.000Z')
const HOUR = 3600_000
const NONCE = 'ABCDEFGHIJKLMNOPQRSTUV' // 22 base64url characters
const OTHER_NONCE = 'ZYXWVUTSRQPONMLKJIHGFE'
const PEER = 'gf-node:123e4567-e89b-77d3-a456-426614174000'

function makeRecord(overrides: Partial<TransportNonceRecord> = {}): TransportNonceRecord {
  const receivedAt = overrides.receivedAt ?? new Date(NOW.getTime() - HOUR)
  return {
    nonce: overrides.nonce ?? NONCE,
    peerNodeId: overrides.peerNodeId ?? PEER,
    receivedAt,
    expiresAt:
      overrides.expiresAt ?? new Date(receivedAt.getTime() + TRANSPORT_NONCE_RETENTION_MS),
  }
}

function expectError(fn: () => unknown, reason: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(TransportNonceRetentionError)
    expect((error as TransportNonceRetentionError).reason).toBe(reason)
    return
  }
  throw new Error(`expected TransportNonceRetentionError (${reason}), but nothing was thrown`)
}

describe('decideTransportNonceRetention acceptance', () => {
  it('accepts and records when no record is stored', () => {
    const decision = decideTransportNonceRetention({
      nonce: NONCE,
      peerNodeId: PEER,
      record: null,
      now: NOW,
    })
    expect(decision.status).toBe('accept-and-record')
    expect(decision.refusalReason).toBeNull()
    expect(decision.prunable).toBe(false)
    expect(decision.recordExpiresAt).toBeNull()
    expect(decision.newRecordExpiresAt).toBe(
      new Date(NOW.getTime() + TRANSPORT_NONCE_RETENTION_MS).toISOString(),
    )
    expect(decision.retentionMs).toBe(TRANSPORT_NONCE_RETENTION_MS)
  })

  it('refuses a replay while the record is inside its retention window', () => {
    const record = makeRecord()
    const decision = decideTransportNonceRetention({
      nonce: NONCE,
      peerNodeId: PEER,
      record,
      now: NOW,
    })
    expect(decision.status).toBe('replay-refuse')
    expect(decision.refusalReason).toBe('TRANSPORT_NONCE_REPLAY')
    expect(decision.newRecordExpiresAt).toBeNull()
    expect(decision.recordReceivedAt).toBe(record.receivedAt.toISOString())
    expect(decision.recordExpiresAt).toBe(record.expiresAt.toISOString())
  })

  it('refuses a replay presented by a different peer (records are keyed by nonce alone)', () => {
    const decision = decideTransportNonceRetention({
      nonce: NONCE,
      peerNodeId: 'gf-node:other-peer',
      record: makeRecord(),
      now: NOW,
    })
    expect(decision.status).toBe('replay-refuse')
    expect(decision.recordPeerNodeId).toBe(PEER)
  })

  it('still refuses one millisecond before expiry', () => {
    const record = makeRecord()
    const decision = decideTransportNonceRetention({
      nonce: NONCE,
      peerNodeId: PEER,
      record,
      now: new Date(record.expiresAt.getTime() - 1),
    })
    expect(decision.status).toBe('replay-refuse')
  })

  it('accepts and prunes exactly at expiry, matching the store prune boundary', () => {
    const record = makeRecord()
    const decision = decideTransportNonceRetention({
      nonce: NONCE,
      peerNodeId: PEER,
      record,
      now: record.expiresAt,
    })
    expect(decision.status).toBe('accept-and-prune')
    expect(decision.prunable).toBe(true)
    expect(decision.newRecordExpiresAt).toBe(
      new Date(record.expiresAt.getTime() + TRANSPORT_NONCE_RETENTION_MS).toISOString(),
    )
  })

  it('accepts and prunes well past expiry', () => {
    const record = makeRecord({receivedAt: new Date(NOW.getTime() - 72 * HOUR)})
    const decision = decideTransportNonceRetention({
      nonce: NONCE,
      peerNodeId: PEER,
      record,
      now: NOW,
    })
    expect(decision.status).toBe('accept-and-prune')
  })
})

describe('decideTransportNonceRetention fail-closed inputs', () => {
  it('throws on a malformed presented nonce', () => {
    for (const nonce of ['short', 'has spaces in it!!!!!', '', 42, null]) {
      expectError(
        () =>
          decideTransportNonceRetention({
            nonce: nonce as string,
            peerNodeId: PEER,
            record: null,
            now: NOW,
          }),
        'MALFORMED_INPUT',
      )
    }
  })

  it('throws on an empty peer id or an invalid clock', () => {
    expectError(
      () => decideTransportNonceRetention({nonce: NONCE, peerNodeId: '', record: null, now: NOW}),
      'MALFORMED_INPUT',
    )
    expectError(
      () =>
        decideTransportNonceRetention({
          nonce: NONCE,
          peerNodeId: PEER,
          record: null,
          now: new Date('not a date'),
        }),
      'MALFORMED_INPUT',
    )
  })

  it('throws when the record field is absent rather than null', () => {
    expectError(
      () =>
        decideTransportNonceRetention({
          nonce: NONCE,
          peerNodeId: PEER,
          record: undefined as unknown as null,
          now: NOW,
        }),
      'MALFORMED_INPUT',
    )
  })

  it('throws on a record stored for a different nonce', () => {
    expectError(
      () =>
        decideTransportNonceRetention({
          nonce: NONCE,
          peerNodeId: PEER,
          record: makeRecord({nonce: OTHER_NONCE}),
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })

  it('throws on a record whose expiry is not receivedAt + retention', () => {
    const receivedAt = new Date(NOW.getTime() - HOUR)
    for (const expiresAt of [
      new Date(receivedAt.getTime() + TRANSPORT_NONCE_RETENTION_MS - 1),
      new Date(receivedAt.getTime() + TRANSPORT_NONCE_RETENTION_MS + 1),
      new Date(receivedAt.getTime()),
    ]) {
      expectError(
        () =>
          decideTransportNonceRetention({
            nonce: NONCE,
            peerNodeId: PEER,
            record: makeRecord({receivedAt, expiresAt}),
            now: NOW,
          }),
        'INCOHERENT_RECORD',
      )
    }
  })

  it('throws on a record received in the future', () => {
    expectError(
      () =>
        decideTransportNonceRetention({
          nonce: NONCE,
          peerNodeId: PEER,
          record: makeRecord({receivedAt: new Date(NOW.getTime() + 1)}),
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })

  it('throws on a record with invalid dates or an empty peer id', () => {
    expectError(
      () =>
        decideTransportNonceRetention({
          nonce: NONCE,
          peerNodeId: PEER,
          record: makeRecord({receivedAt: new Date('junk')}),
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
    expectError(
      () =>
        decideTransportNonceRetention({
          nonce: NONCE,
          peerNodeId: PEER,
          record: makeRecord({peerNodeId: ''}),
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })
})

describe('transportNonceExpiryFor', () => {
  it('adds exactly the retention window', () => {
    expect(transportNonceExpiryFor(NOW).getTime()).toBe(
      NOW.getTime() + TRANSPORT_NONCE_RETENTION_MS,
    )
  })

  it('throws on an invalid date', () => {
    expectError(() => transportNonceExpiryFor(new Date('junk')), 'MALFORMED_INPUT')
  })
})
