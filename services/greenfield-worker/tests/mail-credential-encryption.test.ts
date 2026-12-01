import {randomBytes} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  currentMailboxKeyVersion,
  decryptMailboxSecret,
  decryptWithKey,
  encryptMailboxSecret,
  encryptWithKey,
  MailboxCredentialUnavailableError,
  reencryptMailboxSecret,
  zeroBuffer,
} from '../src/mail/credential-crypto.js'

// Unit tests for mailbox credential encryption (DESIGN.md §5). No database,
// no network, no provider: keys are ephemeral test material only, generated
// in this file and never written anywhere.

const oldKey = randomBytes(32)
const newKey = randomBytes(32)
const secret = 'mailbox-secret-0123456789abcdef'

function keysBeforeRotation(): Map<number, Buffer> {
  return new Map([[1, oldKey]])
}

function keysAfterRotation(): Map<number, Buffer> {
  return new Map([
    [0, oldKey],
    [1, newKey],
  ])
}

describe('encryptMailboxSecret / decryptMailboxSecret', () => {
  it('round-trips a generated secret', () => {
    const keys = keysBeforeRotation()
    const {ciphertext, keyVersion} = encryptMailboxSecret(keys, secret)
    expect(keyVersion).toBe(1)
    const plaintext = decryptMailboxSecret(keys, ciphertext, keyVersion)
    try {
      expect(plaintext.toString('utf8')).toBe(secret)
    } finally {
      zeroBuffer(plaintext)
    }
  })

  it('stores a different ciphertext for the same secret on every encrypt (random IV)', () => {
    const keys = keysBeforeRotation()
    const first = encryptMailboxSecret(keys, secret)
    const second = encryptMailboxSecret(keys, secret)
    expect(second.ciphertext.equals(first.ciphertext)).toBe(false)
    for (const encrypted of [first, second]) {
      const plaintext = decryptMailboxSecret(keys, encrypted.ciphertext, encrypted.keyVersion)
      try {
        expect(plaintext.toString('utf8')).toBe(secret)
      } finally {
        zeroBuffer(plaintext)
      }
    }
  })

  it('encrypts with the current (highest-version) key', () => {
    const keys = keysAfterRotation()
    const {ciphertext, keyVersion} = encryptMailboxSecret(keys, secret)
    expect(keyVersion).toBe(1)
    expect(decryptWithKey(ciphertext, newKey).toString('utf8')).toBe(secret)
    expect(() => decryptWithKey(ciphertext, oldKey)).toThrow()
  })

  it('never stores the plaintext in the ciphertext', () => {
    const keys = keysBeforeRotation()
    const {ciphertext} = encryptMailboxSecret(keys, secret)
    expect(ciphertext.indexOf(Buffer.from(secret, 'utf8'))).toBe(-1)
    expect(ciphertext.indexOf(Buffer.from('mailbox-secret', 'utf8'))).toBe(-1)
  })

  it('rejects a blob no configured key can decrypt', () => {
    const keys = keysBeforeRotation()
    const {ciphertext} = encryptMailboxSecret(keys, secret)
    expect(() => decryptMailboxSecret(new Map([[1, randomBytes(32)]]), ciphertext, 1)).toThrow(
      MailboxCredentialUnavailableError,
    )
    expect(() => decryptMailboxSecret(new Map(), ciphertext, 1)).toThrow(MailboxCredentialUnavailableError)
  })

  it('rejects a tampered blob', () => {
    const keys = keysBeforeRotation()
    const {ciphertext, keyVersion} = encryptMailboxSecret(keys, secret)
    const tampered = Buffer.from(ciphertext)
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff
    expect(() => decryptMailboxSecret(keys, tampered, keyVersion)).toThrow(MailboxCredentialUnavailableError)
  })
})

describe('key rotation (reencryptMailboxSecret)', () => {
  it('decrypts a pre-rotation row with the previous key and re-encrypts it under the current key', () => {
    const before = keysBeforeRotation()
    const {ciphertext, keyVersion} = encryptMailboxSecret(before, secret)
    expect(keyVersion).toBe(1)

    // After the rotation deploy, slot 1 holds the new key and the old key
    // is the previous key — yet the row still says version 1. Decrypt must
    // find it via the previous key.
    const after = keysAfterRotation()
    const plaintext = decryptMailboxSecret(after, ciphertext, keyVersion)
    try {
      expect(plaintext.toString('utf8')).toBe(secret)
    } finally {
      zeroBuffer(plaintext)
    }

    const reencrypted = reencryptMailboxSecret(after, ciphertext, keyVersion)
    expect(reencrypted).not.toBeNull()
    expect(reencrypted!.keyVersion).toBe(1)
    expect(reencrypted!.ciphertext.equals(ciphertext)).toBe(false)
    // The new blob decrypts directly with the current key — no fallback.
    expect(decryptWithKey(reencrypted!.ciphertext, newKey).toString('utf8')).toBe(secret)
    expect(() => decryptWithKey(reencrypted!.ciphertext, oldKey)).toThrow()
    // And the helper agrees it is current now.
    expect(reencryptMailboxSecret(after, reencrypted!.ciphertext, reencrypted!.keyVersion)).toBeNull()
  })

  it('returns null when the row is already sealed with the current key', () => {
    const keys = keysAfterRotation()
    const {ciphertext, keyVersion} = encryptMailboxSecret(keys, secret)
    expect(reencryptMailboxSecret(keys, ciphertext, keyVersion)).toBeNull()
  })

  it('fails closed when no configured key can decrypt the row', () => {
    const before = keysBeforeRotation()
    const {ciphertext, keyVersion} = encryptMailboxSecret(before, secret)
    // Previous key dropped before re-encryption ran: undecryptable.
    const withoutPrevious = new Map([[1, newKey]])
    expect(() => reencryptMailboxSecret(withoutPrevious, ciphertext, keyVersion)).toThrow(
      MailboxCredentialUnavailableError,
    )
  })
})

describe('helpers', () => {
  it('currentMailboxKeyVersion is the highest configured version and refuses an empty map', () => {
    expect(currentMailboxKeyVersion(new Map([[1, oldKey]]))).toBe(1)
    expect(currentMailboxKeyVersion(keysAfterRotation())).toBe(1)
    expect(() => currentMailboxKeyVersion(new Map())).toThrow(MailboxCredentialUnavailableError)
    expect(() => encryptMailboxSecret(new Map(), secret)).toThrow(MailboxCredentialUnavailableError)
  })

  it('encryptWithKey refuses a non-32-byte key', () => {
    expect(() => encryptWithKey(secret, randomBytes(16))).toThrow('32 bytes')
    expect(() => decryptWithKey(randomBytes(40), randomBytes(16))).toThrow('32 bytes')
  })

  it('zeroBuffer overwrites every byte', () => {
    const buffer = Buffer.from(secret, 'utf8')
    zeroBuffer(buffer)
    expect(buffer.equals(Buffer.alloc(buffer.length))).toBe(true)
  })
})
