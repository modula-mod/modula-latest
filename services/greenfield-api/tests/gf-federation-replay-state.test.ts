import {generateKeyPairSync} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {applyEnvelope, buildEnvelope, createReplayState} from '@modula/greenfield-federation'

/**
 * Replay-state guard: applyEnvelope is documented as reusable with
 * database-loaded state, so the expected sequence it reads back must be
 * validated before it is compared. A NaN expected sequence makes both
 * the below- and above-expected comparisons false, so an out-of-order
 * envelope applied and the state stayed NaN; zero, fractional and
 * unsafe values likewise have no meaning for a sequence that starts
 * at 1 and advances by 1.
 */
const {publicKey, privateKey} = generateKeyPairSync('ed25519')
const descriptor = {
  keyId: 'replay-state-test-key',
  purpose: 'NODE_IDENTITY',
  algorithm: 'Ed25519',
  publicKeyDerBase64: publicKey.export({format: 'der', type: 'spki'}).toString('base64'),
  validFrom: '2026-01-01T00:00:00.000Z',
  validUntil: null,
  state: 'ACTIVE',
  rotatedFromKeyId: null,
  rotatedAt: null,
} as const
const directory = {nodeId: 'gf-node:replay-state-test', keys: [descriptor]}
const aggregateId = '01900000-0000-7000-8000-0000000000a1'
const envelope = buildEnvelope(
  {
    eventId: '01900000-0000-7000-8000-0000000000b5',
    originNodeId: directory.nodeId,
    principalId: 'gf-principal:replay-state-test',
    aggregateId,
    sequence: 5,
    privacyClassification: 'public',
    expiry: '2030-01-01T00:00:00.000Z',
  },
  privateKey,
  descriptor,
)
const observedAt = new Date('2026-12-17T07:40:00.000Z')

describe('federation replay state', () => {
  it.each([Number.NaN, 0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY])(
    'rejects an invalid loaded expected sequence (%s) without touching state',
    expected => {
      const state = createReplayState()
      state.nextSequenceByAggregate.set(aggregateId, expected)
      const result = applyEnvelope(state, envelope, directory, observedAt)
      expect(result).toMatchObject({outcome: 'rejected', reason: 'MALFORMED'})
      expect(state.appliedEventIds.size).toBe(0)
      expect(state.nextSequenceByAggregate.get(aggregateId)).toBe(expected)
    },
  )

  it('still holds a gap and applies in order with valid loaded state', () => {
    const state = createReplayState()
    state.nextSequenceByAggregate.set(aggregateId, 4)
    expect(applyEnvelope(state, envelope, directory, observedAt)).toMatchObject({
      outcome: 'held',
      reason: 'SEQUENCE_GAP',
      expectedSequence: 4,
    })
    state.nextSequenceByAggregate.set(aggregateId, 5)
    expect(applyEnvelope(state, envelope, directory, observedAt).outcome).toBe('applied')
    expect(state.nextSequenceByAggregate.get(aggregateId)).toBe(6)
  })
})
