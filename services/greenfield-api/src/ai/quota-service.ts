import type {GreenfieldAIUsageUnits} from '@modula/greenfield-contracts'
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

  constructor(db: ModulaDb) {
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
