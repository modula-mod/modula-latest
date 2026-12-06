/**
 * Payment-provider factory (P2). One line per provider: Stripe is the
 * decided default; adding a provider means one more implementation of
 * the PaymentProvider interface and one case here.
 */
import type {MonetisationConfig} from '../../../config/index.js'
import {StripeProvider} from './stripe.js'
import type {PaymentProvider} from './types.js'

export function createPaymentProvider(config: MonetisationConfig): PaymentProvider {
  switch (config.provider) {
    case 'stripe':
      return new StripeProvider(config.stripe.secretKey, config.stripe.webhookSecret)
    default:
      throw Object.assign(new Error(`Unknown payment provider ${config.provider}`), {code: 'CONFIG_ERROR'})
  }
}
