import {describe, expect, it} from 'vitest'
import {
  ADS_FILL_TTL_MS,
  DEFAULT_ADS_CREATOR_SHARE,
  DEFAULT_ADS_CURRENCY,
  DEFAULT_ADS_RATE_CARD,
  adsShareOf,
  parseAdsCurrency,
  parseAdsRateCard,
  parseAdsShare,
  platformShareOf,
} from '../src/domains/ads/config.js'
import {HouseAdProvider} from '../src/domains/ads/providers/house.js'
import {createAdProvider} from '../src/domains/ads/providers/index.js'
import {declaredAdSlot} from '../src/domains/ads/service.js'
import {thirdPartyAdSdkFailures} from '../src/forge/codegen.js'

// M3 unit tests: no database. Config defaults/validation, the
// creator/platform split maths, the house provider's deterministic
// fill, the declared-slot gate, and the third-party ad SDK scan.
describe('Ads config defaults', () => {
  it('ships the decided defaults (D-A1 70/30, house only, USD)', () => {
    expect(DEFAULT_ADS_CREATOR_SHARE).toBe(0.7)
    expect(DEFAULT_ADS_CURRENCY).toBe('USD')
    expect(DEFAULT_ADS_RATE_CARD).toEqual({
      impressionMinor: {banner: 10, interstitial: 20, rewarded: 50},
      clickMinor: {banner: 100, interstitial: 200, rewarded: 500},
    })
    expect(ADS_FILL_TTL_MS).toBe(15 * 60 * 1000)
  })

  it('splits a gross ad value 70/30 with the remainder to the platform', () => {
    expect(adsShareOf(1000, 0.7)).toBe(700)
    expect(platformShareOf(1000, 0.7)).toBe(300)
    // Odd values round down for the publisher; the platform keeps the remainder.
    expect(adsShareOf(999, 0.7)).toBe(699)
    expect(platformShareOf(999, 0.7)).toBe(300)
    expect(adsShareOf(999, 0.7) + platformShareOf(999, 0.7)).toBe(999)
    // The v1 rate card is exact: no unit is ever lost to the floor.
    expect(adsShareOf(10, 0.7)).toBe(7)
    expect(adsShareOf(20, 0.7)).toBe(14)
    expect(adsShareOf(50, 0.7)).toBe(35)
    expect(adsShareOf(100, 0.7)).toBe(70)
    expect(adsShareOf(200, 0.7)).toBe(140)
    expect(adsShareOf(500, 0.7)).toBe(350)
  })

  it('parses currency, shares and the rate card fail-closed', () => {
    expect(parseAdsCurrency(undefined)).toBe('USD')
    expect(parseAdsCurrency('eur')).toBe('EUR')
    expect(() => parseAdsCurrency('USDD')).toThrow('3-letter code')
    expect(parseAdsShare(undefined, 'x', 0.7)).toBe(0.7)
    expect(parseAdsShare('0.5', 'x', 0.7)).toBe(0.5)
    expect(() => parseAdsShare('1.5', 'x', 0.7)).toThrow('0-1')
    expect(parseAdsRateCard(undefined)).toEqual(DEFAULT_ADS_RATE_CARD)
    const partial = parseAdsRateCard(JSON.stringify({impressionMinor: {banner: 5}}))
    expect(partial.impressionMinor.banner).toBe(5)
    expect(partial.impressionMinor.interstitial).toBe(20)
    expect(partial.clickMinor.banner).toBe(100)
    expect(() => parseAdsRateCard('not json')).toThrow('must be valid JSON')
    expect(() => parseAdsRateCard(JSON.stringify({bogus: {}}))).toThrow('unknown section')
    expect(() => parseAdsRateCard(JSON.stringify({impressionMinor: {popup: 5}}))).toThrow('unknown format')
    expect(() => parseAdsRateCard(JSON.stringify({impressionMinor: {banner: -1}}))).toThrow('non-negative integer')
    expect(() => parseAdsRateCard(JSON.stringify({impressionMinor: {banner: 1.5}}))).toThrow('non-negative integer')
  })
})

describe('House ad provider', () => {
  const config = {
    enabled: true,
    provider: 'modula-house' as const,
    creatorShare: 0.7,
    currency: 'USD',
    rateCard: DEFAULT_ADS_RATE_CARD,
  }

  it('is always configured (house inventory is built in)', async () => {
    const provider = new HouseAdProvider(config)
    expect(provider.id).toBe('modula-house')
    expect(provider.configured).toBe(true)
    expect(createAdProvider(config).id).toBe('modula-house')
  })

  it('fills every format with the rate-card values', async () => {
    const provider = new HouseAdProvider(config)
    const banner = await provider.fill({moduleId: 'digital.modula.test', slotId: 'banner-home', format: 'banner'})
    expect(banner).not.toBeNull()
    expect(banner!.valueImpressionMinor).toBe(10)
    expect(banner!.valueClickMinor).toBe(100)
    expect(banner!.creative.title.length).toBeGreaterThan(0)
    expect(banner!.creative.actionUrl.startsWith('https://')).toBe(true)
    const interstitial = await provider.fill({moduleId: 'digital.modula.test', slotId: 'interstitial-level', format: 'interstitial'})
    expect(interstitial!.valueImpressionMinor).toBe(20)
    expect(interstitial!.valueClickMinor).toBe(200)
    const rewarded = await provider.fill({moduleId: 'digital.modula.test', slotId: 'rewarded-bonus', format: 'rewarded'})
    expect(rewarded!.valueImpressionMinor).toBe(50)
    expect(rewarded!.valueClickMinor).toBe(500)
  })

  it('is deterministic per slot and spreads across slots', async () => {
    const provider = new HouseAdProvider(config)
    const first = await provider.fill({moduleId: 'digital.modula.test', slotId: 'banner-home', format: 'banner'})
    const second = await provider.fill({moduleId: 'digital.modula.test', slotId: 'banner-home', format: 'banner'})
    expect(second!.campaignId).toBe(first!.campaignId)
    const campaigns = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const fill = await provider.fill({moduleId: 'digital.modula.test', slotId: `banner-${i}`, format: 'banner'})
      campaigns.add(fill!.campaignId)
    }
    expect(campaigns.size).toBeGreaterThan(1)
  })
})

describe('Declared-slot gate', () => {
  const declaration = {
    mode: 'ads' as const,
    ads: {
      slots: [
        {id: 'banner-home', format: 'banner' as const, placement: 'home top'},
        {id: 'interstitial-level', format: 'interstitial' as const},
      ],
      provider: 'modula-house' as const,
    },
  }

  it('serves a declared slot with its declared format', () => {
    expect(declaredAdSlot(declaration, 'banner-home')).toEqual({id: 'banner-home', format: 'banner', placement: 'home top'})
    expect(declaredAdSlot(declaration, 'interstitial-level')).toEqual({id: 'interstitial-level', format: 'interstitial'})
  })

  it('never serves an undeclared slot', () => {
    expect(declaredAdSlot(declaration, 'banner-footer')).toBeNull()
    expect(declaredAdSlot(declaration, '')).toBeNull()
  })

  it('never serves slots for a product that does not declare ads', () => {
    expect(declaredAdSlot({mode: 'free'}, 'banner-home')).toBeNull()
    expect(declaredAdSlot({mode: 'premium', premium: {priceMinor: 499, currency: 'USD', model: 'one-time', entitlement: 'product:acme/test'}}, 'banner-home')).toBeNull()
    expect(declaredAdSlot(null, 'banner-home')).toBeNull()
    expect(declaredAdSlot(undefined, 'banner-home')).toBeNull()
  })

  it('serves ads+premium products (ads removed only for premium buyers, a client concern)', () => {
    expect(declaredAdSlot(
      {mode: 'ads+premium', ads: declaration.ads, premium: {priceMinor: 499, currency: 'USD', model: 'one-time', entitlement: 'product:acme/test'}},
      'banner-home',
    )).toEqual({id: 'banner-home', format: 'banner', placement: 'home top'})
  })
})

describe('Third-party ad SDK scan', () => {
  const cleanDraft = {
    moduleId: 'digital.modula.test',
    version: '1.0.0',
    name: 'Test',
    description: 'Test module',
    permissions: [],
    functions: [],
  }
  const cleanGenerated = {
    manifest: {id: 'digital.modula.test'},
    productManifest: {identity: {id: 'digital.modula.test'}},
    frontendArtifact: {},
    packageJson: {dependencies: []},
  }

  it('passes a clean generated module', () => {
    expect(thirdPartyAdSdkFailures(cleanDraft as any, cleanGenerated as any)).toEqual([])
  })

  it('fails a function capability naming a third-party ad SDK', () => {
    const draft = {
      ...cleanDraft,
      functions: [{id: 'show-ad', title: 'Show ad', executionMode: 'host', mutating: false, capabilities: ['ads:admob']}],
    }
    const failures = thirdPartyAdSdkFailures(draft as any, cleanGenerated as any)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('admob')
    expect(failures[0]).toContain('house ads only')
  })

  it('fails a package.json dependency on a third-party ad SDK', () => {
    const generated = {...cleanGenerated, packageJson: {dependencies: ['react-native-google-mobile-ads']}}
    const failures = thirdPartyAdSdkFailures(cleanDraft as any, generated as any)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('google-mobile-ads')
  })

  it('fails a manifest referencing an ad network host', () => {
    const generated = {...cleanGenerated, manifest: {id: 'digital.modula.test', homepage: 'https://googlesyndication.example'}}
    const failures = thirdPartyAdSdkFailures(cleanDraft as any, generated as any)
    expect(failures.some(failure => failure.includes('googlesyndication'))).toBe(true)
  })

  it('fails a permission naming a third-party ad network', () => {
    const draft = {...cleanDraft, permissions: [{permission: 'network:applovin'}]}
    const failures = thirdPartyAdSdkFailures(draft as any, cleanGenerated as any)
    expect(failures.some(failure => failure.includes('applovin'))).toBe(true)
  })
})
