/**
 * Creator monetisation DTOs (P2).
 *
 * Amounts are integer minor units in a single currency (USD by
 * default). The creator's share of a gross payment is creatorShare
 * (default 70%); tips settle 100% to the creator. The ledger balance
 * is the withdrawable balance: earnings minus payouts.
 */

export type MonetisationStatusDto = {
  monetisationEnabled: boolean
  provider: string
  providerConfigured: boolean
  payoutsEnabled: boolean
  payoutsReason: string | null
  creatorEnabled: boolean
  payoutAccountConnected: boolean
  currency: string
  creatorShare: number
  tipPlatformFee: number
  payoutThresholdMinor: number
  tiers: SubscriptionTierDto[]
  balances: Array<{currency: string; amountMinor: number}>
}

export type SubscriptionTierDto = {
  id: string
  name: string
  priceMinor: number
  currency: string
  perks: string[]
}

export type GiftCatalogueItemDto = {
  giftId: string
  code: string
  name: string
  priceMinor: number
  currency: string
}

export type GiftCatalogueDto = {
  currency: string
  gifts: GiftCatalogueItemDto[]
}

export type CreatorSubscriptionStatus = 'pending_payment' | 'active' | 'cancelling' | 'cancelled' | 'past_due'

export type CreatorSubscriptionDto = {
  subscriptionId: string
  fanAccountId: string
  creatorAccountId: string
  tierId: string
  status: CreatorSubscriptionStatus
  provider: string
  providerReference: string | null
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  createdAt: string
  updatedAt: string
  creatorHandle?: string | null
  fanHandle?: string | null
}

export type CreatorSubscriptionCreateDto = {
  subscription: CreatorSubscriptionDto
  /** Client secret for the first invoice's payment (null when no payment is needed). */
  clientSecret: string | null
  provider: string
}

export type TipStatus = 'pending_payment' | 'settled' | 'failed' | 'refunded'

export type TipDto = {
  tipId: string
  creatorAccountId: string
  senderAccountId: string
  amountMinor: number
  currency: string
  message: string | null
  status: TipStatus
  provider: string
  providerReference: string | null
  createdAt: string
  updatedAt: string
}

export type TipCreateDto = {
  tip: TipDto
  clientSecret: string | null
  provider: string
}

export type SentGiftStatus = 'pending_payment' | 'settled' | 'failed' | 'refunded'

export type SentGiftDto = {
  giftId: string
  creatorAccountId: string
  senderAccountId: string
  catalogueGiftId: string
  targetKind: 'post' | 'live_stream'
  targetId: string
  quantity: number
  amountMinor: number
  currency: string
  status: SentGiftStatus
  provider: string
  providerReference: string | null
  createdAt: string
  updatedAt: string
}

export type SentGiftCreateDto = {
  gift: SentGiftDto
  clientSecret: string | null
  provider: string
}

export type PostGiftDto = {
  giftId: string
  senderHandle: string | null
  catalogueGiftId: string
  quantity: number
  amountMinor: number
  currency: string
  createdAt: string
}

export type PayoutState = 'requested' | 'processing' | 'paid' | 'failed'

export type PayoutDto = {
  payoutId: string
  accountId: string
  amountMinor: number
  currency: string
  state: PayoutState
  provider: string
  providerReference: string | null
  requestedAt: string
  completedAt: string | null
}
