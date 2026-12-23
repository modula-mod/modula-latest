/**
 * Stripe implementation of the payment-provider interface (P2).
 *
 * Plain `fetch` against api.stripe.com — no Stripe SDK dependency.
 * The secret key is read from the environment only
 * (MODULA_STRIPE_SECRET_KEY); it is never committed, never logged,
 * and never sent to a client. Without BOTH it and the webhook
 * secret the provider reports configured=false and the domain
 * refuses money movement — an intent whose webhook can never
 * verify would take money that can never settle.
 *
 * What this implementation does, endpoint by endpoint:
 * - PaymentIntents (tips, gifts): POST /v1/payment_intents with
 *   automatic_payment_methods enabled, metadata carrying the Modula
 *   row id + kind so the webhook settles without a lookup table.
 * - Billing subscriptions: a Price is created per tier on first use
 *   (cached in-memory for an hour per tier+amount+currency+tier name —
 *   everything baked into the created price) and a Subscription
 *   with payment_behavior=default_incomplete, so the first invoice's
 *   PaymentIntent client_secret comes back for the native app to
 *   confirm. Renewals arrive as invoice.payment_succeeded webhooks.
 * - Payouts: POST /v1/payouts on the creator's connected account
 *   (Stripe-Account header — Stripe Connect). No connected account,
 *   no payout: the domain checks that before calling.
 * - Webhooks: HMAC verification only (see types.ts). This class never
 *   trusts an unverified payload.
 *
 * Live Stripe keys / a live Stripe account are needed at deploy time;
 * no live charge has been attempted from this code (there are no keys
 * anywhere in the repo). The request shapes are covered by unit tests
 * with a stubbed fetch.
 */
import {stripeConfigured} from '../config.js'
import {
  ProviderError,
  verifyStripeWebhookSignature,
  type CancelSubscriptionInput,
  type CreatePayoutInput,
  type CreatePaymentIntentInput,
  type CreateRecurringSubscriptionInput,
  type PaymentIntentResult,
  type PaymentProvider,
  type PayoutResult,
  type RecurringSubscriptionResult,
} from './types.js'

const STRIPE_API = 'https://api.stripe.com/v1'
const STRIPE_API_VERSION = '2024-06-20'
/**
 * How long a created Stripe Price is reused from the in-memory cache.
 * Prices are immutable on the Stripe side, but they can be archived and
 * tiers can be renamed, so the cache must not live for the whole process:
 * one hour keeps subscription creation cheap while bounding how long a
 * stale price (or a stale product name) can be served.
 */
const PRICE_CACHE_TTL_MS = 60 * 60 * 1000

export type StripeFetch = (url: string, init: {method: string; headers: Record<string, string>; body: string}) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

export class StripeProvider implements PaymentProvider {
  readonly id = 'stripe' as const
  readonly configured: boolean
  private readonly priceCache = new Map<string, {priceId: string; expiresAt: number}>()

  constructor(
    private readonly secretKey: string | null,
    private readonly webhookSecret: string | null,
    private readonly fetchImpl: StripeFetch = fetch as unknown as StripeFetch,
  ) {
    this.configured = stripeConfigured(secretKey, webhookSecret)
  }

  async createPaymentIntent(input: CreatePaymentIntentInput): Promise<PaymentIntentResult> {
    this.requireConfigured()
    const body = await this.call('/payment_intents', {
      amount: String(input.amountMinor),
      currency: input.currency.toLowerCase(),
      description: input.description,
      'automatic_payment_methods[enabled]': 'true',
      ...formMetadata(input.metadata),
    }, input.idempotencyKey)
    const reference = asString(body.id, 'payment_intent.id')
    return {providerReference: reference, clientSecret: asNullableString(body.client_secret)}
  }

  async createRecurringSubscription(input: CreateRecurringSubscriptionInput): Promise<RecurringSubscriptionResult> {
    this.requireConfigured()
    const customerReference = await this.ensureCustomer(input.customerEmail, input.idempotencyKey)
    const priceReference = await this.ensurePrice(input, customerReference)
    const body = await this.call('/subscriptions', {
      customer: customerReference,
      'items[0][price]': priceReference,
      payment_behavior: 'default_incomplete',
      'payment_settings[save_default_payment_method]': 'on_subscription',
      description: input.description,
      ...formMetadata(input.metadata),
      'expand[0]': 'latest_invoice.payment_intent',
    }, input.idempotencyKey)
    const reference = asString(body.id, 'subscription.id')
    const invoice = body.latest_invoice && typeof body.latest_invoice === 'object' ? body.latest_invoice as Record<string, unknown> : null
    const paymentIntent = invoice?.payment_intent && typeof invoice.payment_intent === 'object' ? invoice.payment_intent as Record<string, unknown> : null
    return {
      providerReference: reference,
      providerCustomerReference: customerReference,
      providerPriceReference: priceReference,
      clientSecret: asNullableString(paymentIntent?.client_secret),
      currentPeriodStart: toDate(body.current_period_start),
      currentPeriodEnd: toDate(body.current_period_end),
    }
  }

  async cancelSubscription(input: CancelSubscriptionInput): Promise<void> {
    this.requireConfigured()
    if (input.immediate) {
      await this.call(`/subscriptions/${encodeURIComponent(input.providerReference)}`, {}, `cancel-${input.providerReference}`, 'DELETE')
      return
    }
    await this.call(`/subscriptions/${encodeURIComponent(input.providerReference)}`, {
      cancel_at_period_end: 'true',
    }, `cancel-at-period-end-${input.providerReference}`)
  }

  async createPayout(input: CreatePayoutInput): Promise<PayoutResult> {
    this.requireConfigured()
    const body = await this.call('/payouts', {
      amount: String(input.amountMinor),
      currency: input.currency.toLowerCase(),
      description: input.description,
      ...formMetadata({modula_payout: input.idempotencyKey}),
    }, input.idempotencyKey, 'POST', input.destinationAccountId)
    const reference = asString(body.id, 'payout.id')
    const status = asString(body.status, 'payout.status')
    return {providerReference: reference, state: status === 'paid' ? 'paid' : 'processing'}
  }

  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    return verifyStripeWebhookSignature(this.webhookSecret ?? undefined, rawBody, signatureHeader)
  }

  private requireConfigured(): void {
    if (!this.configured) throw new ProviderError('Stripe is not configured: both MODULA_STRIPE_SECRET_KEY and MODULA_STRIPE_WEBHOOK_SECRET are required')
  }

  private async ensureCustomer(email: string | null, idempotencyKey: string): Promise<string> {
    // One Stripe customer per subscription creation keeps the mapping
    // trivial (customer id is stored on the subscription row). A fan
    // who subscribes twice gets a second customer record; merging
    // customers is a follow-up, not a correctness issue.
    const body = await this.call('/customers', {
      ...(email ? {email} : {}),
      description: 'Modula creator subscription',
    }, `customer-${idempotencyKey}`)
    return asString(body.id, 'customer.id')
  }

  private async ensurePrice(input: CreateRecurringSubscriptionInput, _customerReference: string): Promise<string> {
    // The key must cover everything baked into the created price —
    // including tierName, which becomes the Stripe product name — or a
    // renamed tier would keep subscribing against the old product name
    // for the rest of the process's lifetime.
    const cacheKey = `${input.tierId}:${input.amountMinor}:${input.currency}:${input.tierName}`
    const cached = this.priceCache.get(cacheKey)
    if (cached) {
      if (cached.expiresAt > Date.now()) return cached.priceId
      this.priceCache.delete(cacheKey)
    }
    const body = await this.call('/prices', {
      currency: input.currency.toLowerCase(),
      unit_amount: String(input.amountMinor),
      'recurring[interval]': 'month',
      'product_data[name]': `Modula creator subscription — ${input.tierName}`,
    }, `price-${cacheKey}`)
    const priceId = asString(body.id, 'price.id')
    this.priceCache.set(cacheKey, {priceId, expiresAt: Date.now() + PRICE_CACHE_TTL_MS})
    return priceId
  }

  private async call(path: string, fields: Record<string, string>, idempotencyKey: string, method = 'POST', stripeAccount?: string): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`${this.secretKey}:`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': STRIPE_API_VERSION,
      'Idempotency-Key': idempotencyKey,
    }
    if (stripeAccount) headers['Stripe-Account'] = stripeAccount
    let response: {ok: boolean; status: number; json(): Promise<unknown>}
    try {
      response = await this.fetchImpl(`${STRIPE_API}${path}`, {method, headers, body: new URLSearchParams(fields).toString()})
    } catch (error) {
      throw new ProviderError(`Stripe request to ${path} failed: ${error instanceof Error ? error.message : 'network error'}`)
    }
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null
    if (!response.ok || !payload || typeof payload !== 'object') {
      const stripeError = payload?.error && typeof payload.error === 'object' ? payload.error as Record<string, unknown> : null
      const message = typeof stripeError?.message === 'string' ? stripeError.message : `Stripe request to ${path} failed with status ${response.status}`
      throw new ProviderError(message, typeof stripeError?.code === 'string' ? stripeError.code : undefined)
    }
    if (payload.error && typeof payload.error === 'object') {
      const stripeError = payload.error as Record<string, unknown>
      throw new ProviderError(typeof stripeError.message === 'string' ? stripeError.message : 'Stripe returned an error', typeof stripeError.code === 'string' ? stripeError.code : undefined)
    }
    return payload
  }
}

function formMetadata(metadata: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(metadata).map(([key, value]) => [`metadata[${key}]`, value]))
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new ProviderError(`Stripe response is missing ${field}`)
  return value
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function toDate(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return new Date(value * 1000)
}
