import {generateKeyPairSync} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  FederationAckError,
  buildAck,
  generateTransportNonce,
  verifyAck,
} from '@modula/greenfield-federation-delivery'
import {
  mintNodeId,
  publicKeyDerBase64,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'

/**
 * An ack the receiver signs must be an ack its own verifier can accept.
 * buildAck already refused a non-UUIDv7 event id and a wrong-purpose key,
 * but it signed an empty receiver, a malformed transport nonce and an
 * unparseable received_at — every one of which verifyAck rejects as
 * MALFORMED, so the sender could never mark the envelope delivered — and
 * an invalid caller clock escaped as a raw RangeError instead of the
 * reason-coded FederationAckError.
 */

const NOW = new Date('2026-12-16T21:00:00.000Z')

function fixture() {
  const pair = generateKeyPairSync('ed25519')
  const descriptor: GreenfieldKeyDescriptor = {
    keyId: 'node-key-1',
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
  return {
    pair,
    descriptor,
    input: {
      eventId: uuidv7(),
      receiverNodeId: mintNodeId(),
      transportNonce: generateTransportNonce(),
      receivedAt: '2026-12-16T21:00:01.000Z',
    },
  }
}

function expectMalformed(run: () => unknown) {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(FederationAckError)
    expect((error as FederationAckError).reason).toBe('MALFORMED')
    return
  }
  throw new Error('expected buildAck to refuse the input')
}

describe('federation ack building', () => {
  it('a valid ack still builds and verifies', () => {
    const {pair, descriptor, input} = fixture()
    const ack = buildAck(input, pair.privateKey, descriptor)
    const verified = verifyAck(
      ack,
      {nodeId: input.receiverNodeId, keys: [descriptor]},
      {eventId: input.eventId, receiverNodeId: input.receiverNodeId, transportNonce: input.transportNonce},
      NOW,
    )
    expect(verified.valid).toBe(true)
  })

  it('refuses to sign fields the verifier would reject as malformed', () => {
    const {pair, descriptor, input} = fixture()
    expectMalformed(() => buildAck({...input, receiverNodeId: ''}, pair.privateKey, descriptor))
    expectMalformed(() => buildAck({...input, transportNonce: 'not-a-nonce'}, pair.privateKey, descriptor))
    expectMalformed(() => buildAck({...input, transportNonce: 'A'.repeat(21)}, pair.privateKey, descriptor))
    expectMalformed(() => buildAck({...input, transportNonce: '+'.repeat(22)}, pair.privateKey, descriptor))
    expectMalformed(() => buildAck({...input, receivedAt: 'not-a-time'}, pair.privateKey, descriptor))
  })

  it('an invalid caller clock is a reason-coded refusal, not a RangeError', () => {
    const {pair, descriptor, input} = fixture()
    const {receivedAt: _receivedAt, ...withoutReceivedAt} = input
    expectMalformed(() =>
      buildAck({...withoutReceivedAt, now: new Date(Number.NaN)}, pair.privateKey, descriptor),
    )
    const ack = buildAck({...withoutReceivedAt, now: NOW}, pair.privateKey, descriptor)
    expect(ack.received_at).toBe(NOW.toISOString())
  })
})
