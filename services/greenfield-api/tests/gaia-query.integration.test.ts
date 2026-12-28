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
const moduleId = 'test.modula.gaia-query'
const collection = 'item'
const queryActionId = `${moduleId}.action.item.query`
const queryFunctionId = `${moduleId}.function.item.query`
const createActionId = `${moduleId}.action.item.create`
const createFunctionId = `${moduleId}.function.item.create`
const suffix = randomUUID().slice(0, 8)
const accountA = `gaiaq-a-${suffix}`
const releaseId = `gaiaq-release-${suffix}`
const installationId = `gaiaq-installation-${suffix}`
const developmentTrust = {environment: 'development' as const, moduleAllowUntrustedDevelopmentReleases: true}

type QueryOutput = {
  intent: string
  confidence: number
  validatedFacts: string[]
  rejectedOptions: string[]
  proposedActions: Array<{action: string; preview: {proposalId: string; missionId: string; approvalId?: string}}>
  requiresConfirmation: boolean
  missionId: string
  status: string
  context: {installedModules: string[]; identity: {handle: string | null}}
}

describeIfDb('GAIA query loop (port slice 2)', () => {
  let db: ModulaDb
  let app: FastifyInstance

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    await seedRuntime(db)
    app = Fastify()
    await registerIntelligenceRoutes(app, db, {
      resolveAccess: async (token: string) => token === 'token-a' ? {accountId: accountA} : null,
    } as any, {profileConfig: {}, writeConfig: {}}, developmentTrust as any)
    await app.ready()
  })

  afterAll(async () => { await app?.close(); await db?.destroy() })

  async function query(message: string): Promise<QueryOutput> {
    const response = await app.inject({method: 'POST', url: '/v1/intelligence/gaia/query', headers: {authorization: 'Bearer token-a'}, payload: {message, contextSource: 'test'}})
    expect(response.statusCode).toBe(200)
    return (response.json() as {data: QueryOutput}).data
  }

  it('answers a read-only query through the governed loop: completed, full confidence, real context', async () => {
    const output = await query('Find my three most recently updated items')
    expect(output.status).toBe('completed')
    expect(output.confidence).toBe(1)
    expect(output.requiresConfirmation).toBe(false)
    expect(output.proposedActions).toEqual([])
    expect(output.validatedFacts.length).toBeGreaterThan(0)
    expect(output.context.installedModules).toContain(moduleId)
    expect(output.context.identity.handle).toBe(`gaiaq${suffix}`)
    expect(output.missionId).toBeTruthy()
  })

  it('parks a write as a proposed action, and the existing approvals/execute endpoints complete it', async () => {
    const before = await countItemsWithTitle(db, 'Written by GAIA')
    const output = await query('Create an item titled "Written by GAIA" with body "Proof of the write path."')
    expect(output.status).toBe('awaiting_approval')
    expect(output.requiresConfirmation).toBe(true)
    expect(output.proposedActions).toHaveLength(1)
    const proposal = output.proposedActions[0]!
    expect(proposal.action).toBe('record.create')
    expect(proposal.preview.approvalId).toBeTruthy()
    expect(await countItemsWithTitle(db, 'Written by GAIA')).toBe(before)

    const approve = await app.inject({method: 'POST', url: `/v1/intelligence/missions/${output.missionId}/approvals/${proposal.preview.approvalId}/approve`, headers: {authorization: 'Bearer token-a'}, payload: {}})
    expect(approve.statusCode).toBe(200)
    const execute = await app.inject({method: 'POST', url: `/v1/intelligence/missions/${output.missionId}/proposals/${proposal.preview.proposalId}/execute`, headers: {authorization: 'Bearer token-a'}, payload: {}})
    expect(execute.statusCode).toBe(200)
    expect(await countItemsWithTitle(db, 'Written by GAIA')).toBe(before + 1)
  })

  it('blocks an unbindable objective honestly: zero confidence, rejected options, no proposals', async () => {
    const output = await query('Summarise the weather on Mars for my garden party.')
    expect(output.status).toBe('blocked')
    expect(output.confidence).toBe(0)
    expect(output.rejectedOptions.length).toBeGreaterThan(0)
    expect(output.proposedActions).toEqual([])
  })

  it('requires authentication', async () => {
    const response = await app.inject({method: 'POST', url: '/v1/intelligence/gaia/query', payload: {message: 'Find my items'}})
    expect(response.statusCode).toBe(401)
  })
})

async function seedRuntime(db: ModulaDb) {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({account_id: accountA, primary_handle: `gaiaq${suffix}`, status: 'active', created_at: now, updated_at: now}).execute()
  const publisherId = `gaiaq-publisher-${suffix}`
  const extensionId = `gaiaq-extension-${suffix}`
  const extensionVersionId = `gaiaq-extension-version-${suffix}`
  const moduleVersionId = `gaiaq-module-version-${suffix}`
  const version = `0.0.${Date.now()}`
  const permissions = [
    `records:module.${moduleId}.${collection}:read`,
    `records:module.${moduleId}.${collection}:write`,
  ]
  const manifest = aiManifest(permissions.map(permission => ({permission, reason: 'GAIA query acceptance', risk: permission.endsWith(':read') ? 'low' : 'medium'})))
  await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'GAIA Query Test', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
  await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: `gaiaq-records-${suffix}`, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version, manifest, status: 'published', created_at: now}).execute()
  await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/modula-gaia-query-records', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_installations').values({installation_id: installationId, extension_version_id: extensionVersionId, account_id: accountA, status: 'enabled', config: {}, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({review_id: `gaiaq-review-${suffix}`, installation_id: installationId, release_id: releaseId, account_id: accountA, granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false, idempotency_key: `gaiaq-review-${suffix}`, reviewed_at: now}).execute()
  const fields = [
    {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
    {fieldId: 'body', name: 'body', type: 'text', label: 'Body', required: true},
  ]
  await db.insertInto('greenfield_module_record_collections').values({collection_id: `gaiaq-collection-${suffix}`, release_id: releaseId, module_id: moduleId, collection, schema_ref: 'schemas/item.json', default_visibility: 'private', fields: jsonb(fields), searchable_fields: jsonb(['title', 'body']), filterable_fields: jsonb([]), sortable_fields: jsonb(['title']), folder_field: null, reference_fields: jsonb([]), schema_definition: {}, retention_policy: 'keepOnUninstall', registration_status: 'registered', created_at: now, updated_at: now}).execute()
  const records = new GreenfieldModuleRecordService(db, developmentTrust)
  for (let index = 0; index < 5; index += 1) {
    await records.create(accountA, moduleId, collection, {
      data: {title: `GAIA query item ${index}`, body: `Body ${index}`},
      mutationId: `gaiaq-seed:${suffix}:${index}`,
    })
  }
}

function aiManifest(permissions: Array<{permission: string; reason: string; risk: string}>) {
  return {
    permissions,
    contributions: {schemas: [], events: []},
    actions: [
      {
        id: queryActionId,
        title: 'Query recent items',
        functionId: queryFunctionId,
        permissions: [`records:module.${moduleId}.${collection}:read`],
        confirmationPolicy: {required: false, policyMode: 'warn'},
        sideEffects: ['record.query'],
        audit: {event: 'gaiaq.item.query', includeInput: false},
      },
      {
        id: createActionId,
        title: 'Create item',
        functionId: createFunctionId,
        permissions: [`records:module.${moduleId}.${collection}:write`],
        confirmationPolicy: {required: true, policyMode: 'warn'},
        sideEffects: ['record.create'],
        audit: {event: 'gaiaq.item.create', includeInput: false},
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
        permissions: [`records:module.${moduleId}.${collection}:read`],
        aiCallable: true,
        automationCallable: false,
        idempotent: true,
        sideEffects: ['record.query'],
        timeoutMs: 10_000,
        rateLimit: {windowSeconds: 60, maxCalls: 30},
        audit: {event: 'gaiaq.item.query', includeInput: false, includeOutput: false},
        confirmationPolicy: {required: false, risk: 'low'},
      },
      {
        id: createFunctionId,
        title: 'Create item',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            collection: {type: 'string', const: collection},
            data: {type: 'object'},
          },
        },
        outputSchema: {type: 'object'},
        permissions: [`records:module.${moduleId}.${collection}:write`],
        aiCallable: true,
        automationCallable: false,
        idempotent: true,
        sideEffects: ['record.create'],
        timeoutMs: 10_000,
        rateLimit: {windowSeconds: 60, maxCalls: 30},
        audit: {event: 'gaiaq.item.create', includeInput: false, includeOutput: false},
        confirmationPolicy: {required: true, risk: 'medium'},
      },
    ],
    ai: [],
  }
}

async function countItemsWithTitle(db: ModulaDb, title: string) {
  const result = await sql<{count: string}>`SELECT COUNT(*)::text AS count FROM greenfield_module_records WHERE account_id=${accountA} AND module_id=${moduleId} AND data->>'title'=${title}`.execute(db)
  return Number(result.rows[0]?.count ?? 0)
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}
