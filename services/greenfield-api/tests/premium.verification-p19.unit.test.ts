import {describe, expect, it} from 'vitest'
import {handleDistance, impersonationSignal, normalizeHandle} from '../src/premium/impersonation.js'
import {billingUnavailable, UnavailableVerifiedBillingProvider, VERIFIED_BILLING_DEPENDENCY} from '../src/premium/verified-billing.js'
import {verificationTiers} from '../src/premium/verification-tiers.js'

describe('P19 verification similarity + billing seam (unit)', () => {
  it('normalizes handles before comparing', () => {
    expect(normalizeHandle('@Andrei.Modula')).toBe('andreimodula')
    expect(normalizeHandle('andrei-modula')).toBe('andreimodula')
    expect(normalizeHandle('andrei_modula')).toBe('andreimodula')
  })

  it('measures handle distance on normalized handles', () => {
    expect(handleDistance('andrei', 'andrei')).toBe(0)
    expect(handleDistance('andrei', 'andrej')).toBe(1)
    expect(handleDistance('andrei.modula', 'andreimodula')).toBe(0)
    expect(handleDistance('andrei', 'andrewx')).toBe(2)
    expect(handleDistance('andrei', 'marcel')).toBeGreaterThan(2)
  })

  it('flags near-identical handles and exact display-name matches', () => {
    expect(impersonationSignal('andrei', 'Andrei Milea', 'andrej', 'Andrej Other')?.signal).toBe('handle_similarity')
    expect(impersonationSignal('andrei', 'Andrei Milea', 'someone_else', 'andrei milea')?.signal).toBe('display_name_match')
    expect(impersonationSignal('andrei', 'Andrei Milea', 'someone_else', 'Someone Else')).toBeNull()
    // Same handle, different case: not impersonation, it is the same account.
    expect(impersonationSignal('andrei', 'Andrei Milea', 'ANDREI', 'Andrei Milea')).toBeNull()
  })

  it('fails closed on billing until P2 wires a provider', async () => {
    const provider = new UnavailableVerifiedBillingProvider()
    expect(provider.isAvailable()).toBe(false)
    expect(provider.providerName).toBe('unavailable')
    await expect(provider.createCheckoutSession('account-1', {})).rejects.toMatchObject({code: 'CAPABILITY_UNAVAILABLE'})
    await expect(provider.cancelSubscription('account-1')).rejects.toMatchObject({code: 'CAPABILITY_UNAVAILABLE'})
    expect(billingUnavailable()).toMatchObject({code: 'CAPABILITY_UNAVAILABLE'})
    expect(billingUnavailable().message).toContain(VERIFIED_BILLING_DEPENDENCY)
  })

  it('describes three tiers, with the paid tier billing-gated on P2', () => {
    const tiers = verificationTiers({available: false, provider: null, dependency: VERIFIED_BILLING_DEPENDENCY})
    expect(tiers.map(tier => tier.id)).toEqual(['standard', 'trusted_verifier', 'paid'])
    expect(tiers.find(tier => tier.id === 'trusted_verifier')?.badge?.mark).toBe('trusted_verifier_scallop')
    const paid = tiers.find(tier => tier.id === 'paid')!
    expect(paid.badge?.mark).toBe('paid_verified_check')
    expect(paid.impersonationMonitoring).toBe(true)
    expect(paid.confersTypes).toEqual([])
    expect(paid.billing.available).toBe(false)
    expect(paid.billing.dependency).toBe(VERIFIED_BILLING_DEPENDENCY)
    expect(paid.billing.price).toBeNull()
    expect(tiers.find(tier => tier.id === 'standard')?.impersonationMonitoring).toBe(false)
  })
})
