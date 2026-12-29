import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {MonetisationConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {ageGroupForDateOfBirth, isUsableDateOfBirth} from '../teen-safety/policy.js'
import {
  creatorShareOf,
  MAX_SINGLE_PAYMENT_MINOR,
  MIN_SINGLE_PAYMENT_MINOR,
  type SubscriptionTierConfig,
} from './config.js'
import {canonicalFromStoredRecord, MoneyAnchorRecorder, type CanonicalMoneyAnchorRecord} from './anchors.js'
import {createPaymentProvider} from './providers/index.js'
import {ProviderError, type PaymentProvider} from './providers/types.js'

type DbTransaction = Transaction<Database>

export type MonetisationRequestContext = {
  requestId?: string | null
  correlationId?: string | null
}

type CreatorProfileRow = Database['greenfield_creator_profiles']
type SubscriptionRow = Database['greenfield_creator_subscriptions']
type TipRow = Database['greenfield_creator_tips']
type GiftRow = Database['greenfield_creator_gifts']
type PayoutRow = Database['greenfield_creator_payouts']

const LIVE_SUBSCRIPTION_STATUSES = ['pending_payment', 'active', 'cancelling', 'past_due'] as const
/** Tips are 18+ by decision, not by the configurable teen-safety threshold. */
const TIP_ADULT_POLICY = {teenAge: 18, youngTeenAge: 16} as const

/**
 * Creator monetisation (P2): subscriptions, tips, gifts, ledger
 * settlement, payouts.
 *
 * Money rules, enforced here (not in the routes):
 * - The provider is the source of truth for payment. This service
 *   creates a pending row + a provider payment, and settles ONLY on
 *   the provider's success webhook. No webhook, no settlement.
 * - Settlement is idempotent: the ledger's UNIQUE (source,
 *   source_reference) plus a status check on the source row mean a
 *   replayed webhook settles once.
 * - A payout reserves funds in the ledger in the same transaction
 *   that creates the payout row, under a per-account advisory lock.
 *   The balance can never be double-spent, and a provider payout
 *   that FAILS returns the funds with a compensating `adjustment`
 *   entry (the ledger is append-only — entries are never deleted).
 *   A payout the provider ACCEPTED is never auto-refunded: if the
 *   post-payment bookkeeping fails, the row stays in `processing`
 *   with the provider reference recorded, for reconciliation —
 *   refunding the reservation there would let the creator withdraw
 *   the same money twice.
 * - A charge refund reverses the creator's earning pro-rata to the
 *   amount actually refunded (`amount_refunded` is cumulative at
 *   the provider): each refund event reverses only the increment
 *   not already reversed, and the source row is marked `refunded`
 *   only when the refund covers the full gross amount.
 * - A creator can only receive money while their monetisation
 *   profile is enabled; a fan can never pay themselves.
 * - Gift/tip/subscription amounts are validated against the
 *   configured currency and the single-payment bounds. The creator's
 *   share is creatorShare (default 70%); tips settle 100% to the
 *   creator (a non-zero tip platform fee fails boot). Tips are
 *   18+ on both sides and unknown age fails closed.
 *
 * Premium interaction: creator subscriptions are a separate product
 * from Modula Premium membership. These routes are NOT inside the
 * `config.premium.enabled` gate (premium/routes.ts:41) — P2 does not
 * depend on the Premium flag being on. P19 owns any future paid-tier
 * billing link between the two.
 */
export class MonetisationService {
  private readonly provider: PaymentProvider
  private readonly adminHandles: ReadonlySet<string>
  private readonly anchors: MoneyAnchorRecorder

  constructor(
    private readonly db: ModulaDb,
    private readonly config: MonetisationConfig,
    provider?: PaymentProvider,
    adminHandles: readonly string[] = [],
  ) {
    this.provider = provider ?? createPaymentProvider(config)
    this.adminHandles = new Set(adminHandles.map(handle => handle.trim().toLowerCase()).filter(Boolean))
    this.anchors = new MoneyAnchorRecorder(config.anchorEnabled)
  }

  // MARK: Status + creator profile

  async status(accountId: string) {
    const [profile, balances, viewerIsDeveloper] = await Promise.all([
      this.db.selectFrom('greenfield_creator_profiles').selectAll().where('account_id', '=', accountId).executeTakeFirst(),
      this.ledgerBalances(accountId),
      this.viewerIsDeveloper(accountId),
    ])
    return {
      monetisationEnabled: this.config.enabled,
      provider: this.config.provider,
      providerConfigured: this.provider.configured,
      providerSandbox: this.config.sandbox,
      payoutsEnabled: this.payoutsEnabled(),
      payoutsReason: this.payoutsReason(),
      creatorEnabled: profile?.enabled ?? false,
      viewerIsDeveloper,
      payoutAccountConnected: Boolean(profile?.stripe_account_id),
      currency: this.config.currency,
      creatorShare: this.config.creatorShare,
      tipPlatformFee: this.config.tipPlatformFee,
      payoutThresholdMinor: this.config.payoutThresholdMinor,
      tiers: this.config.subscriptionTiers,
      balances,
    }
  }

  /**
   * Developer verify read for Money anchors (LINKAGE-DESIGN.md):
   * the stored canonical record for the latest anchor of an
   * aggregate, its recomputed event hash and whether it matches, and
   * the DIMON receipt fields. Gated by the same viewerIsDeveloper
   * signal as the #629 Money status field — a non-developer viewer
   * gets FORBIDDEN, exactly like the other dev-gated refusals.
   */
  async anchorVerification(accountId: string, aggregateType: string, aggregateId: string) {
    if (!(await this.viewerIsDeveloper(accountId))) {
      throw domainError('FORBIDDEN', 'Developer access is required to read Money anchors')
    }
    const row = await this.db
      .selectFrom('greenfield_money_anchors')
      .selectAll()
      .where('aggregate_type', '=', aggregateType)
      .where('aggregate_id', '=', aggregateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    if (!row) return {found: false, aggregateType, aggregateId}
    const {eventHash} = canonicalFromStoredRecord(row.record as CanonicalMoneyAnchorRecord)
    return {
      found: true,
      anchorId: row.anchor_id,
      eventType: row.event_type,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      record: row.record,
      eventHash: row.event_hash,
      recomputedEventHash: eventHash,
      hashMatches: eventHash === row.event_hash,
      prevHash: row.prev_hash,
      status: row.status,
      dimonChainId: row.dimon_chain_id,
      dimonAssetId: row.dimon_asset_id,
      dimonTxHash: row.dimon_tx_hash,
      dimonHeight: row.dimon_height === null ? null : Number(row.dimon_height),
      attempts: row.attempts,
      lastError: row.last_error,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  payoutsEnabled(): boolean {
    return this.config.enabled && this.provider.configured
  }

  payoutsReason(): string | null {
    if (!this.config.enabled) return 'Creator monetisation is not enabled yet.'
    if (!this.provider.configured) return 'No payment provider is connected to Modula yet, so nothing can be earned or paid out.'
    return null
  }

  async enableCreator(accountId: string): Promise<{enabled: boolean; payoutAccountConnected: boolean}> {
    this.requireMonetisationEnabled()
    await this.requireAdult(accountId)
    const now = new Date()
    const profile = await this.db
      .insertInto('greenfield_creator_profiles')
      .values({account_id: accountId, enabled: true, stripe_account_id: null, created_at: now, updated_at: now})
      .onConflict(oc => oc.column('account_id').doUpdateSet({enabled: true, updated_at: now}))
      .returningAll()
      .executeTakeFirstOrThrow()
    return {enabled: profile.enabled, payoutAccountConnected: Boolean(profile.stripe_account_id)}
  }

  async setPayoutAccount(accountId: string, input: {providerAccountId?: unknown}): Promise<{enabled: boolean; payoutAccountConnected: boolean}> {
    this.requireMonetisationEnabled()
    const providerAccountId = typeof input.providerAccountId === 'string' ? input.providerAccountId.trim() : ''
    if (!providerAccountId || providerAccountId.length > 200) {
      throw domainError('VALIDATION_FAILED', 'providerAccountId must be a 1-200 character provider account id')
    }
    const profile = await this.db.selectFrom('greenfield_creator_profiles').selectAll().where('account_id', '=', accountId).executeTakeFirst()
    if (!profile?.enabled) throw domainError('CONFLICT', 'Enable creator monetisation before connecting a payout account')
    await this.db.updateTable('greenfield_creator_profiles')
      .set({stripe_account_id: providerAccountId, updated_at: new Date()})
      .where('account_id', '=', accountId).execute()
    return {enabled: true, payoutAccountConnected: true}
  }

  async giftCatalogue() {
    const rows = await this.db.selectFrom('greenfield_creator_gift_catalogue').selectAll()
      .where('active', '=', true).orderBy('sort_order', 'asc').execute()
    return {
      currency: this.config.currency,
      gifts: rows.map(row => ({
        giftId: row.gift_id,
        code: row.code,
        name: row.name,
        priceMinor: Number(row.price_minor),
        currency: row.currency,
      })),
    }
  }

  // MARK: Gifts

  async sendPostGift(
    accountId: string,
    postId: string,
    input: {giftId?: unknown; quantity?: unknown},
    context: MonetisationRequestContext = {},
  ) {
    const actorId = await this.requireActorId(accountId)
    const {catalogueGift, quantity, amountMinor} = await this.validateGiftInput(input)
    const post = await this.db.selectFrom('posts').select(['id', 'author_actor_id']).where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    if (post.author_actor_id === actorId) throw domainError('CONFLICT', 'You cannot send a gift on your own post')
    const creatorAccountId = await this.accountIdForActor(post.author_actor_id)
    await this.requireCreatorEnabled(creatorAccountId)
    return this.createGift(accountId, actorId, creatorAccountId, catalogueGift, 'post', postId, quantity, amountMinor, context)
  }

  async sendStreamGift(
    accountId: string,
    streamId: string,
    input: {giftId?: unknown; quantity?: unknown},
    context: MonetisationRequestContext = {},
  ) {
    const actorId = await this.requireActorId(accountId)
    const {catalogueGift, quantity, amountMinor} = await this.validateGiftInput(input)
    // P1 dependency: the live_streams table arrives with P1's
    // live-streaming migration. Until it exists, paid stream gifts are
    // unavailable — the route must not 500 on a missing table.
    const table = await sql<{found: string | null}>`SELECT to_regclass('public.live_streams') AS found`.execute(this.db)
    if (!table.rows[0]?.found) throw domainError('CAPABILITY_DISABLED', 'Live streaming is not available yet')
    const stream = await sql<{id: string; host_actor_id: string; status: string}>`
      SELECT id, host_actor_id, status FROM live_streams WHERE id = ${streamId}
    `.execute(this.db)
    const row = stream.rows[0]
    if (!row) throw domainError('NOT_FOUND', 'Live stream not found')
    if (row.status !== 'live') throw domainError('CONFLICT', 'Gifts can only be sent while a stream is live')
    if (row.host_actor_id === actorId) throw domainError('CONFLICT', 'You cannot send a gift on your own stream')
    const creatorAccountId = await this.accountIdForActor(row.host_actor_id)
    await this.requireCreatorEnabled(creatorAccountId)
    return this.createGift(accountId, actorId, creatorAccountId, catalogueGift, 'live_stream', streamId, quantity, amountMinor, context)
  }

  async listPostGifts(postId: string) {
    const post = await this.db.selectFrom('posts').select(['id']).where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    const rows = await this.db.selectFrom('greenfield_creator_gifts').selectAll()
      .where('target_kind', '=', 'post').where('target_id', '=', postId).where('status', '=', 'settled')
      .orderBy('created_at', 'desc').limit(200).execute()
    const handles = await this.handlesForAccounts(rows.map(row => row.sender_account_id))
    return {
      items: rows.map(row => ({
        giftId: row.gift_id,
        senderHandle: handles.get(row.sender_account_id) ?? null,
        catalogueGiftId: row.catalogue_gift_id,
        quantity: row.quantity,
        amountMinor: Number(row.amount_minor),
        currency: row.currency,
        createdAt: row.created_at.toISOString(),
      })),
    }
  }

  // MARK: Tips

  async sendTip(
    accountId: string,
    input: {creatorHandle?: unknown; amountMinor?: unknown; currency?: unknown; message?: unknown},
    context: MonetisationRequestContext = {},
  ) {
    const actorId = await this.requireActorId(accountId)
    this.requireMonetisationEnabled()
    this.requireProviderConfigured()
    const creatorAccountId = await this.resolveCreator(input.creatorHandle)
    if (creatorAccountId === accountId) throw domainError('CONFLICT', 'You cannot tip yourself')
    await this.requireCreatorEnabled(creatorAccountId)
    // Both sides, before any provider call: a pre-existing enabled
    // profile does not make an unknown-age or minor creator tippable.
    await this.requireAdult(accountId)
    await this.requireAdult(creatorAccountId)
    const amountMinor = validateAmountMinor(input.amountMinor, 'amountMinor')
    if (input.currency !== undefined && input.currency !== this.config.currency) {
      throw domainError('VALIDATION_FAILED', `currency must be ${this.config.currency}`)
    }
    const message = typeof input.message === 'string' && input.message.trim().length > 0 ? input.message.trim() : null
    if (message !== null && message.length > 280) throw domainError('VALIDATION_FAILED', 'message must be at most 280 characters')
    const tipId = `tip-${randomUUID()}`
    const now = new Date()
    const intent = await this.provider.createPaymentIntent({
      amountMinor,
      currency: this.config.currency,
      description: `Modula tip to creator ${creatorAccountId}`,
      metadata: {modula_kind: 'tip', modula_id: tipId},
      idempotencyKey: `tip-${tipId}`,
    })
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_creator_tips').values({
        tip_id: tipId, sender_account_id: accountId, creator_account_id: creatorAccountId,
        amount_minor: amountMinor, currency: this.config.currency, message,
        status: 'pending_payment', provider: this.provider.id, provider_reference: intent.providerReference,
        created_at: now, updated_at: now,
      }).execute()
      await new AuditRepository(trx).append('creator.tip-created', {amountMinor}, {type: 'creatorTip', id: tipId, actorId}, auditContext(context, accountId))
    })
    return {tip: this.tipDto(await this.loadTip(tipId)), clientSecret: intent.clientSecret, provider: this.provider.id}
  }

  async listTips(accountId: string, roleInput: unknown) {
    const role = roleInput === 'sent' ? 'sent' : 'received'
    const rows = role === 'received'
      ? await this.db.selectFrom('greenfield_creator_tips').selectAll().where('creator_account_id', '=', accountId).orderBy('created_at', 'desc').limit(200).execute()
      : await this.db.selectFrom('greenfield_creator_tips').selectAll().where('sender_account_id', '=', accountId).orderBy('created_at', 'desc').limit(200).execute()
    return {role, items: rows.map(row => this.tipDto(row))}
  }

  // MARK: Subscriptions

  async createSubscription(
    accountId: string,
    input: {creatorHandle?: unknown; tierId?: unknown},
    context: MonetisationRequestContext = {},
  ) {
    const actorId = await this.requireActorId(accountId)
    this.requireMonetisationEnabled()
    this.requireProviderConfigured()
    const creatorAccountId = await this.resolveCreator(input.creatorHandle)
    if (creatorAccountId === accountId) throw domainError('CONFLICT', 'You cannot subscribe to yourself')
    await this.requireCreatorEnabled(creatorAccountId)
    const tier = this.tierForId(input.tierId)
    const existing = await this.db.selectFrom('greenfield_creator_subscriptions').select(['subscription_id', 'status'])
      .where('fan_account_id', '=', accountId).where('creator_account_id', '=', creatorAccountId)
      .where('status', 'in', [...LIVE_SUBSCRIPTION_STATUSES]).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'You already have an active subscription to this creator')
    const email = await this.emailForAccount(accountId)
    const subscriptionId = `sub-${randomUUID()}`
    const now = new Date()
    const created = await this.provider.createRecurringSubscription({
      customerEmail: email,
      tierId: tier.id,
      tierName: tier.name,
      amountMinor: tier.priceMinor,
      currency: tier.currency,
      description: `Modula creator subscription — ${tier.name}`,
      metadata: {modula_kind: 'subscription', modula_id: subscriptionId},
      idempotencyKey: `subscription-${subscriptionId}`,
    })
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_creator_subscriptions').values({
        subscription_id: subscriptionId, fan_account_id: accountId, creator_account_id: creatorAccountId,
        tier_id: tier.id, status: 'pending_payment', provider: this.provider.id,
        provider_reference: created.providerReference, provider_customer_reference: created.providerCustomerReference,
        provider_price_reference: created.providerPriceReference,
        current_period_start: created.currentPeriodStart, current_period_end: created.currentPeriodEnd,
        cancel_at_period_end: false, created_at: now, updated_at: now,
      }).execute()
      await new AuditRepository(trx).append('creator.subscription-created', {tierId: tier.id}, {type: 'creatorSubscription', id: subscriptionId, actorId}, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'creator.subscription-created', aggregateType: 'creatorSubscription', aggregateId: subscriptionId,
        actorId, accountId, visibility: 'private',
        payload: {subscriptionId, creatorAccountId, tierId: tier.id}, context,
      })
    })
    return {
      subscription: this.subscriptionDto(await this.loadSubscription(subscriptionId)),
      clientSecret: created.clientSecret,
      provider: this.provider.id,
    }
  }

  async listSubscriptions(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_creator_subscriptions').selectAll()
      .where('fan_account_id', '=', accountId).orderBy('created_at', 'desc').limit(200).execute()
    const handles = await this.handlesForAccounts(rows.map(row => row.creator_account_id))
    return {items: rows.map(row => ({...this.subscriptionDto(row), creatorHandle: handles.get(row.creator_account_id) ?? null}))}
  }

  async listSubscribers(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_creator_subscriptions').selectAll()
      .where('creator_account_id', '=', accountId).orderBy('created_at', 'desc').limit(200).execute()
    const handles = await this.handlesForAccounts(rows.map(row => row.fan_account_id))
    return {items: rows.map(row => ({...this.subscriptionDto(row), fanHandle: handles.get(row.fan_account_id) ?? null}))}
  }

  async cancelSubscription(accountId: string, subscriptionId: string, input: {immediate?: unknown}, context: MonetisationRequestContext = {}) {
    const actorId = await this.requireActorId(accountId)
    const row = await this.loadSubscription(subscriptionId)
    if (row.fan_account_id !== accountId) throw domainError('NOT_FOUND', 'Subscription not found')
    if (row.status === 'cancelled') throw domainError('CONFLICT', 'This subscription is already cancelled')
    const immediate = input.immediate === true
    if (row.provider_reference) {
      try {
        await this.provider.cancelSubscription({providerReference: row.provider_reference, immediate})
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        // The provider call failed; the local state still moves so the
        // fan is never stuck paying for a subscription they cancelled.
        // The provider-side cancellation is reconciled by the webhook
        // (customer.subscription.deleted) when it arrives.
      }
    }
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_creator_subscriptions').set({
        status: immediate ? 'cancelled' : 'cancelling', cancel_at_period_end: !immediate, updated_at: now,
      }).where('subscription_id', '=', subscriptionId).execute()
      await new AuditRepository(trx).append('creator.subscription-cancelled', {immediate}, {type: 'creatorSubscription', id: subscriptionId, actorId}, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'creator.subscription-cancelled', aggregateType: 'creatorSubscription', aggregateId: subscriptionId,
        actorId, accountId, visibility: 'private',
        payload: {subscriptionId, immediate}, context,
      })
    })
    return this.subscriptionDto(await this.loadSubscription(subscriptionId))
  }

  // MARK: Payouts

  async requestPayout(accountId: string, input: {amountMinor?: unknown; currency?: unknown}, context: MonetisationRequestContext = {}) {
    const actorId = await this.requireActorId(accountId)
    this.requireMonetisationEnabled()
    if (input.currency !== undefined && input.currency !== this.config.currency) {
      throw domainError('VALIDATION_FAILED', `currency must be ${this.config.currency}`)
    }
    const profile = await this.db.selectFrom('greenfield_creator_profiles').selectAll().where('account_id', '=', accountId).executeTakeFirst()
    if (!profile?.enabled) throw domainError('CONFLICT', 'Enable creator monetisation before requesting a payout')
    const payoutId = `payout-${randomUUID()}`
    const now = new Date()
    const created = await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'creator-payout:' + accountId}, 0))`.execute(trx)
      const balance = await this.ledgerBalance(trx, accountId)
      // Payout amounts are NOT bounded by the single-payment cap
      // (a creator's balance can exceed it); only positivity,
      // the balance itself, and the payout threshold apply.
      let amountMinor: number
      if (input.amountMinor === undefined) {
        amountMinor = balance
      } else if (!Number.isInteger(input.amountMinor) || (input.amountMinor as number) <= 0) {
        throw domainError('VALIDATION_FAILED', 'amountMinor must be a positive integer number of minor units')
      } else {
        amountMinor = input.amountMinor as number
      }
      if (amountMinor <= 0) throw domainError('CONFLICT', 'There is nothing to pay out yet')
      if (amountMinor > balance) throw domainError('CONFLICT', 'Payout amount is more than the available balance')
      if (amountMinor < this.config.payoutThresholdMinor) {
        throw domainError('CONFLICT', `Payouts need at least ${this.config.payoutThresholdMinor} ${this.config.currency} minor units in the balance`)
      }
      // Reserve the funds in the ledger first: the negative entry
      // makes the balance drop in the same transaction that creates
      // the payout row, so a concurrent request sees the new balance.
      await trx.insertInto('greenfield_creator_ledger_entries').values({
        entry_id: `entry-${randomUUID()}`, account_id: accountId, entry_kind: 'payout',
        amount_minor: -amountMinor, currency: this.config.currency,
        description: `Payout request ${payoutId}`,
        source: 'payout', source_reference: payoutId, occurred_at: now, created_at: now,
      }).execute()
      const row = await trx.insertInto('greenfield_creator_payouts').values({
        payout_id: payoutId, account_id: accountId, amount_minor: amountMinor,
        currency: this.config.currency, state: 'requested', provider: this.provider.id,
        provider_reference: null, requested_at: now, completed_at: null, created_at: now, updated_at: now,
      }).returningAll().executeTakeFirstOrThrow()
      await new AuditRepository(trx).append('creator.payout-requested', {amountMinor}, {type: 'creatorPayout', id: payoutId, actorId}, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'creator.payout-requested', aggregateType: 'creatorPayout', aggregateId: payoutId,
        actorId, accountId, visibility: 'private',
        payload: {payoutId, amountMinor}, context,
      })
      return row
    })
    // Best-effort immediate execution: only when the provider is
    // configured AND the creator connected a payout account. Otherwise
    // the request stays `requested` — funds reserved, execution for
    // the payout run once Connect onboarding lands.
    if (this.provider.configured && profile.stripe_account_id) {
      await this.executePayout(created, profile.stripe_account_id, actorId, context)
      return this.payoutDto(await this.loadPayout(payoutId))
    }
    return this.payoutDto(created)
  }

  async listPayouts(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_creator_payouts').selectAll()
      .where('account_id', '=', accountId).orderBy('requested_at', 'desc').limit(200).execute()
    return {items: rows.map(row => this.payoutDto(row))}
  }

  // MARK: Webhook settlement (provider is the source of truth)

  /** Verify a webhook signature over the raw body. False when the provider cannot verify (no webhook secret configured). */
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    return this.provider.verifyWebhookSignature(rawBody, signatureHeader)
  }

  /**
   * Handle a verified provider webhook event. The caller verifies the
   * signature first; this method only routes on the event type. Every
   * branch is idempotent: a replayed event finds the row already
   * settled and settles nothing twice.
   */
  async handleWebhookEvent(event: {type: string; data?: {object?: Record<string, unknown>}}, context: MonetisationRequestContext = {}) {
    switch (event.type) {
      case 'payment_intent.succeeded':
        return this.settlePaymentIntent(event.data?.object ?? {}, context)
      case 'invoice.payment_succeeded':
        return this.settleInvoice(event.data?.object ?? {}, context)
      case 'customer.subscription.deleted':
        return this.cancelSubscriptionFromProvider(event.data?.object ?? {}, context)
      case 'charge.refunded':
        return this.refundCharge(event.data?.object ?? {}, context)
      default:
        return {received: true, ignored: true}
    }
  }

  // MARK: Internals

  private requireMonetisationEnabled(): void {
    if (!this.config.enabled) throw domainError('CAPABILITY_DISABLED', 'Creator monetisation is not enabled yet')
  }

  private requireProviderConfigured(): void {
    if (!this.provider.configured) throw domainError('CAPABILITY_DISABLED', 'No payment provider is connected to Modula yet, so nothing can be earned or paid out.')
  }

  /**
   * 18+ or nothing. Missing account, unknown, unusable or under-18
   * date of birth all fail closed with the same generic refusal, so
   * the response never carries a date of birth or says which side of
   * a tip was ineligible. Self-declared DOB is a gate, not age
   * assurance; provider/counsel answers are still owed before live.
   */
  private async requireAdult(accountId: string): Promise<void> {
    const row = await this.db.selectFrom('greenfield_accounts').select('date_of_birth')
      .where('account_id', '=', accountId).executeTakeFirst()
    if (!isAdultDateOfBirth(row?.date_of_birth ?? null)) {
      throw domainError('FORBIDDEN', 'Tips are only available to adults aged 18 or over')
    }
  }

  /**
   * Own-account developer signal for the modula Money preview, read
   * only for the authenticated account. True only for an active adult
   * account that is either an allowlisted operator (config.adminHandles,
   * MODULA_ADMIN_HANDLES -- the same authority the admin routes check)
   * or holds an ACTIVE Developer Programme account membership.
   *
   * Self-service state never counts: a developer profile is created
   * ACTIVE by its owner, a developer organisation makes its creator an
   * ACTIVE OWNER, and programme enrolment itself only creates PENDING.
   * Programme state beyond that is set on an admin operator path, so
   * ACTIVE with no end date is the approved membership. There is no
   * endpoint that sets this signal and no other account is ever read.
   *
   * Age fails closed with the same 18+ check as tips: a minor, or an
   * unknown or unusable date of birth, is false even for an operator
   * or an ACTIVE member, so the Money preview cannot surface on this
   * signal alone. The field therefore means a developer eligible to
   * preview Money, not raw membership.
   */
  private async viewerIsDeveloper(accountId: string): Promise<boolean> {
    const account = await this.db.selectFrom('greenfield_accounts')
      .select(['primary_handle', 'status', 'date_of_birth'])
      .where('account_id', '=', accountId).executeTakeFirst()
    if (!account || account.status !== 'active' || !isAdultDateOfBirth(account.date_of_birth)) return false
    if (this.adminHandles.has(account.primary_handle.toLowerCase())) return true
    const programme = await this.db.selectFrom('greenfield_developer_programme_memberships')
      .select('state')
      .where('account_id', '=', accountId)
      .where('state', '=', 'ACTIVE')
      .where('ended_at', 'is', null)
      .executeTakeFirst()
    return programme !== undefined
  }

  private tierForId(tierId: unknown): SubscriptionTierConfig {
    if (typeof tierId !== 'string' || !tierId) throw domainError('VALIDATION_FAILED', 'tierId is required')
    const tier = this.config.subscriptionTiers.find(candidate => candidate.id === tierId)
    if (!tier) throw domainError('VALIDATION_FAILED', `Unknown subscription tier ${tierId.slice(0, 40)}`)
    return tier
  }

  private async validateGiftInput(input: {giftId?: unknown; quantity?: unknown}) {
    this.requireMonetisationEnabled()
    this.requireProviderConfigured()
    if (typeof input.giftId !== 'string' || !input.giftId) throw domainError('VALIDATION_FAILED', 'giftId is required')
    const catalogueGift = await this.db.selectFrom('greenfield_creator_gift_catalogue').selectAll()
      .where('gift_id', '=', input.giftId).where('active', '=', true).executeTakeFirst()
    if (!catalogueGift) throw domainError('NOT_FOUND', 'Gift not found')
    const quantity = input.quantity === undefined ? 1 : input.quantity
    if (!Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 10) {
      throw domainError('VALIDATION_FAILED', 'quantity must be an integer 1-10')
    }
    const amountMinor = Number(catalogueGift.price_minor) * (quantity as number)
    if (amountMinor > MAX_SINGLE_PAYMENT_MINOR) throw domainError('VALIDATION_FAILED', 'Gift total is above the single-payment limit')
    return {catalogueGift, quantity: quantity as number, amountMinor}
  }

  private async createGift(
    accountId: string,
    senderActorId: string,
    creatorAccountId: string,
    catalogueGift: Database['greenfield_creator_gift_catalogue'],
    targetKind: 'post' | 'live_stream',
    targetId: string,
    quantity: number,
    amountMinor: number,
    context: MonetisationRequestContext,
  ) {
    const giftId = `gift-${randomUUID()}`
    const now = new Date()
    const intent = await this.provider.createPaymentIntent({
      amountMinor,
      currency: this.config.currency,
      description: `Modula gift ${catalogueGift.code} x${quantity}`,
      metadata: {modula_kind: 'gift', modula_id: giftId},
      idempotencyKey: `gift-${giftId}`,
    })
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_creator_gifts').values({
        gift_id: giftId, sender_account_id: accountId, creator_account_id: creatorAccountId,
        catalogue_gift_id: catalogueGift.gift_id, target_kind: targetKind, target_id: targetId,
        quantity, amount_minor: amountMinor, currency: this.config.currency,
        status: 'pending_payment', provider: this.provider.id, provider_reference: intent.providerReference,
        created_at: now, updated_at: now,
      }).execute()
      await new AuditRepository(trx).append('creator.gift-sent', {catalogueGiftId: catalogueGift.gift_id, quantity}, {type: 'creatorGift', id: giftId, actorId: senderActorId}, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'creator.gift-sent', aggregateType: 'creatorGift', aggregateId: giftId,
        actorId: senderActorId, accountId, visibility: 'internal',
        payload: {giftId, targetKind, targetId, catalogueGiftId: catalogueGift.gift_id, quantity}, context,
      })
    })
    return {gift: this.giftDto(await this.loadGift(giftId)), clientSecret: intent.clientSecret, provider: this.provider.id}
  }

  private async resolveCreator(creatorHandle: unknown): Promise<string> {
    if (typeof creatorHandle !== 'string' || !creatorHandle.trim()) throw domainError('VALIDATION_FAILED', 'creatorHandle is required')
    const handle = creatorHandle.trim().replace(/^@/, '').toLowerCase()
    const row = await this.db.selectFrom('profiles').innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .select(['actors.account_id']).where('profiles.handle', '=', handle).where('profiles.deleted_at', 'is', null)
      .where('actors.deleted_at', 'is', null).executeTakeFirst()
    if (!row?.account_id) throw domainError('NOT_FOUND', 'Creator not found')
    return row.account_id
  }

  private async requireCreatorEnabled(creatorAccountId: string): Promise<void> {
    const profile = await this.db.selectFrom('greenfield_creator_profiles').select(['enabled'])
      .where('account_id', '=', creatorAccountId).executeTakeFirst()
    if (!profile?.enabled) throw domainError('CONFLICT', 'This creator has not enabled monetisation yet')
  }

  /** The account's actor id. Money actions need an actor (audit + own-content checks); an account without one cannot pay. */
  private async requireActorId(accountId: string): Promise<string> {
    const actorId = await this.actorIdForAccount(this.db, accountId)
    if (!actorId) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return actorId
  }

  private async accountIdForActor(actorId: string): Promise<string> {
    const actor = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor?.account_id) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return actor.account_id
  }

  /** First (oldest) live actor for an account, or null. Actor ids are what audit + domain events carry; account ids are not actors. */
  private async actorIdForAccount(db: ModulaDb | DbTransaction, accountId: string): Promise<string | null> {
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).where('deleted_at', 'is', null).orderBy('created_at', 'asc').executeTakeFirst()
    return actor?.id ?? null
  }

  private async emailForAccount(accountId: string): Promise<string | null> {
    const row = await this.db.selectFrom('greenfield_auth_identities').select('identifier')
      .where('account_id', '=', accountId).where('kind', '=', 'email').orderBy('created_at', 'asc').executeTakeFirst()
    return row?.identifier ?? null
  }

  private async handlesForAccounts(accountIds: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    const unique = [...new Set(accountIds)]
    if (unique.length === 0) return map
    const rows = await this.db.selectFrom('profiles').innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .select(['actors.account_id', 'profiles.handle']).where('actors.account_id', 'in', unique)
      .where('profiles.deleted_at', 'is', null).execute()
    for (const row of rows) if (row.account_id) map.set(row.account_id, row.handle)
    return map
  }

  private async ledgerBalances(accountId: string) {
    const entries = await this.db.selectFrom('greenfield_creator_ledger_entries')
      .select(['currency', 'amount_minor']).where('account_id', '=', accountId).execute()
    const balances = new Map<string, number>()
    for (const entry of entries) balances.set(entry.currency, (balances.get(entry.currency) ?? 0) + Number(entry.amount_minor))
    return [...balances.entries()].map(([currency, amountMinor]) => ({currency, amountMinor}))
  }

  private async ledgerBalance(trx: DbTransaction, accountId: string): Promise<number> {
    const row = await trx.selectFrom('greenfield_creator_ledger_entries')
      .select(sql<number>`COALESCE(SUM(amount_minor), 0)::int`.as('balance'))
      .where('account_id', '=', accountId).where('currency', '=', this.config.currency).executeTakeFirst()
    return Number(row?.balance ?? 0)
  }

  private async executePayout(row: PayoutRow, destinationAccountId: string, actorId: string, context: MonetisationRequestContext) {
    const now = new Date()
    await this.db.updateTable('greenfield_creator_payouts').set({state: 'processing', updated_at: now}).where('payout_id', '=', row.payout_id).execute()
    // The try/catch covers ONLY the provider call. A provider failure
    // means no money moved, so the reservation can safely be returned.
    let result: Awaited<ReturnType<PaymentProvider['createPayout']>>
    try {
      result = await this.provider.createPayout({
        amountMinor: Number(row.amount_minor),
        currency: row.currency,
        destinationAccountId,
        description: `Modula creator payout ${row.payout_id}`,
        idempotencyKey: `payout-${row.payout_id}`,
      })
    } catch (error) {
      // Provider payout failed: return the reserved funds with a
      // compensating adjustment entry and mark the request failed.
      // The creator can request again; nothing is lost silently.
      await this.db.transaction().execute(async trx => {
        await trx.updateTable('greenfield_creator_payouts').set({state: 'failed', completed_at: new Date(), updated_at: new Date()}).where('payout_id', '=', row.payout_id).execute()
        await trx.insertInto('greenfield_creator_ledger_entries').values({
          entry_id: `entry-${randomUUID()}`, account_id: row.account_id, entry_kind: 'adjustment',
          amount_minor: Number(row.amount_minor), currency: row.currency,
          description: `Payout ${row.payout_id} failed at the provider; funds returned`,
          source: 'payout', source_reference: `${row.payout_id}:failed`, occurred_at: new Date(), created_at: new Date(),
        }).execute()
        await new AuditRepository(trx).append('creator.payout-failed', {amountMinor: Number(row.amount_minor)}, {type: 'creatorPayout', id: row.payout_id, actorId}, auditContext(context, row.account_id))
        await this.anchors.record(trx, {
          eventType: 'creator.payout-failed', aggregateType: 'creatorPayout', aggregateId: row.payout_id,
          provider: this.provider.id, providerReference: row.provider_reference ?? row.payout_id,
          amountMinor: Number(row.amount_minor), currency: row.currency,
          senderAccountId: row.account_id, creatorAccountId: row.account_id,
          occurredAt: new Date(),
        })
      })
      return
    }
    // The provider has accepted the payout: the money has moved (or
    // is moving). From here a failure is a BOOKKEEPING failure, never
    // a reason to refund the reservation — refunding would credit
    // the creator for money already sent and let them withdraw it a
    // second time. Instead the payout is left in `processing` with
    // the provider reference recorded, for reconciliation.
    try {
      await this.db.transaction().execute(async trx => {
        await trx.updateTable('greenfield_creator_payouts').set({
          state: 'paid', provider_reference: result.providerReference, completed_at: new Date(), updated_at: new Date(),
        }).where('payout_id', '=', row.payout_id).execute()
        await new AuditRepository(trx).append('creator.payout-completed', {amountMinor: Number(row.amount_minor)}, {type: 'creatorPayout', id: row.payout_id, actorId}, auditContext(context, row.account_id))
        await this.publish(trx, {
          eventType: 'creator.payout-completed', aggregateType: 'creatorPayout', aggregateId: row.payout_id,
          actorId, accountId: row.account_id, visibility: 'private',
          payload: {payoutId: row.payout_id, amountMinor: Number(row.amount_minor), providerReference: result.providerReference}, context,
        })
        await this.anchors.record(trx, {
          eventType: 'creator.payout-completed', aggregateType: 'creatorPayout', aggregateId: row.payout_id,
          provider: this.provider.id, providerReference: result.providerReference,
          amountMinor: Number(row.amount_minor), currency: row.currency,
          senderAccountId: row.account_id, creatorAccountId: row.account_id,
          occurredAt: new Date(),
        })
      })
    } catch (error) {
      // Bookkeeping failed after the provider paid out. Record the
      // provider reference on the still-`processing` row (best
      // effort, outside any transaction) so ops can reconcile this
      // payout against the provider. The reservation is NOT returned
      // and the row is NOT marked failed.
      try {
        await this.db.updateTable('greenfield_creator_payouts').set({
          state: 'processing', provider_reference: result.providerReference, completed_at: null, updated_at: new Date(),
        }).where('payout_id', '=', row.payout_id).execute()
      } catch {
        // Even the reconciliation write failed (e.g. the database is
        // down). The row stays `processing` with no reference; the
        // provider-side payout is still recoverable via the
        // deterministic idempotency key `payout-${row.payout_id}`.
      }
    }
  }

  private async settlePaymentIntent(object: Record<string, unknown>, context: MonetisationRequestContext) {
    const reference = typeof object.id === 'string' ? object.id : null
    const metadata = (object.metadata && typeof object.metadata === 'object' ? object.metadata : {}) as Record<string, unknown>
    const kind = metadata.modula_kind
    const modulaId = typeof metadata.modula_id === 'string' ? metadata.modula_id : null
    if (!reference || !modulaId) return {received: true, ignored: true}
    if (kind === 'tip') return this.settleTip(modulaId, reference, context)
    if (kind === 'gift') return this.settleGift(modulaId, reference, context)
    return {received: true, ignored: true}
  }

  private async settleTip(tipId: string, providerReference: string, context: MonetisationRequestContext) {
    const settled = await this.db.transaction().execute(async trx => {
      const tip = await trx.selectFrom('greenfield_creator_tips').selectAll().where('tip_id', '=', tipId).forUpdate().executeTakeFirst()
      if (!tip || tip.status !== 'pending_payment') return false
      if (tip.provider_reference !== providerReference) return false
      const gross = Number(tip.amount_minor)
      const earning = creatorShareOf(gross, 1 - this.config.tipPlatformFee)
      const senderActorId = await this.actorIdForAccount(trx, tip.sender_account_id)
      const now = new Date()
      await trx.updateTable('greenfield_creator_tips').set({status: 'settled', updated_at: now}).where('tip_id', '=', tipId).execute()
      await this.insertLedgerEarning(trx, tip.creator_account_id, earning, tip.currency, 'tip', providerReference, `Tip settled (${tipId})`, now)
      await new AuditRepository(trx).append('creator.tip-settled', {amountMinor: gross, earning}, {type: 'creatorTip', id: tipId, actorId: senderActorId}, auditContext(context, tip.creator_account_id))
      await this.publish(trx, {
        eventType: 'creator.tip-settled', aggregateType: 'creatorTip', aggregateId: tipId,
        actorId: senderActorId ?? undefined, accountId: tip.creator_account_id, visibility: 'private',
        payload: {tipId}, context,
      })
      await this.anchors.record(trx, {
        eventType: 'creator.tip-settled', aggregateType: 'creatorTip', aggregateId: tipId,
        provider: this.provider.id, providerReference: tip.provider_reference ?? providerReference,
        amountMinor: gross, currency: tip.currency,
        senderAccountId: tip.sender_account_id, creatorAccountId: tip.creator_account_id,
        occurredAt: now,
      })
      return true
    })
    return {received: true, settled}
  }

  private async settleGift(giftId: string, providerReference: string, context: MonetisationRequestContext) {
    const settled = await this.db.transaction().execute(async trx => {
      const gift = await trx.selectFrom('greenfield_creator_gifts').selectAll().where('gift_id', '=', giftId).forUpdate().executeTakeFirst()
      if (!gift || gift.status !== 'pending_payment') return false
      if (gift.provider_reference !== providerReference) return false
      const gross = Number(gift.amount_minor)
      const earning = creatorShareOf(gross, this.config.creatorShare)
      const senderActorId = await this.actorIdForAccount(trx, gift.sender_account_id)
      const now = new Date()
      await trx.updateTable('greenfield_creator_gifts').set({status: 'settled', updated_at: now}).where('gift_id', '=', giftId).execute()
      await this.insertLedgerEarning(trx, gift.creator_account_id, earning, gift.currency, 'gift', providerReference, `Gift settled (${giftId})`, now)
      await this.publish(trx, {
        eventType: 'creator.gift-settled', aggregateType: 'creatorGift', aggregateId: giftId,
        actorId: senderActorId ?? undefined, accountId: gift.creator_account_id, visibility: 'internal',
        payload: {giftId}, context,
      })
      await this.anchors.record(trx, {
        eventType: 'creator.gift-settled', aggregateType: 'creatorGift', aggregateId: giftId,
        provider: this.provider.id, providerReference: gift.provider_reference ?? providerReference,
        amountMinor: gross, currency: gift.currency,
        senderAccountId: gift.sender_account_id, creatorAccountId: gift.creator_account_id,
        occurredAt: now,
      })
      return true
    })
    return {received: true, settled}
  }

  private async settleInvoice(object: Record<string, unknown>, context: MonetisationRequestContext) {
    const subscriptionReference = typeof object.subscription === 'string' ? object.subscription : null
    const amountPaid = typeof object.amount_paid === 'number' ? object.amount_paid : null
    const paymentIntent = typeof object.payment_intent === 'string' ? object.payment_intent : null
    if (!subscriptionReference || amountPaid === null || !paymentIntent) return {received: true, ignored: true}
    const settled = await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_creator_subscriptions').selectAll().where('provider_reference', '=', subscriptionReference).forUpdate().executeTakeFirst()
      if (!row) return false
      // M2 status guard: a late, replayed or out-of-order invoice event must
      // never resurrect a subscription that is no longer live. Only a
      // subscription still in a payable state (pending_payment / active /
      // past_due) may settle. A cancelled row — and a cancelling row, whose
      // cancellation at period end an invoice must not silently undo —
      // ignores the invoice entirely: no status change, no period
      // extension, no ledger credit. The fan's remedy for a genuinely
      // wanted renewal is a new subscription, not resurrection of the old.
      if (row.status !== 'pending_payment' && row.status !== 'active' && row.status !== 'past_due') return false
      // M2 currency guard: never credit an invoice paid in a different
      // currency than the subscription was configured in — the amounts are
      // not interchangeable. A mismatched invoice is ignored, not settled.
      const invoiceCurrency = typeof object.currency === 'string' ? object.currency.toLowerCase() : null
      if (invoiceCurrency !== null && invoiceCurrency !== this.config.currency.toLowerCase()) return false
      const periodStart = periodDate(object.period_start)
      const periodEnd = periodDate(object.period_end)
      const earning = creatorShareOf(amountPaid, this.config.creatorShare)
      const fanActorId = await this.actorIdForAccount(trx, row.fan_account_id)
      const now = new Date()
      await trx.updateTable('greenfield_creator_subscriptions').set({
        status: 'active',
        current_period_start: periodStart ?? row.current_period_start,
        current_period_end: periodEnd ?? row.current_period_end,
        updated_at: now,
      }).where('subscription_id', '=', row.subscription_id).execute()
      await this.insertLedgerEarning(trx, row.creator_account_id, earning, this.config.currency, 'subscription', paymentIntent, `Subscription period settled (${row.subscription_id})`, now)
      await new AuditRepository(trx).append('creator.subscription-settled', {amountMinor: amountPaid, earning}, {type: 'creatorSubscription', id: row.subscription_id, actorId: fanActorId}, auditContext(context, row.creator_account_id))
      return true
    })
    return {received: true, settled}
  }

  private async cancelSubscriptionFromProvider(object: Record<string, unknown>, context: MonetisationRequestContext) {
    const subscriptionReference = typeof object.id === 'string' ? object.id : null
    if (!subscriptionReference) return {received: true, ignored: true}
    const row = await this.db.selectFrom('greenfield_creator_subscriptions').selectAll().where('provider_reference', '=', subscriptionReference).executeTakeFirst()
    if (!row || row.status === 'cancelled') return {received: true, settled: false}
    await this.db.updateTable('greenfield_creator_subscriptions').set({status: 'cancelled', updated_at: new Date()}).where('subscription_id', '=', row.subscription_id).execute()
    return {received: true, settled: true}
  }

  private async refundCharge(object: Record<string, unknown>, context: MonetisationRequestContext) {
    const paymentIntent = typeof object.payment_intent === 'string' ? object.payment_intent : null
    const amountRefunded = typeof object.amount_refunded === 'number' ? object.amount_refunded : null
    if (!paymentIntent || amountRefunded === null) return {received: true, ignored: true}
    const refunded = await this.db.transaction().execute(async trx => {
      const tip = await trx.selectFrom('greenfield_creator_tips').selectAll().where('provider_reference', '=', paymentIntent).forUpdate().executeTakeFirst()
      if (tip && tip.status === 'settled') {
        return this.applyProRataRefund(trx, {
          eventType: 'creator.tip-refunded',
          aggregateType: 'creatorTip',
          aggregateId: tip.tip_id,
          senderAccountId: tip.sender_account_id,
          accountId: tip.creator_account_id,
          grossMinor: Number(tip.amount_minor),
          currency: tip.currency,
          creatorShare: 1 - this.config.tipPlatformFee,
          source: 'tip',
          paymentIntent,
          amountRefunded,
          label: `Tip (${tip.tip_id})`,
          markFullyRefunded: async now => {
            await trx.updateTable('greenfield_creator_tips').set({status: 'refunded', updated_at: now}).where('tip_id', '=', tip.tip_id).execute()
          },
        })
      }
      const gift = await trx.selectFrom('greenfield_creator_gifts').selectAll().where('provider_reference', '=', paymentIntent).forUpdate().executeTakeFirst()
      if (gift && gift.status === 'settled') {
        return this.applyProRataRefund(trx, {
          eventType: 'creator.gift-refunded',
          aggregateType: 'creatorGift',
          aggregateId: gift.gift_id,
          senderAccountId: gift.sender_account_id,
          accountId: gift.creator_account_id,
          grossMinor: Number(gift.amount_minor),
          currency: gift.currency,
          creatorShare: this.config.creatorShare,
          source: 'gift',
          paymentIntent,
          amountRefunded,
          label: `Gift (${gift.gift_id})`,
          markFullyRefunded: async now => {
            await trx.updateTable('greenfield_creator_gifts').set({status: 'refunded', updated_at: now}).where('gift_id', '=', gift.gift_id).execute()
          },
        })
      }
      return false
    })
    return {received: true, settled: refunded}
  }

  /**
   * Reverse a settled earning pro-rata to a charge refund.
   *
   * `amountRefunded` on the provider's charge object is CUMULATIVE
   * (the total refunded against the charge so far), so each event
   * reverses only the increment beyond what earlier refund events
   * already reversed — computed from the refund entries already in
   * the ledger for this payment. The reversal entry's
   * source_reference carries the cumulative refunded gross
   * (`<paymentIntent>:refund:<amountRefunded>`), so a replayed event
   * for the same cumulative total dedupes on the ledger's
   * (source, source_reference) uniqueness and a later, larger refund
   * writes its own entry. The source row is marked fully `refunded`
   * (via `markFullyRefunded`) only when the refund covers the whole
   * gross amount; a partial refund leaves the row `settled` so
   * further refund increments can still be applied.
   *
   * Returns true when this event changed anything (a reversal entry
   * was written or the row was marked fully refunded).
   */
  private async applyProRataRefund(
    trx: DbTransaction,
    input: {
      eventType: string
      aggregateType: string
      aggregateId: string
      senderAccountId: string
      accountId: string
      grossMinor: number
      currency: string
      creatorShare: number
      source: 'tip' | 'gift'
      paymentIntent: string
      amountRefunded: number
      label: string
      markFullyRefunded: (now: Date) => Promise<void>
    },
  ): Promise<boolean> {
    const refundedGross = Math.min(Math.max(input.amountRefunded, 0), input.grossMinor)
    const targetReversal = creatorShareOf(refundedGross, input.creatorShare)
    const prior = await trx.selectFrom('greenfield_creator_ledger_entries')
      .select(sql<number>`COALESCE(SUM(amount_minor), 0)::int`.as('total'))
      .where('account_id', '=', input.accountId)
      .where('source', '=', input.source)
      .where(eb => eb.or([
        // Current per-increment references, plus the legacy
        // pre-pro-rata reference shape (`<paymentIntent>:refund`).
        eb('source_reference', '=', `${input.paymentIntent}:refund`),
        eb('source_reference', 'like', `${input.paymentIntent}:refund:%`),
      ]))
      .executeTakeFirst()
    // Refund entries are negative; the settlement entry for this
    // payment uses the bare paymentIntent reference and never
    // matches the patterns above.
    const alreadyReversed = -Number(prior?.total ?? 0)
    const delta = targetReversal - alreadyReversed
    const now = new Date()
    let changed = false
    if (delta > 0) {
      await this.insertLedgerEarning(
        trx, input.accountId, -delta, input.currency, input.source,
        `${input.paymentIntent}:refund:${refundedGross}`,
        `${input.label} refunded ${refundedGross}/${input.grossMinor}`,
        now,
      )
      changed = true
    }
    if (input.amountRefunded >= input.grossMinor) {
      await input.markFullyRefunded(now)
      changed = true
    }
    if (changed) {
      await this.anchors.record(trx, {
        eventType: input.eventType, aggregateType: input.aggregateType, aggregateId: input.aggregateId,
        provider: this.provider.id, providerReference: input.paymentIntent,
        amountMinor: refundedGross, currency: input.currency,
        senderAccountId: input.senderAccountId, creatorAccountId: input.accountId,
        occurredAt: now,
      })
    }
    return changed
  }

  /** Insert a creator earning (positive) or refund (negative) ledger entry. Idempotent on (source, source_reference). */
  private async insertLedgerEarning(
    trx: DbTransaction,
    accountId: string,
    amountMinor: number,
    currency: string,
    source: string,
    sourceReference: string,
    description: string,
    now: Date,
  ) {
    await trx.insertInto('greenfield_creator_ledger_entries').values({
      entry_id: `entry-${randomUUID()}`, account_id: accountId, entry_kind: amountMinor >= 0 ? 'earning' : 'refund',
      amount_minor: amountMinor, currency, description: description.slice(0, 280),
      source, source_reference: sourceReference, occurred_at: now, created_at: now,
    }).onConflict(oc => oc.columns(['source', 'source_reference']).doNothing()).execute()
  }

  private async publish(trx: DbTransaction, input: {
    eventType: string
    aggregateType: string
    aggregateId: string
    actorId?: string | null
    accountId: string
    visibility: 'public' | 'private' | 'internal'
    payload: Record<string, unknown>
    context: MonetisationRequestContext
  }): Promise<void> {
    await new GreenfieldEventBus(trx).publish({
      eventType: input.eventType,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      aggregateVersion: null,
      accountId: input.accountId,
      actorId: input.actorId,
      requestId: input.context.requestId ?? null,
      correlationId: input.context.correlationId ?? input.context.requestId ?? null,
      visibility: input.visibility === 'private' ? 'actor' : input.visibility,
      classification: input.visibility === 'private' ? 'private' : 'internal',
      payload: input.payload,
      metadata: {source: 'greenfield.monetisation'},
    })
  }

  private async loadTip(tipId: string): Promise<TipRow> {
    return this.db.selectFrom('greenfield_creator_tips').selectAll().where('tip_id', '=', tipId).executeTakeFirstOrThrow()
  }

  private async loadGift(giftId: string): Promise<GiftRow> {
    return this.db.selectFrom('greenfield_creator_gifts').selectAll().where('gift_id', '=', giftId).executeTakeFirstOrThrow()
  }

  private async loadSubscription(subscriptionId: string): Promise<SubscriptionRow> {
    const row = await this.db.selectFrom('greenfield_creator_subscriptions').selectAll().where('subscription_id', '=', subscriptionId).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Subscription not found')
    return row
  }

  private async loadPayout(payoutId: string): Promise<PayoutRow> {
    return this.db.selectFrom('greenfield_creator_payouts').selectAll().where('payout_id', '=', payoutId).executeTakeFirstOrThrow()
  }

  private tipDto(row: TipRow) {
    return {
      tipId: row.tip_id,
      creatorAccountId: row.creator_account_id,
      senderAccountId: row.sender_account_id,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      message: row.message,
      status: row.status,
      provider: row.provider,
      providerReference: row.provider_reference,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private giftDto(row: GiftRow) {
    return {
      giftId: row.gift_id,
      creatorAccountId: row.creator_account_id,
      senderAccountId: row.sender_account_id,
      catalogueGiftId: row.catalogue_gift_id,
      targetKind: row.target_kind,
      targetId: row.target_id,
      quantity: row.quantity,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      status: row.status,
      provider: row.provider,
      providerReference: row.provider_reference,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private subscriptionDto(row: SubscriptionRow) {
    return {
      subscriptionId: row.subscription_id,
      fanAccountId: row.fan_account_id,
      creatorAccountId: row.creator_account_id,
      tierId: row.tier_id,
      status: row.status,
      provider: row.provider,
      providerReference: row.provider_reference,
      currentPeriodStart: row.current_period_start?.toISOString() ?? null,
      currentPeriodEnd: row.current_period_end?.toISOString() ?? null,
      cancelAtPeriodEnd: row.cancel_at_period_end,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private payoutDto(row: PayoutRow) {
    return {
      payoutId: row.payout_id,
      accountId: row.account_id,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      state: row.state,
      provider: row.provider,
      providerReference: row.provider_reference,
      requestedAt: row.requested_at.toISOString(),
      completedAt: row.completed_at?.toISOString() ?? null,
    }
  }
}

function isAdultDateOfBirth(dateOfBirth: Date | null): boolean {
  const now = new Date()
  return dateOfBirth !== null && isUsableDateOfBirth(dateOfBirth, now) && ageGroupForDateOfBirth(dateOfBirth, now, TIP_ADULT_POLICY) === 'adult'
}

function validateAmountMinor(value: unknown, field: string): number {
  if (!Number.isInteger(value)) throw domainError('VALIDATION_FAILED', `${field} must be an integer number of minor units`)
  const amount = value as number
  if (amount < MIN_SINGLE_PAYMENT_MINOR || amount > MAX_SINGLE_PAYMENT_MINOR) {
    throw domainError('VALIDATION_FAILED', `${field} must be ${MIN_SINGLE_PAYMENT_MINOR}-${MAX_SINGLE_PAYMENT_MINOR} minor units`)
  }
  return amount
}

function periodDate(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return new Date(value * 1000)
}

function auditContext(context: MonetisationRequestContext, accountId: string) {
  return {accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null}
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}
