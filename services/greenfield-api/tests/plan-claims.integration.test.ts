import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {sql} from 'kysely'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {registerIntelligenceRoutes} from '../src/intelligence/routes.js'
import {GreenfieldModuleRecordService} from '../src/modules/record-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const moduleId = 'test.modula.plan-claims'
const collection = 'item'
const queryActionId = `${moduleId}.action.item.query`
const queryFunctionId = `${moduleId}.function.item.query`
const suffix = randomUUID().slice(0, 8)
const accountA = `planclaims-a-${suffix}`
const accountB = `planclaims-b-${suffix}`
const releaseId = `planclaims-release-${suffix}`
const installationId = `planclaims-installation-${suffix}`
const developmentTrust = {environment: 'development' as const, moduleAllowUntrustedDevelopmentReleases: true}

describeIfDb('Plan claims (port slice 5)', () => {
  let db: ModulaDb
  let app: FastifyInstance

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    await seedRuntime(db)
    app = Fastify()
    await registerIntelligenceRoutes(app, db, {
      resolveAccess: async (token: string) => token === 'token-a' ? {accountId: accountA} : token === 'token-b' ? {accountId: accountB} : null,
    } as any, {profileConfig: {}, writeConfig: {}}, developmentTrust as any)
    await app.ready()
  })

  afterAll(async () => { await app?.close(); await db?.destroy() })

  const authA = {authorization: 'Bearer token-a'}

  async function startMission(objective: string): Promise<string> {
    const created = await app.inject({method: 'POST', url: '/v1/intelligence/missions', headers: authA, payload: {objective}})
    expect(created.statusCode).toBe(201)
    const missionId = (created.json() as any).data.id as string
    const started = await app.inject({method: 'POST', url: `/v1/intelligence/missions/${missionId}/start`, headers: authA, payload: {}})
    expect(started.statusCode).toBe(200)
    return missionId
  }

  it('reports a supported claim for an autonomously verified read step', async () => {
    const missionId = await startMission('Find my three most recently updated items')
    const response = await app.inject({method: 'GET', url: `/v1/intelligence/missions/${missionId}/plan-claims`, headers: authA})
    expect(response.statusCode).toBe(200)
    const claims = (response.json() as any).data.claims
    expect(claims).toHaveLength(1)
    expect(claims[0]).toMatchObject({
      claim: {subject: moduleId, predicate: 'record.query'},
      status: 'supported',
      governorAuthorization: 'autonomous',
    })
    expect(claims[0].akiDecisionId).toBeTruthy()
  })

  it('reports a rejected claim for a plan-time decline, with the decline as the claim value', async () => {
    const missionId = await startMission('Find my items, then pay the outstanding invoice.')
    const response = await app.inject({method: 'GET', url: `/v1/intelligence/missions/${missionId}/plan-claims`, headers: authA})
    const claims = (response.json() as any).data.claims
    expect(claims).toHaveLength(1)
    expect(claims[0].status).toBe('rejected')
    expect(claims[0].claim.subject).toBe('gaia.plan')
    expect(claims[0].claim.predicate).toBe('financial.fixture')
    expect(claims[0].claim.value).toContain('FINANCIAL_EXECUTION_DENIED')
  })

  it('is owner-scoped and requires a real mission', async () => {
    const missionId = await startMission('Find my items')
    const foreign = await app.inject({method: 'GET', url: `/v1/intelligence/missions/${missionId}/plan-claims`, headers: {authorization: 'Bearer token-b'}})
    expect(foreign.statusCode).toBe(403)
    const missing = await app.inject({method: 'GET', url: `/v1/intelligence/missions/${randomUUID()}/plan-claims`, headers: authA})
    expect(missing.statusCode).toBe(404)
  })
})

async function seedRuntime(db: ModulaDb) {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({account_id: accountA, primary_handle: `pc-a-${suffix}`, status: 'active', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_accounts').values({account_id: accountB, primary_handle: `pc-b-${suffix}`, status: 'active', created_at: now, updated_at: now}).execute()
  const publisherId = `planclaims-publisher-${suffix}`
  const extensionId = `planclaims-extension-${suffix}`
  const extensionVersionId = `planclaims-extension-version-${suffix}`
  const moduleVersionId = `planclaims-module-version-${suffix}`
  const version = `0.0.${Date.now()}`
  const permissions = [`records:module.${moduleId}.${collection}:read`, `records:module.${moduleId}.${collection}:write`]
  const manifest = {
    permissions: permissions.map(permission => ({permission, reason: 'Plan claims acceptance', risk: 'low'})),
    contributions: {schemas: [], events: []},
    actions: [
      {
        id: queryActionId,
        title: 'Query recent items',
        functionId: queryFunctionId,
        permissions,
        confirmationPolicy: {required: false, policyMode: 'warn'},
        sideEffects: ['record.query'],
        audit: {event: 'planclaims.item.query', includeInput: false},
      },
    ],
    functions: [
      {
        id: queryFunctionId,
        title: 'Query recent items',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            collection: {type: 'string', const: collection},
            limit: {type: 'integer', minimum: 1, maximum: 100, default: 25},
          },
        },
        outputSchema: {type: 'object'},
        permissions,
        aiCallable: true,
        automationCallable: false,
        idempotent: true,
        sideEffects: ['record.query'],
        timeoutMs: 10_000,
        rateLimit: {windowSeconds: 60, maxCalls: 30},
        audit: {event: 'planclaims.item.query', includeInput: false, includeOutput: false},
        confirmationPolicy: {required: false, risk: 'low'},
      },
    ],
    ai: [],
  }
  await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Plan Claims Test', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
  await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: `planclaims-records-${suffix}`, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version, manifest, status: 'published', created_at: now}).execute()
  await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/modula-plan-claims-records', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_installations').values({installation_id: installationId, extension_version_id: extensionVersionId, account_id: accountA, status: 'enabled', config: {}, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({review_id: `planclaims-review-${suffix}`, installation_id: installationId, release_id: releaseId, account_id: accountA, granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false, idempotency_key: `planclaims-review-${suffix}`, reviewed_at: now}).execute()
  const fields = [
    {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
    {fieldId: 'body', name: 'body', type: 'text', label: 'Body', required: true},
  ]
  await db.insertInto('greenfield_module_record_collections').values({collection_id: `planclaims-collection-${suffix}`, release_id: releaseId, module_id: moduleId, collection, schema_ref: 'schemas/item.json', default_visibility: 'private', fields: jsonb(fields), searchable_fields: jsonb(['title', 'body']), filterable_fields: jsonb([]), sortable_fields: jsonb(['title']), folder_field: null, reference_fields: jsonb([]), schema_definition: {}, retention_policy: 'keepOnUninstall', registration_status: 'registered', created_at: now, updated_at: now}).execute()
  const records = new GreenfieldModuleRecordService(db, developmentTrust)
  for (let index = 0; index < 3; index += 1) {
    await records.create(accountA, moduleId, collection, {
      data: {title: `Plan claims item ${index}`, body: `Body ${index}`},
      mutationId: `planclaims-seed:${suffix}:${index}`,
    })
  }
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}
