import {createHash, randomInt} from 'node:crypto'

/**
 * Builder Programme step 6: install-code format (PLAN.md §2.3).
 *
 * Codes are human-readable and typeable: `MOD-XXXX-XXXX-XXXX`, 12 Crockford
 * base32 characters (no 0/O, 1/I/L, U) so nothing is ambiguous when typed.
 * Only the SHA-256 of the compact form is stored; the plaintext is shown
 * once, at issue, and never again.
 */

/** Crockford base32 alphabet: digits + A-Z minus I, L, O, U. */
export const INSTALL_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const INSTALL_CODE_GROUP_SIZE = 4
export const INSTALL_CODE_GROUP_COUNT = 3
/** Characters in the compact (dash-less, prefix-less) form. */
export const INSTALL_CODE_LENGTH = INSTALL_CODE_GROUP_SIZE * INSTALL_CODE_GROUP_COUNT

export function generateInstallCode(): string {
  let compact = ''
  for (let i = 0; i < INSTALL_CODE_LENGTH; i++) compact += INSTALL_CODE_ALPHABET[randomInt(INSTALL_CODE_ALPHABET.length)]
  return formatInstallCode(compact)
}

export function formatInstallCode(compact: string): string {
  const groups: string[] = []
  for (let i = 0; i < compact.length; i += INSTALL_CODE_GROUP_SIZE) groups.push(compact.slice(i, i + INSTALL_CODE_GROUP_SIZE))
  return `MOD-${groups.join('-')}`
}

/**
 * Normalise user-typed input: strip separators/whitespace, uppercase, fold
 * Crockford aliases (O→0, I/L→1), drop an optional MOD- prefix. Returns the
 * 12-character compact form, or null when the input cannot be a code.
 * A compact code can never contain O (it is not in the alphabet), so
 * stripping a leading MOD prefix cannot eat a real code's first group.
 */
export function normalizeInstallCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let text = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (text.startsWith('MOD')) text = text.slice(3)
  text = text.replaceAll('O', '0').replaceAll('I', '1').replaceAll('L', '1')
  if (text.length !== INSTALL_CODE_LENGTH) return null
  if ([...text].some(char => !INSTALL_CODE_ALPHABET.includes(char))) return null
  return text
}

export function hashInstallCode(compact: string): string {
  return createHash('sha256').update(compact, 'utf8').digest('hex')
}
