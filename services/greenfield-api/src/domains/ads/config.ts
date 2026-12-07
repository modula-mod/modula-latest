/**
 * Ads configuration (Monetisation Programme §5, Phase M3).
 *
 * Decided (2026-12-05, §8):
 * - D-A1: ads share 70% creator / 30% Modula — the same creator share
 *   as subscriptions, gifts, premium content and product sales, so one
 *   share covers every surface.
 * - D-A2: house ads only in v1 — no third-party ad SDK or network.
 *
 * Money numbers are configurable defaults, not settled business
 * decisions (the P2 pattern): the creator share, the currency and the
 * house rate card are all env-overridable, no code change.
 *
 * The house rate card is the v1 transfer price for Modula's own
 * inventory: what Modula attributes to one house-ad event. The values
 * are integer minor units per event, all multiples of 10, so the 70%
 * split is exact and the floor in adsShareOf never loses a unit.
 * A real ad network (a later AdProvider) supplies real per-event bids
 * instead of this card.
 */

export type AdFormat = 'banner' | 'interstitial' | 'rewarded'
export type AdEventKind = 'impression' | 'click'

export const AD_FORMATS = ['banner', 'interstitial', 'rewarded'] as const

export type AdsRateCard = {
  impressionMinor: Record<AdFormat, number>
  clickMinor: Record<AdFormat, number>
}

export type AdsConfig = {
  enabled: boolean
  provider: 'modula-house'
  creatorShare: number
  currency: string
  rateCard: AdsRateCard
}

export const DEFAULT_ADS_CREATOR_SHARE = 0.7
export const DEFAULT_ADS_CURRENCY = 'USD'
export const DEFAULT_ADS_PROVIDER = 'modula-house' as const

/** v1 house transfer prices, integer minor units per event. */
export const DEFAULT_ADS_RATE_CARD: AdsRateCard = {
  impressionMinor: {banner: 10, interstitial: 20, rewarded: 50},
  clickMinor: {banner: 100, interstitial: 200, rewarded: 500},
}

/** A fill is a short-lived reservation to show one ad (15 minutes). */
export const ADS_FILL_TTL_MS = 15 * 60 * 1000

/** Publisher's share of a gross ad value, in minor units (rounded down; the platform keeps the remainder). Mirrors P2's creatorShareOf. */
export function adsShareOf(grossMinor: number, creatorShare: number): number {
  return Math.floor(grossMinor * creatorShare)
}

/** Platform's share of a gross ad value, in minor units. */
export function platformShareOf(grossMinor: number, creatorShare: number): number {
  return grossMinor - adsShareOf(grossMinor, creatorShare)
}

function configError(message: string): Error {
  return Object.assign(new Error(message), {code: 'CONFIG_ERROR'})
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/
const AD_FORMAT_SET = new Set<string>(AD_FORMATS)

export function parseAdsShare(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > 1) throw configError(`${name} must be a number 0-1`)
  return value
}

export function parseAdsCurrency(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_ADS_CURRENCY
  const currency = raw.trim().toUpperCase()
  if (!CURRENCY_PATTERN.test(currency)) throw configError('MODULA_ADS_CURRENCY must be a 3-letter code')
  return currency
}

function parseRateCardSection(
  raw: Record<string, unknown> | undefined,
  section: 'impressionMinor' | 'clickMinor',
  defaults: Record<AdFormat, number>,
): Record<AdFormat, number> {
  const out: Record<AdFormat, number> = {...defaults}
  if (raw === undefined) return out
  const sectionRaw = raw[section]
  if (sectionRaw === undefined) return out
  if (!sectionRaw || typeof sectionRaw !== 'object' || Array.isArray(sectionRaw)) {
    throw configError(`MODULA_ADS_RATE_CARD.${section} must be an object of format -> minor units`)
  }
  for (const [format, value] of Object.entries(sectionRaw as Record<string, unknown>)) {
    if (!AD_FORMAT_SET.has(format)) throw configError(`MODULA_ADS_RATE_CARD.${section} has unknown format ${format}`)
    if (!Number.isInteger(value) || (value as number) < 0) {
      throw configError(`MODULA_ADS_RATE_CARD.${section}.${format} must be a non-negative integer number of minor units`)
    }
    out[format as AdFormat] = value as number
  }
  return out
}

/**
 * Parse the house rate-card JSON override (MODULA_ADS_RATE_CARD).
 * Partial overrides are allowed: only the formats listed change, the
 * rest keep their defaults. Throws a config error on anything
 * malformed — a bad price list must fail boot, never silently fall
 * back to defaults.
 */
export function parseAdsRateCard(raw: string | undefined): AdsRateCard {
  if (raw === undefined || raw.trim() === '') return structuredClone(DEFAULT_ADS_RATE_CARD)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw configError('MODULA_ADS_RATE_CARD must be valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw configError('MODULA_ADS_RATE_CARD must be an object with impressionMinor and/or clickMinor')
  }
  const record = parsed as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'impressionMinor' && key !== 'clickMinor') {
      throw configError(`MODULA_ADS_RATE_CARD has unknown section ${key}`)
    }
  }
  return {
    impressionMinor: parseRateCardSection(record, 'impressionMinor', DEFAULT_ADS_RATE_CARD.impressionMinor),
    clickMinor: parseRateCardSection(record, 'clickMinor', DEFAULT_ADS_RATE_CARD.clickMinor),
  }
}
