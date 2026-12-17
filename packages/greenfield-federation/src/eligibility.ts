import type {FederationEnvelopeRejectionReason, FederationPrivacyClassification} from './envelope.js'

/**
 * Which outbox events may be signed into federation envelopes (D03-4).
 *
 * The allowlist is data, not mechanism: D05/D10 extend it as federated
 * objects are defined. The mechanism (envelope build/verify/replay) is
 * type-agnostic. Eligibility is checked BEFORE signing (at the store) so
 * an ineligible event can never produce a signed envelope.
 *
 * Privacy is checked first: a private/system event is refused even if its
 * type is allowlisted. `teams` is refused at signing — its cross-node
 * access rules belong to D08.
 */

/**
 * v1 allowlist: the only existing outbox type that maps to a D10 federated
 * object (follows). Frozen, not merely readonly: a TypeScript readonly
 * tuple is still a mutable JavaScript array, and this list is the
 * pre-signing gate, so no caller may widen it for the process at runtime.
 * Extending it stays a reviewed code change (D05/D10), as above.
 */
export const FEDERATION_ELIGIBLE_EVENT_TYPES = Object.freeze(['notification.follow'] as const)

export type FederationEligibility =
  | {eligible: true}
  | {
      eligible: false
      reason: Extract<FederationEnvelopeRejectionReason, 'BAD_PRIVACY' | 'NOT_ELIGIBLE'>
      detail: string
    }

export function isFederationEligibleEventType(eventType: string): boolean {
  return (FEDERATION_ELIGIBLE_EVENT_TYPES as readonly string[]).includes(eventType)
}

export function federationEligibility(
  eventType: string,
  privacyClassification: string,
): FederationEligibility {
  if (privacyClassification !== 'public' && privacyClassification !== 'followers') {
    return {
      eligible: false,
      reason: 'BAD_PRIVACY',
      detail: `privacy_classification ${privacyClassification} may not be federated; only public/followers may be signed (teams is D08's work, private/system never leave the node)`,
    }
  }
  if (!isFederationEligibleEventType(eventType)) {
    return {
      eligible: false,
      reason: 'NOT_ELIGIBLE',
      detail: `event_type ${eventType} is not in the federation allowlist (v1: ${FEDERATION_ELIGIBLE_EVENT_TYPES.join(', ')})`,
    }
  }
  return {eligible: true}
}

export type {FederationPrivacyClassification}
