import {describe, expect, it} from 'vitest'
import {
  PINNED_TRUST_ROOTS_PROTOCOL_VERSION,
  parsePinnedTrustRoots,
} from '@modula/greenfield-federation-delivery'

/**
 * A pinned Master key has one identity, however its base64 is spelled.
 * Node's base64 decoder ignores whitespace and stray characters and
 * accepts missing or excess padding, so comparing the raw strings let
 * the same SPKI key be pinned under two keyIds -- the exact ambiguity
 * parsePinnedTrustRoots says it refuses.
 */

// Synthetic public material only: an Ed25519 SPKI header plus 32 fixed
// public bytes. No private key exists for these fixtures in this test.
function spkiBase64(fill: number): string {
  return Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'),
    Buffer.alloc(32, fill),
  ]).toString('base64')
}

function document(roots: Array<{keyId: string; publicKeyDerBase64: string}>) {
  return {protocol_version: PINNED_TRUST_ROOTS_PROTOCOL_VERSION, roots}
}

describe('pinned trust roots canonical key identity', () => {
  const key = spkiBase64(7)

  it('refuses the same key under two keyIds when the padding is dropped', () => {
    expect(() =>
      parsePinnedTrustRoots(
        document([
          {keyId: 'master-a', publicKeyDerBase64: key},
          {keyId: 'master-b', publicKeyDerBase64: key.replace(/=+$/, '')},
        ]),
      ),
    ).toThrow(/same Master public key/)
  })

  it('refuses the same key under two keyIds when whitespace is embedded', () => {
    expect(() =>
      parsePinnedTrustRoots(
        document([
          {keyId: 'master-a', publicKeyDerBase64: key},
          {keyId: 'master-b', publicKeyDerBase64: key.slice(0, 10) + ' \n' + key.slice(10)},
        ]),
      ),
    ).toThrow(/same Master public key/)
  })

  it('normalises a non-canonical spelling to the canonical SPKI base64', () => {
    const roots = parsePinnedTrustRoots(
      document([{keyId: 'master-a', publicKeyDerBase64: key.replace(/=+$/, '')}]),
    )
    expect(roots).toEqual([{keyId: 'master-a', publicKeyDerBase64: key}])
  })

  it('still accepts two genuinely different keys', () => {
    const roots = parsePinnedTrustRoots(
      document([
        {keyId: 'master-a', publicKeyDerBase64: key},
        {keyId: 'master-b', publicKeyDerBase64: spkiBase64(8)},
      ]),
    )
    expect(roots.map(root => root.keyId)).toEqual(['master-a', 'master-b'])
  })
})
