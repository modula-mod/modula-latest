/**
 * Creator monetisation configuration (P2).
 *
 * Every money number in P2 is a configurable default, not a settled
 * business decision. The defaults below are the documented starting
 * points (each with its reference model); Andrei can change any of
 * them with an environment variable, no code change.
 *
 * - creatorShare 0.70 — YouTube Super Thanks parity (creator 70%).
 * - tipPlatformFee 0 — modula takes 0% on tips (accepted
 *   2026-12-17). This one is NOT a tunable default: a non-zero
 *   environment value fails boot.
 * - payoutThresholdMinor 5000 ($50.00) — a payout must be worth
 *   moving; the threshold is the anti-dust rule.
 * - subscriptionTiers — X $2.99-$9.99 + TikTok Super Fan $9.99.
 * - gift catalogue prices are seeded by migration 147, not here.
 * - No virtual Coins layer in v1: gifts are priced directly in
 *   minor currency units (a Coins -> Diamonds conversion is a
 *   follow-up, not a silent assumption).
 */

export type SubscriptionTierConfig = {
  id: string
  name: string
  /** Price per month, integer minor units (e.g. cents). */
  priceMinor: number
  currency: string
  perks: string[]
}

export const DEFAULT_SUBSCRIPTION_TIERS: SubscriptionTierConfig[] = [
  {
    id: 'supporter',
    name: 'Supporter',
    priceMinor: 299,
    currency: 'USD',
    perks: ['Subscriber badge', 'Creator updates'],
  },
  {
    id: 'fan',
    name: 'Fan',
    priceMinor: 499,
    currency: 'USD',
    perks: ['Subscriber badge', 'Creator updates', 'Exclusive posts'],
  },
  {
    id: 'superfan',
    name: 'Super Fan',
    priceMinor: 999,
    currency: 'USD',
    perks: ['Subscriber badge', 'Creator updates', 'Exclusive posts', 'Monthly shout-out'],
  },
]

export const DEFAULT_CREATOR_SHARE = 0.7
export const DEFAULT_TIP_PLATFORM_FEE = 0
export const DEFAULT_PAYOUT_THRESHOLD_MINOR = 5000
export const DEFAULT_CURRENCY = 'USD'
export const DEFAULT_PROVIDER = 'stripe' as const

/** Single-payment bounds (minor units). A tip or gift payment below
 * the floor costs more in provider fees than it moves; above the cap
 * is a manual-review shape, not a tap. */
export const MIN_SINGLE_PAYMENT_MINOR = 50
export const MAX_SINGLE_PAYMENT_MINOR = 100_000

const TIER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/

function configError(message: string): Error {
  return Object.assign(new Error(message), {code: 'CONFIG_ERROR'})
}

/**
 * Parse the subscription tiers from the MODULA_MONETISATION_SUBSCRIPTION_TIERS
 * JSON override. Throws a config error on anything malformed — a bad
 * price list must fail boot, never silently fall back to defaults.
 */
export function parseSubscriptionTiers(raw: string | undefined, currency: string): SubscriptionTierConfig[] {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SUBSCRIPTION_TIERS.map(tier => ({...tier, currency, perks: [...tier.perks]}))
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw configError('MODULA_MONETISATION_SUBSCRIPTION_TIERS must be valid JSON')
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 5) {
    throw configError('MODULA_MONETISATION_SUBSCRIPTION_TIERS must list 1-5 tiers')
  }
  const ids = new Set<string>()
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw configError(`MODULA_MONETISATION_SUBSCRIPTION_TIERS[${index}] must be an object`)
    }
    const tier = entry as Record<string, unknown>
    if (typeof tier.id !== 'string' || !TIER_ID_PATTERN.test(tier.id)) {
      throw configError(`MODULA_MONETISATION_SUBSCRIPTION_TIERS[${index}].id must match [a-z][a-z0-9-]{0,31}`)
    }
    if (ids.has(tier.id)) throw configError(`MODULA_MONETISATION_SUBSCRIPTION_TIERS repeats tier id ${tier.id}`)
    ids.add(tier.id)
    if (typeof tier.name !== 'string' || tier.name.trim().length === 0 || tier.name.length > 60) {
      throw configError(`MODULA_MONETISATION_SUBSCRIPTION_TIERS[${index}].name must be 1-60 characters`)
    }
    if (!Number.isInteger(tier.priceMinor) || (tier.priceMinor as number) < MIN_SINGLE_PAYMENT_MINOR || (tier.priceMinor as number) > MAX_SINGLE_PAYMENT_MINOR) {
      throw configError(`MODULA_MONETISATION_SUBSCRIPTION_TIERS[${index}].priceMinor must be an integer ${MIN_SINGLE_PAYMENT_MINOR}-${MAX_SINGLE_PAYMENT_MINOR}`)
    }
    const tierCurrency = tier.currency === undefined ? currency : tier.currency
    if (typeof tierCurrency !== 'string' || !CURRENCY_PATTERN.test(tierCurrency)) {
      throw configError(`MODULA_MONETISATION_SUBSCRIPTION_TIERS[${index}].currency must be a 3-letter code`)
    }
    const perks = tier.perks === undefined ? [] : tier.perks
    if (!Array.isArray(perks) || perks.some(perk => typeof perk !== 'string' || perk.length === 0 || perk.length > 120)) {
      throw configError(`MODULA_MONETISATION_SUBSCRIPTION_TIERS[${index}].perks must be strings of 1-120 characters`)
    }
    return {id: tier.id, name: tier.name.trim(), priceMinor: tier.priceMinor as number, currency: tierCurrency, perks: [...(perks as string[])]}
  })
}

export function parseCurrency(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_CURRENCY
  const currency = raw.trim().toUpperCase()
  if (!CURRENCY_PATTERN.test(currency)) throw configError('MODULA_MONETISATION_CURRENCY must be a 3-letter code')
  return currency
}

export function parseShare(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > 1) throw configError(`${name} must be a number 0-1`)
  return value
}

/** The accepted 0% tip platform fee, enforced rather than defaulted: any non-zero override fails boot. */
export function parseTipPlatformFee(raw: string | undefined): number {
  const value = parseShare(raw, 'MODULA_MONETISATION_TIP_PLATFORM_FEE', DEFAULT_TIP_PLATFORM_FEE)
  if (value !== 0) {
    throw configError('MODULA_MONETISATION_TIP_PLATFORM_FEE must be 0: modula takes a 0% platform fee on tips')
  }
  return value
}

/** Stripe can move money only when intents can also settle: secret key AND webhook secret, never one alone. */
export function stripeConfigured(secretKey: string | null | undefined, webhookSecret: string | null | undefined): boolean {
  return Boolean(secretKey?.trim() && webhookSecret?.trim())
}

export function parseThresholdMinor(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PAYOUT_THRESHOLD_MINOR
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw configError('MODULA_MONETISATION_PAYOUT_THRESHOLD_MINOR must be a non-negative integer')
  return value
}

/** Creator's share of a gross payment, in minor units (rounded down; the platform keeps the remainder). */
export function creatorShareOf(grossMinor: number, creatorShare: number): number {
  return Math.floor(grossMinor * creatorShare)
}

/** Platform's share of a gross payment, in minor units. */
export function platformShareOf(grossMinor: number, creatorShare: number): number {
  return grossMinor - creatorShareOf(grossMinor, creatorShare)
}
