import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {buildProductTrustSummary} from '../src/domains/module-reviews/trust-summary.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-16T12:00:00.000Z')
const daysAgo = (days: number, from = NOW) => new Date(from.getTime() - days * DAY)

function summary(overrides: Partial<Parameters<typeof buildProductTrustSummary>[0]> = {}) {
  return buildProductTrustSummary({
    moduleId: 'test.product',
    version: '2.0.0',
    publicReleases: [{version: '2.0.0', releaseState: 'published', releaseChannel: 'stable', publishedAt: daysAgo(10)}],
    bareRatings: [],
    visibleReviews: [],
    hiddenReviewsExcluded: 0,
    now: NOW,
    ...overrides,
  })
}

describe('Product trust summary pure rules (finds 67/283)', () => {
  it('keeps one canonical signal per account and separates lifetime, recent and version', () => {
    const result = summary({
      bareRatings: [
        {accountId: 'a', rating: 5, updatedAt: daysAgo(60), source: 'rating'},
        {accountId: 'c', rating: 5, updatedAt: daysAgo(2), source: 'rating'},
      ],
      visibleReviews: [
        {accountId: 'a', rating: 2, updatedAt: daysAgo(1), source: 'review', version: '2.0.0'},
        {accountId: 'b', rating: 4, updatedAt: daysAgo(40), source: 'review', version: '1.0.0'},
      ],
      hiddenReviewsExcluded: 1,
    })
    expect(result.reviews.lifetime).toMatchObject({count: 3, average: 3.7, sample: {status: 'limited', minimumSufficient: 10}})
    expect(result.reviews.recent30Days).toMatchObject({count: 2, average: 3.5, windowDays: 30})
    expect(result.reviews.version).toMatchObject({version: '2.0.0', count: 1, average: 2, basis: 'visibleVersionedReviewsOnly'})
    expect(result.reviews.provenance).toMatchObject({
      lifetimeChosenSignals: {reviews: 2, bareRatings: 1},
      visibleVersionedReviews: 2,
      bareRatingsWithoutVersion: 2,
      hiddenReviewsExcluded: 1,
    })
    expect(result.reviews.provenance.usageBands.status).toBe('unavailable')
    expect(result.reviews.provenance.entitlement.status).toBe('unavailable')
    expect(result.earlyAccessDisclosure.status).toBe('unavailable')
  })

  it('a review wins an exact tie, the 30-day start is inclusive and future signals are not recent', () => {
    const result = summary({
      bareRatings: [
        {accountId: 'a', rating: 5, updatedAt: daysAgo(30), source: 'rating'},
        {accountId: 'future', rating: 5, updatedAt: new Date(NOW.getTime() + DAY), source: 'rating'},
      ],
      visibleReviews: [{accountId: 'a', rating: 1, updatedAt: daysAgo(30), source: 'review', version: '2.0.0'}],
    })
    expect(result.reviews.recent30Days).toMatchObject({count: 1, average: 1})
    expect(result.reviews.provenance.lifetimeChosenSignals).toEqual({reviews: 1, bareRatings: 1})
  })

  it('names sample sufficiency at zero and at the stated minimum', () => {
    expect(summary().reviews.lifetime.sample.status).toBe('none')
    const ten = Array.from({length: 10}, (_, index) => ({
      accountId: `a${index}`, rating: 4, updatedAt: daysAgo(1), source: 'rating' as const,
    }))
    expect(summary({bareRatings: ten}).reviews.lifetime).toMatchObject({count: 10, sample: {status: 'sufficient'}})
    expect(summary({bareRatings: ten.slice(0, 9)}).reviews.lifetime.sample.status).toBe('limited')
  })

  it('raises the stale notice at exactly 365 days, not before, from the latest public release', () => {
    const at = (days: number) => summary({publicReleases: [
      {version: '1.0.0', releaseState: 'superseded', publishedAt: daysAgo(800)},
      {version: '2.0.0', releaseState: 'published', publishedAt: daysAgo(days)},
    ]}).updateActivity
    expect(at(364)).toMatchObject({staleNotice: false, daysSinceLastPublicRelease: 364, lastPublicReleaseVersion: '2.0.0'})
    expect(at(365)).toMatchObject({staleNotice: true, daysSinceLastPublicRelease: 365, staleThresholdDays: 365, basis: 'publicReleasePublishedAtOnly'})
    expect(at(365).announcementActivity.status).toBe('unavailable')
  })

  it('does not invent activity when no public release has a publication timestamp', () => {
    const result = summary({publicReleases: [{version: '2.0.0', releaseState: 'published', publishedAt: null}]})
    expect(result.updateActivity).toMatchObject({
      status: 'unavailable', lastPublicReleaseAt: null, daysSinceLastPublicRelease: null, staleNotice: null,
    })
  })
})

describeIfDb('Product trust summary integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

  async function latestMailCode(accountId: string): Promise<string> {
    const row = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId).where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    return String(row.text_body).match(/\b\d{6,8}\b/)![0]
  }

  async function createAccount() {
    const part = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 20)
    const email = `${part}@example.com`
    const password = 'secure-pass-word-1'
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle: part, displayName: 'Trust User', acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId as string
    const verify = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: await latestMailCode(accountId)}})
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, accessToken: login.json().data.accessToken as string}
  }

  async function seedModule(releases: Array<{version: string; state: string; publishedAt: Date | null}>) {
    const tag = randomUUID().slice(0, 8)
    const moduleId = `test.modula.trust-${tag}`
    const publisherId = `test.modula.trust-publisher-${tag}`
    const extensionId = `ext-trust-${tag}`
    const now = new Date()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId, display_name: 'Trust Fixture', website: null, status: 'verified',
      trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null,
    }).execute()
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId, slug: moduleId, publisher_account_id: null, status: 'published', created_at: now, updated_at: now,
    }).execute()
    for (const release of releases) {
      const extensionVersionId = `extver-trust-${tag}-${release.version}`
      const moduleVersionId = `modver-trust-${tag}-${release.version}`
      await db.insertInto('greenfield_extension_versions').values({
        extension_version_id: extensionVersionId, extension_id: extensionId, version: release.version,
        manifest: jsonb({id: moduleId, version: release.version}), status: 'published', created_at: now,
      }).execute()
      await db.insertInto('greenfield_module_versions').values({
        module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: moduleId,
        version: release.version, publisher_id: publisherId, manifest: jsonb({id: moduleId, version: release.version}),
        status: 'published', created_at: now, updated_at: now,
      }).execute()
      await db.insertInto('greenfield_module_releases').values({
        release_id: `rel-trust-${tag}-${release.version}`, module_version_id: moduleVersionId,
        extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId,
        version: release.version, publisher_id: publisherId, release_state: release.state as never,
        source_repository: 'modula-test/trust', source_commit: 'a'.repeat(40), manifest_path: 'modula.module.json',
        manifest_sha256: 'b'.repeat(64), release_sha256: null, signature_key_id: null, signature: null,
        compatibility: jsonb({}), license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module',
        extension_product: jsonb({}), published_at: release.publishedAt, quarantined_at: null, revoked_at: null,
        superseded_at: null, created_at: now, updated_at: now,
      }).execute()
    }
    return moduleId
  }

  let alice: Awaited<ReturnType<typeof createAccount>>
  let bob: Awaited<ReturnType<typeof createAccount>>
  let carol: Awaited<ReturnType<typeof createAccount>>

  beforeAll(async () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4024',
      MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4024', MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
      MODULA_DATABASE_URL: databaseUrl!, MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081', MODULA_PREVIEW_WRITES_ENABLED: 'true',
      MODULA_ATPROTO_ENABLED: 'false', MODULA_RATE_LIMIT_ENABLED: 'false', MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    }
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    alice = await createAccount()
    bob = await createAccount()
    carol = await createAccount()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('serves real aggregates and a stale notice a newer draft cannot clear', async () => {
    const now = new Date()
    const moduleId = await seedModule([
      {version: '1.0.0', state: 'superseded', publishedAt: daysAgo(500, now)},
      {version: '2.0.0', state: 'published', publishedAt: daysAgo(400, now)},
      // Unpublished work, even carrying a timestamp, is not public activity.
      {version: '3.0.0', state: 'draft', publishedAt: now},
    ])
    await db.insertInto('greenfield_module_ratings').values([
      {rating_id: randomUUID(), module_id: moduleId, account_id: alice.accountId, rating: 5, created_at: daysAgo(60, now), updated_at: daysAgo(60, now)},
      {rating_id: randomUUID(), module_id: moduleId, account_id: carol.accountId, rating: 5, created_at: daysAgo(2, now), updated_at: daysAgo(2, now)},
    ]).execute()
    await db.insertInto('greenfield_module_reviews').values([
      {review_id: randomUUID(), account_id: alice.accountId, module_id: moduleId, version: '2.0.0', rating: 2, review_text: null, hidden_at: null, hidden_by_account_id: null, hidden_reason: null, created_at: daysAgo(1, now), updated_at: daysAgo(1, now)},
      {review_id: randomUUID(), account_id: bob.accountId, module_id: moduleId, version: '1.0.0', rating: 4, review_text: null, hidden_at: null, hidden_by_account_id: null, hidden_reason: null, created_at: daysAgo(40, now), updated_at: daysAgo(40, now)},
      {review_id: randomUUID(), account_id: carol.accountId, module_id: moduleId, version: '2.0.0', rating: 1, review_text: 'private-moderation-example', hidden_at: now, hidden_by_account_id: null, hidden_reason: 'hidden', created_at: daysAgo(1, now), updated_at: daysAgo(1, now)},
    ]).execute()

    const url = `/v1/registry/modules/${moduleId}/trust-summary`
    expect((await app.inject({method: 'GET', url})).statusCode).toBe(401)
    const headers = {authorization: `Bearer ${alice.accessToken}`}
    const response = await app.inject({method: 'GET', url, headers})
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data.reviews.lifetime).toMatchObject({count: 3, average: 3.7})
    expect(data.reviews.recent30Days).toMatchObject({count: 2, average: 3.5})
    expect(data.reviews.version).toMatchObject({version: '2.0.0', count: 1, average: 2})
    expect(data.reviews.provenance.hiddenReviewsExcluded).toBe(1)
    // Only the aggregate count can leave the authenticated summary.
    expect(response.body).not.toContain('private-moderation-example')
    expect(response.body).not.toContain(carol.accountId)
    expect(response.body).not.toContain(alice.accountId)
    expect(response.body).not.toContain(bob.accountId)
    expect(data.reviews.provenance.usageBands.status).toBe('unavailable')
    expect(data.updateActivity).toMatchObject({staleNotice: true, lastPublicReleaseVersion: '2.0.0', daysSinceLastPublicRelease: 400})
    expect(data.earlyAccessDisclosure.status).toBe('unavailable')

    const old = await app.inject({method: 'GET', url: `${url}?version=1.0.0`, headers})
    expect(old.statusCode).toBe(200)
    expect(old.body).not.toContain('private-moderation-example')
    expect(old.body).not.toContain(carol.accountId)
    expect(old.json().data.reviews.version).toMatchObject({version: '1.0.0', count: 1, average: 4})
    expect((await app.inject({method: 'GET', url: `${url}?version=3.0.0`, headers})).statusCode).toBe(404)
    expect((await app.inject({method: 'GET', url: `${url}?version=nope`, headers})).statusCode).toBe(400)
    expect((await app.inject({method: 'GET', url: '/v1/registry/modules/test.modula.no-such/trust-summary', headers})).statusCode).toBe(404)
  })

  it('a draft-only product is not found on this public read', async () => {
    const moduleId = await seedModule([{version: '1.0.0', state: 'draft', publishedAt: null}])
    const response = await app.inject({
      method: 'GET', url: `/v1/registry/modules/${moduleId}/trust-summary`,
      headers: {authorization: `Bearer ${alice.accessToken}`},
    })
    expect(response.statusCode).toBe(404)
  })
})
