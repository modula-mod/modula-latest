/**
 * In-memory fake payment provider (P2).
 *
 * Used ONLY by tests (and local development without Stripe keys): it
 * implements the same interface as StripeProvider, records every
 * call, and signs webhook payloads with the same HMAC helper Stripe
 * uses, so the webhook route can be exercised end-to-end without
 * live keys. It is never wired into the production server — the
 * factory returns the Stripe provider, which reports
 * configured=false without keys.
 */
import {randomUUID} from 'node:crypto'
import {
  signStripeWebhookPayload,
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

export class FakePaymentProvider implements PaymentProvider {
  readonly id = 'stripe' as const
  readonly configured = true
  readonly paymentIntents: Array<CreatePaymentIntentInput & {providerReference: string}> = []
  readonly subscriptions: Array<CreateRecurringSubscriptionInput & {providerReference: string; providerCustomerReference: string; providerPriceReference: string}> = []
  readonly cancelled: CancelSubscriptionInput[] = []
  readonly payouts: Array<CreatePayoutInput & {providerReference: string}> = []

  constructor(private readonly webhookSecret: string | null = 'test-webhook-secret') {}

  async createPaymentIntent(input: CreatePaymentIntentInput): Promise<PaymentIntentResult> {
    const providerReference = `pi_fake_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    this.paymentIntents.push({...input, providerReference})
    return {providerReference, clientSecret: `${providerReference}_secret_fake`}
  }

  async createRecurringSubscription(input: CreateRecurringSubscriptionInput): Promise<RecurringSubscriptionResult> {
    const providerReference = `sub_fake_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    const providerCustomerReference = `cus_fake_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    const providerPriceReference = `price_fake_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    this.subscriptions.push({...input, providerReference, providerCustomerReference, providerPriceReference})
    const now = new Date()
    return {
      providerReference,
      providerCustomerReference,
      providerPriceReference,
      clientSecret: `${providerReference}_secret_fake`,
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    }
  }

  async cancelSubscription(input: CancelSubscriptionInput): Promise<void> {
    this.cancelled.push(input)
  }

  async createPayout(input: CreatePayoutInput): Promise<PayoutResult> {
    const providerReference = `po_fake_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    this.payouts.push({...input, providerReference})
    return {providerReference, state: 'paid'}
  }

  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    return verifyStripeWebhookSignature(this.webhookSecret ?? undefined, rawBody, signatureHeader)
  }

  /** Sign a webhook payload the way Stripe would, for tests. */
  signWebhook(rawBody: Buffer): string {
    if (!this.webhookSecret) throw new Error('Fake provider has no webhook secret')
    return signStripeWebhookPayload(this.webhookSecret, rawBody)
  }
}
