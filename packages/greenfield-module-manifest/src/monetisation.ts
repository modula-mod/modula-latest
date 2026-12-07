/**
 * Monetisation declaration (Monetisation Programme §2.1, Phase M1).
 *
 * A contribution declares how it earns — ads inside it, premium content,
 * both, or neither — in one optional `monetisation` block on its manifest.
 * The manifest is the ONLY place a contribution declares monetisation:
 * code that shows an ad or gates content without a matching declaration is
 * a Forge review failure, and the registry stores the declared mode with
 * the product record so clients never trust the package's self-report.
 *
 * Bounds mirror the P2 creator-monetisation single-payment bounds
 * (plan §1.1: 50–100,000 minor units): the declaration side enforces the
 * same window so a premium price can never be declared outside what the
 * money path can settle. The money path itself remains the authority when
 * P2 lands; this validator only bounds the declaration.
 */
import {stableJson} from './integrity.js'

export const MONETISATION_MODES = ['free', 'ads', 'premium', 'ads+premium'] as const
export type GreenfieldMonetisationMode = (typeof MONETISATION_MODES)[number]

export const MONETISATION_AD_FORMATS = ['banner', 'interstitial', 'rewarded'] as const
export type GreenfieldMonetisationAdFormat = (typeof MONETISATION_AD_FORMATS)[number]

/** v1: house ads only. No third-party ad SDK or network (plan §5, D-A2). */
export const MONETISATION_AD_PROVIDER = 'modula-house' as const

/**
 * Single-payment bounds in integer minor units (plan §1.1, P2 config).
 * A premium price below the minimum or above the maximum is not
 * declarable: zero/negative prices and prices the money path cannot
 * settle are rejected at draft validation, not at purchase time.
 */
export const MONETISATION_SINGLE_PAYMENT_MIN_MINOR = 50
export const MONETISATION_SINGLE_PAYMENT_MAX_MINOR = 100000

export const MONETISATION_MAX_AD_SLOTS = 20
export const MONETISATION_MAX_TRIAL_DAYS = 365

export type GreenfieldMonetisationAdSlot = {
  id: string
  format: GreenfieldMonetisationAdFormat
  placement?: string
}

export type GreenfieldMonetisationAds = {
  slots: GreenfieldMonetisationAdSlot[]
  provider?: typeof MONETISATION_AD_PROVIDER
}

export type GreenfieldMonetisationPremium = {
  priceMinor: number
  currency: string
  model: 'one-time' | 'subscription'
  trialDays?: number
  /** What an install/purchase grants, e.g. `product:<publisher>/<id>`. */
  entitlement: string
  /** Premium buyers see no ads (only meaningful when mode is ads+premium). */
  removesAds?: boolean
}

export type GreenfieldModuleMonetisation = {
  mode: GreenfieldMonetisationMode
  ads?: GreenfieldMonetisationAds
  premium?: GreenfieldMonetisationPremium
}

export type GreenfieldMonetisationIssue = {
  path: string
  code: string
  message: string
}

const MODES = new Set<string>(MONETISATION_MODES)
const AD_FORMATS = new Set<string>(MONETISATION_AD_FORMATS)
const SLOT_ID = /^[a-z][a-z0-9-]*$/
const CURRENCY = /^[A-Z]{3}$/
const ENTITLEMENT = /^product:[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The declared mode of a monetisation block, or 'free' when the block is
 * absent. Undeclared contributions can never show ads or gate content.
 */
export function monetisationModeOf(value: GreenfieldModuleMonetisation | null | undefined): GreenfieldMonetisationMode {
  if (!value || typeof value !== 'object') return 'free'
  return MODES.has((value as {mode?: unknown}).mode as string) ? ((value as {mode: GreenfieldMonetisationMode}).mode) : 'free'
}

/**
 * Validate a monetisation declaration. Issues are reported through `add`
 * in the same shape as the manifest validator, so callers (the manifest
 * validator, Forge draft parsing, MPS ingest) share one rule set and one
 * set of codes. An absent block is valid: declaration is opt-in.
 */
export function validateGreenfieldModuleMonetisation(
  value: unknown,
  path: string,
  add: (path: string, code: string, message: string) => void,
): void {
  if (value === undefined) return
  if (!isRecord(value)) {
    add(path, 'MONETISATION_NOT_OBJECT', 'Monetisation declaration must be an object')
    return
  }
  for (const key of Object.keys(value)) {
    if (!['mode', 'ads', 'premium'].includes(key)) {
      add(`${path}.${key}`, 'MONETISATION_UNKNOWN_FIELD', `Unknown monetisation field ${key}`)
    }
  }
  if (value.mode === undefined) {
    add(`${path}.mode`, 'MONETISATION_MODE_REQUIRED', 'Monetisation declaration requires a mode (free, ads, premium or ads+premium)')
    return
  }
  if (typeof value.mode !== 'string' || !MODES.has(value.mode)) {
    add(`${path}.mode`, 'MONETISATION_INVALID_MODE', 'Monetisation mode must be free, ads, premium or ads+premium')
    return
  }
  const mode = value.mode as GreenfieldMonetisationMode
  const wantsAds = mode === 'ads' || mode === 'ads+premium'
  const wantsPremium = mode === 'premium' || mode === 'ads+premium'

  if (value.ads !== undefined) {
    if (!wantsAds) {
      add(`${path}.ads`, 'MONETISATION_SECTION_NOT_ALLOWED', `Mode ${mode} does not allow an ads declaration`)
    } else {
      validateAds(value.ads, `${path}.ads`, add)
    }
  } else if (wantsAds) {
    add(`${path}.ads`, 'MONETISATION_ADS_REQUIRED', `Mode ${mode} requires an ads declaration with at least one slot`)
  }

  if (value.premium !== undefined) {
    if (!wantsPremium) {
      add(`${path}.premium`, 'MONETISATION_SECTION_NOT_ALLOWED', `Mode ${mode} does not allow a premium declaration`)
    } else {
      validatePremium(value.premium, `${path}.premium`, add)
    }
  } else if (wantsPremium) {
    add(`${path}.premium`, 'MONETISATION_PREMIUM_REQUIRED', `Mode ${mode} requires a premium declaration with a price`)
  }
}

function validateAds(value: unknown, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!isRecord(value)) {
    add(path, 'MONETISATION_ADS_NOT_OBJECT', 'Ads declaration must be an object')
    return
  }
  for (const key of Object.keys(value)) {
    if (!['slots', 'provider'].includes(key)) {
      add(`${path}.${key}`, 'MONETISATION_UNKNOWN_FIELD', `Unknown ads field ${key}`)
    }
  }
  if (value.provider !== undefined && value.provider !== MONETISATION_AD_PROVIDER) {
    add(`${path}.provider`, 'MONETISATION_ADS_INVALID_PROVIDER', `Ads provider must be ${MONETISATION_AD_PROVIDER} in v1 (house ads only)`)
  }
  if (!Array.isArray(value.slots) || value.slots.length < 1 || value.slots.length > MONETISATION_MAX_AD_SLOTS) {
    add(`${path}.slots`, 'MONETISATION_ADS_SLOTS_REQUIRED', `Ads declaration requires 1..${MONETISATION_MAX_AD_SLOTS} slots`)
    return
  }
  const seen = new Set<string>()
  value.slots.forEach((slot, index) => {
    const slotPath = `${path}.slots[${index}]`
    if (!isRecord(slot)) {
      add(slotPath, 'MONETISATION_ADS_SLOT_NOT_OBJECT', 'Ad slot must be an object')
      return
    }
    for (const key of Object.keys(slot)) {
      if (!['id', 'format', 'placement'].includes(key)) {
        add(`${slotPath}.${key}`, 'MONETISATION_UNKNOWN_FIELD', `Unknown ad slot field ${key}`)
      }
    }
    if (typeof slot.id !== 'string' || slot.id.length < 1 || slot.id.length > 80 || !SLOT_ID.test(slot.id)) {
      add(`${slotPath}.id`, 'MONETISATION_ADS_SLOT_INVALID_ID', 'Ad slot id must be a lowercase slug (a-z, 0-9, hyphens), 1..80 characters')
    } else if (seen.has(slot.id)) {
      add(`${slotPath}.id`, 'MONETISATION_ADS_DUPLICATE_SLOT_ID', `Duplicate ad slot id ${slot.id}`)
    } else {
      seen.add(slot.id)
    }
    if (typeof slot.format !== 'string' || !AD_FORMATS.has(slot.format)) {
      add(`${slotPath}.format`, 'MONETISATION_ADS_INVALID_FORMAT', 'Ad slot format must be banner, interstitial or rewarded')
    }
    if (slot.placement !== undefined && (typeof slot.placement !== 'string' || slot.placement.length < 1 || slot.placement.length > 200)) {
      add(`${slotPath}.placement`, 'MONETISATION_ADS_SLOT_INVALID_PLACEMENT', 'Ad slot placement must be 1..200 characters')
    }
  })
}

function validatePremium(value: unknown, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!isRecord(value)) {
    add(path, 'MONETISATION_PREMIUM_NOT_OBJECT', 'Premium declaration must be an object')
    return
  }
  for (const key of Object.keys(value)) {
    if (!['priceMinor', 'currency', 'model', 'trialDays', 'entitlement', 'removesAds'].includes(key)) {
      add(`${path}.${key}`, 'MONETISATION_UNKNOWN_FIELD', `Unknown premium field ${key}`)
    }
  }
  if (value.priceMinor === undefined) {
    add(`${path}.priceMinor`, 'MONETISATION_PREMIUM_PRICE_REQUIRED', 'Premium declaration requires priceMinor')
  } else if (typeof value.priceMinor !== 'number' || !Number.isInteger(value.priceMinor)) {
    add(`${path}.priceMinor`, 'MONETISATION_PREMIUM_PRICE_NOT_INTEGER', 'Premium priceMinor must be an integer number of minor units')
  } else if (value.priceMinor <= 0) {
    add(`${path}.priceMinor`, 'MONETISATION_PREMIUM_PRICE_NOT_POSITIVE', 'Premium priceMinor must be positive (zero and negative prices are not declarable)')
  } else if (value.priceMinor < MONETISATION_SINGLE_PAYMENT_MIN_MINOR) {
    add(
      `${path}.priceMinor`,
      'MONETISATION_PREMIUM_PRICE_BELOW_MINIMUM',
      `Premium priceMinor ${value.priceMinor} is below the single-payment minimum of ${MONETISATION_SINGLE_PAYMENT_MIN_MINOR} minor units`,
    )
  } else if (value.priceMinor > MONETISATION_SINGLE_PAYMENT_MAX_MINOR) {
    add(
      `${path}.priceMinor`,
      'MONETISATION_PREMIUM_PRICE_ABOVE_MAXIMUM',
      `Premium priceMinor ${value.priceMinor} is above the single-payment cap of ${MONETISATION_SINGLE_PAYMENT_MAX_MINOR} minor units`,
    )
  }
  if (value.currency === undefined) {
    add(`${path}.currency`, 'MONETISATION_PREMIUM_CURRENCY_REQUIRED', 'Premium declaration requires a currency')
  } else if (typeof value.currency !== 'string' || !CURRENCY.test(value.currency)) {
    add(`${path}.currency`, 'MONETISATION_PREMIUM_INVALID_CURRENCY', 'Premium currency must be a 3-letter uppercase ISO code (e.g. USD)')
  }
  if (value.model !== undefined && value.model !== 'one-time' && value.model !== 'subscription') {
    add(`${path}.model`, 'MONETISATION_PREMIUM_INVALID_MODEL', 'Premium model must be one-time or subscription')
  } else if (value.model === undefined) {
    add(`${path}.model`, 'MONETISATION_PREMIUM_MODEL_REQUIRED', 'Premium declaration requires a model (one-time or subscription)')
  }
  if (value.trialDays !== undefined) {
    if (typeof value.trialDays !== 'number' || !Number.isInteger(value.trialDays) || value.trialDays < 0 || value.trialDays > MONETISATION_MAX_TRIAL_DAYS) {
      add(`${path}.trialDays`, 'MONETISATION_PREMIUM_INVALID_TRIAL_DAYS', `Premium trialDays must be an integer 0..${MONETISATION_MAX_TRIAL_DAYS}`)
    }
  }
  if (value.entitlement === undefined) {
    add(`${path}.entitlement`, 'MONETISATION_PREMIUM_ENTITLEMENT_REQUIRED', 'Premium declaration requires an entitlement (product:<publisher>/<id>)')
  } else if (typeof value.entitlement !== 'string' || !ENTITLEMENT.test(value.entitlement)) {
    add(`${path}.entitlement`, 'MONETISATION_PREMIUM_INVALID_ENTITLEMENT', 'Premium entitlement must be product:<publisher>/<id>')
  }
  if (value.removesAds !== undefined && typeof value.removesAds !== 'boolean') {
    add(`${path}.removesAds`, 'MONETISATION_PREMIUM_INVALID_REMOVES_ADS', 'Premium removesAds must be a boolean')
  }
}

/**
 * Normalised declaration: the same declaration with the v1 defaults
 * filled (house ad provider, zero trial days, ads kept unless removed).
 * Comparison uses the normalised form so two declarations that differ
 * only by an omitted default still agree. An absent block normalises to
 * {mode: 'free'}: undeclared contributions are free by definition.
 */
export function normalizeMonetisationDeclaration(
  value: GreenfieldModuleMonetisation | null | undefined,
): GreenfieldModuleMonetisation {
  if (!value || typeof value !== 'object') return {mode: 'free'}
  const mode = monetisationModeOf(value)
  if (mode === 'free') return {mode: 'free'}
  const out: GreenfieldModuleMonetisation = {mode}
  if (value.ads) {
    out.ads = {
      slots: value.ads.slots.map(slot => ({
        id: slot.id,
        format: slot.format,
        ...(slot.placement !== undefined ? {placement: slot.placement} : {}),
      })),
      provider: value.ads.provider ?? MONETISATION_AD_PROVIDER,
    }
  }
  if (value.premium) {
    out.premium = {
      priceMinor: value.premium.priceMinor,
      currency: value.premium.currency,
      model: value.premium.model,
      trialDays: value.premium.trialDays ?? 0,
      entitlement: value.premium.entitlement,
      removesAds: value.premium.removesAds ?? false,
    }
  }
  return out
}

/**
 * Do two declarations agree? Absent means free. Used wherever a package's
 * runtime behaviour is checked against its declaration: Forge publish,
 * MPS ingest/sync, and the registry. A mismatch is a publish blocker.
 */
export function monetisationDeclarationsAgree(
  declared: GreenfieldModuleMonetisation | null | undefined,
  actual: GreenfieldModuleMonetisation | null | undefined,
): boolean {
  return stableJson(normalizeMonetisationDeclaration(declared)) === stableJson(normalizeMonetisationDeclaration(actual))
}

/** Human-readable reason when two declarations disagree; null when they agree. */
export function monetisationMismatchReason(
  declared: GreenfieldModuleMonetisation | null | undefined,
  actual: GreenfieldModuleMonetisation | null | undefined,
): string | null {
  if (monetisationDeclarationsAgree(declared, actual)) return null
  const declaredMode = monetisationModeOf(declared)
  const actualMode = monetisationModeOf(actual)
  if (declaredMode !== actualMode) {
    return `declared monetisation mode is ${declaredMode} but the package declares ${actualMode}`
  }
  return 'declared monetisation does not match the package monetisation'
}
