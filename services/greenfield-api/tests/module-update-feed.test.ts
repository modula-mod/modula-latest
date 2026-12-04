import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {ModuleUpdateFeedService} from '../src/domains/module-update-feed/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4041',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4041',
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

const suffix = randomUUID().slice(0, 8)
const namespace = `updatefeed${suffix.replaceAll('-', '')}.modula`
const moduleId = `${namespace}.notes`
const otherModuleId = `${namespace}.tasks`

type SeededRelease = {releaseId: string; extensionVersionId: string; version: string}

describeIfDb('Module update feed integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let feed: ModuleUpdateFeedService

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
    const emailSuffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${emailSuffix}@example.com`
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

  /** Seed a published (or otherwise stated) release row directly, mirroring the legacy registry fixture shape. */
  async function seedRelease(input: {
    moduleId: string
    version: string
    state?: string
    publishedAt?: Date | null
    notes?: string[] | string | null
    withIngestion?: boolean
  }): Promise<SeededRelease> {
    const version = input.version
    const state = input.state ?? 'published'
    const now = new Date()
    const publishedAt = input.publishedAt === undefined ? now : input.publishedAt
    const publisherId = `update-feed-publisher-${suffix}`
    const extensionId = `extension:${input.moduleId}`
    const extensionVersionId = `${input.moduleId}@${version}`
    const moduleVersionId = `module-version:${input.moduleId}:${version}`
    const releaseId = `release:${input.moduleId}:${version}`
    const manifest = {
      moduleId: input.moduleId,
      name: `Update Feed ${input.moduleId}`,
      description: 'Module update feed fixture',
      version,
      permissions: [],
      contributions: {},
      compatibility: {platforms: ['ios']},
    }
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId, display_name: 'Update Feed Fixture Publisher', website: null, status: 'verified',
      trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null,
    }).onConflict(oc => oc.column('publisher_id').doNothing()).execute()
    // The 092 publication guard fires its BEFORE INSERT trigger even for an
    // ON CONFLICT DO NOTHING row once a release links the extension, so only
    // insert the extension row when it is actually missing.
    const existingExtension = await db.selectFrom('greenfield_extensions').select('extension_id').where('extension_id', '=', extensionId).executeTakeFirst()
    if (!existingExtension) {
      await db.insertInto('greenfield_extensions').values({
        extension_id: extensionId, slug: input.moduleId, publisher_account_id: null, status: 'published', created_at: now, updated_at: now,
      }).execute()
    }
    await db.insertInto('greenfield_extension_versions').values({
      extension_version_id: extensionVersionId, extension_id: extensionId, version, manifest, status: 'published', created_at: now,
    }).execute()
    await db.insertInto('greenfield_module_versions').values({
      module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: input.moduleId,
      version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_module_releases').values({
      release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId,
      module_id: input.moduleId, version, publisher_id: publisherId, release_state: state,
      source_repository: 'modula-test/update-feed', source_commit: 'a'.repeat(40),
      manifest_path: 'manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64),
      signature_key_id: 'update-feed-test-key', signature: 'fixture-signature', compatibility: {}, license_status: 'verified',
      trust_level: 'verifiedPublisher', product_kind: 'module', extension_product: {}, published_at: publishedAt,
      quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now,
    } as never).execute()
    if (input.withIngestion !== false && input.notes !== null && input.notes !== undefined) {
      await db.insertInto('greenfield_mps_ingestions').values({
        ingestion_id: randomUUID(), product_id: input.moduleId, version, release_id: releaseId,
        manifest_sha256: 'd'.repeat(64), product_standard: '1.0', manifest_format: 'mps', registry_kind: 'module',
        frontend_mode: 'none', backend_mode: 'none', storage_mode: null, greenfield_backend_mode: 'none',
        test_fixture: true, visibility: 'public',
        manifest: {release: {notes: input.notes}}, projection: {}, ingested_at: now,
      }).execute()
    }
    return {releaseId, extensionVersionId, version}
  }

  async function installModule(accountId: string, extensionVersionId: string, status = 'enabled') {
    await db.insertInto('greenfield_extension_installations').values({
      installation_id: randomUUID(), extension_version_id: extensionVersionId, account_id: accountId, status,
      config: JSON.stringify({}), created_at: new Date(), updated_at: new Date(),
    } as never).execute()
  }

  const feedUrl = (query = '') => `/v1/modules/updates/feed${query}`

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
    feed = new ModuleUpdateFeedService(db)
    await app.ready()
  }, 120_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('applies migration 119 (tip 136) and reports schema_version 136', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('137')

    expect(await feed.listFeed('no-such-account', {})).toEqual({items: [], nextCursor: null, hasMore: false, unreadCount: 0})
  })

  it('returns an empty feed for an account with no installations', async () => {
    const account = await createVerifiedAccount('uf-empty-')
    const res = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data).toEqual({items: [], nextCursor: null, hasMore: false, unreadCount: 0})
  })

  it('lists newer published releases with notes, unread, and excludes the installed version and non-published states', async () => {
    const account = await createVerifiedAccount('uf-list-')
    const v100 = await seedRelease({moduleId, version: '1.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['First release']})
    await seedRelease({moduleId, version: '1.1.0', publishedAt: new Date('2026-11-25T10:00:00.000Z'), notes: ['Fixed sync', 'Added widgets']})
    await seedRelease({moduleId, version: '1.2.0', publishedAt: new Date('2026-11-27T10:00:00.000Z'), notes: 'Minor fixes'})
    await seedRelease({moduleId, version: '1.3.0', state: 'draft', publishedAt: null, notes: ['Not yet published']})
    await seedRelease({moduleId, version: '1.0.5', state: 'revoked', publishedAt: new Date('2026-11-26T10:00:00.000Z'), notes: ['Revoked']})
    await installModule(account.accountId, v100.extensionVersionId)

    const res = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.unreadCount).toBe(2)
    expect(data.hasMore).toBe(false)
    expect(data.nextCursor).toBeNull()
    expect(data.items.map((item: {version: string}) => item.version)).toEqual(['1.2.0', '1.1.0'])
    expect(data.items[0]).toMatchObject({
      moduleId,
      moduleName: `Update Feed ${moduleId}`,
      version: '1.2.0',
      previousVersion: '1.0.0',
      releaseChannel: 'stable',
      releaseNotes: ['Minor fixes'],
      publishedAt: '2026-11-27T10:00:00.000Z',
      read: false,
      readAt: null,
    })
    expect(data.items[1].releaseNotes).toEqual(['Fixed sync', 'Added widgets'])
    expect(data.items[1].publishedAt).toBe('2026-11-25T10:00:00.000Z')
    expect(JSON.stringify(data)).not.toContain('1.3.0')
    expect(JSON.stringify(data)).not.toContain('1.0.5')
  })

  it('paginates with limit and cursor without overlap', async () => {
    const account = await createVerifiedAccount('uf-page-')
    const v100 = await seedRelease({moduleId: otherModuleId, version: '1.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['First']})
    await seedRelease({moduleId: otherModuleId, version: '1.1.0', publishedAt: new Date('2026-11-21T10:00:00.000Z'), notes: ['One']})
    await seedRelease({moduleId: otherModuleId, version: '1.2.0', publishedAt: new Date('2026-11-22T10:00:00.000Z'), notes: ['Two']})
    await seedRelease({moduleId: otherModuleId, version: '1.3.0', publishedAt: new Date('2026-11-23T10:00:00.000Z'), notes: ['Three']})
    await installModule(account.accountId, v100.extensionVersionId)

    const first = await app.inject({method: 'GET', url: feedUrl('?limit=2'), headers: headersFor(account)})
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data.items.map((item: {version: string}) => item.version)).toEqual(['1.3.0', '1.2.0'])
    expect(first.json().data.hasMore).toBe(true)
    expect(typeof first.json().data.nextCursor).toBe('string')
    expect(first.json().data.unreadCount).toBe(3)

    const second = await app.inject({method: 'GET', url: feedUrl(`?limit=2&cursor=${encodeURIComponent(first.json().data.nextCursor)}`), headers: headersFor(account)})
    expect(second.statusCode, second.body).toBe(200)
    expect(second.json().data.items.map((item: {version: string}) => item.version)).toEqual(['1.1.0'])
    expect(second.json().data.hasMore).toBe(false)
    expect(second.json().data.nextCursor).toBeNull()
    expect(second.json().data.unreadCount).toBe(3)
  })

  it('sorts unread-first by default and newest-first when requested', async () => {
    const account = await createVerifiedAccount('uf-sort-')
    const v100 = await seedRelease({moduleId, version: '2.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['Base']})
    const v210 = await seedRelease({moduleId, version: '2.1.0', publishedAt: new Date('2026-11-25T10:00:00.000Z'), notes: ['Newer']})
    await seedRelease({moduleId, version: '2.2.0', publishedAt: new Date('2026-11-27T10:00:00.000Z'), notes: ['Newest']})
    await installModule(account.accountId, v100.extensionVersionId)
    const marked = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', headers: headersFor(account), payload: {releaseId: v210.releaseId}})
    expect(marked.statusCode, marked.body).toBe(200)

    const unreadFirst = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(unreadFirst.json().data.items.map((item: {version: string}) => item.version)).toEqual(['2.2.0', '2.1.0'])
    expect(unreadFirst.json().data.items.map((item: {read: boolean}) => item.read)).toEqual([false, true])

    const newestFirst = await app.inject({method: 'GET', url: feedUrl('?sort=newest'), headers: headersFor(account)})
    expect(newestFirst.json().data.items.map((item: {version: string}) => item.version)).toEqual(['2.2.0', '2.1.0'])
    expect(newestFirst.json().data.items.map((item: {read: boolean}) => item.read)).toEqual([false, true])
  })

  it('marks one entry read, is idempotent, and marks all read', async () => {
    const account = await createVerifiedAccount('uf-read-')
    const v100 = await seedRelease({moduleId, version: '3.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['Base']})
    const v310 = await seedRelease({moduleId, version: '3.1.0', publishedAt: new Date('2026-11-25T10:00:00.000Z'), notes: ['One']})
    await seedRelease({moduleId, version: '3.2.0', publishedAt: new Date('2026-11-27T10:00:00.000Z'), notes: ['Two']})
    await installModule(account.accountId, v100.extensionVersionId)

    const one = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', headers: headersFor(account), payload: {releaseId: v310.releaseId}})
    expect(one.statusCode, one.body).toBe(200)
    expect(one.json().data).toMatchObject({releaseId: v310.releaseId, read: true})
    expect(typeof one.json().data.readAt).toBe('string')
    const again = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', headers: headersFor(account), payload: {releaseId: v310.releaseId}})
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json().data.readAt).toBe(one.json().data.readAt)

    const afterOne = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(afterOne.json().data.unreadCount).toBe(1)

    const all = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read-all', headers: headersFor(account), payload: {}})
    expect(all.statusCode, all.body).toBe(200)
    expect(all.json().data).toEqual({markedCount: 1, unreadCount: 0})
    const afterAll = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(afterAll.json().data.unreadCount).toBe(0)
    expect(afterAll.json().data.items.every((item: {read: boolean}) => item.read)).toBe(true)
    const allAgain = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read-all', headers: headersFor(account), payload: {}})
    expect(allAgain.json().data).toEqual({markedCount: 0, unreadCount: 0})
  })

  it('is account-scoped: another account cannot see or mark my entries', async () => {
    const accountA = await createVerifiedAccount('uf-scope-a-')
    const accountB = await createVerifiedAccount('uf-scope-b-')
    const v100 = await seedRelease({moduleId, version: '4.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['Base']})
    const v410 = await seedRelease({moduleId, version: '4.1.0', publishedAt: new Date('2026-11-25T10:00:00.000Z'), notes: ['Shared release']})
    await installModule(accountA.accountId, v100.extensionVersionId)
    await installModule(accountB.accountId, v100.extensionVersionId)

    const markedByA = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', headers: headersFor(accountA), payload: {releaseId: v410.releaseId}})
    expect(markedByA.statusCode, markedByA.body).toBe(200)
    const feedB = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(accountB)})
    expect(feedB.json().data.items).toHaveLength(1)
    expect(feedB.json().data.items[0]).toMatchObject({version: '4.1.0', read: false})
    expect(feedB.json().data.unreadCount).toBe(1)

    // A release for a module B never installed is invisible to B, even for marking read.
    const other100 = await seedRelease({moduleId: otherModuleId, version: '5.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['Other base']})
    const other510 = await seedRelease({moduleId: otherModuleId, version: '5.1.0', publishedAt: new Date('2026-11-25T10:00:00.000Z'), notes: ['Other newer']})
    await installModule(accountA.accountId, other100.extensionVersionId)
    const bMarkOther = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', headers: headersFor(accountB), payload: {releaseId: other510.releaseId}})
    expect(bMarkOther.statusCode).toBe(404)
    expect(bMarkOther.json().error.code).toBe('NOT_FOUND')
    const feedBAfter = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(accountB)})
    expect(feedBAfter.json().data.items.map((item: {version: string}) => item.version)).toEqual(['4.1.0'])
  })

  it('hides entries once the module is uninstalled', async () => {
    const account = await createVerifiedAccount('uf-uninst-')
    const v100 = await seedRelease({moduleId, version: '6.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['Base']})
    await seedRelease({moduleId, version: '6.1.0', publishedAt: new Date('2026-11-25T10:00:00.000Z'), notes: ['Newer']})
    await installModule(account.accountId, v100.extensionVersionId)
    const before = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(before.json().data.items).toHaveLength(1)
    await db.updateTable('greenfield_extension_installations').set({status: 'removed'}).where('account_id', '=', account.accountId).execute()
    const after = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(after.json().data).toEqual({items: [], nextCursor: null, hasMore: false, unreadCount: 0})
  })

  it('returns empty release notes when no MPS ingestion exists', async () => {
    const account = await createVerifiedAccount('uf-notes-')
    const v100 = await seedRelease({moduleId, version: '7.0.0', publishedAt: new Date('2026-11-20T10:00:00.000Z'), notes: ['Base'], withIngestion: true})
    await seedRelease({moduleId, version: '7.1.0', publishedAt: new Date('2026-11-25T10:00:00.000Z'), notes: null, withIngestion: false})
    await installModule(account.accountId, v100.extensionVersionId)
    const res = await app.inject({method: 'GET', url: feedUrl(), headers: headersFor(account)})
    expect(res.json().data.items).toHaveLength(1)
    expect(res.json().data.items[0]).toMatchObject({version: '7.1.0', releaseNotes: []})
  })

  it('requires auth for every feed route', async () => {
    expect((await app.inject({method: 'GET', url: feedUrl()})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', payload: {releaseId: 'release:x:1.0.0'}})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read-all', payload: {}})).statusCode).toBe(401)
  })

  it('validates sort, cursor, limit and mark-read input', async () => {
    const account = await createVerifiedAccount('uf-valid-')
    const headers = headersFor(account)
    expect((await app.inject({method: 'GET', url: feedUrl('?sort=bogus'), headers})).statusCode).toBe(400)
    expect((await app.inject({method: 'GET', url: feedUrl('?cursor=!!!not-a-cursor'), headers})).statusCode).toBe(400)
    expect((await app.inject({method: 'GET', url: feedUrl('?limit=0'), headers})).statusCode).toBe(400)
    expect((await app.inject({method: 'GET', url: feedUrl('?limit=51'), headers})).statusCode).toBe(400)
    const missing = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', headers, payload: {}})
    expect(missing.statusCode).toBe(400)
    const unknown = await app.inject({method: 'POST', url: '/v1/modules/updates/feed/read', headers, payload: {releaseId: 'release:does-not-exist:9.9.9'}})
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json().error.code).toBe('NOT_FOUND')
  })
})
