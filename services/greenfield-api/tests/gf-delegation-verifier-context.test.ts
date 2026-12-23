import {generateKeyPairSync} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  publicKeyDerBase64,
  signDelegation,
  verifyDelegation,
  type GreenfieldDelegationPayload,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'

/**
 * The delegation verifier's own context is trust input too. An invalid
 * caller clock used to make every time comparison false (NaN), so an
 * expired but validly signed delegation verified; a non-Date threw.
 * A NaN knownEpoch likewise disabled the stale-epoch check. Both must
 * fail closed before any credential is accepted.
 */

const NODE = 'gf-node:019feda2-9968-700b-a23d-e4981023eda0'
const NOW = new Date('2026-12-03T19:30:00.000Z')

function fixture(overrides: Partial<GreenfieldDelegationPayload> = {}) {
  const pair = generateKeyPairSync('ed25519')
  const directory: GreenfieldKeyDirectory = {
    nodeId: NODE,
    keys: [
      {
        keyId: 'del-01',
        purpose: 'IDENTITY_DELEGATION',
        algorithm: 'Ed25519',
        publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
        validFrom: '2026-12-01T00:00:00.000Z',
        validUntil: null,
        state: 'ACTIVE',
        rotatedFromKeyId: null,
        rotatedAt: null,
      },
    ],
  }
  const payload: GreenfieldDelegationPayload = {
    protocol_version: 'greenfield-identity/1.0',
    principal_id: 'gf-principal:019fedc4-5678-700d-8def-abcdef123456',
    home_node_id: NODE,
    account_id: '019fedc4-5678-700d-8def-abcdef123456',
    key_id: 'del-01',
    key_purpose: 'IDENTITY_DELEGATION',
    schema_version: 1,
    epoch: 1,
    issued_at: '2026-12-03T19:00:00.000Z',
    expires_at: '2026-12-03T20:00:00.000Z',
    contact_bindings: {
      email: {address: 'operator@test.modula', verifiedAt: '2026-11-27T10:00:00.000Z'},
    },
    previous_delegation_hash: null,
    ...overrides,
  }
  return {delegation: signDelegation(payload, pair.privateKey), directory}
}

describe('delegation verifier context', () => {
  it('refuses an invalid caller clock instead of accepting an expired delegation', () => {
    const {delegation, directory} = fixture({
      issued_at: '2020-01-01T00:00:00.000Z',
      expires_at: '2020-01-01T01:00:00.000Z',
    })
    const refusal = {valid: false, reason: 'MALFORMED', detail: 'observedAt must be a valid Date'}
    for (const observedAt of [
      new Date(Number.NaN),
      '2026-12-03T19:30:00.000Z',
      {getTime: () => 0},
      Object.create(Date.prototype),
      null,
    ]) {
      expect(
        verifyDelegation(delegation, {
          keyDirectory: directory,
          knownEpoch: null,
          observedAt: observedAt as Date,
        }),
      ).toEqual(refusal)
    }
    // A real Date with an overridden getTime is read through
    // Date.prototype, so the override cannot move the clock.
    const shifting = new Date(NOW)
    shifting.getTime = () => Number.NaN
    expect(
      verifyDelegation(delegation, {keyDirectory: directory, knownEpoch: null, observedAt: shifting}),
    ).toMatchObject({valid: false, reason: 'EXPIRED'})
  })

  it('refuses a knownEpoch that is not null or a safe integer >= 1', () => {
    const {delegation, directory} = fixture()
    const refusal = {
      valid: false,
      reason: 'EPOCH_INVALID',
      detail: 'knownEpoch must be null or a safe integer >= 1',
    }
    for (const knownEpoch of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, 0, -1, '2', undefined]) {
      expect(
        verifyDelegation(delegation, {
          keyDirectory: directory,
          knownEpoch: knownEpoch as number,
          observedAt: NOW,
        }),
      ).toEqual(refusal)
    }
  })

  it('leaves valid clocks and epochs unchanged', () => {
    const {delegation, directory} = fixture()
    expect(verifyDelegation(delegation, {keyDirectory: directory, knownEpoch: null, observedAt: NOW})).toMatchObject({
      valid: true,
      epoch: 1,
    })
    expect(verifyDelegation(delegation, {keyDirectory: directory, knownEpoch: 1, observedAt: NOW})).toMatchObject({
      valid: true,
      epoch: 1,
    })
    expect(verifyDelegation(delegation, {keyDirectory: directory, knownEpoch: 2, observedAt: NOW})).toMatchObject({
      valid: false,
      reason: 'EPOCH_STALE',
    })
  })
})
