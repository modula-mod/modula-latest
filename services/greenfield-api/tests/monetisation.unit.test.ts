import {describe, expect, it} from 'vitest'
import {
  creatorShareOf,
  DEFAULT_CREATOR_SHARE,
  DEFAULT_PAYOUT_THRESHOLD_MINOR,
  DEFAULT_SUBSCRIPTION_TIERS,
  parseCurrency,
  parseShare,
  parseSubscriptionTiers,
  parseThresholdMinor,
  parseTipPlatformFee,
  stripeConfigured,
  platformShareOf,
} from '../src/domains/monetisation/config.js'
import {FakePaymentProvider} from '../src/domains/monetisation/providers/fake.js'
import {StripeProvider} from '../src/domains/monetisation/providers/stripe.js'
import {signStripeWebhookPayload, verifyStripeWebhookSignature} from '../src/domains/monetisation/providers/types.js'
import {MonetisationService} from '../src/domains/monetisation/service.js'

// P2 unit tests: no database. Config defaults/validation, the
// creator/platform split maths, the Stripe request shapes (stubbed
// fetch) and the webhook HMAC verification.
describe('Monetisation config defaults', () => {
  it('ships the documented defaults', () => {
    expect(DEFAULT_CREATOR_SHARE).toBe(0.7)
    expect(DEFAULT_PAYOUT_THRESHOLD_MINOR).toBe(5000)
    expect(DEFAULT_SUBSCRIPTION_TIERS).toEqual([
      {id: 'supporter', name: 'Supporter', priceMinor: 299, currency: 'USD', perks: ['Subscriber badge', 'Creator updates']},
      {id: 'fan', name: 'Fan', priceMinor: 499, currency: 'USD', perks: ['Subscriber badge', 'Creator updates', 'Exclusive posts']},
      {id: 'superfan', name: 'Super Fan', priceMinor: 999, currency: 'USD', perks: ['Subscriber badge', 'Creator updates', 'Exclusive posts', 'Monthly shout-out']},
    ])
  })

  it('splits a gross payment 70/30 with the remainder to the platform', () => {
    expect(creatorShareOf(1000, 0.7)).toBe(700)
    expect(platformShareOf(1000, 0.7)).toBe(300)
    // Odd cents round down for the creator; the platform keeps the remainder.
    expect(creatorShareOf(999, 0.7)).toBe(699)
    expect(platformShareOf(999, 0.7)).toBe(300)
    expect(creatorShareOf(999, 0.7) + platformShareOf(999, 0.7)).toBe(999)
    // Tips settle 100% by default.
    expect(creatorShareOf(5000, 1)).toBe(5000)
    expect(platformShareOf(5000, 1)).toBe(0)
  })

  it('parses and validates the tier override JSON', () => {
    expect(parseSubscriptionTiers(undefined, 'USD')).toEqual(DEFAULT_SUBSCRIPTION_TIERS)
    expect(parseSubscriptionTiers('', 'EUR').every(tier => tier.currency === 'EUR')).toBe(true)
    const custom = parseSubscriptionTiers(JSON.stringify([{id: 'gold', name: 'Gold', priceMinor: 1999}]), 'USD')
    expect(custom).toEqual([{id: 'gold', name: 'Gold', priceMinor: 1999, currency: 'USD', perks: []}])
    expect(() => parseSubscriptionTiers('not json', 'USD')).toThrow('must be valid JSON')
    expect(() => parseSubscriptionTiers('[]', 'USD')).toThrow('1-5 tiers')
    expect(() => parseSubscriptionTiers(JSON.stringify([{id: 'Bad ID', name: 'x', priceMinor: 100}]), 'USD')).toThrow('id must match')
    expect(() => parseSubscriptionTiers(JSON.stringify([{id: 'a', name: 'x', priceMinor: 10}]), 'USD')).toThrow('priceMinor')
    expect(() => parseSubscriptionTiers(JSON.stringify([{id: 'a', name: 'x', priceMinor: 100}, {id: 'a', name: 'y', priceMinor: 100}]), 'USD')).toThrow('repeats tier id')
  })

  it('parses currency, shares and thresholds fail-closed', () => {
    expect(parseCurrency(undefined)).toBe('USD')
    expect(parseCurrency('eur')).toBe('EUR')
    expect(() => parseCurrency('USDD')).toThrow('3-letter code')
    expect(parseShare(undefined, 'x', 0.7)).toBe(0.7)
    expect(parseShare('0.5', 'x', 0.7)).toBe(0.5)
    expect(() => parseShare('1.5', 'x', 0.7)).toThrow('0-1')
    expect(parseThresholdMinor(undefined)).toBe(5000)
    expect(parseThresholdMinor('0')).toBe(0)
    expect(() => parseThresholdMinor('-1')).toThrow('non-negative integer')
  })

  it('enforces the 0% tip platform fee and both-secrets Stripe configuration', () => {
    expect(parseTipPlatformFee(undefined)).toBe(0)
    expect(parseTipPlatformFee('')).toBe(0)
    expect(parseTipPlatformFee('0')).toBe(0)
    expect(parseTipPlatformFee('0.0')).toBe(0)
    expect(() => parseTipPlatformFee('0.01')).toThrow('must be 0: modula takes a 0% platform fee on tips')
    expect(() => parseTipPlatformFee('1')).toThrow('must be 0')
    expect(() => parseTipPlatformFee('-0.01')).toThrow('0-1')
    expect(stripeConfigured('sk_test', 'whsec_test')).toBe(true)
    expect(stripeConfigured('sk_test', null)).toBe(false)
    expect(stripeConfigured(null, 'whsec_test')).toBe(false)
    expect(stripeConfigured('  ', 'whsec_test')).toBe(false)
    expect(stripeConfigured('sk_test', '  ')).toBe(false)
    expect(stripeConfigured(undefined, undefined)).toBe(false)
  })
})

describe('Stripe webhook signatures', () => {
  const secret = 'whsec_test_secret'
  const body = Buffer.from(JSON.stringify({type: 'payment_intent.succeeded', id: 'evt_1'}), 'utf8')

  it('verifies a signature the signer produced', () => {
    const header = signStripeWebhookPayload(secret, body)
    expect(verifyStripeWebhookSignature(secret, body, header)).toBe(true)
  })

  it('rejects a tampered body, a wrong secret, a missing header and a stale timestamp', () => {
    const header = signStripeWebhookPayload(secret, body)
    expect(verifyStripeWebhookSignature(secret, Buffer.from('tampered', 'utf8'), header)).toBe(false)
    expect(verifyStripeWebhookSignature('other-secret', body, header)).toBe(false)
    expect(verifyStripeWebhookSignature(secret, body, undefined)).toBe(false)
    expect(verifyStripeWebhookSignature(undefined, body, header)).toBe(false)
    const stale = signStripeWebhookPayload(secret, body, Math.floor(Date.now() / 1000) - 3600)
    expect(verifyStripeWebhookSignature(secret, body, stale)).toBe(false)
  })
})

describe('StripeProvider request shapes (stubbed fetch)', () => {
  type Call = {url: string; init: {method: string; headers: Record<string, string>; body: string}}
  function stubFetch(responses: Record<string, unknown>) {
    const calls: Call[] = []
    const fetchImpl = async (url: string, init: {method: string; headers: Record<string, string>; body: string}) => {
      calls.push({url, init})
      const path = url.replace('https://api.stripe.com/v1', '')
      const body = responses[path]
      if (!body) throw new Error(`unexpected Stripe call ${path}`)
      return {ok: true, status: 200, json: async () => body}
    }
    return {calls, fetchImpl}
  }

  it('reports unconfigured without both secrets and refuses money calls', async () => {
    expect(new StripeProvider('sk_test_123', null).configured).toBe(false)
    expect(new StripeProvider(null, 'whsec_123').configured).toBe(false)
    expect(new StripeProvider('sk_test_123', '  ').configured).toBe(false)
    const provider = new StripeProvider('sk_test_123', null, (async () => { throw new Error('provider must not be called') }) as never)
    expect(provider.configured).toBe(false)
    await expect(provider.createPaymentIntent({
      amountMinor: 100, currency: 'USD', description: 'x', metadata: {}, idempotencyKey: 'k1',
    })).rejects.toThrow('not configured')
  })

  it('creates a payment intent with the amount, currency, description, metadata and idempotency key', async () => {
    const {calls, fetchImpl} = stubFetch({'/payment_intents': {id: 'pi_123', client_secret: 'pi_123_secret_abc'}})
    const provider = new StripeProvider('sk_test_123', 'whsec_123', fetchImpl as never)
    expect(provider.configured).toBe(true)
    const result = await provider.createPaymentIntent({
      amountMinor: 250, currency: 'USD', description: 'Modula tip',
      metadata: {modula_kind: 'tip', modula_id: 'tip-1'}, idempotencyKey: 'tip-tip-1',
    })
    expect(result).toEqual({providerReference: 'pi_123', clientSecret: 'pi_123_secret_abc'})
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.url).toBe('https://api.stripe.com/v1/payment_intents')
    expect(call.init.method).toBe('POST')
    expect(call.init.headers['Idempotency-Key']).toBe('tip-tip-1')
    expect(call.init.headers.Authorization).toMatch(/^Basic /)
    expect(call.init.headers['Stripe-Version']).toBe('2024-06-20')
    const params = new URLSearchParams(call.init.body)
    expect(params.get('amount')).toBe('250')
    expect(params.get('currency')).toBe('usd')
    expect(params.get('metadata[modula_kind]')).toBe('tip')
    expect(params.get('metadata[modula_id]')).toBe('tip-1')
  })

  it('creates a subscription via customer + cached price + subscription, returning the first invoice client secret', async () => {
    const {calls, fetchImpl} = stubFetch({
      '/customers': {id: 'cus_1'},
      '/prices': {id: 'price_1'},
      '/subscriptions': {
        id: 'sub_1',
        current_period_start: 1700000000,
        current_period_end: 1702592000,
        latest_invoice: {payment_intent: {client_secret: 'pi_sub_secret'}},
      },
    })
    const provider = new StripeProvider('sk_test_123', 'whsec_123', fetchImpl as never)
    const input = {
      customerEmail: 'fan@example.com', tierId: 'fan', tierName: 'Fan',
      amountMinor: 499, currency: 'USD', description: 'Modula creator subscription — Fan',
      metadata: {modula_kind: 'subscription', modula_id: 'sub-1'}, idempotencyKey: 'subscription-sub-1',
    }
    const first = await provider.createRecurringSubscription(input)
    expect(first.providerReference).toBe('sub_1')
    expect(first.providerCustomerReference).toBe('cus_1')
    expect(first.providerPriceReference).toBe('price_1')
    expect(first.clientSecret).toBe('pi_sub_secret')
    expect(first.currentPeriodStart).toEqual(new Date(1700000000 * 1000))
    // The price is cached per tier: a second subscription reuses price_1 without calling /prices again.
    const second = await provider.createRecurringSubscription({...input, idempotencyKey: 'subscription-sub-2'})
    expect(second.providerPriceReference).toBe('price_1')
    expect(calls.filter(call => call.url.endsWith('/prices'))).toHaveLength(1)
    expect(calls.filter(call => call.url.endsWith('/customers'))).toHaveLength(2)
  })

  it('creates a fresh price when the tier is renamed, because the name is baked into the price', async () => {
    const {calls, fetchImpl} = stubFetch({
      '/customers': {id: 'cus_1'},
      '/prices': {id: 'price_1'},
      '/subscriptions': {
        id: 'sub_1',
        current_period_start: 1700000000,
        current_period_end: 1702592000,
        latest_invoice: {payment_intent: {client_secret: 'pi_sub_secret'}},
      },
    })
    const provider = new StripeProvider('sk_test_123', 'whsec_123', fetchImpl as never)
    const input = {
      customerEmail: 'fan@example.com', tierId: 'fan', tierName: 'Fan',
      amountMinor: 499, currency: 'USD', description: 'Modula creator subscription — Fan',
      metadata: {modula_kind: 'subscription', modula_id: 'sub-1'}, idempotencyKey: 'subscription-sub-1',
    }
    await provider.createRecurringSubscription(input)
    // Same tier id, amount and currency, but a new tier name: the cached
    // price carries the old product name, so a new price must be created.
    await provider.createRecurringSubscription({...input, tierName: 'Super Fan', idempotencyKey: 'subscription-sub-2'})
    const priceCalls = calls.filter(call => call.url.endsWith('/prices'))
    expect(priceCalls).toHaveLength(2)
    expect(new URLSearchParams(priceCalls[1]!.init.body).get('product_data[name]')).toBe('Modula creator subscription — Super Fan')
  })

  it('cancels at period end by default and immediately when asked', async () => {
    const {calls, fetchImpl} = stubFetch({'/subscriptions/sub_1': {id: 'sub_1'}})
    const provider = new StripeProvider('sk_test_123', 'whsec_123', fetchImpl as never)
    await provider.cancelSubscription({providerReference: 'sub_1', immediate: false})
    expect(new URLSearchParams(calls[0]!.init.body).get('cancel_at_period_end')).toBe('true')
    expect(calls[0]!.init.method).toBe('POST')
    await provider.cancelSubscription({providerReference: 'sub_1', immediate: true})
    expect(calls[1]!.init.method).toBe('DELETE')
  })

  it('creates a payout on the connected account and surfaces Stripe errors', async () => {
    const {calls, fetchImpl} = stubFetch({'/payouts': {id: 'po_1', status: 'paid'}})
    const provider = new StripeProvider('sk_test_123', 'whsec_123', fetchImpl as never)
    const result = await provider.createPayout({
      amountMinor: 5000, currency: 'USD', destinationAccountId: 'acct_1',
      description: 'Modula creator payout', idempotencyKey: 'payout-1',
    })
    expect(result).toEqual({providerReference: 'po_1', state: 'paid'})
    expect(calls[0]!.init.headers['Stripe-Account']).toBe('acct_1')
    const failing = new StripeProvider('sk_test_123', 'whsec_123', (async () => ({
      ok: false, status: 402,
      json: async () => ({error: {message: 'Your card was declined.', code: 'card_declined'}}),
    })) as never)
    await expect(failing.createPaymentIntent({
      amountMinor: 100, currency: 'USD', description: 'x', metadata: {}, idempotencyKey: 'k',
    })).rejects.toThrow('Your card was declined.')
  })
})

describe('FakePaymentProvider', () => {
  it('records calls and signs webhooks the Stripe way', async () => {
    const fake = new FakePaymentProvider('test-webhook-secret')
    expect(fake.configured).toBe(true)
    const intent = await fake.createPaymentIntent({amountMinor: 100, currency: 'USD', description: 'x', metadata: {}, idempotencyKey: 'k'})
    expect(intent.providerReference).toMatch(/^pi_fake_/)
    expect(intent.clientSecret).toContain('_secret_fake')
    const body = Buffer.from(JSON.stringify({type: 'payment_intent.succeeded'}), 'utf8')
    expect(fake.verifyWebhookSignature(body, fake.signWebhook(body))).toBe(true)
    expect(fake.verifyWebhookSignature(body, 't=1,v1=deadbeef')).toBe(false)
  })
})

describe('tips 18+ fail-closed gate (stubbed database)', () => {
  const adult = new Date(Date.UTC(1990, 0, 1))
  const now = new Date()
  const minor = new Date(Date.UTC(now.getUTCFullYear() - 17, now.getUTCMonth(), now.getUTCDate()))
  const config = {
    enabled: true, provider: 'stripe', currency: 'USD', creatorShare: 0.7, tipPlatformFee: 0,
    payoutThresholdMinor: 5000, subscriptionTiers: [],
    stripe: {secretKey: null, publishableKey: null, webhookSecret: null, configured: false},
  } as never

  function serviceWith(dates: Record<string, Date | null>) {
    const fake = new FakePaymentProvider('test-webhook-secret')
    const db = {
      selectFrom(table: string) {
        let accountId = ''
        const chain: Record<string, unknown> = {}
        for (const method of ['select', 'innerJoin', 'orderBy']) chain[method] = () => chain
        chain.where = (column: string, _op: string, value: string) => {
          if (column === 'account_id') accountId = value
          return chain
        }
        chain.executeTakeFirst = async () => {
          if (table === 'actors') return {id: 'actor-sender'}
          if (table === 'profiles') return {account_id: 'creator'}
          if (table === 'greenfield_creator_profiles') return {enabled: true}
          if (table === 'greenfield_accounts') return {date_of_birth: dates[accountId] ?? null}
          return undefined
        }
        return chain
      },
    }
    return {fake, service: new MonetisationService(db as never, config, fake)}
  }

  it('refuses unknown and minor senders and creators before any provider intent', async () => {
    for (const dates of [
      {sender: null, creator: adult},
      {sender: minor, creator: adult},
      {sender: adult, creator: null},
      {sender: adult, creator: minor},
    ]) {
      const {fake, service} = serviceWith(dates)
      await expect(service.sendTip('sender', {creatorHandle: 'creator', amountMinor: 1000}))
        .rejects.toMatchObject({code: 'FORBIDDEN', message: 'Tips are only available to adults aged 18 or over'})
      expect(fake.paymentIntents).toEqual([])
    }
  })

  it('refuses unknown and minor creator enablement', async () => {
    for (const dateOfBirth of [null, minor]) {
      const {fake, service} = serviceWith({creator: dateOfBirth})
      await expect(service.enableCreator('creator')).rejects.toMatchObject({code: 'FORBIDDEN'})
      expect(fake.paymentIntents).toEqual([])
    }
  })
})

describe('viewerIsDeveloper signal (stubbed database)', () => {
  const adult = new Date(Date.UTC(1990, 0, 1))
  const now = new Date()
  const minor = new Date(Date.UTC(now.getUTCFullYear() - 17, now.getUTCMonth(), now.getUTCDate()))
  const config = {
    enabled: true, provider: 'stripe', currency: 'USD', creatorShare: 0.7, tipPlatformFee: 0,
    payoutThresholdMinor: 5000, subscriptionTiers: [],
    stripe: {secretKey: null, publishableKey: null, webhookSecret: null, configured: false},
  } as never

  type ProgrammeRow = {account_id: string; state: string; ended_at: Date | null}
  function serviceWith(input: {
    account?: {primary_handle: string; status: string; date_of_birth: Date | null} | null
    programme?: ProgrammeRow | null
    adminHandles?: string[]
  } = {}) {
    const account = input.account === undefined
      ? {primary_handle: 'ordinary', status: 'active', date_of_birth: adult}
      : input.account
    const programme = input.programme ?? null
    const db = {
      selectFrom(table: string) {
        const clauses: Array<{column: string; value: unknown}> = []
        const chain: Record<string, unknown> = {}
        for (const method of ['select', 'selectAll']) chain[method] = () => chain
        chain.where = (column: string, _op: string, value: unknown) => {
          clauses.push({column, value})
          return chain
        }
        const matches = (row: Record<string, unknown>) => clauses.every(({column, value}) => row[column] === value)
        chain.execute = async () => []
        chain.executeTakeFirst = async () => {
          if (table === 'greenfield_accounts') return account && matches({account_id: 'viewer', ...account}) ? account : undefined
          if (table === 'greenfield_developer_programme_memberships') return programme && matches({...programme}) ? {state: programme.state} : undefined
          return undefined
        }
        return chain
      },
    }
    return new MonetisationService(db as never, config, new FakePaymentProvider('test-webhook-secret'), input.adminHandles ?? [])
  }
  const signal = async (service: MonetisationService) => (await service.status('viewer')).viewerIsDeveloper
  const activeProgramme = {account_id: 'viewer', state: 'ACTIVE', ended_at: null}

  it('is false for an ordinary adult account', async () => {
    expect(await signal(serviceWith())).toBe(false)
    expect(await signal(serviceWith({adminHandles: ['someone-else']}))).toBe(false)
  })

  it('is true for an allowlisted operator handle, case-insensitively', async () => {
    expect(await signal(serviceWith({
      account: {primary_handle: 'Operator-Example', status: 'active', date_of_birth: adult},
      adminHandles: ['operator-example'],
    }))).toBe(true)
  })

  it('is true only for an ACTIVE, unended programme membership of the viewer', async () => {
    expect(await signal(serviceWith({programme: activeProgramme}))).toBe(true)
    for (const state of ['NOT_ENROLLED', 'PENDING', 'PAST_DUE', 'SUSPENDED', 'TERMINATED']) {
      expect(await signal(serviceWith({programme: {...activeProgramme, state}})), state).toBe(false)
    }
    expect(await signal(serviceWith({programme: {...activeProgramme, ended_at: new Date()}}))).toBe(false)
    expect(await signal(serviceWith({programme: {...activeProgramme, account_id: 'someone-else'}}))).toBe(false)
  })

  it('fails closed for minors and unknown age, operator and member alike', async () => {
    for (const dateOfBirth of [minor, null]) {
      expect(await signal(serviceWith({
        account: {primary_handle: 'operator-example', status: 'active', date_of_birth: dateOfBirth},
        adminHandles: ['operator-example'],
      }))).toBe(false)
      expect(await signal(serviceWith({
        account: {primary_handle: 'ordinary', status: 'active', date_of_birth: dateOfBirth},
        programme: activeProgramme,
      }))).toBe(false)
    }
  })

  it('is false for a missing or non-active account', async () => {
    expect(await signal(serviceWith({account: null, programme: activeProgramme}))).toBe(false)
    expect(await signal(serviceWith({
      account: {primary_handle: 'operator-example', status: 'suspended', date_of_birth: adult},
      adminHandles: ['operator-example'],
    }))).toBe(false)
  })
})

describe('webhook livemode mode gate (stubbed database)', () => {
  const configFor = (sandbox: boolean) => ({
    enabled: true, provider: 'stripe', currency: 'USD', creatorShare: 0.7, tipPlatformFee: 0,
    payoutThresholdMinor: 5000, subscriptionTiers: [], sandbox,
    stripe: {secretKey: null, publishableKey: null, webhookSecret: null, configured: false},
  }) as never

  // A database stub that records every entry point and throws if any
  // is reached: a rejected webhook must mutate nothing at all - no
  // settlement, no ledger write, no anchor record.
  function serviceWith(sandbox: boolean) {
    const accesses: string[] = []
    const guard = (name: string) => () => {
      accesses.push(name)
      throw new Error(`database must not be touched by a rejected webhook (${name})`)
    }
    const db = {
      selectFrom: guard('selectFrom'),
      insertInto: guard('insertInto'),
      updateTable: guard('updateTable'),
      deleteFrom: guard('deleteFrom'),
      transaction: guard('transaction'),
    }
    const service = new MonetisationService(db as never, configFor(sandbox), new FakePaymentProvider('test-webhook-secret'))
    return {service, accesses}
  }

  type WebhookEvent = {type: string; livemode?: unknown; data: {object: Record<string, unknown>}}
  // A tip-settlement event that WOULD settle if it reached the router.
  const settleableTipEvent = (livemode?: unknown): WebhookEvent => ({
    type: 'payment_intent.succeeded',
    ...(livemode === undefined ? {} : {livemode}),
    data: {object: {id: 'pi_123', metadata: {modula_kind: 'tip', modula_id: 'tip-1'}}},
  })
  // An event the router ignores (no modula metadata): resolving with
  // the ignored receipt proves the event passed the gate and routed
  // exactly as before.
  const ignorableEvent = (livemode: boolean): WebhookEvent => ({
    type: 'payment_intent.succeeded',
    livemode,
    data: {object: {id: 'pi_123'}},
  })

  it('rejects a live-mode event while sandbox is on, before any state change', async () => {
    const {service, accesses} = serviceWith(true)
    await expect(service.handleWebhookEvent(settleableTipEvent(true))).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    expect(accesses).toEqual([])
  })

  it('processes a test-mode event while sandbox is on, exactly as before', async () => {
    const {service, accesses} = serviceWith(true)
    await expect(service.handleWebhookEvent(ignorableEvent(false))).resolves.toEqual({received: true, ignored: true})
    expect(accesses).toEqual([])
  })

  it('rejects a test-mode event while configured live, before any state change', async () => {
    const {service, accesses} = serviceWith(false)
    await expect(service.handleWebhookEvent(settleableTipEvent(false))).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    expect(accesses).toEqual([])
  })

  it('processes a live-mode event while configured live, exactly as before', async () => {
    const {service, accesses} = serviceWith(false)
    await expect(service.handleWebhookEvent(ignorableEvent(true))).resolves.toEqual({received: true, ignored: true})
    expect(accesses).toEqual([])
  })

  it('rejects a missing or non-boolean livemode in both configurations (fail closed)', async () => {
    for (const sandbox of [true, false]) {
      for (const event of [settleableTipEvent(), settleableTipEvent('false'), settleableTipEvent(null), settleableTipEvent(0)]) {
        const {service, accesses} = serviceWith(sandbox)
        await expect(service.handleWebhookEvent(event)).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
        expect(accesses).toEqual([])
      }
    }
  })
})
