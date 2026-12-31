import type {GreenfieldAIUsageUnits} from '@modula/greenfield-contracts'
import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {ProviderExecutionError} from './providers/contract.js'
import {AIProviderRuntimeRepository, normalizeUsageUnits, type SetAIUsageLimitInput} from './runtime-repository.js'

/**
 * A quota window of this length (30 days) is a calendar-month budget, not a
 * rolling 30 days: see bucketStartFor. Single source of truth for the
 * monthly budget window; account-preferences.ts imports it.
 */
export const MONTHLY_BUDGET_WINDOW_SECONDS = 30 * 24 * 60 * 60

export type AIQuotaEvaluationInput = {
  accountId: string
  moduleId: string
  installationId?: string | null
  providerId?: string | null
  modelId?: string | null
  estimatedInputUnits: number
  requestedOutputUnits: number
}

export class GreenfieldAIQuotaService {
  private readonly repository: AIProviderRuntimeRepository

  constructor(private readonly db: ModulaDb) {
    this.repository = new AIProviderRuntimeRepository(db)
  }

  setLimit(input: SetAIUsageLimitInput): Promise<string> {
    return this.repository.setUsageLimit(input)
  }

  async assertWithinLimits(input: AIQuotaEvaluationInput): Promise<void> {
    const limits = await this.repository.activeLimits(input)
    const now = new Date()
    for (const limit of limits) {
      // A monthly spend budget is a spend-so-far gate: the cost of the
      // upcoming call is unknowable before it runs, so the call is refused
      // when accrued spend already meets the budget. Cost accrues post-call
      // in recordUsage from the model's pricing metadata.
      if (limit.limit_kind === 'estimated-spend') {
        const bucketStart = bucketStartFor(now, limit.window_seconds)
        const consumed = await this.repository.consumedUnits(limit, bucketStart)
        if (Number(consumed) >= Number(limit.limit_value)) {
          throw new ProviderExecutionError(
            'AI_QUOTA_EXCEEDED',
            `AI monthly spend budget exceeded: ${limit.limit_kind}`,
            false,
          )
        }
        continue
      }
      const units = unitsForPreflight(limit.limit_kind, limit.unit, input)
      if (units === undefined) continue
      const bucketStart = bucketStartFor(now, limit.window_seconds)
      const consumed = await this.repository.consumedUnits(limit, bucketStart)
      // pg returns int8 columns as strings: coerce before arithmetic, or
      // "463" + 10 concatenates to "46310" and compares lexicographically
      // against the limit (P16 daily limits exposed this).
      if (units > Number(limit.limit_value) || Number(consumed) + units > Number(limit.limit_value)) {
        throw new ProviderExecutionError(
          limit.limit_kind === 'concurrent-executions' ? 'AI_CONCURRENCY_LIMIT' : 'AI_QUOTA_EXCEEDED',
          `AI quota exceeded: ${limit.limit_kind}`,
          false,
        )
      }
    }
  }

  async recordUsage(input: AIQuotaEvaluationInput & {usage: GreenfieldAIUsageUnits}): Promise<void> {
    const limits = await this.repository.activeLimits(input)
    const now = new Date()
    const usage = normalizeUsageUnits(input.usage)
    for (const limit of limits) {
      const units = unitsForUsage(limit.unit, usage)
      if (units === undefined || units <= 0) continue
      const bucketStart = bucketStartFor(now, limit.window_seconds)
      await this.repository.consumeQuota({
        limit,
        units,
        bucketStart,
        bucketEnd: bucketEndFor(now, limit.window_seconds),
        providerId: input.providerId,
        modelId: input.modelId,
        currency: usage.currency,
      })
    }
  }
  /**
   * Find 185: your own AI quota, usage against limit, with the ratio
   * named before it bites.
   *
   * Only limits this service actually enforces, and only the caller's
   * own account-scope rows. Module, platform, provider, model and
   * installation limits are not account-scope counters, so
   * showing their usage to one account would show other people's, and
   * splitting it per account is impossible because consumption rows do
   * not record who consumed. They are named as unavailable instead.
   *
   * A concurrent-executions row is omitted for a different reason: the
   * preflight has no unit for it, so it enforces nothing, and a headroom
   * bar for it would be decoration. A single-request-size row is
   * enforced, but per request and never metered into a bucket, so it
   * reports its limit with usage null rather than a made-up zero.
   *
   * Alerts here are derived state at read time (80%, 95%, exhausted,
   * exceeded), not delivered notifications: no cooldown, subscription
   * or delivery machinery exists, and this does not pretend otherwise.
   * The denied count is real — the request ledger records every request
   * the quota preflight refused — but the ledger does not record which
   * limit refused it, so it is reported once for the account and never
   * attributed to a row it may not belong to.
   */
  async accountQuotaSummary(accountId: string, now = new Date()): Promise<AIQuotaSummary> {
    const rows = await this.db
      .selectFrom('ai_usage_limits')
      .selectAll()
      .where('enabled', '=', true)
      .where('scope_type', '=', 'account')
      .where('scope_id', '=', accountId)
      .orderBy('limit_kind')
      .orderBy('limit_id')
      .execute()

    const limits: AIQuotaLimitSummary[] = []
    for (const limit of rows) {
      const metering = meteringFor(limit.limit_kind, limit.unit)
      if (!metering) continue
      const limitValue = Number(limit.limit_value)
      const base = {
        limitId: limit.limit_id,
        capability: 'ai' as const,
        limitKind: limit.limit_kind,
        unit: limit.unit,
        windowSeconds: Number(limit.window_seconds),
        limit: limitValue,
      }
      if (metering === 'per-request') {
        limits.push({
          ...base, metering, usage: null, headroom: null, ratio: null, state: 'per-request',
          bucketStart: null, bucketEnd: null, currencies: [], recentBuckets: [],
        })
        continue
      }
      const bucketStart = bucketStartFor(now, limit.window_seconds)
      const usage = await this.repository.consumedUnits(limit, bucketStart)
      const recentBuckets = await this.recentBuckets(limit.limit_id, limit.unit, now)
      limits.push({
        ...base,
        metering,
        usage,
        headroom: Math.max(0, limitValue - usage),
        ratio: limitValue > 0 ? usage / limitValue : null,
        state: quotaState(usage, limitValue),
        bucketStart: bucketStart.toISOString(),
        bucketEnd: bucketEndFor(now, limit.window_seconds).toISOString(),
        currencies: recentBuckets.find(bucket => bucket.bucketStart === bucketStart.toISOString())?.currencies ?? [],
        recentBuckets,
      })
    }

    return {
      generatedAt: now.toISOString(),
      bucketTimezone: 'UTC',
      limits,
      alerts: limits
        .filter(limit => limit.state !== 'ok' && limit.state !== 'per-request')
        .map(limit => ({
          limitId: limit.limitId, capability: limit.capability, limitKind: limit.limitKind,
          unit: limit.unit, state: limit.state, ratio: limit.ratio,
          threshold: limit.state === 'warning' ? QUOTA_WARNING_RATIO : limit.state === 'critical' ? QUOTA_CRITICAL_RATIO : 1,
        })),
      deniedRequests: await this.deniedRequests(accountId, now),
      sharedLimits: {
        usageAvailable: false,
        reason: 'Module, platform, provider, model and installation limits are not account-scope counters and have no per-account split, so their usage is not shown to one account.',
      },
      alertDeliveryAvailable: false,
    }
  }

  /**
   * The most recent buckets that recorded usage, newest first. Buckets
   * with no recorded usage are absent rather than zero-filled: the
   * counter cannot tell "nothing happened" from "nothing was recorded",
   * and a flat line would claim the first. Rows are summed across
   * providers and models, exactly as enforcement sums them, and the
   * currencies present are named because a spend bucket can hold more
   * than one and the limit does not say which it is in.
   */
  private async recentBuckets(limitId: string, unit: string, now: Date): Promise<AIQuotaBucketSummary[]> {
    const result = await sql<{
      bucket_start: Date; bucket_end: Date; usage: string; request_count: string; currencies: string[] | null
    }>`
      SELECT bucket_start, max(bucket_end) AS bucket_end,
             coalesce(sum(consumed_units), 0)::text AS usage,
             coalesce(sum(request_count), 0)::text AS request_count,
             array_remove(array_agg(DISTINCT currency), NULL) AS currencies
      FROM ai_quota_consumption
      WHERE limit_id = ${limitId} AND unit = ${unit} AND bucket_start <= ${now}
      GROUP BY bucket_start
      ORDER BY bucket_start DESC
      LIMIT 12
    `.execute(this.db)
    return result.rows.map(row => ({
      bucketStart: new Date(row.bucket_start).toISOString(),
      bucketEnd: new Date(row.bucket_end).toISOString(),
      usage: Number(row.usage),
      requestCount: Number(row.request_count),
      currencies: [...(row.currencies ?? [])].sort(),
    }))
  }

  private async deniedRequests(accountId: string, now: Date): Promise<AIQuotaSummary['deniedRequests']> {
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000)
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
    const result = await sql<{last_24_hours: string; last_30_days: string; last_denied_at: Date | null}>`
      SELECT count(*) FILTER (WHERE created_at >= ${dayAgo})::text AS last_24_hours,
             count(*) FILTER (WHERE created_at >= ${thirtyDaysAgo})::text AS last_30_days,
             max(created_at) AS last_denied_at
      FROM greenfield_ai_request_ledger
      WHERE account_id = ${accountId} AND status = 'denied' AND failure_code = 'AI_QUOTA_EXCEEDED'
        AND created_at <= ${now}
    `.execute(this.db)
    const row = result.rows[0]
    return {
      last24Hours: Number(row?.last_24_hours ?? 0),
      last30Days: Number(row?.last_30_days ?? 0),
      lastDeniedAt: row?.last_denied_at ? new Date(row.last_denied_at).toISOString() : null,
      attributedToLimit: false,
    }
  }
}

export const QUOTA_WARNING_RATIO = 0.8
export const QUOTA_CRITICAL_RATIO = 0.95

export type AIQuotaState = 'ok' | 'warning' | 'critical' | 'exhausted' | 'exceeded' | 'per-request'

export type AIQuotaBucketSummary = {
  bucketStart: string
  bucketEnd: string
  usage: number
  requestCount: number
  currencies: string[]
}

export type AIQuotaLimitSummary = {
  limitId: string
  capability: 'ai'
  limitKind: string
  unit: string
  windowSeconds: number
  limit: number
  metering: 'bucket' | 'per-request'
  usage: number | null
  headroom: number | null
  ratio: number | null
  state: AIQuotaState
  bucketStart: string | null
  bucketEnd: string | null
  currencies: string[]
  recentBuckets: AIQuotaBucketSummary[]
}

export type AIQuotaSummary = {
  generatedAt: string
  bucketTimezone: 'UTC'
  limits: AIQuotaLimitSummary[]
  alerts: Array<{
    limitId: string; capability: 'ai'; limitKind: string; unit: string
    state: AIQuotaState; ratio: number | null; threshold: number
  }>
  deniedRequests: {last24Hours: number; last30Days: number; lastDeniedAt: string | null; attributedToLimit: false}
  sharedLimits: {usageAvailable: false; reason: string}
  alertDeliveryAvailable: false
}

/**
 * Which limit rows the preflight above actually enforces, and how.
 * Keep this beside `unitsForPreflight`: a kind/unit pair that function
 * does not answer for is not enforced, whatever the row says.
 * Estimated spend is checked on its own branch for any unit.
 */
function meteringFor(limitKind: string, unit: string): 'bucket' | 'per-request' | null {
  if (limitKind === 'estimated-spend') return 'bucket'
  if (limitKind === 'single-request-size' && unit === 'context-byte') return 'per-request'
  if (limitKind === 'requests-per-minute' && unit === 'request') return 'bucket'
  if (limitKind === 'daily-input-units' && unit === 'input-token') return 'bucket'
  if (limitKind === 'daily-output-units' && unit === 'output-token') return 'bucket'
  return null
}

function quotaState(usage: number, limit: number): AIQuotaState {
  if (usage > limit) return 'exceeded'
  if (usage >= limit) return 'exhausted'
  if (limit > 0 && usage / limit >= QUOTA_CRITICAL_RATIO) return 'critical'
  if (limit > 0 && usage / limit >= QUOTA_WARNING_RATIO) return 'warning'
  return 'ok'
}

function unitsForPreflight(
  limitKind: string,
  unit: string,
  input: AIQuotaEvaluationInput,
): number | undefined {
  if (limitKind === 'requests-per-minute' && unit === 'request') return 1
  if (limitKind === 'single-request-size' && unit === 'context-byte') return input.estimatedInputUnits
  if (limitKind === 'daily-input-units' && unit === 'input-token') return input.estimatedInputUnits
  if (limitKind === 'daily-output-units' && unit === 'output-token') return input.requestedOutputUnits
  return undefined
}

function unitsForUsage(unit: string, usage: GreenfieldAIUsageUnits): number | undefined {
  if (unit === 'request') return 1
  if (unit === 'input-token') return usage.inputTokens
  if (unit === 'output-token') return usage.outputTokens
  if (unit === 'minor-currency-unit') return usage.providerCostMinorUnits
  return undefined
}

/**
 * Start of the quota bucket `now` falls in. Daily-or-longer windows used to
 * bucket everything to today 00:00 UTC, which made a 30-day "monthly"
 * budget count only today's spend (~30x under-enforcement, review F3).
 * Windows of a month or longer now bucket to the UTC calendar-month start,
 * so the monthly budget counts the whole month's spend. UTC is the existing
 * bucket convention and no account timezone exists in the quota system, so
 * there is no per-account month boundary to honour. Shorter windows are
 * unchanged: >= 1 day buckets to today 00:00 UTC, sub-day windows align to
 * their own length.
 */
export function bucketStartFor(now: Date, windowSeconds: number): Date {
  if (windowSeconds >= MONTHLY_BUDGET_WINDOW_SECONDS) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  }
  if (windowSeconds >= 86_400) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  }
  const bucketMs = windowSeconds * 1000
  return new Date(Math.floor(now.getTime() / bucketMs) * bucketMs)
}

/**
 * End of the quota bucket `now` falls in. For a calendar-month bucket this
 * is the first of the next month -- not start + 30 days, which would spill
 * into the following month for February (28 days) and overlap its bucket.
 */
export function bucketEndFor(now: Date, windowSeconds: number): Date {
  if (windowSeconds >= MONTHLY_BUDGET_WINDOW_SECONDS) {
    const start = bucketStartFor(now, windowSeconds)
    return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
  }
  const start = bucketStartFor(now, windowSeconds)
  return new Date(start.getTime() + windowSeconds * 1000)
}
