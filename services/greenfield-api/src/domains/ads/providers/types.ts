/**
 * Ad-provider abstraction (Monetisation Programme §5, Phase M3).
 *
 * Mirrors the P2 PaymentProvider boundary: the domain (service.ts)
 * only ever talks to this interface. The house provider is the
 * decided default (D-A2: house ads only in v1); swapping in a real
 * ad network means writing one more implementation of this interface
 * and one line in the factory — no domain or route changes.
 *
 * Money rules the interface enforces by construction:
 * - The provider never invents amounts: the domain computes the
 *   gross from the fill the provider returned, and the provider's
 *   per-event values are the house rate card (config), not a
 *   per-request invention.
 * - A fill is a priced reservation: the value of its impression and
 *   click is fixed at fill time, so a rate-card change never rewrites
 *   history.
 * - `configured=false` when the provider cannot serve ads yet. The
 *   domain answers CAPABILITY_DISABLED in that case — it never
 *   pretends an ad was served.
 */
import type {AdFormat} from '../config.js'

export type AdProviderId = 'modula-house'

export type AdCreative = {
  title: string
  body: string
  imageUrl?: string
  actionUrl: string
  actionLabel: string
}

export type AdFill = {
  /** House campaign that supplied the creative. */
  campaignId: string
  creative: AdCreative
  format: AdFormat
  /** Gross value of one impression of this fill, integer minor units. */
  valueImpressionMinor: number
  /** Gross value of one click on this fill, integer minor units. */
  valueClickMinor: number
}

export type FillAdInput = {
  moduleId: string
  slotId: string
  format: AdFormat
  placement?: string | null
}

export interface AdProvider {
  readonly id: AdProviderId
  /** False when the provider cannot serve ads yet. The domain answers CAPABILITY_DISABLED in that case. */
  readonly configured: boolean
  /**
   * Fill a declared slot with one ad, or null when the provider has
   * no inventory for the format right now. A null fill is not an
   * error: the runtime renders nothing for the slot.
   */
  fill(input: FillAdInput): Promise<AdFill | null>
}

export class AdProviderError extends Error {
  constructor(message: string, readonly providerCode?: string) {
    super(message)
    this.name = 'AdProviderError'
  }
}
