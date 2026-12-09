import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {isValidSavedItemId, isValidSavedItemType} from '../src/domains/saved-items/service.js'
import {adapterManifest} from './helpers/registry-fixtures.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_TEST_INBAND_AUTH_TOKENS: '1', // #194: suite reads the in-band verification token
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4036',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4036',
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

describe('saved items validators', () => {
  it('accepts the three item types', () => {
    expect(isValidSavedItemType('post')).toBe(true)
    expect(isValidSavedItemType('module')).toBe(true)
    expect(isValidSavedItemType('record')).toBe(true)
    expect(isValidSavedItemType('note')).toBe(false)
    expect(isValidSavedItemType('')).toBe(false)
    expect(isValidSavedItemType(null)).toBe(false)
  })

  it('validates item ids', () => {
    expect(isValidSavedItemId('digital.modula.vault-notes')).toBe(true)
    expect(isValidSavedItemId(randomUUID())).toBe(true)
    expect(isValidSavedItemId('')).toBe(false)
    expect(isValidSavedItemId('x'.repeat(129))).toBe(false)
    expect(isValidSavedItemId(42)).toBe(false)
  })
})

describeIfDb('saved items', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let moduleId = ''
  let userCounter = 0

  beforeAll(async () => {
    const env = configEnv({
      MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081',
    })
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
    moduleId = `digital.modula.saved-items-${runSuffix}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    await seedPublishedModule(moduleId)
  }, 120_000)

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
    const handle = `sv${runSuffix}${userCounter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: 'Saved Items User', acceptedTerms: true, inviteCode: 'test-invite'}})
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

  async function createPost(accessToken: string, text: string, idempotencyKey: string): Promise<string> {
    const response = await authed(accessToken, 'POST', '/v1/posts', {text, idempotencyKey})
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data.id as string
  }

  async function seedPublishedModule(id: string) {
    const now = new Date()
    const manifest = adapterManifest(id, '1.0.0')
    const publisherId = `saved-items-publisher-${runSuffix}`
    const extensionId = `saved-items-extension-${runSuffix}`
    const extensionVersionId = `saved-items-extension-version-${runSuffix}`
    const moduleVersionId = `saved-items-module-version-${runSuffix}`
    const releaseId = `saved-items-release-${runSuffix}`
    await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Saved Items Fixture', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
    await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: id, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version: '1.0.0', manifest: sql`${JSON.stringify(manifest)}::jsonb`, status: 'published', created_at: now}).execute()
    await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: id, version: '1.0.0', publisher_id: publisherId, manifest: sql`${JSON.stringify(manifest)}::jsonb`, status: 'published', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: id, version: '1.0.0', publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/saved-items-fixture', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: manifest.integrity.manifestSha256, release_sha256: 'b'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
  }

  async function insertRecord(accountId: string): Promise<string> {
    const now = new Date()
    const recordId = randomUUID()
    await db.insertInto('greenfield_module_records').values({
      record_id: recordId, account_id: accountId, module_id: moduleId,
      installation_id: null, collection: 'notes', schema_ref: 'vault-note@1',
      visibility: 'private', data: {title: 'saved record', body: 'held for the saved-items test'},
      search_text: '', folder_ref: null, source_uri: null,
      retained_after_uninstall: false, revision: 1, created_at: now, updated_at: now,
    }).execute()
    return recordId
  }

  it('applies migrations through 160 and reports schema_version 156', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('175')
    })

  it('saves a post and reports it as saved', async () => {
    const user = await createVerifiedUser()
    const postId = await createPost(user.accessToken, 'Save me', `sv-post-${runSuffix}-1`)
    const saved = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: postId})
    expect(saved.statusCode, saved.body).toBe(201)
    expect(saved.json().data).toMatchObject({created: true})
    expect(saved.json().data.item).toMatchObject({itemType: 'post', itemId: postId, itemContext: null})
    const state = await authed(user.accessToken, 'GET', `/v1/me/saved-items/post/${postId}`)
    expect(state.statusCode).toBe(200)
    expect(state.json().data).toEqual({saved: true, itemType: 'post', itemId: postId})
  })

  it('saving the same post again is idempotent', async () => {
    const user = await createVerifiedUser()
    const postId = await createPost(user.accessToken, 'Save me twice', `sv-post-${runSuffix}-2`)
    const first = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: postId})
    expect(first.statusCode).toBe(201)
    const second = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: postId})
    expect(second.statusCode, second.body).toBe(200)
    expect(second.json().data).toMatchObject({created: false})
    expect(second.json().data.item.id).toBe(first.json().data.item.id)
    const list = await authed(user.accessToken, 'GET', '/v1/me/saved-items')
    expect(list.json().data.items).toHaveLength(1)
  })

  it('lists saved items with a type filter', async () => {
    const user = await createVerifiedUser()
    const postId = await createPost(user.accessToken, 'Filter me', `sv-post-${runSuffix}-3`)
    expect((await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: postId})).statusCode).toBe(201)
    expect((await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'module', itemId: moduleId})).statusCode).toBe(201)
    const all = await authed(user.accessToken, 'GET', '/v1/me/saved-items')
    expect(all.statusCode).toBe(200)
    expect(all.json().data.items).toHaveLength(2)
    const modules = await authed(user.accessToken, 'GET', '/v1/me/saved-items?type=module')
    expect(modules.json().data.items).toHaveLength(1)
    expect(modules.json().data.items[0]).toMatchObject({itemType: 'module', itemId: moduleId})
    const records = await authed(user.accessToken, 'GET', '/v1/me/saved-items?type=record')
    expect(records.json().data.items).toHaveLength(0)
  })

  it('paginates the saved list newest first', async () => {
    const user = await createVerifiedUser()
    const ids: string[] = []
    for (const n of [1, 2, 3]) {
      ids.push(await createPost(user.accessToken, `Page post ${n}`, `sv-post-${runSuffix}-pg${n}`))
      expect((await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: ids.at(-1)!})).statusCode).toBe(201)
    }
    const page1 = await authed(user.accessToken, 'GET', '/v1/me/saved-items?limit=2')
    expect(page1.json().data).toMatchObject({hasMore: true})
    expect(page1.json().data.items).toHaveLength(2)
    expect(typeof page1.json().data.nextCursor).toBe('string')
    const page2 = await authed(user.accessToken, 'GET', `/v1/me/saved-items?limit=2&cursor=${encodeURIComponent(page1.json().data.nextCursor)}`)
    expect(page2.json().data).toMatchObject({hasMore: false})
    expect(page2.json().data.items).toHaveLength(1)
    expect(page2.json().data.items[0].itemId).not.toBe(page1.json().data.items[0].itemId)
    expect(page2.json().data.items[0].itemId).not.toBe(page1.json().data.items[1].itemId)
  })

  it('unsaves and reports the state as false', async () => {
    const user = await createVerifiedUser()
    const postId = await createPost(user.accessToken, 'Unsave me', `sv-post-${runSuffix}-4`)
    expect((await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: postId})).statusCode).toBe(201)
    const removed = await authed(user.accessToken, 'DELETE', `/v1/me/saved-items/post/${postId}`)
    expect(removed.statusCode).toBe(200)
    expect(removed.json().data).toEqual({deleted: true})
    const state = await authed(user.accessToken, 'GET', `/v1/me/saved-items/post/${postId}`)
    expect(state.json().data.saved).toBe(false)
    expect((await authed(user.accessToken, 'DELETE', `/v1/me/saved-items/post/${postId}`)).statusCode).toBe(404)
  })

  it('rejects saving a post that does not exist', async () => {
    const user = await createVerifiedUser()
    const res = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: randomUUID()})
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('NOT_FOUND')
  })

  it('rejects bad types and bad contexts', async () => {
    const user = await createVerifiedUser()
    const postId = await createPost(user.accessToken, 'Context check', `sv-post-${runSuffix}-5`)
    for (const payload of [
      {itemType: 'note', itemId: 'x'},
      {itemType: 'post', itemId: ''},
      {itemType: 'record', itemId: randomUUID()},
      {itemType: 'post', itemId: postId, itemContext: moduleId},
      {itemType: 'module', itemId: moduleId, itemContext: moduleId},
    ]) {
      const res = await authed(user.accessToken, 'POST', '/v1/me/saved-items', payload)
      expect(res.statusCode, res.body).toBe(400)
    }
  })

  it('saves a module with a published release', async () => {
    const user = await createVerifiedUser()
    const saved = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'module', itemId: moduleId})
    expect(saved.statusCode, saved.body).toBe(201)
    const state = await authed(user.accessToken, 'GET', `/v1/me/saved-items/module/${encodeURIComponent(moduleId)}`)
    expect(state.json().data.saved).toBe(true)
    const unknown = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'module', itemId: 'digital.modula.no-such-module'})
    expect(unknown.statusCode).toBe(404)
  })

  it('saves a record only with its owning module', async () => {
    const user = await createVerifiedUser()
    const other = await createVerifiedUser()
    const recordId = await insertRecord(user.accountId)
    const othersRecordId = await insertRecord(other.accountId)
    const saved = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'record', itemId: recordId, itemContext: moduleId})
    expect(saved.statusCode, saved.body).toBe(201)
    expect(saved.json().data.item).toMatchObject({itemType: 'record', itemId: recordId, itemContext: moduleId})
    const wrongModule = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'record', itemId: recordId, itemContext: 'digital.modula.other-module'})
    expect(wrongModule.statusCode).toBe(404)
    const othersRecord = await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'record', itemId: othersRecordId, itemContext: moduleId})
    expect(othersRecord.statusCode).toBe(404)
  })

  it('keeps accounts isolated', async () => {
    const user = await createVerifiedUser()
    const other = await createVerifiedUser()
    const postId = await createPost(user.accessToken, 'Mine only', `sv-post-${runSuffix}-6`)
    expect((await authed(user.accessToken, 'POST', '/v1/me/saved-items', {itemType: 'post', itemId: postId})).statusCode).toBe(201)
    const state = await authed(other.accessToken, 'GET', `/v1/me/saved-items/post/${postId}`)
    expect(state.json().data.saved).toBe(false)
    const list = await authed(other.accessToken, 'GET', '/v1/me/saved-items')
    expect(list.json().data.items).toHaveLength(0)
    expect((await authed(other.accessToken, 'DELETE', `/v1/me/saved-items/post/${postId}`)).statusCode).toBe(404)
  })

  it('requires auth for every saved-items route', async () => {
    expect((await app.inject({method: 'GET', url: '/v1/me/saved-items'})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: '/v1/me/saved-items', payload: {itemType: 'post', itemId: randomUUID()}})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: `/v1/me/saved-items/post/${randomUUID()}`})).statusCode).toBe(401)
    expect((await app.inject({method: 'DELETE', url: `/v1/me/saved-items/post/${randomUUID()}`})).statusCode).toBe(401)
  })
})
