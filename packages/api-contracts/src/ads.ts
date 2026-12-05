/**
 * Runtime ad-bridge contract (Monetisation Programme §2.3, Phase M3).
 *
 * The runtime calls POST /v1/ads/fill to fill a declared slot and
 * POST /v1/ads/report to report the impression/click. The bridge
 * serves declared slots only: the slot id is checked against the
 * product's stored monetisation declaration, and an undeclared slot
 * never fills. The fill is a priced reservation — the impression and
 * click values are fixed at fill time, so a rate change never
 * rewrites history.
 */

export type AdSlotFormat = 'banner' | 'interstitial' | 'rewarded'
export type AdEventKind = 'impression' | 'click'

export type AdCreativeDto = {
  title: string
  body: string
  imageUrl?: string
  actionUrl: string
  actionLabel: string
}

export type AdFillDto = {
  fillId: string
  moduleId: string
  slotId: string
  format: AdSlotFormat
  campaignId: string
  creative: AdCreativeDto
  /** Gross value of one impression of this fill, integer minor units. */
  valueImpressionMinor: number
  /** Gross value of one click on this fill, integer minor units. */
  valueClickMinor: number
  expiresAt: string
}

export type AdFillResponseDto = {
  filled: boolean
  moduleId: string
  slotId: string
  fill: AdFillDto | null
  /** Why the slot did not fill (e.g. 'no_inventory'); null when filled. */
  reason: string | null
}

export type AdSettlementStatus = 'settled' | 'skipped'

export type AdReportDto = {
  reportId: string
  fillId: string
  moduleId: string
  slotId: string
  event: AdEventKind
  /** Gross value of the event, integer minor units (from the fill). */
  grossMinor: number
  currency: string
  settlementStatus: AdSettlementStatus
  /** Why settlement skipped, when it did; null when settled. */
  settlementReason: string | null
  /** Publisher's 70% share actually credited, integer minor units. */
  earningMinor: number
  /** Ledger account the earning credited, when settled. */
  publisherAccountId: string | null
  reportedAt: string
}

export type AdReportResponseDto = {
  report: AdReportDto
  /** True when this exact fill + event + viewer was already reported: the original report, no second settlement. */
  duplicate: boolean
}

export type AdsStatusDto = {
  adsEnabled: boolean
  provider: string
  providerConfigured: boolean
  creatorShare: number
  currency: string
  rateCard: {
    impressionMinor: Record<AdSlotFormat, number>
    clickMinor: Record<AdSlotFormat, number>
  }
}
