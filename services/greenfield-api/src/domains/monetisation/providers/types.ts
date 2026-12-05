/**
 * Payment-provider abstraction (P2).
 *
 * The domain (service.ts) only ever talks to this interface. Stripe is
 * the decided default provider; swapping it means writing one more
 * implementation of this interface and one line in the factory — no
 * domain or route changes.
 *
 * Money rules the interface enforces by construction:
 * - Every call that moves money takes an idempotency key. The
 *   provider must pass it to the underlying API so a retried request
 *   never double-charges.
 * - The provider never invents amounts: the domain computes the
 *   gross (gift price x quantity, tier price, tip amount) and the
 *   provider charges exactly that.
 * - Webhook verification is HMAC over the RAW request body. Any
 *   implementation that cannot verify a signature must report
 *   configured=false for webhooks (see StripeProvider).
 */
import {createHmac, timingSafeEqual} from 'node:crypto'

export type PaymentProviderId = 'stripe'

export type PaymentIntentResult = {
  /** Provider-side payment reference (Stripe: pi_...). Stored on the tip/gift row; the webhook settles against it. */
  providerReference: string
  /** Client secret the native app hands to the provider SDK to confirm the payment. Never logged. */
  clientSecret: string | null
}

export type RecurringSubscriptionResult = {
  /** Provider-side subscription reference (Stripe: sub_...). */
  providerReference: string
  providerCustomerReference: string
  providerPriceReference: string
  /** Client secret for the first invoice's payment (null when the first invoice needs no payment). */
  clientSecret: string | null
  currentPeriodStart: Date | null
  currentPeriodEnd: Date | null
}

export type PayoutResult = {
  providerReference: string
  /** Provider-reported state: paid means the money left Modula. */
  state: 'paid' | 'processing'
}

export type CreatePaymentIntentInput = {
  amountMinor: number
  currency: string
  description: string
  /** Set on the provider object so the webhook can settle without a lookup table. */
  metadata: Record<string, string>
  idempotencyKey: string
}

export type CreateRecurringSubscriptionInput = {
  /** Fan's email, for the provider customer record. */
  customerEmail: string | null
  tierId: string
  tierName: string
  amountMinor: number
  currency: string
  description: string
  metadata: Record<string, string>
  idempotencyKey: string
}

export type CancelSubscriptionInput = {
  providerReference: string
  immediate: boolean
}

export type CreatePayoutInput = {
  amountMinor: number
  currency: string
  /** Provider-side connected account the payout goes to (Stripe Connect). */
  destinationAccountId: string
  description: string
  idempotencyKey: string
}

export interface PaymentProvider {
  readonly id: PaymentProviderId
  /** False when the provider cannot move money yet (keys missing). The domain answers CAPABILITY_DISABLED in that case — it never pretends a payment succeeded. */
  readonly configured: boolean
  createPaymentIntent(input: CreatePaymentIntentInput): Promise<PaymentIntentResult>
  createRecurringSubscription(input: CreateRecurringSubscriptionInput): Promise<RecurringSubscriptionResult>
  cancelSubscription(input: CancelSubscriptionInput): Promise<void>
  createPayout(input: CreatePayoutInput): Promise<PayoutResult>
  /**
   * Verify a webhook signature over the raw body. Returns false when
   * the provider cannot verify (no webhook secret configured) — the
   * route rejects the webhook instead of trusting it.
   */
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean
}

export class ProviderError extends Error {
  constructor(message: string, readonly providerCode?: string) {
    super(message)
    this.name = 'ProviderError'
  }
}

/**
 * Stripe-style webhook signature: header `t=<unix seconds>,v1=<hex hmac>`,
 * signed payload `<t>.<raw body>`, HMAC-SHA256 with the webhook secret.
 * Shared by the Stripe implementation and the in-memory fake so tests
 * sign payloads exactly the way Stripe does. Tolerance is 5 minutes.
 */
export function signStripeWebhookPayload(secret: string, rawBody: Buffer, timestampSeconds?: number): string {
  const timestamp = timestampSeconds ?? Math.floor(Date.now() / 1000)
  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`
  const signature = createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex')
  return `t=${timestamp},v1=${signature}`
}

export function verifyStripeWebhookSignature(secret: string | undefined, rawBody: Buffer, signatureHeader: string | undefined): boolean {
  if (!secret || !signatureHeader) return false
  const parts = new Map(signatureHeader.split(',').map(part => {
    const [key, ...rest] = part.split('=')
    return [key?.trim(), rest.join('=')] as const
  }))
  const timestampRaw = parts.get('t')
  const signature = parts.get('v1')
  if (!timestampRaw || !signature) return false
  const timestamp = Number(timestampRaw)
  if (!Number.isInteger(timestamp)) return false
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) return false
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString('utf8')}`, 'utf8').digest('hex')
  const received = Buffer.from(signature, 'utf8')
  const expectedBuffer = Buffer.from(expected, 'utf8')
  if (received.length !== expectedBuffer.length) return false
  return timingSafeEqual(received, expectedBuffer)
}
