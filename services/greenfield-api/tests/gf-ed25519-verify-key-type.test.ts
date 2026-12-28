import {generateKeyPairSync, sign, type KeyObject} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {buildEnvelope, verifyEnvelope} from '@modula/greenfield-federation'
import {
  ed25519Sign,
  ed25519Verify,
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'

/**
 * Ed25519 is the only federation signature algorithm (crypto.ts), but
 * node:crypto verify(null, ...) happily verifies RSA, EC and Ed448
 * signatures too. The verifier must check the key material itself, not
 * trust a descriptor that merely claims algorithm Ed25519: key
 * directories arrive from peers and snapshots, and every envelope, ack,
 * frame, manifest and directory check funnels through ed25519Verify.
 */

const DATA = Buffer.from('greenfield federation', 'utf8')

function nonEd25519Pairs(): {name: string; publicKey: KeyObject; privateKey: KeyObject}[] {
  return [
    {name: 'rsa', ...generateKeyPairSync('rsa', {modulusLength: 2048})},
    {name: 'ec', ...generateKeyPairSync('ec', {namedCurve: 'P-256'})},
    {name: 'ed448', ...generateKeyPairSync('ed448')},
  ]
}

describe('ed25519Verify key type', () => {
  it('refuses valid RSA, EC and Ed448 signatures, accepts Ed25519', () => {
    for (const pair of nonEd25519Pairs()) {
      const signature = sign(null, DATA, pair.privateKey).toString('base64')
      expect(ed25519Verify(publicKeyDerBase64(pair.publicKey), DATA, signature), pair.name).toBe(false)
    }
    const pair = generateKeyPairSync('ed25519')
    const signature = ed25519Sign(pair.privateKey, DATA)
    expect(ed25519Verify(publicKeyDerBase64(pair.publicKey), DATA, signature)).toBe(true)
    expect(ed25519Verify(publicKeyDerBase64(pair.publicKey), Buffer.from('tampered'), signature)).toBe(false)
  })

  it('an envelope signed with an RSA key mislabelled Ed25519 never verifies', () => {
    const nodeId = mintNodeId()
    const pair = generateKeyPairSync('rsa', {modulusLength: 2048})
    const descriptor: GreenfieldKeyDescriptor = {
      keyId: 'node-identity-01',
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
      },
      pair.privateKey,
      descriptor,
    )
    const result = verifyEnvelope(envelope, {nodeId, keys: [descriptor]}, new Date('2026-12-16T00:00:00.000Z'))
    expect(result.valid).toBe(false)
  })
})
