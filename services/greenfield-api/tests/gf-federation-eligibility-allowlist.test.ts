import {describe, expect, it} from 'vitest'
import {
  FEDERATION_ELIGIBLE_EVENT_TYPES,
  federationEligibility,
  isFederationEligibleEventType,
} from '@modula/greenfield-federation'

/**
 * The v1 federation allowlist is checked before signing so an ineligible
 * event can never produce a signed envelope. That gate must not be
 * widenable at runtime through the exported array: a TypeScript readonly
 * tuple is still a mutable array in JavaScript unless it is frozen.
 */
describe('federation eligibility allowlist', () => {
  it('is frozen, so no caller can widen it for the process', () => {
    expect(Object.isFrozen(FEDERATION_ELIGIBLE_EVENT_TYPES)).toBe(true)
    expect(() => (FEDERATION_ELIGIBLE_EVENT_TYPES as string[]).push('notification.mention')).toThrow()
    expect(() => {
      ;(FEDERATION_ELIGIBLE_EVENT_TYPES as string[])[0] = 'notification.mention'
    }).toThrow()
  })

  it('still admits only the v1 type after a mutation attempt', () => {
    expect(() => (FEDERATION_ELIGIBLE_EVENT_TYPES as string[]).push('notification.mention')).toThrow()
    expect([...FEDERATION_ELIGIBLE_EVENT_TYPES]).toEqual(['notification.follow'])
    expect(isFederationEligibleEventType('notification.follow')).toBe(true)
    expect(isFederationEligibleEventType('notification.mention')).toBe(false)
    expect(federationEligibility('notification.follow', 'public')).toEqual({eligible: true})
    expect(federationEligibility('notification.mention', 'public')).toMatchObject({
      eligible: false,
      reason: 'NOT_ELIGIBLE',
    })
  })

  it('keeps privacy ahead of the allowlist', () => {
    for (const privacy of ['private', 'system', 'teams']) {
      expect(federationEligibility('notification.follow', privacy)).toMatchObject({
        eligible: false,
        reason: 'BAD_PRIVACY',
      })
    }
  })
})
