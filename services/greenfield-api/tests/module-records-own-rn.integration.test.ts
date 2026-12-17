import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {sql, type Kysely} from 'kysely'
import {manifestChecksum, type GreenfieldModuleManifestV1} from '@modula/greenfield-module-manifest'
import type {GreenfieldModuleCollectionDefinition} from '@modula/greenfield-module-ui-contracts'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import type {Database} from '../src/database/types.js'
import {parseRnRecordCollections} from '../src/product-standard/rn-records-own.js'
import {stageVerifiedRelease} from './helpers/registry-fixtures.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {
  authorizedReleaseServiceFromEnv,
  configureAuthorizedRegistryAuthorityEnv,
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

/**
 * records.own@1 server enforcement against a disposable Postgres:
 * typed RN collections registered with the mapper's marker get the
 * private-only profile, in-transaction quotas, acting-identity refusal
 * and complete export. Registration itself is simulated by inserting
 * the mapped definition exactly as the (still unmounted) registry
 * integration will; nothing here claims an RN product is installable.
 */
describeIf('records.own@1 RN records enforcement', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let adminPool: pg.Pool
  let roleFixture: AuthorizedPublicationRoleFixture
  let token = ''
  let accountId = ''
  let moduleId = ''
  let installationId = ''
  let definition: GreenfieldModuleCollectionDefinition

  const declaration = [{
    id: 'task',
    schemaVersion: '1.0.0',
    title: 'Tasks',
    defaultVisibility: 'private',
    retentionPolicy: 'keepOnUninstall',
    fields: [
      {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
      {fieldId: 'notes', name: 'notes', type: 'multilineText', label: 'Notes'},
      {fieldId: 'done', name: 'done', type: 'boolean', label: 'Done'},
    ],
    searchableFields: ['title'],
    filterableFields: ['done'],
    sortableFields: [],
  }]

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES = 'true'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4027'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4027'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_CHECKPOINT_SIGNING_KEY = 'rn-records-own-test-cursor-signing-key'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    // Self-provision the disposable authority roles the release
    // publication fixtures require (the shared CI job normally provides
    // them through the environment).
    adminPool = new pg.Pool({connectionString: databaseUrl!})
    roleFixture = await provisionAuthorizedPublicationRoles({
      adminPool,
      targetDatabaseUrl: databaseUrl!,
      targetDb: db,
      suffix: 'rnown1217',
    })
    configureAuthorizedRegistryAuthorityEnv(roleFixture)
    process.env.MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL = roleFixture.urls.publisherTrustAuthority
    await authorizeFirstPartyPublisherFixture(db, 'audit', 'Audit Fixtures', 'audit.module')

    const suffix = Date.now().toString(36)
    moduleId = `audit.module.rnown-${suffix}`
    const account = await registerAccount(`rnown-${suffix}@example.com`, `rnown${suffix}`.slice(0, 20))
    token = account.token
    accountId = account.accountId

    definition = parseRnRecordCollections(moduleId, declaration)[0]!
    const permissions = ['read', 'write', 'delete'].map(operation => `records:module.${moduleId}.task:${operation}`)
    const manifest = moduleManifest(moduleId, definition, permissions)
    const releases = authorizedReleaseServiceFromEnv(db, databaseUrl!)
    const imported = await releases.importPendingReview(manifest)
    await stageVerifiedRelease(db, imported.releaseId)
    const published = await releases.publishRelease(moduleId, manifest.version)
    installationId = `rnown-installation:${moduleId}:${accountId}`
    await db.insertInto('greenfield_module_record_collections').values({
      collection_id: `collection:${published.releaseId}:task`,
      release_id: published.releaseId,
      module_id: moduleId,
      collection: definition.collection,
      schema_ref: definition.schemaRef,
      default_visibility: definition.defaultVisibility,
      fields: jsonb(definition.fields),
      searchable_fields: jsonb(definition.searchableFields),
      filterable_fields: jsonb(definition.filterableFields),
      sortable_fields: jsonb(definition.sortableFields),
      folder_field: null,
      reference_fields: jsonb(definition.referenceFields ?? []),
      schema_definition: jsonb(definition.schemaDefinition ?? {}),
      retention_policy: definition.retentionPolicy ?? 'keepOnUninstall',
      registration_status: 'registered',
      created_at: new Date(),
      updated_at: new Date(),
    }).execute()
    await db.insertInto('greenfield_extension_installations').values({
      installation_id: installationId,
      extension_version_id: imported.extensionVersionId,
      account_id: accountId,
      status: 'enabled',
      config: {},
      created_at: new Date(),
      updated_at: new Date(),
    }).execute()
    await db.insertInto('greenfield_module_permission_reviews').values({
      review_id: `rnown-review:${moduleId}:${accountId}`,
      installation_id: installationId,
      release_id: published.releaseId,
      account_id: accountId,
      granted_permissions: jsonb(permissions),
      denied_permissions: jsonb([]),
      high_risk_increase: false,
      idempotency_key: `review:${moduleId}`,
      reviewed_at: new Date(),
    }).execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (adminPool && roleFixture) await dropAuthorizedPublicationRoles(adminPool, roleFixture).catch(() => undefined)
    await adminPool?.end()
  })

  async function registerAccount(email: string, handle: string) {
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: 'RN Records User', acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(session.statusCode, session.body).toBe(200)
    return {accountId: register.json().data.accountId as string, token: session.json().data.accessToken as string}
  }

  async function request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) {
    return app.inject({method, url, headers: {authorization: `Bearer ${token}`, ...headers}, payload})
  }

  it('creates, reads and lists private records through the existing routes', async () => {
    const created = await request('POST', `/v1/modules/${moduleId}/records/task`, {
      mutationId: 'rn-create-1',
      data: {title: 'First task', done: false},
    })
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json().data.visibility).toBe('private')
    const list = await request('GET', `/v1/modules/${moduleId}/records/task`)
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().data.items).toHaveLength(1)
  })

  it('refuses non-private writes and unknown fields', async () => {
    const teams = await request('POST', `/v1/modules/${moduleId}/records/task`, {
      mutationId: 'rn-create-teams',
      visibility: 'teams',
      data: {title: 'Shared task'},
    })
    expect(teams.statusCode, teams.body).toBe(403)
    const unknown = await request('POST', `/v1/modules/${moduleId}/records/task`, {
      mutationId: 'rn-create-unknown',
      data: {title: 'Nope', hacker: 'field'},
    })
    expect(unknown.statusCode, unknown.body).toBe(400)
    expect(unknown.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('refuses an acting identity on records routes and on export', async () => {
    const acting = {'x-acting-actor': 'actor-some-page'}
    const list = await request('GET', `/v1/modules/${moduleId}/records/task`, undefined, acting)
    expect(list.statusCode, list.body).toBe(403)
    expect(list.json().error.code).toBe('FORBIDDEN')
    const create = await request('POST', `/v1/modules/${moduleId}/records/task`, {
      mutationId: 'rn-create-acting',
      data: {title: 'Acting write'},
    }, acting)
    expect(create.statusCode, create.body).toBe(403)
    const exported = await request('POST', `/v1/modules/${moduleId}/export`, {format: 'json'}, acting)
    expect(exported.statusCode, exported.body).toBe(403)
    // The caller's own primary actor header is not an acting identity.
    const own = await request('GET', `/v1/modules/${moduleId}/records/task`, undefined, {'x-acting-actor': `actor-${accountId}`})
    expect(own.statusCode, own.body).toBe(200)
  })

  it('refuses a record above the 240,000-byte records.own@1 cap', async () => {
    const oversized = await request('POST', `/v1/modules/${moduleId}/records/task`, {
      mutationId: 'rn-create-oversized',
      data: {title: 'Big', notes: 'x'.repeat(300_000)},
    })
    expect(oversized.statusCode, oversized.body).toBe(400)
    expect(oversized.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('exports completely, including soft-deleted records, beyond no row cap', async () => {
    const second = await request('POST', `/v1/modules/${moduleId}/records/task`, {
      mutationId: 'rn-create-2',
      data: {title: 'Second task'},
    })
    expect(second.statusCode, second.body).toBe(201)
    const recordId = second.json().data.record_id as string
    const revision = second.json().data.revision as number
    const deleted = await request('DELETE', `/v1/modules/${moduleId}/records/task/${recordId}`, {
      mutationId: 'rn-delete-2',
      expectedRevision: revision,
    })
    expect(deleted.statusCode, deleted.body).toBe(200)
    const exported = await request('POST', `/v1/modules/${moduleId}/export`, {format: 'json'})
    expect(exported.statusCode, exported.body).toBe(200)
    const manifest = exported.json().data.manifest
    expect(manifest.complete).toBe(true)
    expect(manifest.recordCount).toBe(2)
    expect(manifest.activeRecordCount).toBe(1)
    expect(manifest.deletedRecordCount).toBe(1)
    const body = exported.json().data.body as string
    expect(body).toContain('Second task')
    expect(body).toContain('deletedAt')
  })

  it('refuses creates at the per-collection record cap, counting soft-deleted rows', async () => {
    // Seed the collection to the cap directly (10,000 rows), then a
    // further API create must be refused by the in-transaction quota.
    await sql`
      INSERT INTO greenfield_module_records
        (record_id, account_id, module_id, installation_id, collection, schema_ref, visibility, data, search_text, folder_ref, source_uri, retained_after_uninstall, revision, created_at, updated_at, deleted_at)
      SELECT 'seed-' || g, ${accountId}, ${moduleId}, ${installationId}, 'task', ${definition.schemaRef}, 'private',
             jsonb_build_object('title', 'Seed ' || g), 'Seed ' || g, NULL, NULL, false, 1, now(), now(), NULL
      FROM generate_series(1, 10000) AS g
    `.execute(db)
    const over = await request('POST', `/v1/modules/${moduleId}/records/task`, {
      mutationId: 'rn-create-over-cap',
      data: {title: 'One too many'},
    })
    expect(over.statusCode, over.body).toBe(400)
    expect(over.json().error.code).toBe('VALIDATION_FAILED')
    // Reads and export remain available at the cap.
    const list = await request('GET', `/v1/modules/${moduleId}/records/task?limit=1`)
    expect(list.statusCode, list.body).toBe(200)
    const exported = await request('POST', `/v1/modules/${moduleId}/export`, {format: 'json'})
    expect(exported.statusCode, exported.body).toBe(200)
    expect(exported.json().data.manifest.recordCount).toBe(10_002)
    expect(exported.json().data.manifest.complete).toBe(true)
  })
})

function moduleManifest(
  moduleId: string,
  collection: GreenfieldModuleCollectionDefinition,
  permissions: string[],
): GreenfieldModuleManifestV1 {
  const manifest: GreenfieldModuleManifestV1 = {
    manifestVersion: 1,
    moduleId,
    name: moduleId,
    description: 'Synthetic records.own@1 fixture.',
    version: '1.0.0',
    publisher: {publisherId: 'audit', displayName: 'Audit Fixtures'},
    source: {
      provider: 'github',
      repository: `modula-mod/${moduleId.replaceAll('.', '-')}`,
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'module.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['rnown-synthetic-fixture']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web', 'ios', 'android'],
    },
    permissions: permissions.map(permission => ({permission, reason: 'Synthetic records.own@1 acceptance', risk: 'medium'})),
    contributions: {
      schemas: [{
        id: `${moduleId}.schemas.${collection.collection}`,
        title: collection.collection,
        schemaRef: collection.schemaRef,
        collection: collection.collection,
        defaultVisibility: 'private',
      }],
    },
    extensions: {},
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
  }
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}
