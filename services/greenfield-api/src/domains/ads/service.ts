/**
 * Ads service (Monetisation Programme §2.2/2.3, Phase M3).
 *
 * The platform ad bridge: the runtime calls fillSlot for a declared
 * slot and reportEvent for the impression/click. The bridge serves
 * declared slots only — an undeclared slot id never fills, whatever
 * the caller asks for — and a contribution can never load its own ad
 * SDK or arbitrary network: the only ad source is the AdProvider.
 *
 * Money rules, enforced here (not in the routes):
 * - A fill is a priced reservation: the impression/click values are
 *   fixed at fill time from the house rate card, so a rate change
 *   never rewrites history.
 * - Settlement is the publisher's 70% share (D-A1) of the fill's
 *   value, written into the append-only creator ledger with source
 *   'ad' and the report id as source_reference. A replayed report
 *   settles once: the report itself is unique per (fill, event,
 *   viewer) and the ledger insert is idempotent on
 *   (source, source_reference).
 * - The earning goes to the publisher's owner account
 *   (greenfield_publisher_owners, owner_type ACCOUNT). A publisher
 *   with no owner account settles nothing — the report is recorded
 *   with settlement skipped, never fabricated. A publisher cannot
 *   earn from their own ad events.
 * - The platform's 30% share is implicit (gross minus the publisher
 *   earning), exactly as P2 settles only the creator share.
 *
 * Catalogue placement is never for sale (P18): this domain serves
 * ads inside contributions only. Nothing here buys catalogue rank.
 */
import {randomUUID} from 'node:crypto'
import type {Transaction} from 'kysely'
import {
  monetisationModeOf,
  normalizeMonetisationDeclaration,
  type GreenfieldModuleMonetisation,
} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {ADS_FILL_TTL_MS, adsShareOf, type AdEventKind, type AdFormat, type AdsConfig} from './config.js'
import {createAdProvider} from './providers/index.js'
import type {AdProvider} from './providers/types.js'

type DbTransaction = Transaction<Database>

export type AdsRequestContext = {
  requestId?: string | null
  correlationId?: string | null
}

type ReleaseRow = {
  release_id: string
  publisher_id: string
  monetisation_mode: string
  monetisation_json: unknown
}
type FillRow = Database['greenfield_ad_fills']
type ReportRow = Database['greenfield_ad_reports']

const MODULE_ID_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const SLOT_ID_PATTERN = /^[a-z][a-z0-9-]{1,79}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The declared ad slot for a slot id, or null when the declaration
 * does not serve it. Pure: unit-tested without a database. The bridge
 * serves declared slots only — an undeclared slot id never fills.
 */
export function declaredAdSlot(
  declaration: GreenfieldModuleMonetisation | null | undefined,
  slotId: string,
): {id: string; format: AdFormat; placement?: string} | null {
  const normalized = normalizeMonetisationDeclaration(declaration)
  if (normalized.mode !== 'ads' && normalized.mode !== 'ads+premium') return null
  const slot = normalized.ads?.slots.find(candidate => candidate.id === slotId)
  if (!slot) return null
  return {
    id: slot.id,
    format: slot.format,
    ...(slot.placement !== undefined ? {placement: slot.placement} : {}),
  }
}

export class AdsService {
  private readonly provider: AdProvider

  constructor(
    private readonly db: ModulaDb,
    private readonly config: AdsConfig,
    provider?: AdProvider,
  ) {
    this.provider = provider ?? createAdProvider(config)
  }

  // MARK: Status

  status() {
    return {
      adsEnabled: this.config.enabled,
      provider: this.config.provider,
      providerConfigured: this.provider.configured,
      creatorShare: this.config.creatorShare,
      currency: this.config.currency,
      rateCard: this.config.rateCard,
    }
  }

  // MARK: Fill (the ad bridge)

  async fillSlot(
    accountId: string,
    input: {moduleId?: unknown; slotId?: unknown},
    context: AdsRequestContext = {},
  ) {
    this.requireAdsEnabled()
    const moduleId = validateModuleId(input.moduleId)
    const slotId = validateSlotId(input.slotId)
    const release = await this.latestPublishedRelease(moduleId)
    if (!release) throw domainError('NOT_FOUND', 'Product not found or not published')
    const declaration = isRecord(release.monetisation_json)
      ? (release.monetisation_json as GreenfieldModuleMonetisation)
      : null
    const slot = declaredAdSlot(declaration, slotId)
    if (!slot) {
      if (monetisationModeOf(declaration) !== 'ads' && monetisationModeOf(declaration) !== 'ads+premium') {
        throw domainError('CONFLICT', 'This product does not declare ads')
      }
      throw domainError('VALIDATION_FAILED', `Ad slot ${slotId} is not declared for this product`)
    }
    const filled = await this.provider.fill({
      moduleId,
      slotId,
      format: slot.format,
      placement: slot.placement ?? null,
    })
    if (!filled) {
      return {filled: false, moduleId, slotId, fill: null, reason: 'no_inventory'}
    }
    const now = new Date()
    const fillId = `fill-${randomUUID()}`
    const expiresAt = new Date(now.getTime() + ADS_FILL_TTL_MS)
    await this.db.insertInto('greenfield_ad_fills').values({
      fill_id: fillId,
      module_id: moduleId,
      release_id: release.release_id,
      publisher_id: release.publisher_id,
      slot_id: slotId,
      format: slot.format,
      campaign_id: filled.campaignId,
      creative: filled.creative,
      value_impression_minor: filled.valueImpressionMinor,
      value_click_minor: filled.valueClickMinor,
      account_id: accountId,
      expires_at: expiresAt,
      created_at: now,
    }).execute()
    await this.publish(this.db, {
      eventType: 'ads.fill-served',
      aggregateType: 'adFill',
      aggregateId: fillId,
      actorId: null,
      accountId,
      visibility: 'internal',
      payload: {fillId, moduleId, slotId, format: slot.format, campaignId: filled.campaignId},
      context,
    })
    return {
      filled: true,
      moduleId,
      slotId,
      fill: {
        fillId,
        moduleId,
        slotId,
        format: slot.format,
        campaignId: filled.campaignId,
        creative: filled.creative,
        valueImpressionMinor: filled.valueImpressionMinor,
        valueClickMinor: filled.valueClickMinor,
        expiresAt: expiresAt.toISOString(),
      },
      reason: null,
    }
  }

  // MARK: Report + settle

  async reportEvent(
    accountId: string,
    input: {fillId?: unknown; event?: unknown},
    context: AdsRequestContext = {},
  ) {
    this.requireAdsEnabled()
    if (typeof input.fillId !== 'string' || input.fillId.length === 0 || input.fillId.length > 128) {
      throw domainError('VALIDATION_FAILED', 'fillId is required')
    }
    const fillId = input.fillId
    if (input.event !== 'impression' && input.event !== 'click') {
      throw domainError('VALIDATION_FAILED', 'event must be impression or click')
    }
    const event: AdEventKind = input.event
    const fill = await this.db.selectFrom('greenfield_ad_fills').selectAll().where('fill_id', '=', fillId).executeTakeFirst()
    if (!fill) throw domainError('NOT_FOUND', 'Fill not found')
    if (fill.account_id !== accountId) throw domainError('FORBIDDEN', 'This fill belongs to another account')
    if (fill.expires_at.getTime() < Date.now()) throw domainError('CONFLICT', 'Fill expired')
    const actorId = await this.actorIdForAccount(this.db, accountId)
    const now = new Date()
    const reportId = `adrep-${randomUUID()}`
    const gross = event === 'impression' ? Number(fill.value_impression_minor) : Number(fill.value_click_minor)
    const settled = await this.db.transaction().execute(async trx => {
      // Idempotent: the same fill + event + viewer reports once. A
      // replayed report returns the original instead of settling twice.
      const inserted = await trx.insertInto('greenfield_ad_reports').values({
        report_id: reportId,
        fill_id: fillId,
        module_id: fill.module_id,
        slot_id: fill.slot_id,
        event,
        account_id: accountId,
        gross_minor: gross,
        currency: this.config.currency,
        settlement_status: 'skipped',
        settlement_reason: null,
        earning_minor: 0,
        publisher_account_id: null,
        reported_at: now,
        created_at: now,
      }).onConflict(oc => oc.columns(['fill_id', 'event', 'account_id']).doNothing()).returningAll().executeTakeFirst()
      if (!inserted) {
        const existing = await trx.selectFrom('greenfield_ad_reports').selectAll()
          .where('fill_id', '=', fillId).where('event', '=', event).where('account_id', '=', accountId)
          .executeTakeFirstOrThrow()
        return {report: existing, duplicate: true}
      }
      const settlement = await this.settleReport(trx, inserted, fill, gross, actorId, now, context)
      await trx.updateTable('greenfield_ad_reports').set({
        settlement_status: settlement.status,
        settlement_reason: settlement.reason,
        earning_minor: settlement.earningMinor,
        publisher_account_id: settlement.publisherAccountId,
      }).where('report_id', '=', reportId).execute()
      const report = await trx.selectFrom('greenfield_ad_reports').selectAll()
        .where('report_id', '=', reportId).executeTakeFirstOrThrow()
      return {report, duplicate: false}
    })
    return {
      report: this.reportDto(settled.report),
      duplicate: settled.duplicate,
    }
  }

  // MARK: Internals

  private requireAdsEnabled(): void {
    if (!this.config.enabled) throw domainError('CAPABILITY_DISABLED', 'Ads are not enabled yet')
    if (!this.provider.configured) throw domainError('CAPABILITY_DISABLED', 'No ad provider is serving inventory yet')
  }

  /**
   * The latest published stable release for a product: the release
   * whose stored monetisation declaration the bridge enforces. The
   * stored declaration is the authority — clients never trust the
   * package's self-report.
   */
  private async latestPublishedRelease(moduleId: string): Promise<ReleaseRow | null> {
    const row = await this.db.selectFrom('greenfield_module_releases')
      .select(['release_id', 'publisher_id', 'monetisation_mode', 'monetisation_json'])
      .where('module_id', '=', moduleId)
      .where('release_state', '=', 'published')
      .where('release_channel', '=', 'stable')
      .where('published_at', 'is not', null)
      .orderBy('published_at', 'desc')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  /** The publisher's owner account: the ledger account ad earnings credit. Earliest owner wins. */
  private async publisherOwnerAccountId(
    db: ModulaDb | DbTransaction,
    publisherId: string,
  ): Promise<string | null> {
    const row = await db.selectFrom('greenfield_publisher_owners').select('account_id')
      .where('publisher_id', '=', publisherId)
      .where('owner_type', '=', 'ACCOUNT')
      .where('account_id', 'is not', null)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()
    return row?.account_id ?? null
  }

  private async actorIdForAccount(db: ModulaDb | DbTransaction, accountId: string): Promise<string | null> {
    const actor = await db.selectFrom('actors').select('id')
      .where('account_id', '=', accountId).where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc').executeTakeFirst()
    return actor?.id ?? null
  }

  /**
   * Settle one report: the publisher's 70% share of the fill's value
   * into the append-only ledger. Idempotent on (source,
   * source_reference). A report that cannot settle is recorded with
   * settlement skipped and a reason — never fabricated.
   */
  private async settleReport(
    trx: DbTransaction,
    report: ReportRow,
    fill: FillRow,
    gross: number,
    actorId: string | null,
    now: Date,
    context: AdsRequestContext,
  ): Promise<{status: 'settled' | 'skipped'; reason: string | null; earningMinor: number; publisherAccountId: string | null}> {
    const ownerAccountId = await this.publisherOwnerAccountId(trx, fill.publisher_id)
    if (!ownerAccountId) {
      return {status: 'skipped', reason: 'no publisher owner account', earningMinor: 0, publisherAccountId: null}
    }
    if (ownerAccountId === report.account_id) {
      return {status: 'skipped', reason: 'publisher cannot earn from their own ad events', earningMinor: 0, publisherAccountId: ownerAccountId}
    }
    const earning = adsShareOf(gross, this.config.creatorShare)
    if (earning <= 0) {
      return {status: 'skipped', reason: 'earning below one minor unit', earningMinor: 0, publisherAccountId: ownerAccountId}
    }
    await trx.insertInto('greenfield_creator_ledger_entries').values({
      entry_id: `entry-${randomUUID()}`,
      account_id: ownerAccountId,
      entry_kind: 'earning',
      amount_minor: earning,
      currency: this.config.currency,
      description: `Ad ${report.event} revenue (${report.report_id})`.slice(0, 280),
      source: 'ad',
      source_reference: report.report_id,
      occurred_at: now,
      created_at: now,
    }).onConflict(oc => oc.columns(['source', 'source_reference']).doNothing()).execute()
    await new AuditRepository(trx).append(
      'ads.report-settled',
      {grossMinor: gross, earningMinor: earning, event: report.event, moduleId: fill.module_id, slotId: fill.slot_id},
      {type: 'adReport', id: report.report_id, actorId},
      auditContext(context, ownerAccountId),
    )
    await this.publish(trx, {
      eventType: 'ads.report-settled',
      aggregateType: 'adReport',
      aggregateId: report.report_id,
      actorId,
      accountId: ownerAccountId,
      visibility: 'private',
      payload: {reportId: report.report_id, fillId: fill.fill_id, moduleId: fill.module_id, slotId: fill.slot_id, event: report.event, grossMinor: gross, earningMinor: earning},
      context,
    })
    return {status: 'settled', reason: null, earningMinor: earning, publisherAccountId: ownerAccountId}
  }

  private async publish(
    db: ModulaDb | DbTransaction,
    input: {
      eventType: string
      aggregateType: string
      aggregateId: string
      actorId?: string | null
      accountId: string
      visibility: 'public' | 'private' | 'internal'
      payload: Record<string, unknown>
      context: AdsRequestContext
    },
  ): Promise<void> {
    await new GreenfieldEventBus(db).publish({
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
      metadata: {source: 'greenfield.ads'},
    })
  }

  private reportDto(row: ReportRow) {
    return {
      reportId: row.report_id,
      fillId: row.fill_id,
      moduleId: row.module_id,
      slotId: row.slot_id,
      event: row.event,
      grossMinor: Number(row.gross_minor),
      currency: row.currency,
      settlementStatus: row.settlement_status,
      settlementReason: row.settlement_reason,
      earningMinor: Number(row.earning_minor),
      publisherAccountId: row.publisher_account_id,
      reportedAt: row.reported_at.toISOString(),
    }
  }
}

function validateModuleId(value: unknown): string {
  if (typeof value !== 'string' || !MODULE_ID_PATTERN.test(value)) {
    throw domainError('VALIDATION_FAILED', 'moduleId must be a dotted module id (e.g. digital.modula.vault-notes)')
  }
  return value
}

function validateSlotId(value: unknown): string {
  if (typeof value !== 'string' || !SLOT_ID_PATTERN.test(value)) {
    throw domainError('VALIDATION_FAILED', 'slotId must be a lowercase slug (a-z, 0-9, hyphens), 1..80 characters')
  }
  return value
}

function auditContext(context: AdsRequestContext, accountId: string) {
  return {accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null}
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}
