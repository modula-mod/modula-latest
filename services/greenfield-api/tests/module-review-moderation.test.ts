import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Random per run so the suite is re-runnable against the same database:
// a fixed admin handle would collide with the previous run's account.
const adminHandle = `modrev${randomUUID().slice(0, 8)}`

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4024',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4024',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    MODULA_ADMIN_HANDLES: adminHandle,
    ...overrides,
  }
}

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

describeIfDb('Module review moderation integration', () => {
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

  async function createVerifiedAccount(prefix: string, explicitHandle?: string) {
    const suffixPart = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffixPart}@example.com`
    const handle = explicitHandle ?? (`g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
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
   * with a published release per version. Copied from module-reviews.test.ts
   * — the reviews service only reads greenfield_module_releases, so no
   * manifest or artifact is needed.
   */
  async function seedPublishedModule(versions: string[]): Promise<{moduleId: string}> {
    const tag = randomUUID().slice(0, 8)
    const moduleId = `test.modula.module-review-mod-${tag}`
    const publisherId = `test.modula.review-mod-publisher-${tag}`
    const extensionId = `ext-review-mod-${tag}`
    const now = new Date()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId, display_name: 'Review Moderation Fixture', website: null,
      status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now,
      verified_at: now, suspended_at: null, revoked_at: null,
    }).execute()
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId, slug: moduleId, publisher_account_id: null,
      status: 'published', created_at: now, updated_at: now,
    }).execute()
    for (const version of versions) {
      const extensionVersionId = `extver-review-mod-${tag}-${version}`
      const moduleVersionId = `modver-review-mod-${tag}-${version}`
      await db.insertInto('greenfield_extension_versions').values({
        extension_version_id: extensionVersionId, extension_id: extensionId,
        version, manifest: jsonb({id: moduleId, name: 'Review Moderation Fixture', version}),
        status: 'published', created_at: now,
      }).execute()
      await db.insertInto('greenfield_module_versions').values({
        module_version_id: moduleVersionId, extension_version_id: extensionVersionId,
        module_id: moduleId, version, publisher_id: publisherId,
        manifest: jsonb({id: moduleId, name: 'Review Moderation Fixture', version}),
        status: 'published', created_at: now, updated_at: now,
      }).execute()
      await db.insertInto('greenfield_module_releases').values({
        release_id: `rel-review-mod-${tag}-${version}`, module_version_id: moduleVersionId,
        extension_id: extensionId, extension_version_id: extensionVersionId,
        module_id: moduleId, version, publisher_id: publisherId, release_state: 'published',
        source_repository: 'modula-test/module-review-moderation', source_commit: 'a'.repeat(40),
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
  let admin: Awaited<ReturnType<typeof createVerifiedAccount>>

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
    alice = await createVerifiedAccount(`rmod-a-${suffix}-`)
    bob = await createVerifiedAccount(`rmod-b-${suffix}-`)
    admin = await createVerifiedAccount(`rmod-admin-${suffix}-`, adminHandle)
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

  async function createReview(moduleId: string, rating = 5, reviewText = 'Great module') {
    const created = await postReview(alice, moduleId, {version: '1.0.0', rating, reviewText})
    expect(created.statusCode).toBe(201)
    return created.json().data.reviewId as string
  }

  async function auditEvents(reviewId: string, eventType: string) {
    return db
      .selectFrom('audit_events')
      .select(['event_type', 'resource_id', 'actor_id', 'account_id'])
      .where('resource_id', '=', reviewId)
      .where('event_type', '=', eventType)
      .execute()
  }

  it('reports a review through the generic reports surface and validates the target', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId)
    const report = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: reviewId, category: 'spam', details: 'Reads like an ad'},
    })
    expect(report.statusCode).toBe(201)
    expect(report.json().data).toMatchObject({targetType: 'module_review', targetId: reviewId, category: 'spam', status: 'open'})

    const unknown = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: randomUUID(), category: 'spam'},
    })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json().error.code).toBe('NOT_FOUND')

    const badTarget = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review_typo', targetId: reviewId, category: 'spam'},
    })
    expect(badTarget.statusCode).toBe(400)
    expect(badTarget.json().error.code).toBe('VALIDATION_FAILED')

    const unauthenticated = await app.inject({
      method: 'POST', url: '/v1/reports',
      payload: {targetType: 'module_review', targetId: reviewId, category: 'spam'},
    })
    expect(unauthenticated.statusCode).toBe(401)
  })

  it('lists reported reviews in the admin queue, filtered by target type', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId)
    const report = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: reviewId, category: 'harassment'},
    })
    expect(report.statusCode).toBe(201)
    const reportId = report.json().data.id as string

    const forbidden = await app.inject({method: 'GET', url: '/v1/admin/moderation/reports?targetType=module_review', headers: headersFor(bob)})
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json().error.code).toBe('CAPABILITY_DISABLED')

    const queue = await app.inject({method: 'GET', url: '/v1/admin/moderation/reports?targetType=module_review&status=open', headers: headersFor(admin)})
    expect(queue.statusCode).toBe(200)
    const items = queue.json().data.items as Array<{id: string; targetId: string}>
    expect(items.some(item => item.id === reportId && item.targetId === reviewId)).toBe(true)

    const otherTarget = await app.inject({method: 'GET', url: '/v1/admin/moderation/reports?targetType=post&status=open', headers: headersFor(admin)})
    expect(otherTarget.statusCode).toBe(200)
    expect((otherTarget.json().data.items as Array<{id: string}>).some(item => item.id === reportId)).toBe(false)

    const badFilter = await app.inject({method: 'GET', url: '/v1/admin/moderation/reports?targetType=nope', headers: headersFor(admin)})
    expect(badFilter.statusCode).toBe(400)
    expect(badFilter.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('approves (resolves) a report without hiding the review', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId)
    const report = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: reviewId, category: 'other', details: 'Check this'},
    })
    const reportId = report.json().data.id as string
    const version = report.json().data.version as number

    const reviewed = await app.inject({
      method: 'PATCH', url: `/v1/admin/moderation/reports/${reportId}`, headers: headersFor(admin),
      payload: {status: 'resolved', resolution: 'Reviewed: review is fine', expectedVersion: version},
    })
    expect(reviewed.statusCode).toBe(200)
    expect(reviewed.json().data).toMatchObject({id: reportId, status: 'resolved'})

    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(bob)})
    expect(list.json().data.reviews).toHaveLength(1)
    expect(list.json().data.aggregates.count).toBe(1)

    const again = await app.inject({
      method: 'PATCH', url: `/v1/admin/moderation/reports/${reportId}`, headers: headersFor(admin),
      payload: {status: 'dismissed', resolution: 'second look', expectedVersion: version + 1},
    })
    expect(again.statusCode).toBe(409)
    expect(again.json().error.code).toBe('CONFLICT')
  })

  it('dismisses a report without hiding the review', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId)
    const report = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: reviewId, category: 'spam'},
    })
    const dismissed = await app.inject({
      method: 'PATCH', url: `/v1/admin/moderation/reports/${report.json().data.id}`, headers: headersFor(admin),
      payload: {status: 'dismissed', resolution: 'Not spam', expectedVersion: report.json().data.version},
    })
    expect(dismissed.statusCode).toBe(200)
    expect(dismissed.json().data.status).toBe('dismissed')
    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(bob)})
    expect(list.json().data.reviews).toHaveLength(1)
  })

  it('hides a review via the content_removed report action and excludes it from public reads', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    await createReview(moduleId, 5, 'Loved it')
    // Second review must come from another account (one review per account per version).
    const carol = await createVerifiedAccount(`rmod-c-${suffix}-`)
    const second = await postReview(carol, moduleId, {version: '1.0.0', rating: 1, reviewText: 'Terrible, do not install'})
    expect(second.statusCode).toBe(201)
    const hiddenReviewId = second.json().data.reviewId as string

    const report = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: hiddenReviewId, category: 'harassment', details: 'Abusive text'},
    })
    expect(report.statusCode).toBe(201)
    const action = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/reports/${report.json().data.id}/actions`, headers: headersFor(admin),
      payload: {actionType: 'content_removed', note: 'Abusive language', expectedVersion: report.json().data.version},
    })
    expect(action.statusCode).toBe(200)
    expect(action.json().data.report.status).toBe('resolved')
    expect(action.json().data.actionType).toBe('content_removed')

    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(bob)})
    expect(list.statusCode).toBe(200)
    expect(list.json().data.reviews).toHaveLength(1)
    expect(list.json().data.aggregates).toEqual({count: 1, average: 5, distribution: {1: 0, 2: 0, 3: 0, 4: 0, 5: 1}})
    expect(list.json().data.reviews[0].reviewId).not.toBe(hiddenReviewId)

    const moderated = await app.inject({method: 'GET', url: '/v1/admin/moderation/module-reviews?hidden=true', headers: headersFor(admin)})
    expect(moderated.statusCode).toBe(200)
    const hiddenRow = (moderated.json().data.reviews as Array<Record<string, unknown>>).find(row => row.reviewId === hiddenReviewId)
    expect(hiddenRow).toMatchObject({hidden: true, hiddenReason: 'Abusive language', reportCount: 1})
    expect(typeof hiddenRow?.hiddenAt).toBe('string')
    expect(hiddenRow?.hiddenByAccountId).toBe(admin.accountId)

    const applied = await auditEvents(hiddenReviewId, 'moderation.action.applied')
    expect(applied.length).toBe(1)
  })

  it('records warning_recorded and no_action without hiding the review', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId)
    const warnReport = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: reviewId, category: 'spam'},
    })
    const warned = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/reports/${warnReport.json().data.id}/actions`, headers: headersFor(admin),
      payload: {actionType: 'warning_recorded', note: 'Warned the author', expectedVersion: warnReport.json().data.version},
    })
    expect(warned.statusCode).toBe(200)
    expect(warned.json().data.report.status).toBe('resolved')

    const secondReport = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: reviewId, category: 'other'},
    })
    const dismissed = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/reports/${secondReport.json().data.id}/actions`, headers: headersFor(admin),
      payload: {actionType: 'no_action', note: 'Nothing to do', expectedVersion: secondReport.json().data.version},
    })
    expect(dismissed.statusCode).toBe(200)
    expect(dismissed.json().data.report.status).toBe('dismissed')

    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(bob)})
    expect(list.json().data.reviews).toHaveLength(1)
  })

  it('hides and unhides a review directly, with audit trail and conflict guards', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId)

    const forbidden = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/hide`, headers: headersFor(bob),
      payload: {reason: 'Trying as a non-admin'},
    })
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json().error.code).toBe('CAPABILITY_DISABLED')

    const unauthenticated = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/hide`,
      payload: {reason: 'No token'},
    })
    expect(unauthenticated.statusCode).toBe(401)

    const hidden = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/hide`, headers: headersFor(admin),
      payload: {reason: 'Spammy text'},
    })
    expect(hidden.statusCode).toBe(200)
    expect(hidden.json().data).toMatchObject({
      reviewId, hidden: true, hiddenReason: 'Spammy text', hiddenByAccountId: admin.accountId, reportCount: 0,
    })
    expect(typeof hidden.json().data.hiddenAt).toBe('string')

    const again = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/hide`, headers: headersFor(admin),
      payload: {reason: 'Second hide'},
    })
    expect(again.statusCode).toBe(409)
    expect(again.json().error.code).toBe('CONFLICT')

    const hiddenEvents = await auditEvents(reviewId, 'moderation.review.hidden')
    expect(hiddenEvents.length).toBe(1)
    expect(hiddenEvents[0]?.account_id).toBe(admin.accountId)

    const list = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(bob)})
    expect(list.json().data.reviews).toHaveLength(0)
    expect(list.json().data.aggregates.count).toBe(0)

    const unhidden = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/unhide`, headers: headersFor(admin),
    })
    expect(unhidden.statusCode).toBe(200)
    expect(unhidden.json().data).toMatchObject({reviewId, hidden: false, hiddenAt: null, hiddenReason: null})

    const unhiddenAgain = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/unhide`, headers: headersFor(admin),
    })
    expect(unhiddenAgain.statusCode).toBe(409)
    expect(unhiddenAgain.json().error.code).toBe('CONFLICT')

    const unhiddenEvents = await auditEvents(reviewId, 'moderation.review.unhidden')
    expect(unhiddenEvents.length).toBe(1)

    const restored = await app.inject({method: 'GET', url: `/v1/registry/modules/${moduleId}/reviews`, headers: headersFor(bob)})
    expect(restored.json().data.reviews).toHaveLength(1)
    expect(restored.json().data.aggregates.count).toBe(1)
  })

  it('rejects hide/unhide for unknown reviews and over-long reasons', async () => {
    const missing = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${randomUUID()}/hide`, headers: headersFor(admin),
      payload: {reason: 'No such review'},
    })
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('NOT_FOUND')

    const missingUnhide = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${randomUUID()}/unhide`, headers: headersFor(admin),
    })
    expect(missingUnhide.statusCode).toBe(404)

    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId)
    const longReason = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/hide`, headers: headersFor(admin),
      payload: {reason: 'x'.repeat(501)},
    })
    expect(longReason.statusCode).toBe(400)
  })

  it('lists moderated reviews with hidden filter, report counts and cursor paging', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const firstId = await createReview(moduleId, 5, 'First')
    const carol = await createVerifiedAccount(`rmod-d-${suffix}-`)
    const second = await postReview(carol, moduleId, {version: '1.0.0', rating: 2, reviewText: 'Second'})
    const secondId = second.json().data.reviewId as string
    await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${secondId}/hide`, headers: headersFor(admin),
      payload: {reason: 'Hidden for the test'},
    })
    const report = await app.inject({
      method: 'POST', url: '/v1/reports', headers: headersFor(bob),
      payload: {targetType: 'module_review', targetId: secondId, category: 'spam'},
    })
    expect(report.statusCode).toBe(201)

    const forbidden = await app.inject({method: 'GET', url: '/v1/admin/moderation/module-reviews', headers: headersFor(bob)})
    expect(forbidden.statusCode).toBe(403)

    const all = await app.inject({method: 'GET', url: '/v1/admin/moderation/module-reviews', headers: headersFor(admin)})
    expect(all.statusCode).toBe(200)
    const allIds = (all.json().data.reviews as Array<{reviewId: string}>).map(row => row.reviewId)
    expect(allIds).toEqual(expect.arrayContaining([firstId, secondId]))

    const hiddenOnly = await app.inject({method: 'GET', url: '/v1/admin/moderation/module-reviews?hidden=true', headers: headersFor(admin)})
    const hiddenIds = (hiddenOnly.json().data.reviews as Array<{reviewId: string}>).map(row => row.reviewId)
    expect(hiddenIds).toEqual(expect.arrayContaining([secondId]))
    expect(hiddenIds).not.toContain(firstId)

    const visibleOnly = await app.inject({method: 'GET', url: '/v1/admin/moderation/module-reviews?hidden=false', headers: headersFor(admin)})
    const visibleIds = (visibleOnly.json().data.reviews as Array<{reviewId: string}>).map(row => row.reviewId)
    expect(visibleIds).toEqual(expect.arrayContaining([firstId]))
    expect(visibleIds).not.toContain(secondId)

    const hiddenRow = (hiddenOnly.json().data.reviews as Array<Record<string, unknown>>)[0]
    expect(hiddenRow).toMatchObject({reviewId: secondId, hidden: true, reportCount: 1})
    const visibleRow = (visibleOnly.json().data.reviews as Array<Record<string, unknown>>)[0]
    expect(visibleRow).toMatchObject({reviewId: firstId, hidden: false, reportCount: 0})

    const seen = new Set<string>()
    let cursor: string | null = null
    for (let page = 0; page < 50; page += 1) {
      const url = cursor === null
        ? '/v1/admin/moderation/module-reviews?limit=1'
        : `/v1/admin/moderation/module-reviews?limit=1&cursor=${encodeURIComponent(cursor)}`
      const res = await app.inject({method: 'GET', url, headers: headersFor(admin)})
      expect(res.statusCode).toBe(200)
      for (const row of res.json().data.reviews as Array<{reviewId: string}>) seen.add(row.reviewId)
      cursor = res.json().data.nextCursor as string | null
      if (cursor === null) break
    }
    expect(cursor).toBeNull()
    expect(seen.has(firstId)).toBe(true)
    expect(seen.has(secondId)).toBe(true)

    const badCursor = await app.inject({method: 'GET', url: '/v1/admin/moderation/module-reviews?cursor=!!!not-a-cursor', headers: headersFor(admin)})
    expect(badCursor.statusCode).toBe(400)
    expect(badCursor.json().error.code).toBe('INVALID_CURSOR')
  })

  it('lets the author edit a hidden review without unhiding it', async () => {
    const {moduleId} = await seedPublishedModule(['1.0.0'])
    const reviewId = await createReview(moduleId, 5, 'Original text')
    const hidden = await app.inject({
      method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/hide`, headers: headersFor(admin),
      payload: {reason: 'Pending a rewrite'},
    })
    expect(hidden.statusCode).toBe(200)
    const edited = await app.inject({
      method: 'PUT', url: `/v1/registry/modules/${moduleId}/reviews/${reviewId}`, headers: headersFor(alice),
      payload: {reviewText: 'Edited while hidden'},
    })
    expect(edited.statusCode).toBe(200)
    expect(edited.json().data.reviewText).toBe('Edited while hidden')
    const moderated = await app.inject({method: 'GET', url: '/v1/admin/moderation/module-reviews?hidden=true', headers: headersFor(admin)})
    const row = (moderated.json().data.reviews as Array<Record<string, unknown>>).find(item => item.reviewId === reviewId)
    expect(row).toMatchObject({hidden: true, reviewText: 'Edited while hidden'})
  })
})
