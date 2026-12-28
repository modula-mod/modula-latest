import {describe, expect, it} from 'vitest'
import {
  IDENTITY_DELEGATION_KEY_GRACE_MS,
  rotationGraceUntil,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'

function descriptor(overrides: Partial<GreenfieldKeyDescriptor> = {}): GreenfieldKeyDescriptor {
  return {
    keyId: 'node-2026-12-16-01',
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: 'unused-by-rotation-grace',
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: null,
    state: 'ROTATED',
    rotatedFromKeyId: null,
    rotatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  }
}

describe('rotationGraceUntil', () => {
  it('returns the bounded grace end for a rotated key', () => {
    const rotatedAt = '2026-12-16T00:00:00.000Z'
    expect(rotationGraceUntil(descriptor({rotatedAt}))).toBe(
      new Date(Date.parse(rotatedAt) + IDENTITY_DELEGATION_KEY_GRACE_MS).toISOString(),
    )
    expect(rotationGraceUntil(descriptor({state: 'ACTIVE'}))).toBeNull()
    expect(rotationGraceUntil(descriptor({rotatedAt: null}))).toBeNull()
  })

  it('fails closed instead of throwing on an unusable rotatedAt', () => {
    // Key descriptors arrive from directory documents and stored rows, and
    // every verifier (envelope, frame, ack, media, delegation) calls this
    // expecting null for "no grace". A RangeError here would escape those
    // reason-coded verifiers instead of rejecting the key.
    expect(rotationGraceUntil(descriptor({rotatedAt: 'not-a-date'}))).toBeNull()
    expect(rotationGraceUntil(descriptor({rotatedAt: ''}))).toBeNull()
    // Parseable, but adding the grace window leaves the representable
    // Date range.
    expect(rotationGraceUntil(descriptor({rotatedAt: '+275760-09-13T00:00:00.000Z'}))).toBeNull()
  })
})
