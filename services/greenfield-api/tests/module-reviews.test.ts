import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  decodeReviewCursor,
  encodeReviewCursor,
  isValidReviewRating,
  isValidReviewText,
  MODULE_REVIEW_MAX_TEXT_LENGTH,
  parseReviewPageSize,
  parseReviewVersion,
} from '../src/domains/module-reviews/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4023',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4023',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  }
}

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

describe('Module reviews pure validation', () => {
  it('accepts ratings 1-5 and rejects anything else', () => {
    expect(isValidReviewRating(1)).toBe(true)
    expect(isValidReviewRating(5)).toBe(true)
    expect(isValidReviewRating(0)).toBe(false)
    expect(isValidReviewRating(6)).toBe(false)
    expect(isValidReviewRating(4.5)).toBe(false)
    expect(isValidReviewRating('5')).toBe(false)
    expect(isValidReviewRating(null)).toBe(false)
    expect(isValidReviewRating(undefined)).toBe(false)
  })

  it('bounds review text at 2000 characters', () => {
    expect(MODULE_REVIEW_MAX_TEXT_LENGTH).toBe(2000)
    expect(isValidReviewText(undefined)).toBe(true)
    expect(isValidReviewText(null)).toBe(true)
    expect(isValidReviewText('')).toBe(true)
    expect(isValidReviewText('x'.repeat(2000))).toBe(true)
    expect(isValidReviewText('x'.repeat(2001))).toBe(false)
    expect(isValidReviewText(42)).toBe(false)
  })

  it('accepts semantic versions only', () => {
    expect(parseReviewVersion('1.0.0')).toBe('1.0.0')
    expect(parseReviewVersion('2.1.0-rc.6')).toBe('2.1.0-rc.6')
    expect(parseReviewVersion(' 1.0.0 ')).toBe('1.0.0')
    expect(parseReviewVersion('not-semver')).toBeNull()
    expect(parseReviewVersion('1.0')).toBeNull()
    expect(parseReviewVersion('')).toBeNull()
    expect(parseReviewVersion(42)).toBeNull()
  })

  it('bounds page size at 1-100 with a default of 20', () => {
    expect(parseReviewPageSize(undefined)).toBe(20)
    expect(parseReviewPageSize('5')).toBe(5)
    expect(parseReviewPageSize(100)).toBe(100)
    expect(parseReviewPageSize(0)).toBeNull()
    expect(parseReviewPageSize(101)).toBeNull()
    expect(parseReviewPageSize('nope')).toBeNull()
  })

  it('round-trips cursors and rejects garbage', () => {
    const cursor = encodeReviewCursor({createdAt: new Date('2026-11-29T00:00:00.000Z').toISOString(), reviewId: randomUUID()})
    expect(decodeReviewCursor(cursor)).toEqual({createdAt: '2026-11-29T00:00:00.000Z', reviewId: expect.any(String)})
    expect(decodeReviewCursor('!!!not-a-cursor')).toBeNull()
    expect(decodeReviewCursor('')).toBeNull()
    expect(decodeReviewCursor(null)).toBeNull()
    expect(decodeReviewCursor(encodeReviewCursor({createdAt: 'not-a-date', reviewId: randomUUID()}))).toBeNull()
  })
})

describeIfDb('Module reviews integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = randomUUID().slice(0, 8)

  async function latestMailCode(accountId: string, templateId: string): Promise<string> {
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', templateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error(`No OTP code found for ${templateId}`)
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffixPart = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffixPart}@example.com`
    const handle = (`g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const verificationCode = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: verificationCode},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, email, handle, accessToken: login.json().data.accessToken as string}
  }

  const headersFor = (account: {accessToken: string}) => ({authorization: `Bearer ${account.accessToken}`})

  /**
   * Seeds a published release directly (no publication flow): one module
   * with a published release per version. The reviews service only reads
   * greenfield_module_releases, so no manifest or artifact is needed.
   */
  async function seedPublishedModule(versions: string[]): Promise<{moduleId: string}> {
    const tag = randomUUID().slice(0, 8)
    const moduleId = `test.modula.module-reviews-${tag}`
    const publisherId = `test.modula.reviews-publisher-${tag}`
    const extensionId = `ext-reviews-${tag}`
    const now = new Date()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId, display_name: 'Reviews Fixture', website: null,
      status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now,
      verified_at: now, suspended_at: null, revoked_at: null,
    }).execute()
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId, slug: moduleId, publisher_account_id: null,
      status: 'published', created_at: now, updated_at: now,
    }).execute()
    for (const version of versions) {
      const extensionVersionId = `extver-reviews-${tag}-${version}`
      const moduleVersionId = `modver-reviews-${tag}-${version}`
      await db.insertInto('greenfield_extension_versions').values({
        extension_version_id: extensionVersionId, extension_id: extensionId,
        version, manifest: jsonb({id: moduleId, name: 'Reviews Fixture', version}),
        status: 'published', created_at: now,
      }).execute()
      await db.insertInto('greenfield_module_versions').values({
        module_version_id: moduleVersionId, extension_version_id: extensionVersionId,
        module_id: moduleId, version, publisher_id: publisherId,
        manifest: jsonb({id: moduleId, name: 'Reviews Fixture', version}),
        status: 'published', created_at: now, updated_at: now,
      }).execute()
      await db.insertInto('greenfield_module_releases').values({
        release_id: `rel-reviews-${tag}-${version}`, module_version_id: moduleVersionId,
        extension_id: extensionId, extension_version_id: extensionVersionId,
        module_id: moduleId, version, publisher_id: publisherId, release_state: 'published',
        source_repository: 'modula-test/module-reviews', source_commit: 'a'.repeat(40),
        manifest_path: 'modula.module.json', manifest_sha256: 'b'.repeat(64),
        release_sha256: null, signature_key_id: null, signature: null,
        compatibility: jsonb({}), license_status: 'firstParty', trust_level: 'firstParty',
        product_kind: 'module', extension_product: jsonb({}),
        published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null,
        created_at: now, updated_at: now,
      }).execute()
    }
    return {moduleId}
  }

  let alice: Awaited<ReturnType<typeof createVerifiedAccount>>
  let bob: Awaited<ReturnType<typeof createVerifiedAccount>>
  let carol: Awaited<ReturnType<typeof createVerifiedAccount>>

  beforeAll(async () => {
    const env = configEnv({
      MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081',
    })
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    alice = await createVerifiedAccount(`rev-a-${suffix}-`)
    bob = await createVerifiedAccount(`rev-b-${suffix}-`)
    carol = await createVerifiedAccount(`rev-c-${suffix}-`)
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  async function postReview(account: {accessToken: string}, moduleId: string, payload: Record<string, unknown>) {
    return app.inject({method: 'POST', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(account), payload})
  }

  it('requires auth for every review route', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    expect((await app.inject({method: 'POST', url: `/v1/registry/modules/${moduleId}/reviews`, payload: {version: '1.0.0', rating: 5}})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`})).statusCode).toBe(401)
    expect((await app.inject({method: 'PUT', url: `/v1/registry/modules/${moduleId}/reviews/${randomUUID()}`, payload: {rating: 4}})).statusCode).toBe(401)
    expect((await app.inject({method: 'DELETE', url: `/v1/registry/modules/${moduleId}/reviews/${randomUUID()}`})).statusCode).toBe(401)
  })

  it('creates a review and lists it with aggregates', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const created = await postReview(alice, moduleId, {version: '1.0.0', rating: 5, reviewText: 'Great module'})
    expect(created.statusCode).toBe(201)
    const data = created.json().data
    expect(data).toMatchObject({moduleId, version: '1.0.0', rating: 5, reviewText: 'Great module', authorHandle: alice.handle, isOwnReview: true})
    expect(typeof data.reviewId).toBe('string')
    expect(Object.keys(data).sort()).toEqual(['authorHandle', 'createdAt', 'isOwnReview', 'moduleId', 'rating', 'reviewId', 'reviewText', 'updatedAt', 'version'])

    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(bob)})
    expect(list.statusCode).toBe(200)
    expect(list.json().data.aggregates).toEqual({count: 1, average: 5, distribution: {1: 0, 2: 0, 3: 0, 4: 0, 5: 1}})
    expect(list.json().data.nextCursor).toBeNull()
    expect(list.json().data.reviews).toHaveLength(1)
    expect(list.json().data.reviews[0]).toMatchObject({reviewId: data.reviewId, authorHandle: alice.handle, isOwnReview: false})
  })

  it('returns zero aggregates for a module with no reviews', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(alice)})
    expect(list.statusCode).toBe(200)
    expect(list.json().data).toEqual({reviews: [], aggregates: {count: 0, average: null, distribution: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0}}, nextCursor: null})
  })

  it('rejects a duplicate review for the same version with 409 but allows another version', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0', '1.1.0'])
    expect((await postReview(alice, moduleId, {version: '1.0.0', rating: 5})).statusCode).toBe(201)
    const duplicate = await postReview(alice, moduleId, {version: '1.0.0', rating: 4})
    expect(duplicate.statusCode).toBe(409)
    expect(duplicate.json().error.code).toBe('CONFLICT')
    const otherVersion = await postReview(alice, moduleId, {version: '1.1.0', rating: 4})
    expect(otherVersion.statusCode).toBe(201)
    expect(otherVersion.json().data.version).toBe('1.1.0')
  })

  it('computes aggregates math with rounding and per-version filtering', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0', '1.1.0'])
    expect((await postReview(alice, moduleId, {version: '1.0.0', rating: 5})).statusCode).toBe(201)
    expect((await postReview(bob, moduleId, {version: '1.0.0', rating: 5})).statusCode).toBe(201)
    expect((await postReview(carol, moduleId, {version: '1.0.0', rating: 4})).statusCode).toBe(201)
    expect((await postReview(alice, moduleId, {version: '1.1.0', rating: 2})).statusCode).toBe(201)
    const all = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(alice)})
    expect(all.json().data.aggregates).toEqual({count: 4, average: 4, distribution: {1: 0, 2: 1, 3: 0, 4: 1, 5: 2}})
    const v100 = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews?version=1.0.0`, headers: headersFor(alice)})
    expect(v100.json().data.aggregates).toEqual({count: 3, average: 4.7, distribution: {1: 0, 2: 0, 3: 0, 4: 1, 5: 2}})
    expect(v100.json().data.reviews).toHaveLength(3)
    const v110 = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews?version=1.1.0`, headers: headersFor(alice)})
    expect(v110.json().data.aggregates).toEqual({count: 1, average: 2, distribution: {1: 0, 2: 1, 3: 0, 4: 0, 5: 0}})
  })

  it('paginates newest first with a cursor', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    expect((await postReview(alice, moduleId, {version: '1.0.0', rating: 5})).statusCode).toBe(201)
    expect((await postReview(bob, moduleId, {version: '1.0.0', rating: 4})).statusCode).toBe(201)
    expect((await postReview(carol, moduleId, {version: '1.0.0', rating: 3})).statusCode).toBe(201)
    const first = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews?limit=2`, headers: headersFor(alice)})
    expect(first.statusCode).toBe(200)
    expect(first.json().data.reviews).toHaveLength(2)
    expect(first.json().data.reviews[0].authorHandle).toBe(carol.handle)
    expect(first.json().data.reviews[1].authorHandle).toBe(bob.handle)
    const cursor = first.json().data.nextCursor as string
    expect(typeof cursor).toBe('string')
    const second = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews?limit=2&cursor=${encodeURIComponent(cursor)}`, headers: headersFor(alice)})
    expect(second.json().data.reviews).toHaveLength(1)
    expect(second.json().data.reviews[0].authorHandle).toBe(alice.handle)
    expect(second.json().data.nextCursor).toBeNull()
    const bad = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews?cursor=!!!not-a-cursor`, headers: headersFor(alice)})
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('INVALID_CURSOR')
  })

  it('lets an account edit its own review and forbids editing another account review', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const created = await postReview(alice, moduleId, {version: '1.0.0', rating: 5, reviewText: 'First take'})
    const reviewId = created.json().data.reviewId as string
    const edited = await app.inject({method: 'PUT', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(alice), payload: {rating: 4, reviewText: 'Second take'}})
    expect(edited.statusCode).toBe(200)
    expect(edited.json().data).toMatchObject({reviewId, rating: 4, reviewText: 'Second take', isOwnReview: true})
    const cleared = await app.inject({method: 'PUT', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(alice), payload: {reviewText: null}})
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json().data.reviewText).toBeNull()
    expect(cleared.json().data.rating).toBe(4)
    const forbidden = await app.inject({method: 'PUT', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(bob), payload: {rating: 1}})
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json().error.code).toBe('FORBIDDEN')
    const missing = await app.inject({method: 'PUT', url: `/v1/registry/modules/${moduleId}/reviews/${randomUUID()}`, headers: headersFor(alice), payload: {rating: 1}})
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('NOT_FOUND')
    const empty = await app.inject({method: 'PUT', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(alice), payload: {}})
    expect(empty.statusCode).toBe(400)
    expect(empty.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('lets an account delete its own review and forbids deleting another account review', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const created = await postReview(alice, moduleId, {version: '1.0.0', rating: 5})
    const reviewId = created.json().data.reviewId as string
    const forbidden = await app.inject({method: 'DELETE', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(bob)})
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json().error.code).toBe('FORBIDDEN')
    const deleted = await app.inject({method: 'DELETE', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(alice)})
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().data).toEqual({deleted: true, reviewId})
    const again = await app.inject({method: 'DELETE', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(alice)})
    expect(again.statusCode).toBe(404)
    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(alice)})
    expect(list.json().data.aggregates.count).toBe(0)
  })

  it('validates rating bounds, text length and the target module version', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    for (const rating of [0, 6, 4.5, 'five']) {
      const res = await postReview(alice, moduleId, {version: '1.0.0', rating})
      expect(res.statusCode).toBe(400)
    }
    const longText = await postReview(alice, moduleId, {version: '1.0.0', rating: 5, reviewText: 'x'.repeat(2001)})
    expect(longText.statusCode).toBe(400)
    const badVersion = await postReview(alice, moduleId, {version: 'not-semver', rating: 5})
    expect(badVersion.statusCode).toBe(400)
    expect(badVersion.json().error.code).toBe('VALIDATION_FAILED')
    const unknownModule = await postReview(alice, 'test.modula.no-such-module', {version: '1.0.0', rating: 5})
    expect(unknownModule.statusCode).toBe(404)
    expect(unknownModule.json().error.code).toBe('NOT_FOUND')
    const unknownVersion = await postReview(alice, moduleId, {version: '9.9.9', rating: 5})
    expect(unknownVersion.statusCode).toBe(404)
    expect(unknownVersion.json().error.code).toBe('NOT_FOUND')
    const unknownList = await app.inject({method: 'GET', url: '/v1/registry/modules/test.modula.no-such-module/reviews', headers: headersFor(alice)})
    expect(unknownList.statusCode).toBe(404)
  })
})
