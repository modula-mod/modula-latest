import {generateKeyPairSync} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  generateTransportNonce,
  payloadDigest,
  signPayloadBinding,
  verifyDeliveryFrame,
} from '@modula/greenfield-federation-delivery'
import {buildEnvelope} from '@modula/greenfield-federation'
import {
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'

/**
 * A delivery frame arrives from the wire, so payload verification must be
 * total: every value JSON.parse can produce gets a reason-coded verdict,
 * never an exception. JSON.parse accepts arrays nested far deeper than the
 * recursive canonicaliser can walk, and a 1 MiB frame can carry tens of
 * thousands of levels.
 */

const NOW = new Date('2026-12-16T15:00:00.000Z')

function fixture() {
  const nodeId = mintNodeId()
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
  const envelope = buildEnvelope(
    {
      eventId: uuidv7(),
      originNodeId: nodeId,
      principalId: mintPrincipalId(),
      aggregateId: uuidv7(),
      sequence: 1,
      privacyClassification: 'public',
      expiry: '2030-01-01T00:00:00.000Z',
      now: NOW,
    },
    pair.privateKey,
    descriptor,
  )
  const frameFor = (payload: unknown, digest?: string) => {
    const payload_digest = digest ?? payloadDigest(payload)
    return {
      protocol_version: 'gf-fed-1.0',
      envelope,
      payload,
      payload_digest,
      payload_signature: signPayloadBinding(envelope.event_id, payload_digest, pair.privateKey, descriptor),
      transport_nonce: generateTransportNonce(),
    }
  }
  return {directory: {nodeId, keys: [descriptor]}, frameFor}
}

function nested(depth: number): unknown {
  let value: unknown = 'leaf'
  for (let i = 0; i < depth; i += 1) value = [value]
  return value
}

describe('federation frame payload depth', () => {
  it('accepts a correctly signed payload at the depth bound', () => {
    const {directory, frameFor} = fixture()
    expect(verifyDeliveryFrame(frameFor(nested(128)), directory, NOW).valid).toBe(true)
    expect(verifyDeliveryFrame(frameFor({type: 'notification.follow'}), directory, NOW).valid).toBe(true)
  })

  it('refuses one level past the bound as MALFORMED, even when correctly signed', () => {
    const {directory, frameFor} = fixture()
    expect(verifyDeliveryFrame(frameFor(nested(129)), directory, NOW)).toMatchObject({
      valid: false,
      reason: 'MALFORMED',
    })
  })

  it('never throws on wire-depth or non-JSON payloads', () => {
    const {directory, frameFor} = fixture()
    const dummyDigest = '0'.repeat(64)
    // Exactly what an in-cap wire frame can carry: JSON.parse accepts this,
    // the recursive canonicaliser cannot walk it.
    const wireDeep = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000)) as unknown
    const circular: Record<string, unknown> = {}
    circular.self = circular
    for (const payload of [wireDeep, circular, {count: 1n}, undefined]) {
      expect(verifyDeliveryFrame(frameFor(payload, dummyDigest), directory, NOW)).toMatchObject({
        valid: false,
        reason: 'MALFORMED',
      })
    }
  })

  it('walks a wide payload by cursor, never materialising its children', () => {
    const {directory, frameFor} = fixture()
    const dummyDigest = '0'.repeat(64)
    // Structural proof, no memory assertion: the first child alone is one
    // level past the bound, and every wide sibling counts its own reads.
    // A traversal that materialises a container's children up front
    // (Object.values, or pushing one stack entry per child) fires every
    // getter before reaching a verdict, so its memory grows with width.
    // A cursor walk descends into the first child and refuses before any
    // sibling is read, keeping the explicit stack bounded by depth.
    let siblingReads = 0
    const countRead = () => {
      siblingReads += 1
      return 0
    }
    const wideArray: unknown[] = [nested(128)]
    for (let i = 1; i <= 20_000; i += 1) {
      Object.defineProperty(wideArray, i, {enumerable: true, get: countRead})
    }
    expect(verifyDeliveryFrame(frameFor(wideArray, dummyDigest), directory, NOW)).toMatchObject({
      valid: false,
      reason: 'MALFORMED',
    })
    expect(siblingReads).toBe(0)

    const wideObject: Record<string, unknown> = {deep: nested(128)}
    for (let i = 0; i < 20_000; i += 1) {
      Object.defineProperty(wideObject, `k${i}`, {enumerable: true, get: countRead})
    }
    expect(verifyDeliveryFrame(frameFor(wideObject, dummyDigest), directory, NOW)).toMatchObject({
      valid: false,
      reason: 'MALFORMED',
    })
    expect(siblingReads).toBe(0)
  })

  it('accepts a correctly signed wide shallow payload', () => {
    const {directory, frameFor} = fixture()
    const wide = Array.from({length: 100_000}, (_, i) => (i % 2 === 0 ? 0 : {}))
    expect(verifyDeliveryFrame(frameFor(wide), directory, NOW).valid).toBe(true)
  })
})
