import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {stageVerifiedRelease} from './helpers/registry-fixtures.js'
import {sql, type Kysely} from 'kysely'
import pg from 'pg'
import {governedFunctionInvokeCapability} from '@modula/greenfield-contracts'
import {
  manifestChecksum,
  type GreenfieldModuleManifestV1,
} from '@modula/greenfield-module-manifest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import type {Database} from '../src/database/types.js'
import {
  VAULT_NOTES_GOVERNED_FUNCTION_VERSION,
  VAULT_NOTES_MODULE_ID,
} from '../src/modules/vault-notes-functions.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {
  authorizedReleaseServiceFromEnv,
  clearAuthorizedRegistryAuthorityEnv,
  configureAuthorizedRegistryAuthorityEnv,
  provisionAuthorizedPublicationRoles,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const moduleId = VAULT_NOTES_MODULE_ID
const functionVersion = VAULT_NOTES_GOVERNED_FUNCTION_VERSION
const noteCreateId = `${moduleId}.function.note.create`
const noteCreateDailyId = `${moduleId}.function.note.create-daily`

// D1 (function.invoke): the module declares note.create and note.create-daily
// as governed server functions (version 1.0.0). Before this fix the invoke
// endpoint always answered FUNCTION_NOT_AVAILABLE for them: the declarations
// carried neither version nor executionMode, the validator rejected their
// fully-qualified ids, and no server implementation existed at all.
describeIf('MODULE-PLATFORM-02D Vault Notes governed functions (D1)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let config: ReturnType<typeof loadConfig>
  let token = ''
  let accountId = ''
  let fixture: ModuleFixture
  let adminPool: pg.Pool | null = null
  let authorities: AuthorizedPublicationRoleFixture | null = null
  const suffix = Date.now().toString(36)

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
    process.env.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES = 'true'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4028'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4028'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_CHECKPOINT_SIGNING_KEY = 'mp02d-vault-notes-test-key'
    await migrateUp(databaseUrl!)
    config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
    // The release import runs through the authority-separated registry
    // adapter, which needs disposable authority roles (the same pattern the
    // registry-trust suites use). MODULA_TEST_DATABASE_URL already connects
    // as the test superuser, so it doubles as the admin pool.
    adminPool = new pg.Pool({connectionString: databaseUrl, max: 1})
    authorities = await provisionAuthorizedPublicationRoles({adminPool, targetDatabaseUrl: databaseUrl!, targetDb: db, suffix: `mp02d-${suffix}`})
    configureAuthorizedRegistryAuthorityEnv(authorities)
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'digital.modula')
    const account = await registerAccount(`mp02d-vault-${suffix}@example.com`, `mp02dvn${suffix}`.slice(0, 20))
    token = account.token
    accountId = account.accountId
    fixture = await seedVaultNotes(db, accountId)
  })

  afterAll(async () => {
    clearAuthorizedRegistryAuthorityEnv()
    await adminPool?.end()
    await app?.close()
    await db?.destroy()
  })

  it('creates a note through governed note.create', async () => {
    const created = await invoke(noteCreateId, {
      mutationId: 'd1-note-create-once',
      input: {
        title: 'Governed note',
        document: {schemaVersion: '1.0.0', blocks: [{id: 'block-1', type: 'paragraph', text: 'Hello governed'}]},
        idempotencyKey: 'd1-note-create-once',
      },
    })
    expect(created.statusCode).toBe(200)
    expect(created.json().data).toMatchObject({status: 'completed', output: {title: 'Governed note', revision: 1}})
    const noteId = created.json().data.output.id as string
    const row = await db.selectFrom('greenfield_module_records').select(['data', 'revision'])
      .where('account_id', '=', accountId).where('module_id', '=', moduleId)
      .where('collection', '=', 'note').where('record_id', '=', noteId).executeTakeFirstOrThrow()
    const data = row.data as Record<string, unknown>
    expect(data.plainTextProjection).toBe('Hello governed')
    expect(data.dataSchemaVersion).toBe('1.0.0')
    expect(row.revision).toBe(1)
    const ledger = await db.selectFrom('greenfield_function_invocations').select(['status', 'success'])
      .where('account_id', '=', accountId).where('function_id', '=', noteCreateId)
      .where('status', '=', 'completed').execute()
    expect(ledger).toHaveLength(1)
    expect(ledger[0].success).toBe(true)
  })

  it('creates then reopens the daily note through governed note.create-daily', async () => {
    const today = new Date().toISOString().slice(0, 10)
    const first = await invoke(noteCreateDailyId, {mutationId: 'd1-daily-once', input: {idempotencyKey: 'd1-daily-once'}})
    expect(first.statusCode).toBe(200)
    expect(first.json().data).toMatchObject({status: 'completed', output: {title: today, revision: 1}})
    const noteId = first.json().data.output.id as string

    const replay = await invoke(noteCreateDailyId, {mutationId: 'd1-daily-once', input: {idempotencyKey: 'd1-daily-once'}})
    expect(replay.statusCode).toBe(200)
    expect(replay.json().data).toMatchObject({idempotent: true, output: {id: noteId}})

    const second = await invoke(noteCreateDailyId, {mutationId: 'd1-daily-twice', input: {idempotencyKey: 'd1-daily-twice'}})
    expect(second.statusCode).toBe(200)
    expect(second.json().data.output.id).toBe(noteId)

    const rows = await db.selectFrom('greenfield_module_records').select(['record_id'])
      .where('account_id', '=', accountId).where('module_id', '=', moduleId).where('collection', '=', 'note')
      .where(sql`greenfield_module_records.data ->> 'dailyDate'`, '=', today).execute()
    expect(rows).toHaveLength(1)
    const stored = await db.selectFrom('greenfield_module_records').select(['data'])
      .where('record_id', '=', noteId).executeTakeFirstOrThrow()
    const data = stored.data as Record<string, unknown>
    expect(data.dailyDate).toBe(today)
    expect(data.plainTextProjection).toBe('## Priorities\n## Notes\n## Reflection')
  })

  it('creates the daily note from a template record', async () => {
    const template = await createRecord('template', {
      name: 'Dated',
      description: 'A dated template.',
      titlePattern: 'Daily {{date}}',
      document: {schemaVersion: '1.0.0', blocks: [{id: 'block-1', type: 'paragraph', text: 'Template body'}]},
      properties: {version: '1.0.0', values: []},
      system: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const templateId = template.record_id as string
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    const created = await invoke(noteCreateDailyId, {
      mutationId: 'd1-daily-template-once',
      input: {date: tomorrow, templateId, idempotencyKey: 'd1-daily-template-once'},
    })
    expect(created.statusCode).toBe(200)
    expect(created.json().data).toMatchObject({status: 'completed', output: {title: `Daily ${tomorrow}`, revision: 1}})
    const row = await db.selectFrom('greenfield_module_records').select(['data'])
      .where('record_id', '=', created.json().data.output.id as string).executeTakeFirstOrThrow()
    const data = row.data as Record<string, unknown>
    expect(data.dailyDate).toBe(tomorrow)
    expect(data.plainTextProjection).toBe('Template body')
    expect(data.templateId).toEqual({record: {moduleId, recordType: 'template', recordId: templateId}})
  })

  it('rejects unknown versions, undeclared functions and invalid input', async () => {
    const wrongVersion = await invoke(noteCreateDailyId, {mutationId: 'd1-wrong-version', input: {idempotencyKey: 'd1-wrong-version'}}, '9.9.9')
    expect(wrongVersion.statusCode).toBe(404)
    expect(wrongVersion.json().error.code).toBe('FUNCTION_NOT_AVAILABLE')

    const undeclared = await invoke(`${moduleId}.function.note.delete`, {input: {}})
    expect(undeclared.statusCode).toBe(404)
    expect(undeclared.json().error.code).toBe('FUNCTION_NOT_AVAILABLE')

    const invalid = await invoke(noteCreateId, {
      mutationId: 'd1-invalid', input: {document: {schemaVersion: '1.0.0', blocks: []}, idempotencyKey: 'd1-invalid'},
    })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('denies invoke without the reviewed capability', async () => {
    await setPermissions(fixture.permissions.filter(permission => permission !== governedFunctionInvokeCapability(moduleId, noteCreateDailyId)))
    const denied = await invoke(noteCreateDailyId, {mutationId: 'd1-denied', input: {idempotencyKey: 'd1-denied'}})
    expect(denied.statusCode).toBe(403)
    expect(denied.json().error.code).toBe('MODULE_PERMISSION_DENIED')
    await setPermissions(fixture.permissions)
  })

  it('refuses acting identities, unknown body fields and loose mutation ids (contract v1)', async () => {
    // Module records are account-scoped: a Page must not silently write
    // into the personal account behind it.
    const acting = await app.inject({
      method: 'POST',
      url: `/v1/modules/${moduleId}/functions/${noteCreateDailyId}/${functionVersion}/invoke`,
      headers: {authorization: `Bearer ${token}`, 'x-acting-actor': 'actor-some-page'},
      payload: {mutationId: 'v1-acting', input: {idempotencyKey: 'v1-acting'}},
    })
    expect(acting.statusCode).toBe(403)
    expect(acting.json().error.code).toBe('FORBIDDEN')

    const unknown = await authenticated('POST', `/v1/modules/${moduleId}/functions/${noteCreateDailyId}/${functionVersion}/invoke`, {
      mutationId: 'v1-unknown', input: {idempotencyKey: 'v1-unknown'}, accountId: 'someone-else',
    })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json().error.code).toBe('VALIDATION_FAILED')

    const nullInput = await authenticated('POST', `/v1/modules/${moduleId}/functions/${noteCreateDailyId}/${functionVersion}/invoke`, {
      mutationId: 'v1-null', input: null,
    })
    expect(nullInput.statusCode).toBe(400)

    const loose = await invoke(noteCreateDailyId, {mutationId: 'has spaces\r\nx', input: {idempotencyKey: 'v1-loose'}})
    expect(loose.statusCode).toBe(400)
    expect(loose.json().error.code).toBe('VALIDATION_FAILED')

    const missing = await invoke(noteCreateDailyId, {input: {idempotencyKey: 'v1-missing'}})
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error.code).toBe('VALIDATION_FAILED')

    // None of the refusals above created or ledgered anything.
    const ledger = await db.selectFrom('greenfield_function_mutations').select(['mutation_id'])
      .where('account_id', '=', accountId)
      .where('mutation_id', 'in', ['v1-acting', 'v1-unknown', 'v1-null']).execute()
    expect(ledger).toEqual([])
  })

  it('accepts the primary acting actor, refuses oversized bodies and duplicate declarations (contract v1)', async () => {
    const primary = await app.inject({
      method: 'POST',
      url: `/v1/modules/${moduleId}/functions/${noteCreateDailyId}/${functionVersion}/invoke`,
      headers: {authorization: `Bearer ${token}`, 'x-acting-actor': `actor-${accountId}`},
      payload: {mutationId: 'v1-primary-actor', input: {idempotencyKey: 'v1-primary-actor'}},
    })
    expect(primary.statusCode, primary.body).toBe(200)
    expect(primary.json().data.status).toBe('completed')

    const oversized = await app.inject({
      method: 'POST',
      url: `/v1/modules/${moduleId}/functions/${noteCreateDailyId}/${functionVersion}/invoke`,
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
      payload: JSON.stringify({mutationId: 'v1-oversized', input: {idempotencyKey: 'v1-oversized', pad: 'x'.repeat(330_000)}}),
    })
    expect(oversized.statusCode).toBe(413)

    const declared = await db.selectFrom('greenfield_module_contributions').selectAll()
      .where('release_id', '=', fixture.releaseId).where('module_id', '=', moduleId)
      .where('contribution_type', '=', 'function').execute()
    const original = declared.find(row => (row.manifest as Record<string, unknown>).functionId === noteCreateDailyId)
    expect(original).toBeDefined()
    const duplicateId = `${original!.contribution_id}-v1-duplicate`
    const manifest = original!.manifest as Record<string, unknown>
    try {
      await db.insertInto('greenfield_module_contributions').values({
        ...original!,
        contribution_id: duplicateId,
        contribution_key: `${original!.contribution_key}-v1-duplicate`,
        manifest: jsonb(manifest),
      }).execute()
      const duplicate = await invoke(noteCreateDailyId, {mutationId: 'v1-duplicate', input: {idempotencyKey: 'v1-duplicate'}})
      expect(duplicate.statusCode).toBe(400)
      expect(duplicate.json().error.code).toBe('VALIDATION_FAILED')

      // An invalid execution mode on the duplicate must not filter it away.
      await db.updateTable('greenfield_module_contributions')
        .set({manifest: jsonb({...manifest, executionMode: 'bogus'})})
        .where('contribution_id', '=', duplicateId).execute()
      const invalidDuplicate = await invoke(noteCreateDailyId, {mutationId: 'v1-duplicate-bogus', input: {idempotencyKey: 'v1-duplicate-bogus'}})
      expect(invalidDuplicate.statusCode).toBe(400)
      expect(invalidDuplicate.json().error.code).toBe('VALIDATION_FAILED')
    } finally {
      await db.deleteFrom('greenfield_module_contributions').where('contribution_id', '=', duplicateId).execute()
    }
  })

  async function registerAccount(email: string, handle: string) {
    const password = 'secure-pass-word-1'
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {
      email, password, handle, displayName: 'MP02D Vault Notes User', acceptedTerms: true, inviteCode: 'test-invite',
    }})
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(session.statusCode).toBe(200)
    return {accountId: register.json().data.accountId as string, token: session.json().data.accessToken as string}
  }

  function authenticated(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) {
    return app.inject({method, url, headers: {authorization: `Bearer ${token}`}, payload})
  }

  function invoke(functionId: string, payload: {mutationId?: string; input?: unknown}, version = functionVersion) {
    return authenticated('POST', `/v1/modules/${moduleId}/functions/${functionId}/${version}/invoke`, payload)
  }

  async function createRecord(collection: string, data: Record<string, unknown>) {
    const response = await authenticated('POST', `/v1/modules/${moduleId}/records/${collection}`, {data})
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data as Record<string, unknown>
  }

  async function setPermissions(permissions: string[]) {
    await db.updateTable('greenfield_module_permission_reviews').set({granted_permissions: jsonb(permissions), reviewed_at: new Date()})
      .where('review_id', '=', fixture.reviewId).execute()
  }
})

type ModuleFixture = {
  moduleId: string
  releaseId: string
  installationId: string
  reviewId: string
  permissions: string[]
}

async function cleanPriorRelease(db: Kysely<Database>, moduleId: string): Promise<void> {
  // Re-runs share the test database, and this fixture must use the real
  // module id (the built-in handler allow-list keys on it), so a previous
  // run's release still exists. Remove it and its dependents first; the
  // rows are synthetic test data in the test DB only.
  // Release ids are deterministic (module-release:moduleId:1.0.0), and every
  // dependent row is keyed off the release id, so a failed import can leave
  // orphans behind with no release row — clear them all unconditionally.
  const releaseId = `module-release:${moduleId}:1.0.0`
  const releaseIds = [releaseId]
  await db.transaction().execute(async trx => {
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await trx.deleteFrom('greenfield_module_permission_reviews').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_module_record_collections').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_module_contributions').where('module_id', '=', moduleId).execute()
    await trx.deleteFrom('greenfield_module_release_signatures').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_module_sources').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_module_dependencies').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_module_permissions').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_extension_targets').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_extension_points').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_module_license_evidence').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_module_release_integrity').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('module_backend_definitions').where('release_id', 'in', releaseIds).execute()
    await trx.deleteFrom('greenfield_extension_installations').where('extension_version_id', '=', `${moduleId}@1.0.0`).execute()
    // Deterministic ids (extensionVersionId = moduleId@version, moduleVersionId
    // = module-version:moduleId:version) also collide on re-import.
    await trx.deleteFrom('greenfield_module_versions').where('module_id', '=', moduleId).execute()
    await trx.deleteFrom('greenfield_extension_versions').where('extension_id', '=', moduleId).execute()
    await trx.deleteFrom('greenfield_module_releases').where('module_id', '=', moduleId).execute()
  })
}

async function seedVaultNotes(db: Kysely<Database>, accountId: string): Promise<ModuleFixture> {
  await cleanPriorRelease(db, moduleId)
  const permissions = [
    governedFunctionInvokeCapability(moduleId, noteCreateId),
    governedFunctionInvokeCapability(moduleId, noteCreateDailyId),
    `records:module.${moduleId}.note:read`,
    `records:module.${moduleId}.note:write`,
    `records:module.${moduleId}.folder:read`,
    `records:module.${moduleId}.template:read`,
    `records:module.${moduleId}.template:write`, // the template-record test creates one via the record API
  ]
  const manifest = baseManifest(moduleId, permissions)
  manifest.contributions.functions = [
    {
      id: `${moduleId}.functions.note-create`, title: 'Create note', functionId: noteCreateId, version: functionVersion,
      inputSchema: objectSchema({
        title: {type: 'string', minLength: 1, maxLength: 240},
        document: {type: 'object'},
        folderId: {type: 'string', minLength: 1, maxLength: 120},
        tagIds: {type: 'array', items: {type: 'string'}},
        idempotencyKey: {type: 'string', minLength: 1, maxLength: 180},
      }, ['title', 'document', 'idempotencyKey']),
      outputSchema: noteSchema(),
      requiredCapabilities: [`records:module.${moduleId}.note:write`],
      executionMode: 'server', mutating: true, timeoutMs: 10_000, executionRequired: true,
    },
    {
      id: `${moduleId}.functions.note-create-daily`, title: 'Create or open daily note', functionId: noteCreateDailyId, version: functionVersion,
      inputSchema: objectSchema({
        date: {type: 'string', format: 'date'},
        templateId: {type: 'string', minLength: 1, maxLength: 180},
        idempotencyKey: {type: 'string', minLength: 1, maxLength: 180},
      }, ['idempotencyKey']),
      outputSchema: noteSchema(),
      requiredCapabilities: [`records:module.${moduleId}.note:read`, `records:module.${moduleId}.note:write`],
      executionMode: 'server', mutating: true, timeoutMs: 30_000, executionRequired: true,
    },
  ]
  manifest.contributions.schemas = [
    {id: `${moduleId}.schemas.note`, title: 'Vault note schema', schemaRef: 'schemas/note.schema.json', collection: 'note', defaultVisibility: 'private'},
    {id: `${moduleId}.schemas.template`, title: 'Vault template schema', schemaRef: 'schemas/template.schema.json', collection: 'template', defaultVisibility: 'private'},
  ]
  const fixture = await installModule(db, accountId, manifest, permissions)
  await registerCollection(db, fixture.releaseId, {
    collection: 'note',
    schemaRef: 'schemas/note.schema.json',
    fields: [
      {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
      {fieldId: 'document', name: 'document', type: 'json', label: 'Document', required: true},
      {fieldId: 'plainTextProjection', name: 'plainTextProjection', type: 'multilineText', label: 'Plain text', required: true},
      {fieldId: 'folderId', name: 'folderId', type: 'recordReference', label: 'Folder'},
      {fieldId: 'tagIds', name: 'tagIds', type: 'tags', label: 'Tags'},
      {fieldId: 'pinned', name: 'pinned', type: 'boolean', label: 'Pinned'},
      {fieldId: 'favourite', name: 'favourite', type: 'boolean', label: 'Favourite'},
      {fieldId: 'archived', name: 'archived', type: 'boolean', label: 'Archived'},
      {fieldId: 'dailyDate', name: 'dailyDate', type: 'date', label: 'Daily date'},
      {fieldId: 'templateId', name: 'templateId', type: 'recordReference', label: 'Template'},
      {fieldId: 'properties', name: 'properties', type: 'json', label: 'Properties'},
      {fieldId: 'source', name: 'source', type: 'json', label: 'Source'},
      {fieldId: 'dataSchemaVersion', name: 'dataSchemaVersion', type: 'text', label: 'Data schema', required: true},
    ],
    searchableFields: ['title', 'plainTextProjection'],
    filterableFields: ['folderId', 'tagIds', 'pinned', 'favourite', 'archived', 'dailyDate', 'templateId'],
    sortableFields: ['createdAt', 'updatedAt', 'title'],
    folderField: 'folderId',
    referenceFields: ['folderId', 'tagIds', 'templateId'],
  })
  await registerCollection(db, fixture.releaseId, {
    collection: 'template',
    schemaRef: 'schemas/template.schema.json',
    fields: [
      {fieldId: 'name', name: 'name', type: 'text', label: 'Name', required: true},
      {fieldId: 'description', name: 'description', type: 'text', label: 'Description', required: true},
      {fieldId: 'titlePattern', name: 'titlePattern', type: 'text', label: 'Title pattern', required: true},
      {fieldId: 'document', name: 'document', type: 'json', label: 'Document', required: true},
      {fieldId: 'properties', name: 'properties', type: 'json', label: 'Properties', required: true},
      {fieldId: 'system', name: 'system', type: 'boolean', label: 'System', required: true},
      {fieldId: 'createdAt', name: 'createdAt', type: 'dateTime', label: 'Created at', required: true},
      {fieldId: 'updatedAt', name: 'updatedAt', type: 'dateTime', label: 'Updated at', required: true},
    ],
    searchableFields: ['name'],
    filterableFields: [],
    sortableFields: ['createdAt', 'updatedAt', 'name'],
  })
  return fixture
}

async function registerCollection(db: Kysely<Database>, releaseId: string, collection: {
  collection: string
  schemaRef: string
  fields: Array<Record<string, unknown>>
  searchableFields: string[]
  filterableFields: string[]
  sortableFields: string[]
  folderField?: string
  referenceFields?: string[]
}) {
  await db.insertInto('greenfield_module_record_collections').values({
    collection_id: `collection:${releaseId}:${collection.collection}`,
    release_id: releaseId, module_id: moduleId, collection: collection.collection,
    schema_ref: collection.schemaRef, default_visibility: 'private',
    fields: jsonb(collection.fields), searchable_fields: jsonb(collection.searchableFields),
    filterable_fields: jsonb(collection.filterableFields), sortable_fields: jsonb(collection.sortableFields),
    folder_field: collection.folderField ?? null, reference_fields: jsonb(collection.referenceFields ?? []),
    schema_definition: jsonb({}), retention_policy: 'keepOnUninstall', registration_status: 'registered',
    created_at: new Date(), updated_at: new Date(),
  }).execute()
}

async function installModule(db: Kysely<Database>, accountId: string, manifest: GreenfieldModuleManifestV1, permissions: string[]): Promise<ModuleFixture> {
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  const releases = authorizedReleaseServiceFromEnv(db, databaseUrl!)
  const imported = await releases.importPendingReview(manifest)
  await stageVerifiedRelease(db, imported.releaseId)
  const published = await releases.publishRelease(manifest.moduleId, manifest.version)
  const installationId = `mp02d-installation:${manifest.moduleId}:${accountId}`
  const reviewId = `mp02d-review:${manifest.moduleId}:${accountId}`
  await db.insertInto('greenfield_extension_installations').values({
    installation_id: installationId, extension_version_id: imported.extensionVersionId, account_id: accountId,
    status: 'enabled', config: {}, created_at: new Date(), updated_at: new Date(),
  }).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({
    review_id: reviewId, installation_id: installationId, release_id: published.releaseId, account_id: accountId,
    granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false,
    idempotency_key: `review:${manifest.moduleId}`, reviewed_at: new Date(),
  }).execute()
  return {moduleId: manifest.moduleId, releaseId: published.releaseId, installationId, reviewId, permissions}
}

function baseManifest(moduleId: string, permissions: string[]): GreenfieldModuleManifestV1 {
  return {
    manifestVersion: 1, moduleId, name: moduleId, description: 'Synthetic MP02D Vault Notes governed-function fixture.', version: '1.0.0',
    publisher: {publisherId: 'modula', displayName: 'Modula'},
    source: {provider: 'github', repository: 'modula-mod/modula-vault-notes',
      commit: '0123456789abcdef0123456789abcdef01234567', manifestPath: 'module.manifest.json'},
    license: {status: 'firstParty', evidenceIds: ['mp02d-synthetic-fixture']}, trust: {requestedLevel: 'firstParty'},
    compatibility: {minimumGreenfieldVersion: '0.1.0', minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'], platforms: ['server', 'web', 'ios', 'android']},
    permissions: permissions.map(permission => ({permission, reason: 'Synthetic MP02D acceptance', risk: 'medium'})),
    contributions: {}, extensions: {},
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
  }
}

function objectSchema(properties: Record<string, any>, required: string[]) {
  return {type: 'object' as const, properties, required, additionalProperties: false}
}

function noteSchema() {
  return {type: 'object' as const, required: ['id', 'title', 'revision'], properties: {
    id: {type: 'string', minLength: 1},
    title: {type: 'string'},
    revision: {type: 'integer', minimum: 1},
  }}
}
