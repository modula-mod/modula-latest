/**
 * P19 paid verified tier — billing provider seam.
 *
 * The paid verified tier (Meta Verified model) needs a payment provider, and
 * that provider belongs to P2 creator monetisation (Stripe as the default,
 * behind P2's own provider interface). This module defines the narrow
 * contract P2 must satisfy so the paid tier can charge, and ships an
 * unavailable provider so enrolment fails closed until P2 lands.
 *
 * Deliberately NOT built here: no Stripe/Apple SDK calls, no prices, no
 * charges, no webhook handling, no second billing path. When P2 lands it
 * passes its provider into registerPremiumRoutes as
 * dependencies.verifiedBillingProvider; nothing in P19 changes.
 *
 * The enrolment flow until then: POST /v1/me/verification/paid-tier/enroll
 * returns 503 CAPABILITY_UNAVAILABLE naming this dependency. A QA-only
 * admin route (verificationQaReviewEnabled, refused in production) can
 * grant the tier for end-to-end testing without billing.
 */

export type VerifiedBillingCheckoutInput = {
  successUrl?: string
  cancelUrl?: string
}

export type VerifiedBillingProvider = {
  /** Provider identifier, e.g. 'p2_stripe'. Surfaced in the paid-tier block. */
  readonly providerName: string
  /** False until P2 wires a real provider. Enrolment requires true. */
  isAvailable(): boolean
  /**
   * Start a checkout for the paid verified tier. Returns the URL the client
   * opens. Must NOT grant the tier: granting happens only when P2 confirms
   * payment via PaidVerifiedTierService.confirmSubscription.
   */
  createCheckoutSession(
    accountId: string,
    input: VerifiedBillingCheckoutInput,
  ): Promise<{checkoutUrl: string; providerReference: string}>
  /** Cancel the provider-side subscription for the account. */
  cancelSubscription(accountId: string): Promise<void>
}

/** Named in every billing-unavailable response so clients know what is missing. */
export const VERIFIED_BILLING_DEPENDENCY = 'P2 creator monetisation billing provider (Stripe default)'

export function billingUnavailable(): Error {
  return Object.assign(
    new Error(`Paid verified tier billing is unavailable: ${VERIFIED_BILLING_DEPENDENCY} is not wired yet`),
    {code: 'CAPABILITY_UNAVAILABLE'},
  )
}

/** Default provider: every billing call fails closed with the P2 dependency. */
export class UnavailableVerifiedBillingProvider implements VerifiedBillingProvider {
  readonly providerName = 'unavailable'

  isAvailable(): boolean {
    return false
  }

  async createCheckoutSession(): Promise<never> {
    throw billingUnavailable()
  }

  async cancelSubscription(): Promise<never> {
    throw billingUnavailable()
  }
}
