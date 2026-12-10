import {VERIFICATION_TYPES, type VerificationType} from './badges.js'

export type VerificationTierId = 'standard' | 'trusted_verifier' | 'paid'

export type VerificationTierDefinition = {
  id: VerificationTierId
  displayName: string
  summary: string
  /** Badge the tier confers. Null where the tier confers no badge by itself. */
  badge: {mark: string; label: string} | null
  eligibility: string
  howTo: string
  /** Verification types this tier can confer (standard + trusted verifier). */
  confersTypes: VerificationType[]
  impersonationMonitoring: boolean
  billing: {
    /** True only once the P2 billing provider is wired (see verified-billing.ts). */
    available: boolean
    provider: string | null
    dependency: string
    /** No price is set in code: pricing is a P2 / business decision. */
    price: null
  }
}

/**
 * The three P19 verification tiers, as GET /v1/verification/tiers serves
 * them. Static by design: tiers are a product surface, not a catalogue
 * table. The paid tier's billing block is filled in per request from the
 * wired provider (unavailable until P2 lands).
 */
export function verificationTiers(billing: {available: boolean; provider: string | null; dependency: string}): VerificationTierDefinition[] {
  return [
    {
      id: 'standard',
      displayName: 'Verified',
      summary: 'Identity verification by application and Modula review. Independent of any purchase.',
      badge: {mark: 'blue_identity_seal', label: 'Verified identity'},
      eligibility: 'Any account; type depends on who you are (person, notable person, organisation, public body, official module developer).',
      howTo: 'Apply from your verification settings; decisions can be appealed.',
      confersTypes: [...VERIFICATION_TYPES],
      impersonationMonitoring: false,
      billing: {available: false, provider: null, dependency: 'none — verification is free', price: null},
    },
    {
      id: 'trusted_verifier',
      displayName: 'Trusted Verifier',
      summary: 'Approved organisations verify accounts directly. The organisation carries the scalloped badge; accounts it verifies carry their type mark with the organisation named.',
      badge: {mark: 'trusted_verifier_scallop', label: 'Trusted verifier organisation'},
      eligibility: 'Organisations approved by Modula. Each organisation is approved for a scope of verification types.',
      howTo: 'Organisations apply through Modula review; members of an approved organisation verify accounts from the organisation.',
      confersTypes: [...VERIFICATION_TYPES],
      impersonationMonitoring: false,
      billing: {available: false, provider: null, dependency: 'none — verification is free', price: null},
    },
    {
      id: 'paid',
      displayName: 'Verified (Paid)',
      summary: 'Paid verified tier with impersonation monitoring. This is a subscription badge, not identity verification: it never confers a verification type and never writes the identity verification status.',
      badge: {mark: 'paid_verified_check', label: 'Paid verified'},
      eligibility: 'Any account with an active paid verified subscription.',
      howTo: 'Enrol from your verification settings. Billing is unavailable until the P2 creator monetisation provider is wired.',
      confersTypes: [],
      impersonationMonitoring: true,
      billing: {...billing, price: null},
    },
  ]
}
