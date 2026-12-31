import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {FakePaymentProvider} from '../src/domains/monetisation/providers/fake.js'
import {MonetisationService} from '../src/domains/monetisation/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Creator monetisation (P2, migration 147): provider abstraction with
// the Stripe default (exercised here through the in-memory fake —
// there are no live Stripe keys anywhere), creator subscriptions,
// one-time tips, gifts on posts and live streams, ledger settlement
// on the provider webhook, and payout requests with reservation.
describeIfDb('Monetisation P2 creator monetisation', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let app2: Awaited<ReturnType<typeof createServer>>['app'] | null = null
  let db2: Awaited<ReturnType<typeof createServer>>['db'] | null = null
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const fake = new FakePaymentProvider('test-webhook-secret')

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-monetisation-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4051'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4051'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    process.env.MODULA_MONETISATION_ENABLED = 'true'
    // Dummy test keys only: the fail-closed config refuses to boot
    // monetisation enabled without them. The provider itself is the
    // in-memory fake injected below; no real Stripe key is ever used.
    process.env.MODULA_STRIPE_SECRET_KEY = 'sk_test_fixture'
    process.env.MODULA_STRIPE_PUBLISHABLE_KEY = 'pk_test_fixture'
    process.env.MODULA_STRIPE_WEBHOOK_SECRET = 'whsec_fixture'
    process.env.MODULA_ADMIN_HANDLES = `p2-operator-${suffix}`
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config, {monetisationProvider: fake})
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await app2?.close()
    await db2?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  const adultDateOfBirth = new Date(Date.UTC(1990, 0, 1))
  const minorDateOfBirth = (() => {
    const now = new Date()
    return new Date(Date.UTC(now.getUTCFullYear() - 17, now.getUTCMonth(), now.getUTCDate()))
  })()

  let testClient = 0
  async function createVerifiedUser(handle: string, displayName: string, dateOfBirth: Date | null = adultDateOfBirth): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      // Each test user has a distinct client. The age matrix registers six users.
      remoteAddress: `192.0.2.${++testClient}`,
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    await db.updateTable('greenfield_accounts').set({date_of_birth: dateOfBirth}).where('account_id', '=', accountId).execute()
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })

  async function createPost(user: User, text: string): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: 'forYou',
      idempotencyKey: `monetisation-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  async function postWebhook(event: Record<string, unknown>) {
    // Real Stripe events always carry livemode; this suite runs with
    // sandbox off (live configuration), so fixtures default to
    // livemode: true unless a test overrides it.
    const raw = JSON.stringify({livemode: true, ...event})
    return app.inject({
      method: 'POST',
      url: '/v1/monetisation/webhooks/stripe',
      headers: {'stripe-signature': fake.signWebhook(Buffer.from(raw, 'utf8')), 'content-type': 'application/json'},
      payload: raw,
    })
  }

  async function creatorBalance(user: User): Promise<number> {
    const payouts = await authed(user, 'GET', '/v1/creator/payouts')
    expect(payouts.statusCode, payouts.body).toBe(200)
    const balances = payouts.json().data.balances as Array<{currency: string; amountMinor: number}>
    return balances.find(balance => balance.currency === 'USD')?.amountMinor ?? 0
  }

  it('applies migration 147 and seeds the gift catalogue', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('203')
    const gifts = await db.selectFrom('greenfield_creator_gift_catalogue').selectAll().execute()
    expect(gifts.map(gift => gift.code)).toEqual(['rose', 'heart', 'coffee', 'star', 'crown', 'diamond'])
    expect(gifts.find(gift => gift.code === 'rose')?.price_minor.toString()).toBe('100')
  })

  it('reports monetisation status and requires auth', async () => {
    const anon = await app.inject({method: 'GET', url: '/v1/creator/monetisation'})
    expect(anon.statusCode).toBe(401)
    const creator = await createVerifiedUser(`p2-creator-${suffix}`, 'P2 Creator')
    const status = await authed(creator, 'GET', '/v1/creator/monetisation')
    expect(status.statusCode, status.body).toBe(200)
    expect(status.json().data).toMatchObject({
      monetisationEnabled: true,
      provider: 'stripe',
      providerConfigured: true,
      providerSandbox: false,
      payoutsEnabled: true,
      payoutsReason: null,
      creatorEnabled: false,
      viewerIsDeveloper: false,
      payoutAccountConnected: false,
      currency: 'USD',
      creatorShare: 0.7,
      tipPlatformFee: 0,
      payoutThresholdMinor: 5000,
      balances: [],
    })
    expect(status.json().data.tiers.map((tier: {id: string}) => tier.id)).toEqual(['supporter', 'fan', 'superfan'])
  })

  it('reports viewerIsDeveloper only for an adult operator, never for self-service developer state', async () => {
    const operator = await createVerifiedUser(`p2-operator-${suffix}`, 'P2 Operator')
    const operatorStatus = await authed(operator, 'GET', '/v1/creator/monetisation')
    expect(operatorStatus.statusCode, operatorStatus.body).toBe(200)
    expect(operatorStatus.json().data.viewerIsDeveloper).toBe(true)
    // Age fails closed even for the operator.
    await db.updateTable('greenfield_accounts').set({date_of_birth: minorDateOfBirth}).where('account_id', '=', operator.accountId).execute()
    expect((await authed(operator, 'GET', '/v1/creator/monetisation')).json().data.viewerIsDeveloper).toBe(false)
    await db.updateTable('greenfield_accounts').set({date_of_birth: adultDateOfBirth}).where('account_id', '=', operator.accountId).execute()

    // A self-created ACTIVE developer profile plus a PENDING programme
    // enrolment is exactly what any account can give itself: not a developer.
    const pending = await createVerifiedUser(`p2-pending-${suffix}`, 'P2 Pending')
    const now = new Date()
    await db.insertInto('greenfield_developer_profiles').values({
      account_id: pending.accountId, display_name: 'P2 Pending', biography: '', website: null,
      status: 'ACTIVE', created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_developer_programme_memberships').values({
      programme_membership_id: randomUUID(), account_id: pending.accountId, organisation_id: null,
      state: 'PENDING', state_reason: null, started_at: null, ended_at: null, created_at: now, updated_at: now,
    }).execute()
    const pendingStatus = await authed(pending, 'GET', '/v1/creator/monetisation')
    expect(pendingStatus.statusCode, pendingStatus.body).toBe(200)
    expect(pendingStatus.json().data.viewerIsDeveloper).toBe(false)
  })

  it('serves the gift catalogue', async () => {
    const creator = await createVerifiedUser(`p2-cat-${suffix}`, 'P2 Catalogue')
    const catalogue = await authed(creator, 'GET', '/v1/gifts')
    expect(catalogue.statusCode, catalogue.body).toBe(200)
    expect(catalogue.json().data.gifts).toHaveLength(6)
    expect(catalogue.json().data.gifts[0]).toMatchObject({code: 'rose', name: 'Rose', priceMinor: 100, currency: 'USD'})
  })

  it('tips settle 100% to the creator on the provider webhook, and refund reverses them', async () => {
    const creator = await createVerifiedUser(`p2-tip-creator-${suffix}`, 'P2 Tip Creator')
    const fan = await createVerifiedUser(`p2-tip-fan-${suffix}`, 'P2 Tip Fan')
    // A creator who has not enabled monetisation cannot receive money.
    const blocked = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 6000})
    expect(blocked.statusCode, blocked.body).toBe(409)
    const enabled = await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    expect(enabled.statusCode, enabled.body).toBe(201)
    expect(enabled.json().data).toMatchObject({enabled: true, payoutAccountConnected: false})
    const badAmount = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 10})
    expect(badAmount.statusCode).toBe(400)
    const selfTip = await authed(creator, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 1000})
    expect(selfTip.statusCode).toBe(409)
    const tipped = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 6000, message: 'Great post!'})
    expect(tipped.statusCode, tipped.body).toBe(201)
    const tip = tipped.json().data.tip
    expect(tip).toMatchObject({amountMinor: 6000, currency: 'USD', status: 'pending_payment', provider: 'stripe'})
    expect(typeof tipped.json().data.clientSecret).toBe('string')
    expect(await creatorBalance(creator)).toBe(0)
    // The webhook settles it: tips are 100% to the creator.
    const settled = await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: tip.providerReference, metadata: {modula_kind: 'tip', modula_id: tip.tipId}}},
    })
    expect(settled.statusCode, settled.body).toBe(200)
    expect(settled.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(6000)
    // A replayed webhook settles nothing twice.
    const replay = await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: tip.providerReference, metadata: {modula_kind: 'tip', modula_id: tip.tipId}}},
    })
    expect(replay.json().data).toMatchObject({received: true, settled: false})
    expect(await creatorBalance(creator)).toBe(6000)
    const tips = await authed(creator, 'GET', '/v1/creator/tips?role=received')
    expect(tips.json().data.items).toHaveLength(1)
    expect(tips.json().data.items[0]).toMatchObject({tipId: tip.tipId, status: 'settled'})
    // A refund reverses the earning.
    const refunded = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: tip.providerReference, amount_refunded: 6000}},
    })
    expect(refunded.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(0)
  })

  it('refuses tips and creator enablement for unknown-age and minor accounts, with no provider intent', async () => {
    const creator = await createVerifiedUser(`p2-age-creator-${suffix}`, 'P2 Age Creator')
    const sender = await createVerifiedUser(`p2-age-sender-${suffix}`, 'P2 Age Sender')
    expect((await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})).statusCode).toBe(201)
    const unknownSender = await createVerifiedUser(`p2-age-usend-${suffix}`, 'Unknown Sender', null)
    const minorSender = await createVerifiedUser(`p2-age-msend-${suffix}`, 'Minor Sender', minorDateOfBirth)
    const unknownCreator = await createVerifiedUser(`p2-age-ucre-${suffix}`, 'Unknown Creator', null)
    const minorCreator = await createVerifiedUser(`p2-age-mcre-${suffix}`, 'Minor Creator', minorDateOfBirth)

    for (const ineligible of [unknownCreator, minorCreator]) {
      const enable = await authed(ineligible, 'POST', '/v1/creator/monetisation/enable', {})
      expect(enable.statusCode, enable.body).toBe(403)
      expect(enable.json().error.code).toBe('FORBIDDEN')
      // Defence in depth: even a pre-existing enabled profile is not tippable.
      const now = new Date()
      await db.insertInto('greenfield_creator_profiles')
        .values({account_id: ineligible.accountId, enabled: true, stripe_account_id: null, created_at: now, updated_at: now})
        .execute()
    }

    const intentsBefore = fake.paymentIntents.length
    const tipsBefore = await db.selectFrom('greenfield_creator_tips').select('tip_id').execute()
    const attempts = [
      await authed(unknownSender, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 1000}),
      await authed(minorSender, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 1000}),
      await authed(sender, 'POST', '/v1/creator/tips', {creatorHandle: unknownCreator.handle, amountMinor: 1000}),
      await authed(sender, 'POST', '/v1/creator/tips', {creatorHandle: minorCreator.handle, amountMinor: 1000}),
    ]
    for (const attempt of attempts) {
      expect(attempt.statusCode, attempt.body).toBe(403)
      expect(attempt.json().error).toMatchObject({code: 'FORBIDDEN', message: 'Tips are only available to adults aged 18 or over'})
      expect(attempt.body).not.toContain('date_of_birth')
      expect(attempt.body).not.toContain(minorDateOfBirth.toISOString().slice(0, 10))
    }
    expect(fake.paymentIntents).toHaveLength(intentsBefore)
    expect(await db.selectFrom('greenfield_creator_tips').select('tip_id').execute()).toHaveLength(tipsBefore.length)
  })

  it('gifts on posts settle 70% to the creator', async () => {
    const creator = await createVerifiedUser(`p2-gift-creator-${suffix}`, 'P2 Gift Creator')
    const fan = await createVerifiedUser(`p2-gift-fan-${suffix}`, 'P2 Gift Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    const postId = await createPost(creator, `A post to gift #p2-${suffix}`)
    const ownGift = await authed(creator, 'POST', `/v1/posts/${postId}/gifts`, {giftId: 'gift-rose'})
    expect(ownGift.statusCode).toBe(409)
    const missingGift = await authed(fan, 'POST', `/v1/posts/${postId}/gifts`, {giftId: 'gift-nope'})
    expect(missingGift.statusCode).toBe(404)
    const sent = await authed(fan, 'POST', `/v1/posts/${postId}/gifts`, {giftId: 'gift-rose', quantity: 2})
    expect(sent.statusCode, sent.body).toBe(201)
    const gift = sent.json().data.gift
    expect(gift).toMatchObject({targetKind: 'post', targetId: postId, quantity: 2, amountMinor: 200, status: 'pending_payment'})
    // Unsettled gifts are not public yet.
    const before = await authed(fan, 'GET', `/v1/posts/${postId}/gifts`)
    expect(before.json().data.items).toEqual([])
    const settled = await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: gift.providerReference, metadata: {modula_kind: 'gift', modula_id: gift.giftId}}},
    })
    expect(settled.json().data).toMatchObject({received: true, settled: true})
    // 200 gross at 70% = 140 to the creator.
    expect(await creatorBalance(creator)).toBe(140)
    const after = await authed(fan, 'GET', `/v1/posts/${postId}/gifts`)
    expect(after.json().data.items).toHaveLength(1)
    expect(after.json().data.items[0]).toMatchObject({catalogueGiftId: 'gift-rose', quantity: 2, amountMinor: 200})
  })

  it('refuses a gift for a missing live stream without creating a payment intent', async () => {
    const creator = await createVerifiedUser(`p2-stream-creator-${suffix}`, 'P2 Stream Creator')
    const fan = await createVerifiedUser(`p2-stream-fan-${suffix}`, 'P2 Stream Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    // Migration 150 added live_streams. A missing stream must now fail the lookup.
    const intents = fake.paymentIntents.length
    const res = await authed(fan, 'POST', `/v1/live/streams/missing-${suffix}/gifts`, {giftId: 'gift-rose'})
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('NOT_FOUND')
    expect(fake.paymentIntents).toHaveLength(intents)
  })

  it('subscriptions bill monthly, renew on the invoice webhook, and cancel at period end', async () => {
    const creator = await createVerifiedUser(`p2-sub-creator-${suffix}`, 'P2 Sub Creator')
    const fan = await createVerifiedUser(`p2-sub-fan-${suffix}`, 'P2 Sub Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    const badTier = await authed(fan, 'POST', '/v1/creator/subscriptions', {creatorHandle: creator.handle, tierId: 'nope'})
    expect(badTier.statusCode).toBe(400)
    const created = await authed(fan, 'POST', '/v1/creator/subscriptions', {creatorHandle: creator.handle, tierId: 'fan'})
    expect(created.statusCode, created.body).toBe(201)
    const subscription = created.json().data.subscription
    expect(subscription).toMatchObject({tierId: 'fan', status: 'pending_payment', provider: 'stripe'})
    expect(typeof created.json().data.clientSecret).toBe('string')
    const duplicate = await authed(fan, 'POST', '/v1/creator/subscriptions', {creatorHandle: creator.handle, tierId: 'supporter'})
    expect(duplicate.statusCode).toBe(409)
    const mine = await authed(fan, 'GET', '/v1/creator/subscriptions')
    expect(mine.json().data.items).toHaveLength(1)
    expect(mine.json().data.items[0]).toMatchObject({creatorHandle: creator.handle, tierId: 'fan'})
    const subscribers = await authed(creator, 'GET', '/v1/creator/subscribers')
    expect(subscribers.json().data.items).toHaveLength(1)
    expect(subscribers.json().data.items[0]).toMatchObject({fanHandle: fan.handle})
    // First invoice payment: 499 at 70% = 349 to the creator.
    const renewed = await postWebhook({
      type: 'invoice.payment_succeeded',
      data: {object: {
        subscription: subscription.providerReference,
        amount_paid: 499,
        payment_intent: `pi_fake_invoice_${suffix}`,
        period_start: Math.floor(Date.now() / 1000),
        period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
      }},
    })
    expect(renewed.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(349)
    const active = await authed(fan, 'GET', '/v1/creator/subscriptions')
    expect(active.json().data.items[0]).toMatchObject({status: 'active'})
    // Cancel at period end (default), then immediately.
    const cancelling = await authed(fan, 'DELETE', `/v1/creator/subscriptions/${subscription.subscriptionId}`, {})
    expect(cancelling.statusCode, cancelling.body).toBe(200)
    expect(cancelling.json().data).toMatchObject({status: 'cancelling', cancelAtPeriodEnd: true})
    const cancelled = await authed(fan, 'DELETE', `/v1/creator/subscriptions/${subscription.subscriptionId}`, {immediate: true})
    expect(cancelled.json().data).toMatchObject({status: 'cancelled', cancelAtPeriodEnd: false})
    const already = await authed(fan, 'DELETE', `/v1/creator/subscriptions/${subscription.subscriptionId}`, {})
    expect(already.statusCode).toBe(409)
    // After cancelling, the fan can subscribe again.
    const resubscribed = await authed(fan, 'POST', '/v1/creator/subscriptions', {creatorHandle: creator.handle, tierId: 'supporter'})
    expect(resubscribed.statusCode, resubscribed.body).toBe(201)
  })

  it('a late paid invoice does not resurrect a cancelled subscription (M2)', async () => {
    const creator = await createVerifiedUser('p2-m2-creator-' + suffix, 'P2 M2 Creator')
    const fan = await createVerifiedUser('p2-m2-fan-' + suffix, 'P2 M2 Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    const created = await authed(fan, 'POST', '/v1/creator/subscriptions', {creatorHandle: creator.handle, tierId: 'fan'})
    expect(created.statusCode, created.body).toBe(201)
    const subscription = created.json().data.subscription
    const invoice = (paymentIntent: string, currency?: string) => postWebhook({
      type: 'invoice.payment_succeeded',
      data: {object: {
        subscription: subscription.providerReference,
        amount_paid: 499,
        payment_intent: paymentIntent,
        ...(currency ? {currency} : {}),
        period_start: Math.floor(Date.now() / 1000),
        period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
      }},
    })
    // Wrong-currency invoice is ignored, subscription stays pending_payment.
    const wrongCurrency = await invoice('pi_m2_wrong_currency_' + suffix, 'EUR')
    expect(wrongCurrency.json().data).toMatchObject({received: true, settled: false})
    expect(await creatorBalance(creator)).toBe(0)
    // Normal settlement still works: pending -> active, creator credited.
    const settled = await invoice('pi_m2_first_' + suffix, 'USD')
    expect(settled.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(349)
    const active = await authed(fan, 'GET', '/v1/creator/subscriptions')
    expect(active.json().data.items[0]).toMatchObject({status: 'active'})
    // Cancel immediately, then a late invoice arrives for the cancelled row.
    const cancelled = await authed(fan, 'DELETE', '/v1/creator/subscriptions/' + subscription.subscriptionId, {immediate: true})
    expect(cancelled.json().data).toMatchObject({status: 'cancelled'})
    const late = await invoice('pi_m2_late_' + suffix)
    expect(late.json().data).toMatchObject({received: true, settled: false})
    // No resurrection, no extra credit.
    const after = await authed(fan, 'GET', '/v1/creator/subscriptions')
    expect(after.json().data.items[0]).toMatchObject({status: 'cancelled'})
    const row = await db.selectFrom('greenfield_creator_subscriptions').selectAll()
      .where('subscription_id', '=', subscription.subscriptionId).executeTakeFirstOrThrow()
    expect(row.status).toBe('cancelled')
    expect(await creatorBalance(creator)).toBe(349)
  })

  it('payouts enforce the threshold, reserve funds, and pay out when a payout account is connected', async () => {
    const creator = await createVerifiedUser(`p2-pay-creator-${suffix}`, 'P2 Pay Creator')
    const fan = await createVerifiedUser(`p2-pay-fan-${suffix}`, 'P2 Pay Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    // No balance yet: nothing to pay out.
    const empty = await authed(creator, 'POST', '/v1/creator/payouts', {})
    expect(empty.statusCode).toBe(409)
    // Small balance, below the $50 threshold.
    const small = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 100})
    expect(small.statusCode).toBe(201)
    await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: small.json().data.tip.providerReference, metadata: {modula_kind: 'tip', modula_id: small.json().data.tip.tipId}}},
    })
    expect(await creatorBalance(creator)).toBe(100)
    const below = await authed(creator, 'POST', '/v1/creator/payouts', {})
    expect(below.statusCode).toBe(409)
    // Payout account is required before a payout can execute.
    const account = await authed(creator, 'POST', '/v1/creator/payout-account', {providerAccountId: 'acct_fake_123'})
    expect(account.statusCode, account.body).toBe(201)
    // Top the balance up past the threshold, then pay out in full.
    const big = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 6000})
    expect(big.statusCode).toBe(201)
    await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: big.json().data.tip.providerReference, metadata: {modula_kind: 'tip', modula_id: big.json().data.tip.tipId}}},
    })
    expect(await creatorBalance(creator)).toBe(6100)
    const requested = await authed(creator, 'POST', '/v1/creator/payouts', {})
    expect(requested.statusCode, requested.body).toBe(201)
    expect(requested.json().data).toMatchObject({amountMinor: 6100, currency: 'USD', state: 'paid'})
    expect(fake.payouts).toHaveLength(1)
    expect(fake.payouts[0]).toMatchObject({amountMinor: 6100, destinationAccountId: 'acct_fake_123'})
    expect(await creatorBalance(creator)).toBe(0)
    const payouts = await authed(creator, 'GET', '/v1/creator/payouts')
    expect(payouts.json().data.payoutRequests).toHaveLength(1)
    expect(payouts.json().data.payoutRequests[0]).toMatchObject({amountMinor: 6100, state: 'paid'})
    expect(payouts.json().data).toMatchObject({payoutThresholdMinor: 5000, payoutsEnabled: true, provider: 'stripe'})
    // And now there is nothing left to pay out.
    const again = await authed(creator, 'POST', '/v1/creator/payouts', {})
    expect(again.statusCode).toBe(409)
  })

  it('partial tip refunds reverse only the refunded share and mark refunded only when full', async () => {
    const creator = await createVerifiedUser(`p2-part-creator-${suffix}`, 'P2 Partial Creator')
    const fan = await createVerifiedUser(`p2-part-fan-${suffix}`, 'P2 Partial Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    const tipped = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 6000})
    expect(tipped.statusCode, tipped.body).toBe(201)
    const tip = tipped.json().data.tip
    await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: tip.providerReference, metadata: {modula_kind: 'tip', modula_id: tip.tipId}}},
    })
    expect(await creatorBalance(creator)).toBe(6000)
    const tipStatus = async () => {
      const tips = await authed(creator, 'GET', '/v1/creator/tips?role=received')
      return tips.json().data.items.find((item: {tipId: string}) => item.tipId === tip.tipId)?.status
    }
    // Partial refund: 600 of 6000 refunded (amount_refunded is
    // cumulative). Tips settle 100%, so only 600 is reversed and the
    // tip stays settled — NOT fully refunded.
    const partial = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: tip.providerReference, amount_refunded: 600}},
    })
    expect(partial.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(5400)
    expect(await tipStatus()).toBe('settled')
    // A replay of the same cumulative refund reverses nothing more.
    const replay = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: tip.providerReference, amount_refunded: 600}},
    })
    expect(replay.json().data).toMatchObject({received: true, settled: false})
    expect(await creatorBalance(creator)).toBe(5400)
    // A second partial refund to a cumulative 3600 reverses only the
    // additional 3000.
    const second = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: tip.providerReference, amount_refunded: 3600}},
    })
    expect(second.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(2400)
    expect(await tipStatus()).toBe('settled')
    // Completing the refund (cumulative = full gross) reverses the
    // remainder and only now marks the tip refunded.
    const full = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: tip.providerReference, amount_refunded: 6000}},
    })
    expect(full.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(0)
    expect(await tipStatus()).toBe('refunded')
    // A replay after full refund changes nothing.
    const fullReplay = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: tip.providerReference, amount_refunded: 6000}},
    })
    expect(fullReplay.json().data).toMatchObject({received: true, settled: false})
    expect(await creatorBalance(creator)).toBe(0)
  })

  it('partial gift refunds reverse the creator share pro-rata', async () => {
    const creator = await createVerifiedUser(`p2-gpart-creator-${suffix}`, 'P2 Gift Partial Creator')
    const fan = await createVerifiedUser(`p2-gpart-fan-${suffix}`, 'P2 Gift Partial Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    const postId = await createPost(creator, `A post to partially refund #p2-${suffix}`)
    const sent = await authed(fan, 'POST', `/v1/posts/${postId}/gifts`, {giftId: 'gift-rose', quantity: 2})
    expect(sent.statusCode, sent.body).toBe(201)
    const gift = sent.json().data.gift
    await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: gift.providerReference, metadata: {modula_kind: 'gift', modula_id: gift.giftId}}},
    })
    // 200 gross at 70% = 140 to the creator.
    expect(await creatorBalance(creator)).toBe(140)
    // Refunding half the gross (100) reverses half the earning (70);
    // the gift stays settled (and publicly listed).
    const partial = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: gift.providerReference, amount_refunded: 100}},
    })
    expect(partial.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(70)
    const listed = await authed(fan, 'GET', `/v1/posts/${postId}/gifts`)
    expect(listed.json().data.items).toHaveLength(1)
    // Refunding the rest reverses the remaining 70 and the gift
    // leaves the settled list.
    const full = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: gift.providerReference, amount_refunded: 200}},
    })
    expect(full.json().data).toMatchObject({received: true, settled: true})
    expect(await creatorBalance(creator)).toBe(0)
    const afterFull = await authed(fan, 'GET', `/v1/posts/${postId}/gifts`)
    expect(afterFull.json().data.items).toEqual([])
  })

  it('a provider payout failure still returns the reserved funds and marks the payout failed', async () => {
    const creator = await createVerifiedUser(`p2-pfail-creator-${suffix}`, 'P2 Payout Fail Creator')
    const fan = await createVerifiedUser(`p2-pfail-fan-${suffix}`, 'P2 Payout Fail Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    await authed(creator, 'POST', '/v1/creator/payout-account', {providerAccountId: 'acct_fake_fail'})
    const big = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 6000})
    await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: big.json().data.tip.providerReference, metadata: {modula_kind: 'tip', modula_id: big.json().data.tip.tipId}}},
    })
    expect(await creatorBalance(creator)).toBe(6000)
    const failingProvider = new FakePaymentProvider('test-webhook-secret')
    failingProvider.createPayout = async () => {
      throw new Error('provider payout failed (test double)')
    }
    const service = new MonetisationService(db, loadConfig().monetisation, failingProvider)
    const payout = await service.requestPayout(creator.accountId, {})
    expect(payout).toMatchObject({amountMinor: 6000, state: 'failed'})
    // The reservation was returned: the full balance is available again.
    expect(await creatorBalance(creator)).toBe(6000)
  })

  it('a payout that succeeds at the provider but fails bookkeeping is never refunded and stays in processing for reconciliation', async () => {
    const creator = await createVerifiedUser(`p2-recon-creator-${suffix}`, 'P2 Recon Creator')
    const fan = await createVerifiedUser(`p2-recon-fan-${suffix}`, 'P2 Recon Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    await authed(creator, 'POST', '/v1/creator/payout-account', {providerAccountId: 'acct_fake_recon'})
    const big = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 6000})
    await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: big.json().data.tip.providerReference, metadata: {modula_kind: 'tip', modula_id: big.json().data.tip.tipId}}},
    })
    expect(await creatorBalance(creator)).toBe(6000)
    // Wrap the db so the SECOND transaction (the post-payout
    // mark-paid bookkeeping; the first is the payout reservation)
    // fails, simulating a DB/audit/event failure after the provider
    // has already sent the money.
    let transactionCalls = 0
    const failingBookkeepingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return () => {
            transactionCalls += 1
            if (transactionCalls === 2) {
              return {execute: async () => {
                throw new Error('simulated bookkeeping failure after provider payout success')
              }}
            }
            return target.transaction()
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const reconFake = new FakePaymentProvider('test-webhook-secret')
    const service = new MonetisationService(failingBookkeepingDb as typeof db, loadConfig().monetisation, reconFake)
    const payout = await service.requestPayout(creator.accountId, {})
    // The provider really did pay out.
    expect(reconFake.payouts).toHaveLength(1)
    // The payout is NOT marked paid (bookkeeping failed) and NOT
    // marked failed: it stays in processing, with the provider
    // reference recorded for reconciliation.
    expect(payout.state).toBe('processing')
    expect(payout.providerReference).toBe(reconFake.payouts[0]!.providerReference)
    const row = await db.selectFrom('greenfield_creator_payouts').selectAll().where('payout_id', '=', payout.payoutId).executeTakeFirstOrThrow()
    expect(row.state).toBe('processing')
    expect(row.provider_reference).toBe(reconFake.payouts[0]!.providerReference)
    expect(row.completed_at).toBeNull()
    // Crucially the reservation was NOT refunded: no compensating
    // adjustment entry, and the balance stays at 0 (funds reserved /
    // sent), so the creator cannot withdraw the same money twice.
    const refundEntries = await db.selectFrom('greenfield_creator_ledger_entries').selectAll()
      .where('source_reference', '=', `${payout.payoutId}:failed`).execute()
    expect(refundEntries).toEqual([])
    expect(await creatorBalance(creator)).toBe(0)
  })

  it('rejects unsigned webhooks and ignores unknown event types', async () => {
    const noSignature = await app.inject({
      method: 'POST',
      url: '/v1/monetisation/webhooks/stripe',
      headers: {'content-type': 'application/json'},
      payload: JSON.stringify({type: 'payment_intent.succeeded', data: {object: {}}}),
    })
    expect(noSignature.statusCode).toBe(400)
    const badSignature = await app.inject({
      method: 'POST',
      url: '/v1/monetisation/webhooks/stripe',
      headers: {'stripe-signature': 't=1,v1=deadbeef', 'content-type': 'application/json'},
      payload: JSON.stringify({type: 'payment_intent.succeeded', data: {object: {}}}),
    })
    expect(badSignature.statusCode).toBe(400)
    const ignored = await postWebhook({type: 'customer.created', data: {object: {id: 'cus_1'}}})
    expect(ignored.statusCode).toBe(200)
    expect(ignored.json().data).toMatchObject({received: true, ignored: true})
  })

  it('answers CAPABILITY_DISABLED when no payment provider is configured', async () => {
    process.env.MODULA_MONETISATION_ENABLED = 'false'
    delete process.env.MODULA_STRIPE_SECRET_KEY
    delete process.env.MODULA_STRIPE_PUBLISHABLE_KEY
    delete process.env.MODULA_STRIPE_WEBHOOK_SECRET
    process.env.MODULA_API_PORT = '4052'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4052'
    const config = loadConfig()
    const created = await createServer(config)
    app2 = created.app
    db2 = created.db
    await app2.ready()
    const creator = await createVerifiedUser(`p2-noprov-creator-${suffix}`, 'P2 No Provider')
    const fan = await createVerifiedUser(`p2-noprov-fan-${suffix}`, 'P2 No Provider Fan')
    const status = await app2.inject({method: 'GET', url: '/v1/creator/monetisation', headers: {authorization: `Bearer ${creator.accessToken}`}})
    expect(status.statusCode).toBe(200)
    expect(status.json().data).toMatchObject({provider: 'stripe', providerConfigured: false, payoutsEnabled: false})
    await app2.inject({method: 'POST', url: '/v1/creator/monetisation/enable', headers: {authorization: `Bearer ${creator.accessToken}`}, payload: {}})
    const tip = await app2.inject({
      method: 'POST', url: '/v1/creator/tips',
      headers: {authorization: `Bearer ${fan.accessToken}`},
      payload: {creatorHandle: creator.handle, amountMinor: 1000},
    })
    expect(tip.statusCode).toBe(403)
    expect(tip.json().error.code).toBe('CAPABILITY_DISABLED')
    const payouts = await app2.inject({method: 'GET', url: '/v1/creator/payouts', headers: {authorization: `Bearer ${creator.accessToken}`}})
    expect(payouts.json().data).toMatchObject({provider: null, payoutsEnabled: false})
  })
})
