import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import Fastify from 'fastify'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  API_DEPRECATIONS,
  applyDeprecationHeaders,
  REGISTRY_RELEASE_ARTIFACT_DEPRECATION,
  registerApiDeprecationRoutes,
} from '../src/app/api-deprecations.js'
import {bucketEndFor, bucketStartFor, GreenfieldAIQuotaService, MONTHLY_BUDGET_WINDOW_SECONDS} from '../src/ai/quota-service.js'
import {AIProviderRuntimeRepository} from '../src/ai/runtime-repository.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('find 201 API deprecations', () => {
  it('lists the one real deprecated route, with no invented dates', async () => {
    const app = Fastify()
    await registerApiDeprecationRoutes(app, {profileConfig: {}})
    const list = await app.inject({method: 'GET', url: '/v1/api/deprecations'})
    expect(list.statusCode).toBe(200)
    const deprecations = list.json().data.deprecations
    expect(deprecations).toHaveLength(1)
    expect(deprecations[0]).toMatchObject({
      id: 'registry-release-artifact',
      url: '/v1/api/deprecations/registry-release-artifact',
      method: 'GET',
      path: '/v1/registry/releases/:releaseId/artifact',
      status: 'deprecated',
      deprecatedSince: null,
      sunset: null,
      sunsetScheduled: false,
      successor: {method: 'GET', path: '/v1/registry/artifacts/:sha256', relation: 'successor-version'},
      usage: {available: false},
    })
    expect(deprecations[0].migration.join(' ')).toContain('packageDigest')

    const one = await app.inject({method: 'GET', url: deprecations[0].url})
    expect(one.statusCode).toBe(200)
    expect(one.json().data.id).toBe('registry-release-artifact')

    const missing = await app.inject({method: 'GET', url: '/v1/api/deprecations/made-up'})
    expect(missing.statusCode).toBe(404)
    expect(missing.json().ok).toBe(false)
    await app.close()
  })

  it('stamps error responses too, and never a Sunset header', async () => {
    const app = Fastify()
    app.get('/gone', async (_request, reply) => {
      applyDeprecationHeaders(reply, REGISTRY_RELEASE_ARTIFACT_DEPRECATION)
      return reply.code(404).send({ok: false})
    })
    app.get('/ok', async (_request, reply) => {
      applyDeprecationHeaders(reply, REGISTRY_RELEASE_ARTIFACT_DEPRECATION)
      applyDeprecationHeaders(reply, REGISTRY_RELEASE_ARTIFACT_DEPRECATION, '/v1/registry/artifacts/abc')
      return reply.send({ok: true})
    })
    const gone = await app.inject({method: 'GET', url: '/gone'})
    expect(gone.headers.deprecation).toBe('true')
    expect(gone.headers.link).toContain('</v1/api/deprecations/registry-release-artifact>; rel="deprecation"')
    expect(gone.headers.sunset).toBeUndefined()

    const ok = await app.inject({method: 'GET', url: '/ok'})
    // Rebuilt whole, not appended: one deprecation link, one successor.
    expect(String(ok.headers.link).match(/rel="deprecation"/g)).toHaveLength(1)
    expect(ok.headers.link).toContain('</v1/registry/artifacts/abc>; rel="successor-version"')
    await app.close()
  })

  it('the registry entry still names a route that exists and stamps itself', () => {
    const source = readFileSync(new URL('../src/modules/routes/index.ts', import.meta.url), 'utf8')
    for (const deprecation of API_DEPRECATIONS) {
      expect(source).toContain(`app.get('${deprecation.path}'`)
      expect(source).toContain(`app.get('${deprecation.successor.path}'`)
    }
    expect(source).toContain('applyDeprecationHeaders(reply, REGISTRY_RELEASE_ARTIFACT_DEPRECATION)')
  })
})

describeIfDb('find 185 own AI quota summary', () => {
  let db: ModulaDb
  let repository: AIProviderRuntimeRepository
  let quotas: GreenfieldAIQuotaService
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const accountId = `find185-summary-${suffix}`
  const otherId = `find185-other-${suffix}`
  const now = new Date()

  const limitRow = async (limitId: string) =>
    db.selectFrom('ai_usage_limits').selectAll().where('limit_id', '=', limitId).executeTakeFirstOrThrow()

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    repository = new AIProviderRuntimeRepository(db)
    quotas = new GreenfieldAIQuotaService(db)
    for (const [id, handle] of [[accountId, `f185a${suffix}`], [otherId, `f185b${suffix}`]] as const) {
      await db.insertInto('greenfield_accounts')
        .values({account_id: id, primary_handle: handle, status: 'active', created_at: now, updated_at: now} as never)
        .execute()
    }
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('usage sums every provider, ratios alert at 80 and past the limit, nothing shared or foreign leaks', async () => {
    const dailyId = await quotas.setLimit({
      limitId: `find185-daily-${suffix}`, scopeType: 'account', scopeId: accountId,
      limitKind: 'daily-input-units', unit: 'input-token', windowSeconds: 86_400, limitValue: 100,
    })
    const daily = await limitRow(dailyId)
    const bucket = bucketStartFor(now, 86_400)
    const end = bucketEndFor(now, 86_400)
    await repository.consumeQuota({limit: daily, units: 50, bucketStart: bucket, bucketEnd: end, providerId: 'provider:a', modelId: 'model:a'})
    await repository.consumeQuota({limit: daily, units: 35, bucketStart: bucket, bucketEnd: end, providerId: 'provider:b', modelId: 'model:b'})
    const yesterday = new Date(bucket.getTime() - 86_400 * 1000)
    await repository.consumeQuota({limit: daily, units: 10, bucketStart: yesterday, bucketEnd: bucket, providerId: 'provider:a', modelId: 'model:a'})

    const spendId = await quotas.setLimit({
      limitId: `find185-spend-${suffix}`, scopeType: 'account', scopeId: accountId,
      limitKind: 'estimated-spend', unit: 'minor-currency-unit',
      windowSeconds: MONTHLY_BUDGET_WINDOW_SECONDS, limitValue: 500,
    })
    const spend = await limitRow(spendId)
    const month = bucketStartFor(now, MONTHLY_BUDGET_WINDOW_SECONDS)
    const monthEnd = bucketEndFor(now, MONTHLY_BUDGET_WINDOW_SECONDS)
    await repository.consumeQuota({limit: spend, units: 400, bucketStart: month, bucketEnd: monthEnd, providerId: 'provider:a', modelId: 'model:a', currency: 'USD'})
    await repository.consumeQuota({limit: spend, units: 200, bucketStart: month, bucketEnd: monthEnd, providerId: 'provider:b', modelId: 'model:b', currency: 'EUR'})

    await quotas.setLimit({
      limitId: `find185-single-${suffix}`, scopeType: 'account', scopeId: accountId,
      limitKind: 'single-request-size', unit: 'context-byte', windowSeconds: 60, limitValue: 8_000,
    })
    // Enforces nothing, disabled, shared and somebody else's: all absent.
    await quotas.setLimit({
      limitId: `find185-concurrent-${suffix}`, scopeType: 'account', scopeId: accountId,
      limitKind: 'concurrent-executions', unit: 'execution', windowSeconds: 60, limitValue: 2,
    })
    await quotas.setLimit({
      limitId: `find185-disabled-${suffix}`, scopeType: 'account', scopeId: accountId,
      limitKind: 'daily-output-units', unit: 'output-token', windowSeconds: 86_400, limitValue: 10, enabled: false,
    })
    await quotas.setLimit({
      limitId: `find185-module-${suffix}`, scopeType: 'module', scopeId: `digital.modula.find185-${suffix}`,
      limitKind: 'daily-input-units', unit: 'input-token', windowSeconds: 86_400, limitValue: 10,
    })
    await quotas.setLimit({
      limitId: `find185-theirs-${suffix}`, scopeType: 'account', scopeId: otherId,
      limitKind: 'daily-input-units', unit: 'input-token', windowSeconds: 86_400, limitValue: 10,
    })

    const summary = await quotas.accountQuotaSummary(accountId, now)
    expect(summary.limits.map(limit => limit.limitId).sort()).toEqual(
      [dailyId, spendId, `find185-single-${suffix}`].sort(),
    )
    const dailySummary = summary.limits.find(limit => limit.limitId === dailyId)!
    expect(dailySummary).toMatchObject({usage: 85, limit: 100, headroom: 15, ratio: 0.85, state: 'warning', metering: 'bucket'})
    expect(dailySummary.bucketStart).toBe(bucket.toISOString())
    expect(dailySummary.recentBuckets.map(row => row.usage)).toEqual([85, 10])
    expect(dailySummary.recentBuckets[0].requestCount).toBe(2)

    const spendSummary = summary.limits.find(limit => limit.limitId === spendId)!
    expect(spendSummary).toMatchObject({usage: 600, headroom: 0, state: 'exceeded', currencies: ['EUR', 'USD']})

    const single = summary.limits.find(limit => limit.limitKind === 'single-request-size')!
    expect(single).toMatchObject({metering: 'per-request', usage: null, ratio: null, state: 'per-request', limit: 8_000})

    expect(summary.alerts.map(alert => [alert.limitKind, alert.state, alert.threshold]).sort()).toEqual([
      ['daily-input-units', 'warning', 0.8],
      ['estimated-spend', 'exceeded', 1],
    ])
    expect(summary.sharedLimits.usageAvailable).toBe(false)
    expect(summary.alertDeliveryAvailable).toBe(false)
    expect(summary.bucketTimezone).toBe('UTC')
  })

  it('denied counts are the ledger, own account only, never attributed to a limit', async () => {
    const seed = async (name: string, owner: string, ageMs: number, status: string, failureCode: string | null) => {
      const at = new Date(now.getTime() - ageMs)
      await db.insertInto('greenfield_ai_request_ledger').values({
        request_id: `find185-${name}-${suffix}`, requesting_module_id: `digital.modula.find185-${suffix}`,
        account_id: owner, correlation_id: `find185-${name}-${suffix}`, status,
        timeout_ms: 1000, failure_code: failureCode, created_at: at, updated_at: at,
      } as never).execute()
    }
    const hour = 60 * 60 * 1000
    await seed('recent', accountId, hour, 'denied', 'AI_QUOTA_EXCEEDED')
    await seed('two-days', accountId, 48 * hour, 'denied', 'AI_QUOTA_EXCEEDED')
    await seed('old', accountId, 40 * 24 * hour, 'denied', 'AI_QUOTA_EXCEEDED')
    await seed('theirs', otherId, hour, 'denied', 'AI_QUOTA_EXCEEDED')
    await seed('other-code', accountId, hour, 'denied', 'AI_CONTEXT_TOO_LARGE')
    await seed('completed', accountId, hour, 'completed', null)

    const summary = await quotas.accountQuotaSummary(accountId, now)
    expect(summary.deniedRequests).toMatchObject({last24Hours: 1, last30Days: 2, attributedToLimit: false})
    expect(summary.deniedRequests.lastDeniedAt).toBe(new Date(now.getTime() - hour).toISOString())
  })

  it('an account with no limits gets an empty summary, not invented quotas', async () => {
    const summary = await quotas.accountQuotaSummary(`find185-nobody-${suffix}`, now)
    expect(summary.limits).toEqual([])
    expect(summary.alerts).toEqual([])
    expect(summary.deniedRequests).toMatchObject({last24Hours: 0, last30Days: 0, lastDeniedAt: null})
  })
})
