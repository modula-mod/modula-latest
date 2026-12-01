import {describe, expect, it} from 'vitest'
import {SHA512_CRYPT_ROUNDS, SHA512_CRYPT_SALT_LENGTH, sha512Crypt} from '../src/mail/sha512-crypt.js'

// Reference vectors produced by the host's `openssl passwd -6` (the same
// crypt(3) implementation Dovecot's `doveadm pw` uses) for the same
// password + salt. The passwords below are test-only values invented for
// these vectors — never real credentials. A live run additionally
// confirmed `doveadm pw -t` accepts a hash produced here and rejects a
// wrong password for it.
describe('sha512Crypt', () => {
  it('matches openssl passwd -6 for a 17-character password', () => {
    expect(sha512Crypt('test-password-123', 'testsalt12345678')).toBe(
      '$6$testsalt12345678$XAa4N7XheJvank5oGxPOV0KJNy8.Z9xrI95NdV8hZ5hQSukOBf5tCJqwZ3uf9ZD2xAV.gDP2M1kcet5f8XXvC0',
    )
  })

  it('matches openssl passwd -6 for "Hello world!"', () => {
    expect(sha512Crypt('Hello world!', 'Ab3./xYz01234567')).toBe(
      '$6$Ab3./xYz01234567$av/GOQGRfmg5Ti5uJhYeiE9ru5U.u4eDAv4mBAQDT3AH6nY5E97.nhb8CFCYVDbBBI0xSOfA/l1/f3yYkb1NE.',
    )
  })

  it('hashes an empty password to the same shape (mailbox secrets are never empty, but the function must not crash)', () => {
    expect(sha512Crypt('', 'emptysalt1234567')).toMatch(/^\$6\$emptysalt1234567\$[a-zA-Z0-9./]{86}$/)
  })

  it('is deterministic for the same password + salt', () => {
    expect(sha512Crypt('some-password', 'fixedsalt1234567')).toBe(sha512Crypt('some-password', 'fixedsalt1234567'))
  })

  it('generates a random 16-character salt when none is given', () => {
    const first = sha512Crypt('some-password')
    const second = sha512Crypt('some-password')
    expect(first).toMatch(/^\$6\$[a-zA-Z0-9./]{16}\$[a-zA-Z0-9./]{86}$/)
    expect(second).toMatch(/^\$6\$[a-zA-Z0-9./]{16}\$[a-zA-Z0-9./]{86}$/)
    expect(first).not.toBe(second)
    expect(SHA512_CRYPT_SALT_LENGTH).toBe(16)
    expect(SHA512_CRYPT_ROUNDS).toBe(5_000)
  })

  it('rejects salts outside [a-zA-Z0-9./] or longer than 16 characters', () => {
    expect(() => sha512Crypt('some-password', 'has space in it!')).toThrow()
    expect(() => sha512Crypt('some-password', '12345678901234567')).toThrow()
    expect(() => sha512Crypt('some-password', '')).toThrow()
  })
})
