import {generateKeyPairSync} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {applyEnvelope, buildEnvelope, createReplayState} from '@modula/greenfield-federation'
import {mintNodeId, mintPrincipalId, uuidv7, type GreenfieldKeyDescriptor} from '@modula/greenfield-identity'

const NOW = new Date('2026-12-16T19:57:00.000Z')
const nodeId = mintNodeId()
const principalId = mintPrincipalId()
const {publicKey, privateKey} = generateKeyPairSync('ed25519')
const descriptor: GreenfieldKeyDescriptor = {
  keyId: 'replay-state-test-key',
  purpose: 'NODE_IDENTITY',
  algorithm: 'Ed25519',
  publicKeyDerBase64: publicKey.export({format: 'der', type: 'spki'}).toString('base64'),
  validFrom: '2026-01-01T00:00:00.000Z',
  validUntil: null,
  state: 'ACTIVE',
  rotatedFromKeyId: null,
  rotatedAt: null,
}
const directory = {nodeId, keys: [descriptor]}

function envelope(sequence: number, aggregateId: string) {
  return buildEnvelope(
    {
      eventId: uuidv7(),
      originNodeId: nodeId,
      principalId,
      aggregateId,
      sequence,
      privacyClassification: 'public',
      expiry: '2030-01-01T00:00:00.000Z',
    },
    privateKey,
    descriptor,
  )
}

describe('federation replay state sequence', () => {
  it('refuses an invalid loaded next sequence instead of ordering against it', () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const aggregateId = uuidv7()
      const state = createReplayState()
      state.nextSequenceByAggregate.set(aggregateId, invalid)

      expect(() => applyEnvelope(state, envelope(5, aggregateId), directory, NOW)).toThrow(RangeError)
      expect(state.appliedEventIds.size).toBe(0)
      expect(Object.is(state.nextSequenceByAggregate.get(aggregateId), invalid)).toBe(true)
    }
  })

  it('still applies the exact valid loaded sequence and advances it', () => {
    const aggregateId = uuidv7()
    const state = createReplayState()
    state.nextSequenceByAggregate.set(aggregateId, 5)

    expect(applyEnvelope(state, envelope(5, aggregateId), directory, NOW).outcome).toBe('applied')
    expect(state.nextSequenceByAggregate.get(aggregateId)).toBe(6)
  })
})
