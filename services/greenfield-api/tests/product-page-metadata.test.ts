import {createHash, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {containsPriceClaim, latestPublishedRelease, parseProductPageLocale} from '../src/domains/product-page/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Random per run so the suite is re-runnable against the same database:
// a fixed admin handle would collide with the previous run's account.
const adminHandle = `ppadm${randomUUID().slice(0, 8)}`

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4025',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4025',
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


describe('Product page pure validation', () => {
  it('refuses price and discount claims, allows ordinary copy', () => {
    for (const bad of ['Only \u00a34.99 today', '50% off this week', 'EUR 9 per month', 'half-price launch',
      '50 percent off', 'Save 50% today', 'save up to 30 percent', '4.99 pounds', '9 euros a month',
      'Start your free trial', 'Now on sale', 'A 20% discount', 'discount of 20%', 'Special offer inside']) {
      expect(containsPriceClaim(bad), bad).toBe(true)
    }
    for (const ok of ['Now with offline sync', 'Version 2 is here', '100% offline, your data stays yours',
      'Point of sale for small cafes', 'Discount tracker for your shopping', 'Save 50 hours a year']) {
      expect(containsPriceClaim(ok), ok).toBe(false)
    }
  })
  it('picks the current release deterministically, published only', () => {
    const r = (release_id: string, version: string, publisher_id: string, extra: Partial<{release_state: string; release_channel: string; published_at: string | null}> = {}) =>
      ({release_id, version, publisher_id, release_state: 'published', release_channel: 'stable', published_at: null, ...extra})
    const rows = [
      r('rel-b', '2.0.0', 'pub-current'),
      r('rel-draft', '9.0.0', 'pub-draft', {release_state: 'draft'}),
      r('rel-revoked', '8.0.0', 'pub-revoked', {release_state: 'revoked'}),
      r('rel-beta', '3.0.0', 'pub-beta', {release_channel: 'beta'}),
      r('rel-a', '1.0.0', 'pub-old'),
    ]
    // Same answer whatever order the database returns rows in; a draft or
    // revoked release never decides the authorised publisher.
    expect(latestPublishedRelease(rows)?.publisher_id).toBe('pub-current')
    expect(latestPublishedRelease([...rows].reverse())?.publisher_id).toBe('pub-current')
    expect(latestPublishedRelease(rows.filter(x => x.release_state !== 'published'))).toBeNull()
    // Exact tie: release_id breaks it, still order-independent.
    const tied = [r('rel-z', '2.0.0', 'pub-z'), r('rel-y', '2.0.0', 'pub-y')]
    expect(latestPublishedRelease(tied)?.release_id).toBe('rel-y')
    expect(latestPublishedRelease([...tied].reverse())?.release_id).toBe('rel-y')
  })
  it('normalises locales and rejects garbage', () => {
    expect(parseProductPageLocale(undefined)).toBe('en')
    expect(parseProductPageLocale('RO-ro')).toBe('ro-RO')
    expect(parseProductPageLocale('en_GB')).toBe('en-GB')
    expect(parseProductPageLocale('not a locale!')).toBeNull()
  })
})

describeIfDb('Product page metadata integration', () => {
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
    const password = `${randomUUID()}-Aa1`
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
  async function seedPublishedModule(versions: string[]): Promise<{moduleId: string; publisherId: string; tag: string}> {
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
    return {moduleId, publisherId, tag}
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

  /** Owner = alice; MPS notes per version; ingested assets with real bytes. */
  async function seedPageFixtures(versions = ['1.0.0', '2.0.0']) {
    const seeded = await seedPublishedModule(versions)
    const {moduleId, publisherId, tag} = seeded
    await sql`INSERT INTO greenfield_publisher_owners (publisher_owner_id, publisher_id, owner_type, account_id)
      VALUES (${randomUUID()}, ${publisherId}, 'ACCOUNT', ${alice.accountId})`.execute(db)
    const assets: Record<string, string> = {}
    for (const version of versions) {
      const releaseId = `rel-review-mod-${tag}-${version}`
      const ingestionId = `ing-pp-${tag}-${version}`
      await sql`INSERT INTO greenfield_mps_ingestions
        (ingestion_id, product_id, version, release_id, manifest_sha256, product_standard, manifest_format,
         registry_kind, frontend_mode, backend_mode, greenfield_backend_mode, visibility, manifest, projection)
        VALUES (${ingestionId}, ${moduleId}, ${version}, ${releaseId}, ${'c'.repeat(64)}, '1.0', 'mps',
                'module', 'none', 'none', 'none', 'public',
                ${JSON.stringify({release: {notes: [`Notes for ${version}`]}})}::jsonb, '{}'::jsonb)`.execute(db)
      if (version !== versions[versions.length - 1]) continue
      for (const [key, role, mediaType] of [
        ['video', 'product.video-preview', 'video/mp4'],
        ['poster', 'product.screenshot', 'image/png'],
        ['light', 'product.screenshot', 'image/png'],
        ['dark', 'product.screenshot', 'image/png'],
      ] as const) {
        const bytes = Buffer.from(`product-page-fixture-${tag}-${key}`)
        const sha = createHash('sha256').update(bytes).digest('hex')
        const assetId = `asset-pp-${tag}-${key}`
        assets[key] = assetId
        await sql`INSERT INTO greenfield_release_asset_blobs (sha256, media_type, byte_size, bytes)
          VALUES (${sha}, ${mediaType}, ${bytes.length}, ${bytes}) ON CONFLICT (sha256) DO NOTHING`.execute(db)
        await sql`INSERT INTO greenfield_release_presentation_assets
          (asset_id, ingestion_id, release_id, product_id, version, role, artifact_path, media_type, width, height, sha256, alt_text)
          VALUES (${assetId}, ${ingestionId}, ${releaseId}, ${moduleId}, ${version}, ${role},
                  ${`${key}.bin`}, ${mediaType}, 800, 1600, ${sha}, ${`${key} alt`})`.execute(db)
      }
    }
    return {...seeded, assets}
  }

  const page = (account: {accessToken: string}, moduleId: string, query = '') =>
    app.inject({method: 'GET', url: `/v1/registry/products/${moduleId}/product-page${query}`, headers: headersFor(account)})
  const submit = (account: {accessToken: string}, moduleId: string, payload: Record<string, unknown>) =>
    app.inject({method: 'POST', url: `/v1/registry/products/${moduleId}/product-page/revisions`, headers: headersFor(account), payload})

  it('promo copy is reviewed: pending is never served, approved is, without a new release', async () => {
    const {moduleId, assets} = await seedPageFixtures()
    expect((await page(bob, moduleId)).json().data).toMatchObject({subtitle: null, promoLine: null, revisionId: null})

    const forbidden = await submit(bob, moduleId, {subtitle: 'Not yours'})
    expect(forbidden.statusCode).toBe(403)
    const price = await submit(alice, moduleId, {promoLine: 'Only £4.99 this week'})
    expect(price.statusCode).toBe(400)
    const foreign = await submit(alice, moduleId, {media: {screenshots: [{assetId: 'asset-of-someone-else', appearance: 'dark'}]}})
    expect(foreign.statusCode).toBe(400)
    const noPoster = await submit(alice, moduleId, {media: {previews: [{videoAssetId: assets.video}]}})
    expect(noPoster.statusCode).toBe(400)
    // A feature cannot carry more screenshot ids (repeats included) than
    // the revision has screenshots.
    const bloated = await submit(alice, moduleId, {
      media: {screenshots: [{assetId: assets.dark, appearance: 'dark'}]},
      features: [{slug: 'offline-sync', title: 'Offline sync', summary: 'Write anywhere.',
        screenshotAssetIds: Array.from({length: 50}, () => assets.dark)}],
    })
    expect(bloated.statusCode).toBe(400)

    const created = await submit(alice, moduleId, {
      subtitle: 'Notes that stay yours',
      promoLine: 'Offline sync has arrived - your notes, on every device.',
      media: {
        previews: [{videoAssetId: assets.video, posterAssetId: assets.poster}],
        screenshots: [{assetId: assets.light, appearance: 'light'}, {assetId: assets.dark, appearance: 'dark'}],
      },
      features: [{slug: 'offline-sync', title: 'Offline sync', summary: 'Write anywhere.', screenshotAssetIds: [assets.dark, assets.dark]}],
    })
    expect(created.statusCode).toBe(201)
    const revisionId = created.json().data.revisionId as string
    // Pending: invisible, and a second pending variant is a conflict.
    expect((await page(bob, moduleId)).json().data.subtitle).toBeNull()
    expect((await submit(alice, moduleId, {subtitle: 'Another try'})).statusCode).toBe(409)
    // Only a moderator decides.
    expect((await app.inject({method: 'POST', url: `/v1/admin/moderation/product-page-revisions/${revisionId}/approve`, headers: headersFor(alice), payload: {}})).statusCode).toBe(403)
    const approved = await app.inject({method: 'POST', url: `/v1/admin/moderation/product-page-revisions/${revisionId}/approve`, headers: headersFor(admin), payload: {}})
    expect(approved.statusCode).toBe(200)

    const served = (await page(bob, moduleId)).json().data
    expect(served).toMatchObject({subtitle: 'Notes that stay yours', locale: 'en',
      playback: {autoplayMutedOnly: true, posterFirst: true, respectReduceMotion: true, respectDataSaving: true}})
    expect(served.previews).toHaveLength(1)
    expect(served.previews[0].autoplay).toBe('muted-only')
    expect(served.previews[0].poster.assetId).toBe(assets.poster)
    expect(served.screenshots.map((s: any) => s.appearance).sort()).toEqual(['dark', 'light'])
    expect(served.features[0].hubPath).toBe(`/hub/products/${moduleId}/features/offline-sync`)
    expect(served.features[0].screenshotAssetIds).toEqual([assets.dark])
    // Locale fallback: ro-RO -> en until a Romanian page is approved.
    expect((await page(bob, moduleId, '?locale=ro-RO')).json().data.locale).toBe('en')
    const feature = await app.inject({method: 'GET', url: `/v1/registry/products/${moduleId}/product-page/features/offline-sync`, headers: headersFor(bob)})
    expect(feature.statusCode).toBe(200)
    expect(feature.json().data.screenshots[0].appearance).toBe('dark')
    expect((await app.inject({method: 'GET', url: `/v1/registry/products/${moduleId}/product-page/features/nope`, headers: headersFor(bob)})).statusCode).toBe(404)
  })

  it('a rejection needs a reason and frees the publisher to try again', async () => {
    const {moduleId} = await seedPageFixtures(['1.0.0'])
    const created = await submit(alice, moduleId, {promoLine: 'The best app ever made, guaranteed'})
    const revisionId = created.json().data.revisionId as string
    expect((await app.inject({method: 'POST', url: `/v1/admin/moderation/product-page-revisions/${revisionId}/reject`, headers: headersFor(admin), payload: {}})).statusCode).toBe(400)
    const rejected = await app.inject({method: 'POST', url: `/v1/admin/moderation/product-page-revisions/${revisionId}/reject`, headers: headersFor(admin), payload: {reason: 'Unverifiable superlative'}})
    expect(rejected.statusCode).toBe(200)
    expect((await submit(alice, moduleId, {promoLine: 'Plain, true words'})).statusCode).toBe(201)
  })

  it("What's New follows the version the person keeps, not the newest", async () => {
    const {moduleId, tag} = await seedPageFixtures()
    // Bob keeps 1.0.0 (locked or downgraded); 2.0.0 exists.
    await sql`INSERT INTO greenfield_extension_installations (installation_id, extension_version_id, account_id, status, update_policy, locked_version)
      VALUES (${randomUUID()}, ${`extver-review-mod-${tag}-1.0.0`}, ${bob.accountId}, 'active', 'lockedVersion', '1.0.0')`.execute(db)
    const served = (await page(bob, moduleId)).json().data
    expect(served.whatsNew.kept).toMatchObject({version: '1.0.0', notes: ['Notes for 1.0.0'], updateAvailable: true})
    expect(served.whatsNew.latest).toMatchObject({version: '2.0.0', notes: ['Notes for 2.0.0']})
    // No installation: no invented kept version.
    expect((await page(alice, moduleId)).json().data.whatsNew.kept).toBeNull()
    expect((await app.inject({method: 'GET', url: `/v1/registry/products/${moduleId}/product-page`})).statusCode).toBe(401)
  })

  it('developer responses: publisher only, moderated, hidden review hides the reply', async () => {
    const {moduleId} = await seedPageFixtures(['1.0.0'])
    const review = await app.inject({method: 'POST', url: `/v1/registry/modules/${moduleId}/reviews`,
      headers: headersFor(bob), payload: {version: '1.0.0', rating: 2, reviewText: 'Sync lost a note'}})
    expect(review.statusCode).toBe(201)
    const reviewId = review.json().data.reviewId as string
    const url = `/v1/registry/products/${moduleId}/reviews/${reviewId}/developer-response`
    expect((await app.inject({method: 'PUT', url, headers: headersFor(bob), payload: {body: 'I am the developer, trust me'}})).statusCode).toBe(403)
    expect((await app.inject({method: 'PUT', url, headers: headersFor(alice), payload: {body: 'Upgrade now, 50 percent off!'}})).statusCode).toBe(400)
    const saved = await app.inject({method: 'PUT', url, headers: headersFor(alice), payload: {body: 'Sorry - fixed in 1.0.1, your note is recoverable.'}})
    expect(saved.statusCode).toBe(200)
    const responseId = saved.json().data.responseId as string
    const listed = () => app.inject({method: 'GET', url: `/v1/registry/products/${moduleId}/developer-responses`, headers: headersFor(bob)})
    expect((await listed()).json().data.responses).toHaveLength(1)
    // Moderator hide wins, and a hidden response cannot be edited back.
    expect((await app.inject({method: 'POST', url: `/v1/admin/moderation/developer-responses/${responseId}/hide`, headers: headersFor(admin), payload: {reason: 'test'}})).statusCode).toBe(200)
    expect((await listed()).json().data.responses).toHaveLength(0)
    expect((await app.inject({method: 'PUT', url, headers: headersFor(alice), payload: {body: 'edited'}})).statusCode).toBe(409)
    // And it cannot be deleted and reposted around the hide either.
    expect((await app.inject({method: 'DELETE', url, headers: headersFor(alice)})).statusCode).toBe(409)
    expect((await app.inject({method: 'PUT', url, headers: headersFor(alice), payload: {body: 'fresh copy of the hidden reply'}})).statusCode).toBe(409)
    expect((await listed()).json().data.responses).toHaveLength(0)
    expect((await app.inject({method: 'POST', url: `/v1/admin/moderation/developer-responses/${responseId}/unhide`, headers: headersFor(admin), payload: {}})).statusCode).toBe(200)
    // Once a moderator unhides it, the publisher may delete and repost.
    expect((await app.inject({method: 'DELETE', url, headers: headersFor(alice)})).statusCode).toBe(200)
    expect((await app.inject({method: 'PUT', url, headers: headersFor(alice), payload: {body: 'Fixed, and thank you for the report.'}})).statusCode).toBe(200)
    expect((await listed()).json().data.responses).toHaveLength(1)
    // Hiding the review hides its reply too.
    expect((await app.inject({method: 'POST', url: `/v1/admin/moderation/module-reviews/${reviewId}/hide`, headers: headersFor(admin), payload: {reason: 'test'}})).statusCode).toBe(200)
    expect((await listed()).json().data.responses).toHaveLength(0)
  })
  it('listing copy is a DESIGNER role; speaking for the publisher is not', async () => {
    const {moduleId, publisherId} = await seedPageFixtures(['1.0.0'])
    const organisationId = randomUUID()
    await sql`INSERT INTO greenfield_developer_organisations (organisation_id, slug, display_name, status, created_by_account_id)
      VALUES (${organisationId}, ${`pp-org-${randomUUID().slice(0, 8)}`}, 'Product Page Org', 'ACTIVE', ${alice.accountId})`.execute(db)
    await sql`INSERT INTO greenfield_publisher_owners (publisher_owner_id, publisher_id, owner_type, organisation_id)
      VALUES (${randomUUID()}, ${publisherId}, 'ORGANISATION', ${organisationId})`.execute(db)
    for (const [account, role] of [[bob, 'DESIGNER'], [admin, 'RELEASE_MANAGER']] as const) {
      await sql`INSERT INTO greenfield_developer_organisation_memberships (membership_id, organisation_id, account_id, role, state)
        VALUES (${randomUUID()}, ${organisationId}, ${account.accountId}, ${role}, 'ACTIVE')`.execute(db)
    }
    // DESIGNER edits listing copy (developers/service.ts PRODUCT_LISTING_ROLES);
    // RELEASE_MANAGER does not.
    expect((await submit(bob, moduleId, {subtitle: 'Designed with care'})).statusCode).toBe(201)
    expect((await submit(admin, moduleId, {locale: 'ro', subtitle: 'Nu'})).statusCode).toBe(403)
    // A developer response takes publisher access: DESIGNER is refused
    // before any review state is revealed, RELEASE_MANAGER passes access
    // and only then learns the review does not exist.
    const url = `/v1/registry/products/${moduleId}/reviews/${randomUUID()}/developer-response`
    expect((await app.inject({method: 'PUT', url, headers: headersFor(bob), payload: {body: 'hi'}})).statusCode).toBe(403)
    expect((await app.inject({method: 'PUT', url, headers: headersFor(admin), payload: {body: 'hi'}})).statusCode).toBe(404)
  })
})
