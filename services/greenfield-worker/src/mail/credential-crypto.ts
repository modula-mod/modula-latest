import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12
const AUTH_TAG_LENGTH = 16

/**
 * Mailbox credential encryption (worker-only). DESIGN.md §5: the mailbox
 * password is encrypted at provision time with a dedicated versioned env
 * key (`MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY`, base64 32-byte
 * AES-256-GCM, with a `_PREVIOUS` for rotation) and only ever decrypted in
 * worker memory, for the IMAP/SMTP call that needs it, into a Buffer the
 * caller zeroes afterwards. The API never sees the key and there is no
 * decryption path in the API.
 *
 * Layout mirrors the existing precedent
 * (`services/greenfield-api/src/security/crypto.ts`, worker
 * `bridges/atproto/session-crypto.ts`): `iv(12) || authTag(16) ||
 * ciphertext`, AES-256-GCM via Node's `createCipheriv`/`createDecipheriv` —
 * no custom cryptographic primitive.
 *
 * Key versions are slots, exactly as the precedent does: version 1 is the
 * current key, version 0 is the previous key. That has one sharp edge the
 * decrypt path must handle: a row sealed while the old key was current
 * carries version "1", and after a rotation deploy slot 1 holds the NEW
 * key — so a strict lookup by stored version would fail for every
 * pre-rotation row, including inside the re-encryption job itself.
 * `decryptMailboxSecret` therefore tries the stored version first and
 * falls back to the other configured key on an authentication failure;
 * AES-GCM's auth tag makes a wrong-key attempt fail cleanly, so the
 * fallback can only succeed for a row the other key actually sealed.
 * Rows are normalised to the current key by `reencryptMailboxSecret`.
 */
export class MailboxCredentialUnavailableError extends Error {
  readonly code = 'MAILBOX_CREDENTIAL_UNAVAILABLE' as const
  constructor(message: string) {
    super(message)
    this.name = 'MailboxCredentialUnavailableError'
  }
}

export function encryptWithKey(plaintext: string | Buffer, key: Buffer): Buffer {
  if (key.length !== 32) {
    throw new Error('Encryption key must be 32 bytes for AES-256-GCM')
  }
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const input = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()])
  const authTag = cipher.getAuthTag()
  return Buffer.concat([iv, authTag, ciphertext])
}

export function decryptWithKey(blob: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) {
    throw new Error('Encryption key must be 32 bytes for AES-256-GCM')
  }
  if (blob.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error('Encrypted blob is too short to contain iv + authTag')
  }
  const iv = blob.subarray(0, IV_LENGTH)
  const authTag = blob.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH)
  const ciphertext = blob.subarray(IV_LENGTH + AUTH_TAG_LENGTH)
  const decipher = createDecipheriv(ALGORITHM, key, iv)
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** Highest configured version is the current key (1 when only it is set). */
export function currentMailboxKeyVersion(encryptionKeysByVersion: Map<number, Buffer>): number {
  const versions = [...encryptionKeysByVersion.keys()]
  if (versions.length === 0) {
    throw new MailboxCredentialUnavailableError('No mailbox credential encryption key is configured')
  }
  return Math.max(...versions)
}

export type EncryptedMailboxSecret = {
  ciphertext: Buffer
  keyVersion: number
}

/** Encrypts a generated mailbox secret with the current key. */
export function encryptMailboxSecret(
  encryptionKeysByVersion: Map<number, Buffer>,
  plaintext: string | Buffer,
): EncryptedMailboxSecret {
  const keyVersion = currentMailboxKeyVersion(encryptionKeysByVersion)
  const key = encryptionKeysByVersion.get(keyVersion)
  if (!key) {
    throw new MailboxCredentialUnavailableError(`No mailbox credential encryption key available for version ${keyVersion}`)
  }
  return {ciphertext: encryptWithKey(plaintext, key), keyVersion}
}

/**
 * Decrypts a stored credential. Tries the stored version first, then the
 * other configured key (the rotation window — see the module comment).
 * Returns a Buffer the caller must zero with `zeroBuffer` after use; the
 * plaintext is never logged, never returned as a string, and never placed
 * in a job payload.
 */
export function decryptMailboxSecret(
  encryptionKeysByVersion: Map<number, Buffer>,
  ciphertext: Buffer,
  keyVersion: number,
): Buffer {
  const tried: number[] = []
  const ordered = [keyVersion, ...[...encryptionKeysByVersion.keys()].filter(version => version !== keyVersion).sort((a, b) => b - a)]
  for (const version of ordered) {
    const key = encryptionKeysByVersion.get(version)
    if (!key) continue
    tried.push(version)
    try {
      return decryptWithKey(ciphertext, key)
    } catch {
      // Wrong key for this blob (rotation window) or a corrupt blob; try
      // the other configured key before giving up.
    }
  }
  throw new MailboxCredentialUnavailableError(
    `No configured mailbox credential key can decrypt the stored credential (tried versions: ${tried.length > 0 ? tried.join(', ') : 'none'})`,
  )
}

/**
 * Key rotation (the mailbox password itself does NOT change): decrypts with
 * whichever configured key sealed the row and re-encrypts with the current
 * key. Returns null when the row is already sealed with the current key.
 * The decrypted plaintext is zeroed before returning.
 */
export function reencryptMailboxSecret(
  encryptionKeysByVersion: Map<number, Buffer>,
  ciphertext: Buffer,
  keyVersion: number,
): EncryptedMailboxSecret | null {
  const currentVersion = currentMailboxKeyVersion(encryptionKeysByVersion)
  const currentKey = encryptionKeysByVersion.get(currentVersion)
  if (currentKey && keyVersion === currentVersion) {
    try {
      const probe = decryptWithKey(ciphertext, currentKey)
      zeroBuffer(probe)
      return null
    } catch {
      // Stale slot: sealed with the old key while it was current, so the
      // stored version now names the new key. Fall through to the
      // fallback decrypt below.
    }
  }
  const plaintext = decryptMailboxSecret(encryptionKeysByVersion, ciphertext, keyVersion)
  try {
    return encryptMailboxSecret(encryptionKeysByVersion, plaintext)
  } finally {
    zeroBuffer(plaintext)
  }
}

/** Overwrites a decrypted-plaintext buffer so the secret does not linger. */
export function zeroBuffer(buffer: Buffer): void {
  buffer.fill(0)
}
