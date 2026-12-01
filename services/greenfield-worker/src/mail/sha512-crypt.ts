import {createHash, randomBytes} from 'node:crypto'

// SHA-512 crypt (`$6$`), the Unix crypt(3) password-hash format Dovecot
// and the operator recovery used for `modula_mailboxes.password`
// (`{SHA512-CRYPT}$6$...`).
//
// Node's `crypto` has no crypt(3), and the worker runtime image ships no
// `openssl`/`doveadm` binary to shell out to, so this is a small,
// self-contained implementation of the published algorithm (Ulrich Drepper,
// "Unix crypt using SHA-256 and SHA-512"; the glibc reference
// implementation), built only on SHA-512 from `node:crypto` — no custom
// hash primitive.
//
// Verified against the host's reference implementations, not just against
// itself: the committed tests assert the exact outputs `openssl passwd -6`
// produces for the same password + salt, and the live verification run
// confirmed `doveadm pw -t` accepts a hash produced here. If this file
// ever changes, those vectors must still pass.

export const SHA512_CRYPT_ROUNDS = 5_000
export const SHA512_CRYPT_SALT_LENGTH = 16

const CRYPT_ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function sha512(data: Buffer): Buffer {
  return createHash('sha512').update(data).digest()
}

/** `buffer` cycled (repeated, truncated) to exactly `length` bytes. */
function repeatTo(buffer: Buffer, length: number): Buffer {
  const out = Buffer.alloc(length)
  for (let i = 0; i < length; i++) out[i] = buffer[i % buffer.length]!
  return out
}

/**
 * Encode the 64-byte digest into the 86-character crypt base64 form.
 * Byte order is the SHA-512-crypt order (not sequential): 21 triples of
 * three digest bytes → four characters each, then the final byte alone →
 * two characters. Each triple is encoded little-endian, low six bits first.
 */
function encodeDigest(digest: Buffer): string {
  const triples: [number, number, number][] = [
    [0, 21, 42],
    [22, 43, 1],
    [44, 2, 23],
    [3, 24, 45],
    [25, 46, 4],
    [47, 5, 26],
    [6, 27, 48],
    [28, 49, 7],
    [50, 8, 29],
    [9, 30, 51],
    [31, 52, 10],
    [53, 11, 32],
    [12, 33, 54],
    [34, 55, 13],
    [56, 14, 35],
    [15, 36, 57],
    [37, 58, 16],
    [59, 17, 38],
    [18, 39, 60],
    [40, 61, 19],
    [62, 20, 41],
  ]
  let out = ''
  for (const [a, b, c] of triples) {
    let w = (digest[a]! << 16) | (digest[b]! << 8) | digest[c]!
    for (let i = 0; i < 4; i++) {
      out += CRYPT_ALPHABET[w & 0x3f]!
      w >>= 6
    }
  }
  let w = digest[63]!
  for (let i = 0; i < 2; i++) {
    out += CRYPT_ALPHABET[w & 0x3f]!
    w >>= 6
  }
  return out
}

export function randomSha512CryptSalt(length: number = SHA512_CRYPT_SALT_LENGTH): string {
  const bytes = randomBytes(length)
  let salt = ''
  for (const byte of bytes) salt += CRYPT_ALPHABET[byte % CRYPT_ALPHABET.length]!
  return salt
}

function assertSalt(salt: string): void {
  if (salt.length === 0 || salt.length > SHA512_CRYPT_SALT_LENGTH) {
    throw new Error(`SHA512-CRYPT salt must be 1–${SHA512_CRYPT_SALT_LENGTH} characters`)
  }
  for (const char of salt) {
    if (!CRYPT_ALPHABET.includes(char)) {
      throw new Error('SHA512-CRYPT salt must use only [a-zA-Z0-9./]')
    }
  }
}

/**
 * SHA-512 crypt of `password` under `salt` (16 random characters when
 * omitted). Returns the full `$6$<salt>$<hash>` string — the caller adds
 * the `{SHA512-CRYPT}` scheme prefix when a Dovecot-style value is needed.
 * The password is handled as UTF-8 bytes, exactly as crypt(3) does.
 */
export function sha512Crypt(password: string, salt: string = randomSha512CryptSalt()): string {
  assertSalt(salt)
  const pw = Buffer.from(password, 'utf8')
  const saltBytes = Buffer.from(salt, 'ascii')

  // Alternate digest B = SHA512(password + salt + password).
  const b = sha512(Buffer.concat([pw, saltBytes, pw]))

  // Digest A = SHA512(password + salt + B cycled to len(password) +
  // one of B / password per bit of len(password), low bit first).
  const aParts: Buffer[] = [pw, saltBytes, repeatTo(b, pw.length)]
  for (let n = pw.length; n > 0; n >>= 1) {
    aParts.push(n & 1 ? b : pw)
  }
  let c = sha512(Buffer.concat(aParts))

  // P = first len(password) bytes of SHA512(password repeated
  // len(password) times); S = first len(salt) bytes of SHA512(salt
  // repeated 16 + A[0] times) — A[0], the first byte of digest A above,
  // not of B: the reference implementation overwrites its B buffer with A
  // before computing S.
  const p = sha512(Buffer.concat(Array.from({length: pw.length}, () => pw))).subarray(0, pw.length)
  const s = sha512(Buffer.concat(Array.from({length: 16 + c[0]!}, () => saltBytes))).subarray(0, saltBytes.length)

  for (let i = 0; i < SHA512_CRYPT_ROUNDS; i++) {
    const parts: Buffer[] = [i % 2 === 1 ? p : c]
    if (i % 3 !== 0) parts.push(s)
    if (i % 7 !== 0) parts.push(p)
    parts.push(i % 2 === 1 ? c : p)
    c = sha512(Buffer.concat(parts))
  }

  return `$6$${salt}$${encodeDigest(c)}`
}
