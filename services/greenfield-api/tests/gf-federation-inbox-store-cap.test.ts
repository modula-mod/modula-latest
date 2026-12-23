import {describe, expect, it} from 'vitest'
import {FEDERATION_NODE_MAX_ENVELOPE_BYTES} from '@modula/greenfield-federation-delivery'
import {FederationInboxStore} from '../src/federation/inbox-store.js'
import {FederationOutboxStore} from '../src/federation/outbox-store.js'

/**
 * The DB-backed inbox is a second enforcement point for the frame cap,
 * behind the bounded HTTP edge. Its cap must be validated the same way:
 * a NaN cap makes every `length > cap` comparison false, silently
 * disabling the size check before parsing and nonce storage, and a cap
 * above the local ceiling would let this node buffer frames its own
 * manifest loader refuses to advertise.
 */

function makeStore(maxEnvelopeBytes?: number): FederationInboxStore {
  return new FederationInboxStore({} as never, new FederationOutboxStore(), {
    ...(maxEnvelopeBytes === undefined ? {} : {maxEnvelopeBytes}),
    ackSigner: () => {
      throw new Error('ackSigner must not run in these tests')
    },
  })
}

describe('federation inbox store frame cap', () => {
  it('refuses a cap that cannot bound a frame', () => {
    for (const cap of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      0,
      -1,
      1.5,
      FEDERATION_NODE_MAX_ENVELOPE_BYTES + 1,
    ]) {
      expect(() => makeStore(cap), String(cap)).toThrow(RangeError)
    }
  })

  it('accepts the default and the local ceiling', () => {
    expect(() => makeStore()).not.toThrow()
    expect(() => makeStore(1)).not.toThrow()
    expect(() => makeStore(FEDERATION_NODE_MAX_ENVELOPE_BYTES)).not.toThrow()
  })

  it('still refuses an oversized frame before any database work', async () => {
    const result = await makeStore(1024).receive({
      rawBody: Buffer.alloc(1025),
      peerNodeId: 'peer-1',
      keyDirectory: {nodeId: 'peer-1', keys: []},
    })
    expect(result).toMatchObject({outcome: 'rejected', status: 413, reason: 'OVERSIZED'})
  })
})
