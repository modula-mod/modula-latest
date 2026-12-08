import {createHash} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {evaluateBadgesForActor} from '../domains/identity-transfer/badges.js'
import {invalidatePublicIdentity} from './badges.js'
import {billingUnavailable, type VerifiedBillingProvider} from './verified-billing.js'

export type PaidTierStatus = 'active' | 'grace' | 'expired' | 'revoked' | 'cancelled'

/**
 * Paid verified tier (Meta Verified model), minus billing.
 *
 * The tier is a verification product, NOT a Premium membership: it never
 * touches the premium catalogue (whose tier list is asserted exactly) and
 * it never writes greenfield_verification_statuses — identity verification
 * cannot be purchased (migration 076). It confers its own badge
 * (paid_verified_check) and impersonation monitoring while active.
 *
 * Billing is the P2 dependency: enrolment goes through the injected
 * VerifiedBillingProvider and fails closed with CAPABILITY_UNAVAILABLE
 * until P2 wires one. The only way to hold the tier before P2 is the
 * QA-only admin grant (verificationQaReviewEnabled, refused in production).
 */
export class PaidVerifiedTierService {
  constructor(
    private readonly db: ModulaDb,
    private readonly billing: VerifiedBillingProvider,
    private readonly billingEnabled: boolean,
  ) {}

  billingBlock() {
    return {
      available: this.billingEnabled && this.billing.isAvailable(),
      provider: this.billing.isAvailable() ? this.billing.providerName : null,
      dependency: 'P2 creator monetisation billing provider (Stripe default)',
    }
  }

  async activeSubscription(accountId: string) {
    const row = await this.db
      .selectFrom('greenfield_verified_tier_subscriptions')
      .selectAll()
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!row) return null
    const now = new Date()
    const active =
      (row.status === 'active' || row.status === 'grace') && row.effective_at <= now && (!row.expires_at || row.expires_at > now)
    return {...row, active}
  }

  async isActive(accountId: string): Promise<boolean> {
    return Boolean((await this.activeSubscription(accountId))?.active)
  }

  /** The paidTier block surfaced in GET /v1/me/verification. */
  async meBlock(accountId: string) {
    const row = await this.activeSubscription(accountId)
    const billing = this.billingBlock()
    return {
      active: row?.active ?? false,
      status: row?.status ?? null,
      entitlementSource: row?.entitlement_source ?? null,
      effectiveAt: row?.effective_at.toISOString() ?? null,
      expiresAt: row?.expires_at?.toISOString() ?? null,
      impersonationMonitoring: row?.active ?? false,
      billing,
    }
  }

  /**
   * Start enrolment. Fails closed (503) until P2 wires billing; when a
   * provider is available it returns a checkout URL and grants nothing —
   * the tier is granted only when P2 confirms payment via
   * confirmSubscription.
   */
  async enroll(accountId: string, input: Record<string, unknown>) {
    if (!this.billingEnabled || !this.billing.isAvailable()) throw billingUnavailable()
    const successUrl = typeof input.successUrl === 'string' ? input.successUrl : undefined
    const cancelUrl = typeof input.cancelUrl === 'string' ? input.cancelUrl : undefined
    const session = await this.billing.createCheckoutSession(accountId, {successUrl, cancelUrl})
    return {
      billingStatus: 'checkout_created',
      checkoutUrl: session.checkoutUrl,
      provider: this.billing.providerName,
      providerReference: session.providerReference,
    }
  }

  /**
   * P2 calls this when payment confirms (webhook / provider callback).
   * Idempotent on the provider reference hash: a replayed confirmation
   * returns the existing subscription instead of double-granting.
   */
  async confirmSubscription(
    accountId: string,
    providerName: string,
    providerReference: string,
    input: {effectiveAt?: Date; expiresAt?: Date | null},
  ) {
    const referenceHash = createHash('sha256').update(providerReference).digest('hex')
    const replay = await this.db
      .selectFrom('greenfield_verified_tier_subscriptions')
      .selectAll()
      .where('provider_reference_hash', '=', referenceHash)
      .executeTakeFirst()
    if (replay) return this.present(replay)
    const now = new Date()
    const effectiveAt = input.effectiveAt ?? now
    const existing = await this.db
      .selectFrom('greenfield_verified_tier_subscriptions')
      .select('revision')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_verified_tier_subscriptions')
        .values({
          account_id: accountId,
          status: 'active',
          entitlement_source: 'billing_provider',
          provider: providerName,
          provider_reference_hash: referenceHash,
          effective_at: effectiveAt,
          expires_at: input.expiresAt ?? null,
          revision: (existing?.revision ?? 0) + 1,
          created_at: now,
          updated_at: now,
        })
        .onConflict(oc =>
          oc.column('account_id').doUpdateSet({
            status: 'active',
            entitlement_source: 'billing_provider',
            provider: providerName,
            provider_reference_hash: referenceHash,
            effective_at: effectiveAt,
            expires_at: input.expiresAt ?? null,
            revision: (existing?.revision ?? 0) + 1,
            updated_at: now,
          }),
        )
        .execute()
      // No verification event here on purpose: greenfield_verification_events
      // requires a human actor_id, and a provider confirmation has none. The
      // durable record is the subscription row itself (provider +
      // provider_reference_hash, idempotent on the hash).
    })
    await this.invalidateAccount(accountId)
    const row = await this.activeSubscription(accountId)
    return this.present(row!)
  }

  /** Cancel: keeps benefits until expiry, cancels the provider side first. */
  async cancel(accountId: string, actorId: string) {
    const row = await this.activeSubscription(accountId)
    if (!row) notFound('Paid verified tier subscription not found')
    if (row.status === 'cancelled' || row.status === 'revoked') conflict(`Paid verified tier is already ${row.status}`)
    if (this.billingEnabled && this.billing.isAvailable() && row.entitlement_source === 'billing_provider') {
      await this.billing.cancelSubscription(accountId)
    }
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_verified_tier_subscriptions')
        .set({status: 'cancelled', revision: row.revision + 1, updated_at: now})
        .where('account_id', '=', accountId)
        .where('revision', '=', row.revision)
        .executeTakeFirstOrThrow()
      await this.insertEvent(trx as unknown as ModulaDb, {
        accountId,
        eventType: 'paid_tier_cancelled',
        from: row.status,
        to: 'cancelled',
        actorId,
        reason: null,
        metadata: {},
      })
    })
    await this.invalidateAccount(accountId)
    return this.meBlock(accountId)
  }

  /**
   * QA-only fixture grant (verificationQaReviewEnabled, refused in
   * production). Mirrors PremiumService.assignQaFixture: the admin route
   * requires an Idempotency-Key header and the grant is replay-safe.
   */
  async grantQaFixture(adminActorId: string, handle: string, input: Record<string, unknown>, idempotencyKey: string) {
    const normalized = handle.replace(/^@/, '').toLowerCase()
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select('account_id')
      .where(sqlLowerHandle(), '=', normalized)
      .executeTakeFirst()
    if (!account) notFound('Account not found')
    const status = String(input.status ?? 'active') as PaidTierStatus
    if (!['active', 'revoked'].includes(status)) invalid('status must be active or revoked')
    const now = new Date()
    const effectiveAt = parseDate(input.effectiveAt, now)
    const expiresAt = input.expiresAt == null ? null : parseDate(input.expiresAt)
    if (expiresAt && expiresAt <= effectiveAt) invalid('expiresAt must be after effectiveAt')
    const existing = await this.db
      .selectFrom('greenfield_verified_tier_subscriptions')
      .selectAll()
      .where('account_id', '=', account.account_id)
      .executeTakeFirst()
    // Replay-safe: the subscription upsert is idempotent and the audit event
    // carries a deterministic id derived from the idempotency key, so a
    // retried grant writes no duplicate event.
    const eventId = createHash('sha256').update(`paid_tier_qa:${account.account_id}:${idempotencyKey}`).digest('hex')
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_verified_tier_subscriptions')
        .values({
          account_id: account.account_id,
          status,
          entitlement_source: 'qa_fixture',
          provider: 'qa_fixture',
          provider_reference_hash: null,
          effective_at: effectiveAt,
          expires_at: expiresAt,
          revision: (existing?.revision ?? 0) + 1,
          created_at: existing?.created_at ?? now,
          updated_at: now,
        })
        .onConflict(oc =>
          oc.column('account_id').doUpdateSet({
            status,
            entitlement_source: 'qa_fixture',
            provider: 'qa_fixture',
            provider_reference_hash: null,
            effective_at: effectiveAt,
            expires_at: expiresAt,
            revision: (existing?.revision ?? 0) + 1,
            updated_at: now,
          }),
        )
        .execute()
      await this.insertEvent(
        trx as unknown as ModulaDb,
        {
          accountId: account.account_id,
          eventType: 'paid_tier_qa_granted',
          from: existing?.status ?? 'none',
          to: status,
          actorId: adminActorId,
          reason: null,
          metadata: {fixture: true, idempotencyKey},
        },
        eventId,
      )
    })
    await this.invalidateAccount(account.account_id)
    return this.meBlock(account.account_id)
  }

  private present(row: {account_id: string; status: string; entitlement_source: string; effective_at: Date; expires_at: Date | null; revision: number}) {
    return {
      accountId: row.account_id,
      status: row.status,
      entitlementSource: row.entitlement_source,
      effectiveAt: row.effective_at.toISOString(),
      expiresAt: row.expires_at?.toISOString() ?? null,
      revision: row.revision,
    }
  }

  private async insertEvent(
    db: ModulaDb,
    input: {accountId: string; eventType: string; from: string | null; to: string; actorId: string; reason: string | null; metadata: Record<string, unknown>},
    eventId?: string,
  ) {
    await db
      .insertInto('greenfield_verification_events')
      .values({
        event_id: eventId ?? uuidv7(),
        account_id: input.accountId,
        application_id: null,
        appeal_id: null,
        event_type: input.eventType,
        from_state: input.from,
        to_state: input.to,
        actor_id: input.actorId,
        reason: input.reason,
        audit_metadata: input.metadata,
        occurred_at: new Date(),
      })
      .onConflict(oc => oc.column('event_id').doNothing())
      .execute()
  }

  private async invalidateAccount(accountId: string) {
    const actors = await this.db.selectFrom('actors').select('id').where('account_id', '=', accountId).execute()
    invalidatePublicIdentity(actors.map(row => row.id))
    try { await evaluateBadgesForActor(this.db, `actor-${accountId}`) } catch { /* badge evaluation never blocks a verification change */ }
  }
}


function sqlLowerHandle() {
  return sql`lower(primary_handle)`
}

function parseDate(value: unknown, fallback?: Date) {
  if (value == null && fallback) return fallback
  const date = new Date(String(value ?? ''))
  if (Number.isNaN(date.getTime())) invalid('Invalid timestamp')
  return date
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}
function conflict(message: string): never {
  throw Object.assign(new Error(message), {code: 'CONFLICT'})
}
function notFound(message: string): never {
  throw Object.assign(new Error(message), {code: 'NOT_FOUND'})
}
