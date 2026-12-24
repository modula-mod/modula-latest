import {generateKeyPairSync, type KeyObject} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {verifyNodeRotationRecord} from '@modula/greenfield-directory'
import {
  canonicalSignableBytes,
  ed25519Sign,
  publicKeyDerBase64,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'

/**
 * A NODE_IDENTITY rotation record must be bound to the node whose stored
 * key directory is being used to verify it. Valid old-key and new-key
 * signatures over a record naming a different node must not verify
 * against this node's directory: key ids are only unique per node, so
 * without the binding one node's directory could vouch for another
 * node's rotation. Pure tests, test keys generated per run, no database.
 */

const NOW = new Date('2026-12-16T12:00:00.000Z')
const ROTATED_AT = '2026-12-16T11:00:00.000Z'

function descriptor(keyId: string, publicKey: KeyObject): GreenfieldKeyDescriptor {
  return {
    keyId,
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(publicKey),
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
}

function signedRotation(recordNodeId: string) {
  const oldKeys = generateKeyPairSync('ed25519')
  const newKeys = generateKeyPairSync('ed25519')
  const oldKey = descriptor('node-identity-1', oldKeys.publicKey)
  const payload = {
    nodeId: recordNodeId,
    oldKeyId: oldKey.keyId,
    newKey: descriptor('node-identity-2', newKeys.publicKey),
    rotatedAt: ROTATED_AT,
  }
  const bytes = canonicalSignableBytes(payload)
  return {
    record: {...payload, signature: ed25519Sign(oldKeys.privateKey, bytes)},
    newKeyProof: ed25519Sign(newKeys.privateKey, bytes),
    directory: {nodeId: 'test-node-a', keys: [oldKey]},
  }
}

describe('NODE_IDENTITY rotation node binding', () => {
  it('accepts a fully signed rotation naming the directory node', () => {
    const {record, newKeyProof, directory} = signedRotation('test-node-a')
    expect(verifyNodeRotationRecord(record, newKeyProof, directory, {now: NOW})).toEqual({
      valid: true,
    })
  })

  it('refuses a fully signed rotation naming a different node', () => {
    const {record, newKeyProof, directory} = signedRotation('test-node-b')
    const result = verifyNodeRotationRecord(record, newKeyProof, directory, {now: NOW})
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.reason).toBe('ROTATION_INVALID')
  })

  it('refuses an empty record nodeId', () => {
    const {record, newKeyProof, directory} = signedRotation('')
    expect(verifyNodeRotationRecord(record, newKeyProof, directory, {now: NOW}).valid).toBe(false)
  })
})
