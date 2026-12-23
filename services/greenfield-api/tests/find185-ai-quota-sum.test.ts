import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {bucketStartFor, GreenfieldAIQuotaService, MONTHLY_BUDGET_WINDOW_SECONDS} from '../src/ai/quota-service.js'
import {AIProviderRuntimeRepository} from '../src/ai/runtime-repository.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

/**
 * Find 185, enforcement truth only (no Studio dashboard): consumption rows
 * are keyed by limit + bucket + unit + provider + model, so one limit used
 * through two providers or models holds several rows in one bucket.
 * consumedUnits used to read a single row, so preflight under-counted.
 */
describeIfDb('find 185 AI quota consumption sums every row in the bucket', () => {
  let db: ModulaDb
  let repository: AIProviderRuntimeRepository
  let quotas: GreenfieldAIQuotaService
  const suffix = randomUUID().slice(0, 8)

  const limitRow = async (limitId: string) =>
    db.selectFrom('ai_usage_limits').selectAll().where('limit_id', '=', limitId).executeTakeFirstOrThrow()

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    repository = new AIProviderRuntimeRepository(db)
    quotas = new GreenfieldAIQuotaService(db)
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('two providers in one bucket sum, and preflight sees the sum', async () => {
    const accountId = `find185-account-${suffix}`
    const moduleId = `digital.modula.find185-${suffix}`
    const limitId = await quotas.setLimit({
      scopeType: 'account',
      scopeId: accountId,
      limitKind: 'daily-input-units',
      unit: 'input-token',
      windowSeconds: 24 * 60 * 60,
      limitValue: 100,
    })
    const base = {accountId, moduleId, estimatedInputUnits: 10, requestedOutputUnits: 10}
    await quotas.recordUsage({
      ...base,
      providerId: 'provider:find185-a',
      modelId: 'model:find185-a',
      usage: {inputTokens: 60, outputTokens: 1},
    })
    await quotas.recordUsage({
      ...base,
      providerId: 'provider:find185-b',
      modelId: 'model:find185-b',
      usage: {inputTokens: 30, outputTokens: 1},
    })
    // The rows really are split, or this test proves nothing.
    const rows = await db.selectFrom('ai_quota_consumption').selectAll().where('limit_id', '=', limitId).execute()
    expect(rows).toHaveLength(2)
    const limit = await limitRow(limitId)
    const bucket = bucketStartFor(new Date(), limit.window_seconds)
    expect(await repository.consumedUnits(limit, bucket)).toBe(90)
    // Exactly to the limit still passes; one unit over is refused. Either
    // row alone (60 or 30) would have let the 11 through.
    await expect(quotas.assertWithinLimits({...base, estimatedInputUnits: 10})).resolves.toBeUndefined()
    await expect(quotas.assertWithinLimits({...base, estimatedInputUnits: 11})).rejects.toMatchObject({
      code: 'AI_QUOTA_EXCEEDED',
    })
  })

  it('monthly spend across models of one provider reaches the budget', async () => {
    const accountId = `find185-spend-${suffix}`
    const moduleId = `digital.modula.find185-spend-${suffix}`
    const limitId = await quotas.setLimit({
      scopeType: 'account',
      scopeId: accountId,
      limitKind: 'estimated-spend',
      unit: 'minor-currency-unit',
      windowSeconds: MONTHLY_BUDGET_WINDOW_SECONDS,
      limitValue: 100,
    })
    const base = {accountId, moduleId, providerId: 'provider:find185-a', estimatedInputUnits: 10, requestedOutputUnits: 10}
    await quotas.recordUsage({...base, modelId: 'model:find185-a', usage: {inputTokens: 1, outputTokens: 1, providerCostMinorUnits: 60, currency: 'USD'}})
    await expect(quotas.assertWithinLimits({...base, modelId: 'model:find185-a'})).resolves.toBeUndefined()
    await quotas.recordUsage({...base, modelId: 'model:find185-a2', usage: {inputTokens: 1, outputTokens: 1, providerCostMinorUnits: 40, currency: 'USD'}})
    const limit = await limitRow(limitId)
    expect(await repository.consumedUnits(limit, bucketStartFor(new Date(), limit.window_seconds))).toBe(100)
    await expect(quotas.assertWithinLimits({...base, modelId: 'model:find185-a'})).rejects.toMatchObject({
      code: 'AI_QUOTA_EXCEEDED',
    })
  })

  it('single row unchanged, empty bucket is zero, other buckets and limits stay out', async () => {
    const accountId = `find185-single-${suffix}`
    const limitId = await quotas.setLimit({
      scopeType: 'account',
      scopeId: accountId,
      limitKind: 'daily-input-units',
      unit: 'input-token',
      windowSeconds: 24 * 60 * 60,
      limitValue: 1000,
    })
    const otherId = await quotas.setLimit({
      scopeType: 'account',
      scopeId: `${accountId}-other`,
      limitKind: 'daily-input-units',
      unit: 'input-token',
      windowSeconds: 24 * 60 * 60,
      limitValue: 1000,
    })
    const limit = await limitRow(limitId)
    const bucket = bucketStartFor(new Date(), limit.window_seconds)
    expect(await repository.consumedUnits(limit, bucket)).toBe(0)
    const end = new Date(bucket.getTime() + 24 * 60 * 60 * 1000)
    await repository.consumeQuota({limit, units: 42, bucketStart: bucket, bucketEnd: end, providerId: 'provider:find185-a', modelId: 'model:find185-a'})
    expect(await repository.consumedUnits(limit, bucket)).toBe(42)
    // Yesterday's row and another limit's row in the same bucket do not leak in.
    const yesterday = new Date(bucket.getTime() - 24 * 60 * 60 * 1000)
    await repository.consumeQuota({limit, units: 500, bucketStart: yesterday, bucketEnd: bucket, providerId: 'provider:find185-a', modelId: 'model:find185-a'})
    await repository.consumeQuota({limit: await limitRow(otherId), units: 700, bucketStart: bucket, bucketEnd: end, providerId: 'provider:find185-a', modelId: 'model:find185-a'})
    expect(await repository.consumedUnits(limit, bucket)).toBe(42)
    expect(await repository.consumedUnits(limit, yesterday)).toBe(500)
  })

  it('rows recorded under a limit id\'s old unit are not counted as the new unit', async () => {
    const accountId = `find185-unit-${suffix}`
    const limitId = await quotas.setLimit({
      scopeType: 'account',
      scopeId: accountId,
      limitKind: 'daily-input-units',
      unit: 'input-token',
      windowSeconds: 24 * 60 * 60,
      limitValue: 1000,
    })
    const limit = await limitRow(limitId)
    const bucket = bucketStartFor(new Date(), limit.window_seconds)
    await db
      .insertInto('ai_quota_consumption')
      .values({
        consumption_id: `ai-quota-find185-${randomUUID()}`,
        limit_id: limitId,
        scope_type: 'account',
        scope_id: accountId,
        provider_id: 'provider:find185-a',
        model_id: 'model:find185-a',
        bucket_start: bucket,
        bucket_end: new Date(bucket.getTime() + 24 * 60 * 60 * 1000),
        unit: 'output-token',
        consumed_units: 999,
        request_count: 1,
        currency: null,
        updated_at: new Date(),
      })
      .execute()
    expect(await repository.consumedUnits(limit, bucket)).toBe(0)
  })

  it('BIGINT sums come back as a number, not a concatenated string', async () => {
    const accountId = `find185-big-${suffix}`
    const limitId = await quotas.setLimit({
      scopeType: 'account',
      scopeId: accountId,
      limitKind: 'daily-input-units',
      unit: 'input-token',
      windowSeconds: 24 * 60 * 60,
      limitValue: 10_000_000_000,
    })
    const limit = await limitRow(limitId)
    const bucket = bucketStartFor(new Date(), limit.window_seconds)
    const end = new Date(bucket.getTime() + 24 * 60 * 60 * 1000)
    await repository.consumeQuota({limit, units: 3_000_000_000, bucketStart: bucket, bucketEnd: end, providerId: 'provider:find185-a', modelId: 'model:find185-a'})
    await repository.consumeQuota({limit, units: 2_500_000_000, bucketStart: bucket, bucketEnd: end, providerId: 'provider:find185-b', modelId: 'model:find185-b'})
    const total = await repository.consumedUnits(limit, bucket)
    expect(typeof total).toBe('number')
    expect(total).toBe(5_500_000_000)
  })
})
