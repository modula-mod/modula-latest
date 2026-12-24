import {validateHandle} from './handles.js'

/**
 * Principal-bound contact bindings (GF-D02-01).
 *
 * Founder decision, 2026-12-03 (Andrei): @modula.digital addresses and
 * future Modula phone numbers are independent of the user's home node —
 * moving between nodes must not require changing someone's email address or
 * telephone number. Address continuity is guaranteed.
 *
 * Consequences, recorded here as invariants:
 * - A contact binding lives on the PRINCIPAL, not on the node-local account.
 *   It survives relocation, handle changes, and account-ID reissue.
 * - The home node asserts the binding in the signed delegation (see
 *   delegation.ts): the destination can trust the address because the home
 *   node signed it, and the destination MUST NOT require the user to change
 *   the address.
 * - The destination MAY require re-verification of the binding through its
 *   own flow before activating mail/phone features. Re-verification is not
 *   re-provisioning: the address stays the same.
 * - This covers the ADDRESS (and number) only. The mailbox itself — storage,
 *   folders, messages — is a separate domain: V2 records mailbox migration
 *   policy as not established, and the mailbox move / re-provision /
 *   leave-behind decision is still open. A delegation carries address
 *   bindings only — never mailbox credentials, passwords, or access tokens.
 */

export const MODULA_MAIL_DOMAIN = 'modula.digital'

export type GreenfieldEmailBinding = {
  /** Full address, e.g. `andrei@modula.digital`. */
  address: string
  /** ISO 8601: when the issuing home node verified ownership of the address. */
  verifiedAt: string
}

export type GreenfieldPhoneBinding = {
  /** E.164 number, e.g. `+447700900000`. */
  numberE164: string
  /** ISO 8601: when the issuing home node verified ownership of the number. */
  verifiedAt: string
}

export type GreenfieldContactBindings = {
  email?: GreenfieldEmailBinding
  phone?: GreenfieldPhoneBinding
}

export class ContactBindingError extends Error {
  constructor(
    readonly code: 'INVALID_EMAIL' | 'INVALID_PHONE' | 'INVALID_BINDINGS',
    message: string,
  ) {
    super(message)
    this.name = 'ContactBindingError'
  }
}

const EMAIL_PATTERN = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i
const PHONE_E164_PATTERN = /^\+[1-9]\d{7,14}$/

/**
 * A delegation carries address bindings only (see the invariants above),
 * and its schema is versioned. An unknown field at any level of the
 * bindings therefore fails closed instead of being silently dropped here
 * while the signed payload still carries it for other consumers to read:
 * that gap is exactly how a mailbox credential or a future schema field
 * this verifier does not understand would travel inside a valid delegation.
 */
function hasOnlyKnownKeys(value: object, known: readonly string[]): boolean {
  return Object.keys(value).every(key => known.includes(key))
}

/**
 * Structural bounds the pattern above cannot express. The pattern alone
 * accepted `.a..b.@-x..com`, empty domain labels, hyphen-edged labels, and
 * addresses of any length; such an external address can never pass a
 * destination node's re-verification, so accepting it here would store a
 * continuity promise guaranteed to break on relocation. Refuse it where it
 * is first asserted instead. The pattern is ASCII-only, so character counts
 * equal the octet counts of the 64 / 63 / 254 limits. Structural validity
 * only: this proves neither deliverability nor ownership.
 */
function hasValidEmailStructure(address: string): boolean {
  if (address.length > 254) return false
  const [localPart, domain] = address.split('@')
  if (!localPart || !domain) return false
  if (
    localPart.length > 64 ||
    localPart.startsWith('.') ||
    localPart.endsWith('.') ||
    localPart.includes('..')
  ) {
    return false
  }
  const labels = domain.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (
      label.length < 1 ||
      label.length > 63 ||
      !/^[a-z0-9-]+$/i.test(label) ||
      label.startsWith('-') ||
      label.endsWith('-')
    ) {
      return false
    }
  }
  return /^[a-z]{2,}$/i.test(labels[labels.length - 1] ?? '')
}

/**
 * True only for the exact `Date.prototype.toISOString()` form: UTC, three
 * millisecond digits, trailing `Z` (e.g. `2026-12-03T19:00:00.000Z`).
 * This strictness is deliberate, not an accident: canonical JSON signing
 * needs exactly one string per instant, so `2026-12-03T19:00:00Z` (no
 * milliseconds) and `2026-12-03T19:00:00.000+00:00` (offset form) reject
 * as MALFORMED even though they name the same instant. Callers holding a
 * non-canonical timestamp must normalise it with `new Date(x).toISOString()`.
 */
export function isIsoDateString(value: string): boolean {
  const parsed = new Date(value)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value
}

/** Validate one email binding; returns it with the address lowercased. */
export function validateEmailBinding(value: unknown): GreenfieldEmailBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContactBindingError('INVALID_EMAIL', 'Email binding must be an object')
  }
  if (!hasOnlyKnownKeys(value, ['address', 'verifiedAt'])) {
    throw new ContactBindingError(
      'INVALID_EMAIL',
      'Email binding must carry only address and verifiedAt',
    )
  }
  const binding = value as Partial<GreenfieldEmailBinding>
  if (typeof binding.address !== 'string' || !EMAIL_PATTERN.test(binding.address)) {
    throw new ContactBindingError('INVALID_EMAIL', 'Email binding address is malformed')
  }
  if (!hasValidEmailStructure(binding.address)) {
    throw new ContactBindingError('INVALID_EMAIL', 'Email binding address is malformed')
  }
  if (typeof binding.verifiedAt !== 'string' || !isIsoDateString(binding.verifiedAt)) {
    throw new ContactBindingError(
      'INVALID_EMAIL',
      'Email binding verifiedAt must be an ISO 8601 timestamp',
    )
  }
  const [localPart, domain] = binding.address.toLowerCase().split('@')
  if (domain === MODULA_MAIL_DOMAIN) {
    // A @modula.digital address is username@modula.digital: the local part
    // follows the same handle rule as registration. This is what makes the
    // address stable while handles may change: the address is bound to the
    // principal, and its local part was a valid handle at issuance.
    try {
      validateHandle(localPart ?? '')
    } catch {
      throw new ContactBindingError(
        'INVALID_EMAIL',
        'A @modula.digital address local part must be a valid handle',
      )
    }
  }
  return {address: binding.address.toLowerCase(), verifiedAt: binding.verifiedAt}
}

/** Validate one phone binding; returns it unchanged. */
export function validatePhoneBinding(value: unknown): GreenfieldPhoneBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContactBindingError('INVALID_PHONE', 'Phone binding must be an object')
  }
  if (!hasOnlyKnownKeys(value, ['numberE164', 'verifiedAt'])) {
    throw new ContactBindingError(
      'INVALID_PHONE',
      'Phone binding must carry only numberE164 and verifiedAt',
    )
  }
  const binding = value as Partial<GreenfieldPhoneBinding>
  if (typeof binding.numberE164 !== 'string' || !PHONE_E164_PATTERN.test(binding.numberE164)) {
    throw new ContactBindingError(
      'INVALID_PHONE',
      'Phone binding number must be E.164 (+, country code, 8–15 digits)',
    )
  }
  if (typeof binding.verifiedAt !== 'string' || !isIsoDateString(binding.verifiedAt)) {
    throw new ContactBindingError(
      'INVALID_PHONE',
      'Phone binding verifiedAt must be an ISO 8601 timestamp',
    )
  }
  return {numberE164: binding.numberE164, verifiedAt: binding.verifiedAt}
}

/**
 * Validate a contact-bindings object. At least the shape must hold; bindings
 * are optional individually (a principal may have email only, phone only, or
 * neither — but a delegation that asserts a binding must have verified it).
 */
export function validateContactBindings(value: unknown): GreenfieldContactBindings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContactBindingError('INVALID_BINDINGS', 'Contact bindings must be an object')
  }
  if (!hasOnlyKnownKeys(value, ['email', 'phone'])) {
    throw new ContactBindingError(
      'INVALID_BINDINGS',
      'Contact bindings must carry only email and phone',
    )
  }
  const bindings = value as Partial<GreenfieldContactBindings>
  const result: GreenfieldContactBindings = {}
  if (bindings.email !== undefined) result.email = validateEmailBinding(bindings.email)
  if (bindings.phone !== undefined) result.phone = validatePhoneBinding(bindings.phone)
  return result
}
