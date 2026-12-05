import {describe, expect, it} from 'vitest'
import {
  GREENFIELD_MODULE_MANIFEST_VERSION,
  monetisationDeclarationsAgree,
  monetisationMismatchReason,
  monetisationModeOf,
  validateGreenfieldModuleManifest,
  validateGreenfieldModuleMonetisation,
  type GreenfieldMonetisationAds,
  type GreenfieldMonetisationPremium,
} from '../src/index.js'

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_VERSION,
    moduleId: 'digital.modula.vault-notes',
    name: 'Vault Notes',
    description: 'First-party private notes module.',
    version: '0.1.0',
    publisher: {publisherId: 'modula', displayName: 'Modula'},
    source: {
      provider: 'github',
      repository: 'modula-mod/modula-module-vault-notes',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'module.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['first-party-policy']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'ios'],
    },
    permissions: [{permission: 'schemas:register', reason: 'Register Vault record schemas'}],
    contributions: {
      routes: [{id: 'digital.modula.vault-notes.route.home', title: 'Vault Notes', path: '/module/digital.modula.vault-notes', routeKind: 'module'}],
    },
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
    ...overrides,
  }
}

const premium: GreenfieldMonetisationPremium = {
  priceMinor: 499,
  currency: 'USD',
  model: 'one-time',
  trialDays: 0,
  entitlement: 'product:modula/digital.modula.vault-notes',
}

const ads: GreenfieldMonetisationAds = {
  slots: [{id: 'banner-home', format: 'banner', placement: 'home'}],
  provider: 'modula-house',
}

function issuesFor(value: unknown) {
  const issues: Array<{path: string; code: string; message: string}> = []
  validateGreenfieldModuleMonetisation(value, '$.monetisation', (path, code, message) => issues.push({path, code, message}))
  return issues
}

describe('monetisation declaration (M1)', () => {
  it('absent block is valid and means free', () => {
    expect(validateGreenfieldModuleManifest(validManifest()).valid).toBe(true)
    expect(monetisationModeOf(undefined)).toBe('free')
    expect(issuesFor(undefined)).toEqual([])
  })

  it('free mode is valid', () => {
    const result = validateGreenfieldModuleManifest(validManifest({monetisation: {mode: 'free'}}))
    expect(result.valid).toBe(true)
    expect(result.manifest?.monetisation?.mode).toBe('free')
  })

  it('ads mode with declared slots is valid', () => {
    const result = validateGreenfieldModuleManifest(validManifest({monetisation: {mode: 'ads', ads}}))
    expect(result.valid).toBe(true)
    expect(result.manifest?.monetisation?.ads?.slots).toHaveLength(1)
  })

  it('premium mode with a price inside the single-payment bounds is valid', () => {
    const result = validateGreenfieldModuleManifest(validManifest({monetisation: {mode: 'premium', premium}}))
    expect(result.valid).toBe(true)
    expect(result.manifest?.monetisation?.premium?.priceMinor).toBe(499)
  })

  it('ads+premium with removesAds is valid', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({monetisation: {mode: 'ads+premium', ads, premium: {...premium, model: 'subscription', trialDays: 7, removesAds: true}}}),
    )
    expect(result.valid).toBe(true)
  })

  it('rejects unknown modes', () => {
    expect(issuesFor({mode: 'pay-what-you-want'})[0]?.code).toBe('MONETISATION_INVALID_MODE')
    expect(issuesFor({mode: 'ADS'})[0]?.code).toBe('MONETISATION_INVALID_MODE')
  })

  it('rejects a declaration without a mode', () => {
    expect(issuesFor({ads})[0]?.code).toBe('MONETISATION_MODE_REQUIRED')
  })

  it('rejects unknown fields anywhere in the block', () => {
    expect(issuesFor({mode: 'free', revenue: 'yes'})[0]?.code).toBe('MONETISATION_UNKNOWN_FIELD')
    expect(issuesFor({mode: 'ads', ads: {...ads, network: 'third-party'}})[0]?.code).toBe('MONETISATION_UNKNOWN_FIELD')
    expect(issuesFor({mode: 'premium', premium: {...premium, price: 499}})[0]?.code).toBe('MONETISATION_UNKNOWN_FIELD')
  })

  it('rejects a mode whose required section is missing', () => {
    expect(issuesFor({mode: 'ads'})[0]?.code).toBe('MONETISATION_ADS_REQUIRED')
    expect(issuesFor({mode: 'premium'})[0]?.code).toBe('MONETISATION_PREMIUM_REQUIRED')
    expect(issuesFor({mode: 'ads+premium', ads})[0]?.code).toBe('MONETISATION_PREMIUM_REQUIRED')
  })

  it('rejects sections a mode does not allow', () => {
    expect(issuesFor({mode: 'free', ads})[0]?.code).toBe('MONETISATION_SECTION_NOT_ALLOWED')
    expect(issuesFor({mode: 'free', premium})[0]?.code).toBe('MONETISATION_SECTION_NOT_ALLOWED')
    expect(issuesFor({mode: 'ads', ads, premium})[0]?.code).toBe('MONETISATION_SECTION_NOT_ALLOWED')
    expect(issuesFor({mode: 'premium', premium, ads})[0]?.code).toBe('MONETISATION_SECTION_NOT_ALLOWED')
  })

  it('rejects negative and zero prices', () => {
    expect(issuesFor({mode: 'premium', premium: {...premium, priceMinor: 0}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_PRICE_NOT_POSITIVE',
    )
    expect(issuesFor({mode: 'premium', premium: {...premium, priceMinor: -100}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_PRICE_NOT_POSITIVE',
    )
  })

  it('rejects prices outside the single-payment bounds', () => {
    expect(issuesFor({mode: 'premium', premium: {...premium, priceMinor: 49}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_PRICE_BELOW_MINIMUM',
    )
    expect(issuesFor({mode: 'premium', premium: {...premium, priceMinor: 100001}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_PRICE_ABOVE_MAXIMUM',
    )
    expect(issuesFor({mode: 'premium', premium: {...premium, priceMinor: 50}})).toEqual([])
    expect(issuesFor({mode: 'premium', premium: {...premium, priceMinor: 100000}})).toEqual([])
  })

  it('rejects non-integer prices', () => {
    expect(issuesFor({mode: 'premium', premium: {...premium, priceMinor: 4.99}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_PRICE_NOT_INTEGER',
    )
  })

  it('rejects ad slots with undeclared formats', () => {
    expect(issuesFor({mode: 'ads', ads: {slots: [{id: 'pop', format: 'popup'}]}}).map(issue => issue.code)).toContain(
      'MONETISATION_ADS_INVALID_FORMAT',
    )
    expect(issuesFor({mode: 'ads', ads: {slots: [{id: 'vid', format: 'video'}]}}).map(issue => issue.code)).toContain(
      'MONETISATION_ADS_INVALID_FORMAT',
    )
  })

  it('rejects duplicate ad slot ids and bad slot ids', () => {
    const duplicate = {mode: 'ads', ads: {slots: [{id: 'banner-home', format: 'banner'}, {id: 'banner-home', format: 'rewarded'}]}}
    expect(issuesFor(duplicate).map(issue => issue.code)).toContain('MONETISATION_ADS_DUPLICATE_SLOT_ID')
    expect(issuesFor({mode: 'ads', ads: {slots: [{id: 'Banner_Home', format: 'banner'}]}}).map(issue => issue.code)).toContain(
      'MONETISATION_ADS_SLOT_INVALID_ID',
    )
  })

  it('rejects non-house ad providers', () => {
    expect(issuesFor({mode: 'ads', ads: {...ads, provider: 'third-party-network'}}).map(issue => issue.code)).toContain(
      'MONETISATION_ADS_INVALID_PROVIDER',
    )
  })

  it('rejects bad premium currency, model, trial days and entitlement', () => {
    expect(issuesFor({mode: 'premium', premium: {...premium, currency: 'usd'}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_INVALID_CURRENCY',
    )
    expect(issuesFor({mode: 'premium', premium: {...premium, model: 'lifetime'}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_INVALID_MODEL',
    )
    expect(issuesFor({mode: 'premium', premium: {...premium, trialDays: -1}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_INVALID_TRIAL_DAYS',
    )
    expect(issuesFor({mode: 'premium', premium: {...premium, trialDays: 366}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_INVALID_TRIAL_DAYS',
    )
    expect(issuesFor({mode: 'premium', premium: {...premium, entitlement: 'vault-notes'}}).map(issue => issue.code)).toContain(
      'MONETISATION_PREMIUM_INVALID_ENTITLEMENT',
    )
  })

  it('an invalid declaration fails the whole manifest', () => {
    const result = validateGreenfieldModuleManifest(validManifest({monetisation: {mode: 'premium', premium: {...premium, priceMinor: 0}}}))
    expect(result.valid).toBe(false)
    expect(result.issues.map(issue => issue.code)).toContain('MONETISATION_PREMIUM_PRICE_NOT_POSITIVE')
  })

  it('declaration agreement ignores omitted defaults', () => {
    const declared = {mode: 'ads+premium' as const, ads, premium}
    const withDefaults = {
      mode: 'ads+premium' as const,
      ads: {...ads},
      premium: {...premium, trialDays: 0, removesAds: false},
    }
    expect(monetisationDeclarationsAgree(declared, withDefaults)).toBe(true)
    expect(monetisationDeclarationsAgree(declared, {mode: 'ads' as const, ads})).toBe(false)
    expect(monetisationMismatchReason(declared, {mode: 'ads' as const, ads})).toMatch(/declared monetisation mode is ads\+premium but the package declares ads/)
    expect(monetisationDeclarationsAgree(undefined, undefined)).toBe(true)
    expect(monetisationDeclarationsAgree(undefined, {mode: 'free' as const})).toBe(true)
    expect(monetisationMismatchReason(undefined, {mode: 'free' as const})).toBeNull()
  })
})
