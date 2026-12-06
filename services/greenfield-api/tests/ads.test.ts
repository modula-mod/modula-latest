import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {adapterManifest} from './helpers/registry-fixtures.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_TEST_INBAND_AUTH_TOKENS: '1', // #194: suite reads the in-band verification token
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4037',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4037',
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

describeIfDb('ads bridge (M3)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let adsModuleId = ''
  let freeModuleId = ''
  let owner: {accountId: string; actorId: string; accessToken: string}
  let viewer: {accountId: string; actorId: string; accessToken: string}
  let userCounter = 0

  beforeAll(async () => {
    const env = configEnv({
      MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081',
    })
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
    adsModuleId = `digital.modula.ads-${runSuffix}`
    freeModuleId = `digital.modula.ads-free-${runSuffix}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    owner = await createVerifiedUser()
    viewer = await createVerifiedUser()
    await seedAdsProduct(adsModuleId, owner.accountId)
    await seedFreeProduct(freeModuleId, owner.accountId)
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }

  async function createVerifiedUser() {
    userCounter += 1
    const handle = `ad${runSuffix}${userCounter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: 'Ads User', acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = account.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken}
  }

  async function seedProduct(id: string, ownerAccountId: string, monetisation: {mode: string; json: Record<string, unknown> | null}) {
    const now = new Date()
    const manifest = adapterManifest(id, '1.0.0')
    const publisherId = `ads-publisher-${runSuffix}-${id === adsModuleId ? 'ads' : 'free'}`
    const extensionId = `ads-extension-${runSuffix}-${id === adsModuleId ? 'ads' : 'free'}`
    const extensionVersionId = `ads-extension-version-${runSuffix}-${id === adsModuleId ? 'ads' : 'free'}`
    const moduleVersionId = `ads-module-version-${runSuffix}-${id === adsModuleId ? 'ads' : 'free'}`
    const releaseId = `ads-release-${runSuffix}-${id === adsModuleId ? 'ads' : 'free'}`
    await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Ads Fixture', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
    await db.insertInto('greenfield_publisher_owners').values({publisher_owner_id: `ads-owner-${runSuffix}-${id === adsModuleId ? 'ads' : 'free'}`, publisher_id: publisherId, owner_type: 'ACCOUNT', account_id: ownerAccountId, organisation_id: null, created_at: now}).execute()
    await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: id, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version: '1.0.0', manifest: sql`${JSON.stringify(manifest)}::jsonb`, status: 'published', created_at: now}).execute()
    await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: id, version: '1.0.0', publisher_id: publisherId, manifest: sql`${JSON.stringify(manifest)}::jsonb`, status: 'published', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: id, version: '1.0.0', publisher_id: publisherId, release_state: 'published', release_channel: 'stable', source_repository: 'modula-mod/ads-fixture', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: manifest.integrity.manifestSha256, release_sha256: 'b'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', monetisation_mode: monetisation.mode, monetisation_json: monetisation.json ? sql`${JSON.stringify(monetisation.json)}::jsonb` : null, extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
  }

  async function seedAdsProduct(id: string, ownerAccountId: string) {
    await seedProduct(id, ownerAccountId, {
      mode: 'ads',
      json: {
        mode: 'ads',
        ads: {
          slots: [
            {id: 'banner-home', format: 'banner', placement: 'home top'},
            {id: 'interstitial-level', format: 'interstitial'},
          ],
          provider: 'modula-house',
        },
      },
    })
  }

  async function seedFreeProduct(id: string, ownerAccountId: string) {
    await seedProduct(id, ownerAccountId, {mode: 'free', json: null})
  }

  async function fill(slotId: string, accessToken: string, moduleId = adsModuleId) {
    return authed(accessToken, 'POST', '/v1/ads/fill', {moduleId, slotId})
  }

  async function ledgerAdBalance(accountId: string): Promise<number> {
    const row = await db.selectFrom('greenfield_creator_ledger_entries')
      .select(sql<number>`COALESCE(SUM(amount_minor), 0)::int`.as('balance'))
      .where('account_id', '=', accountId).where('source', '=', 'ad').executeTakeFirst()
    return Number(row?.balance ?? 0)
  }

  async function ledgerAdEntries(accountId: string): Promise<number> {
    const row = await db.selectFrom('greenfield_creator_ledger_entries')
      .select(sql<number>`COUNT(*)::int`.as('count'))
      .where('account_id', '=', accountId).where('source', '=', 'ad').executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  it('serves ads status', async () => {
    const response = await authed(viewer.accessToken, 'GET', '/v1/ads/status')
    expect(response.statusCode, response.body).toBe(200)
    const data = response.json().data
    expect(data.adsEnabled).toBe(true)
    expect(data.provider).toBe('modula-house')
    expect(data.providerConfigured).toBe(true)
    expect(data.creatorShare).toBe(0.7)
    expect(data.currency).toBe('USD')
  })

  it('fills a declared slot', async () => {
    const response = await fill('banner-home', viewer.accessToken)
    expect(response.statusCode, response.body).toBe(201)
    const data = response.json().data
    expect(data.filled).toBe(true)
    expect(data.fill.moduleId).toBe(adsModuleId)
    expect(data.fill.slotId).toBe('banner-home')
    expect(data.fill.format).toBe('banner')
    expect(data.fill.valueImpressionMinor).toBe(10)
    expect(data.fill.valueClickMinor).toBe(100)
    expect(data.fill.creative.title.length).toBeGreaterThan(0)
    expect(data.fill.expiresAt).toBeTruthy()
  })

  it('rejects an undeclared slot', async () => {
    const response = await fill('banner-footer', viewer.accessToken)
    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('rejects a product that does not declare ads', async () => {
    const response = await fill('banner-home', viewer.accessToken, freeModuleId)
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('CONFLICT')
  })

  it('rejects an unknown product', async () => {
    const response = await fill('banner-home', viewer.accessToken, 'digital.modula.no-such-product')
    expect(response.statusCode).toBe(404)
    expect(response.json().error.code).toBe('NOT_FOUND')
  })

  it('requires authentication to fill', async () => {
    const response = await app.inject({method: 'POST', url: '/v1/ads/fill', payload: {moduleId: adsModuleId, slotId: 'banner-home'}})
    expect(response.statusCode).toBe(401)
  })

  it('reports an impression and settles the publisher share into the ledger', async () => {
    const filled = await fill('banner-home', viewer.accessToken)
    expect(filled.statusCode, filled.body).toBe(201)
    const fillId = filled.json().data.fill.fillId as string
    const before = await ledgerAdBalance(owner.accountId)
    const response = await authed(viewer.accessToken, 'POST', '/v1/ads/report', {fillId, event: 'impression'})
    expect(response.statusCode, response.body).toBe(201)
    const data = response.json().data
    expect(data.duplicate).toBe(false)
    expect(data.report.fillId).toBe(fillId)
    expect(data.report.event).toBe('impression')
    expect(data.report.grossMinor).toBe(10)
    expect(data.report.settlementStatus).toBe('settled')
    expect(data.report.earningMinor).toBe(7)
    expect(data.report.publisherAccountId).toBe(owner.accountId)
    expect(await ledgerAdBalance(owner.accountId)).toBe(before + 7)
    const entry = await db.selectFrom('greenfield_creator_ledger_entries').selectAll()
      .where('source', '=', 'ad').where('source_reference', '=', data.report.reportId).executeTakeFirstOrThrow()
    expect(Number(entry.amount_minor)).toBe(7)
    expect(entry.entry_kind).toBe('earning')
    expect(entry.account_id).toBe(owner.accountId)
  })

  it('reports a click at the click value', async () => {
    const filled = await fill('interstitial-level', viewer.accessToken)
    expect(filled.statusCode, filled.body).toBe(201)
    const fillId = filled.json().data.fill.fillId as string
    const before = await ledgerAdBalance(owner.accountId)
    const response = await authed(viewer.accessToken, 'POST', '/v1/ads/report', {fillId, event: 'click'})
    expect(response.statusCode, response.body).toBe(201)
    const data = response.json().data
    expect(data.report.grossMinor).toBe(200)
    expect(data.report.settlementStatus).toBe('settled')
    expect(data.report.earningMinor).toBe(140)
    expect(await ledgerAdBalance(owner.accountId)).toBe(before + 140)
  })

  it('is idempotent: a replayed report settles once', async () => {
    const filled = await fill('banner-home', viewer.accessToken)
    const fillId = filled.json().data.fill.fillId as string
    const first = await authed(viewer.accessToken, 'POST', '/v1/ads/report', {fillId, event: 'impression'})
    expect(first.statusCode, first.body).toBe(201)
    const entriesBefore = await ledgerAdEntries(owner.accountId)
    const second = await authed(viewer.accessToken, 'POST', '/v1/ads/report', {fillId, event: 'impression'})
    expect(second.statusCode, second.body).toBe(201)
    expect(second.json().data.duplicate).toBe(true)
    expect(second.json().data.report.reportId).toBe(first.json().data.report.reportId)
    expect(await ledgerAdEntries(owner.accountId)).toBe(entriesBefore)
  })

  it('records but does not settle a publisher reporting their own ad events', async () => {
    const filled = await fill('banner-home', owner.accessToken)
    expect(filled.statusCode, filled.body).toBe(201)
    const fillId = filled.json().data.fill.fillId as string
    const before = await ledgerAdBalance(owner.accountId)
    const response = await authed(owner.accessToken, 'POST', '/v1/ads/report', {fillId, event: 'impression'})
    expect(response.statusCode, response.body).toBe(201)
    const data = response.json().data
    expect(data.report.settlementStatus).toBe('skipped')
    expect(data.report.settlementReason).toContain('own ad events')
    expect(data.report.earningMinor).toBe(0)
    expect(await ledgerAdBalance(owner.accountId)).toBe(before)
  })

  it('rejects a report for an unknown fill', async () => {
    const response = await authed(viewer.accessToken, 'POST', '/v1/ads/report', {fillId: `fill-${randomUUID()}`, event: 'impression'})
    expect(response.statusCode).toBe(404)
    expect(response.json().error.code).toBe('NOT_FOUND')
  })

  it('rejects a report for a fill belonging to another account', async () => {
    const filled = await fill('banner-home', viewer.accessToken)
    const fillId = filled.json().data.fill.fillId as string
    const response = await authed(owner.accessToken, 'POST', '/v1/ads/report', {fillId, event: 'impression'})
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('FORBIDDEN')
  })
})
