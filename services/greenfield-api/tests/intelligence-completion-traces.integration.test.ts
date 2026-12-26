import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import type {GreenfieldAIExecutionResult} from '@modula/greenfield-contracts'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {GatewayModelCompletionPort, type ModelCompletionTrace} from '../src/intelligence/model-completion-port.js'
import {installGovernedModelPlanner} from '../src/intelligence/mission-runtime-binding.js'
import {GovernedIntelligenceService} from '../src/intelligence/service.js'
import {GreenfieldModuleRecordService} from '../src/modules/record-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const moduleId = 'test.modula.completion-traces'
const collection = 'item'
const queryActionId = `${moduleId}.action.item.query`
const queryFunctionId = `${moduleId}.function.item.query`
const suffix = randomUUID().slice(0, 8)
const accountA = `traces-a-${suffix}`
const releaseId = `traces-release-${suffix}`
const installationId = `traces-installation-${suffix}`
const developmentTrust = {environment: 'development' as const, moduleAllowUntrustedDevelopmentReleases: true}

function executionResult(overrides: Partial<GreenfieldAIExecutionResult>): GreenfieldAIExecutionResult {
  return {
    executionId: 'exec-fake',
    requestId: 'req-fake',
    status: 'completed',
    providerId: 'provider:fake',
    modelId: 'model:fake',
    structuredOutput: true,
    streaming: false,
    usage: {},
    routing: {providerId: 'provider:fake', modelId: 'model:fake', reason: 'test', fallbackTargets: []},
    ...overrides,
  } as GreenfieldAIExecutionResult
}

describeIfDb('Governed completion traces in the mission ledger (port slice 6)', () => {
  let db: ModulaDb
  let service: GovernedIntelligenceService
  let mode: 'plan' | 'down' = 'plan'

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    await seedRuntime(db)
    service = new GovernedIntelligenceService(db, developmentTrust as any)
    installGovernedModelPlanner(db, {
      enabled: true,
      createPort: (onTrace: (trace: ModelCompletionTrace) => void) => new GatewayModelCompletionPort({
        ensureRegistered: async () => {},
        onTrace,
        execute: async () => mode === 'plan'
          ? executionResult({
              structured: {
                steps: [{
                  family: 'record.query',
                  capability: `records:module.${moduleId}.${collection}:read`,
                  moduleId,
                  actionId: queryActionId,
                  input: {collection, limit: 3},
                }],
              },
            })
          : executionResult({status: 'failed', failureCode: 'PROVIDER_DOWN', structured: undefined}),
      }),
    })
  })

  afterAll(async () => {
    installGovernedModelPlanner(db, {enabled: false})
    await db?.destroy()
  })

  it('records a content-free completion trace for a model-planned mission', async () => {
    mode = 'plan'
    const mission = await service.createMission(accountA, {objective: 'Find my items', correlationId: `traces-ok-${suffix}`})
    const detail = await service.start(accountA, mission.id)
    expect(detail.mission.status).toBe('completed')
    const events = await service.ledger(accountA, mission.id)
    const traces = events.filter(event => event.type === 'planning.model_completion')
    expect(traces).toHaveLength(1)
    expect(traces[0]?.actor.type).toBe('gaia')
    expect(traces[0]?.payload).toMatchObject({
      planner: 'model-structured-v0',
      providerId: 'provider:fake',
      modelId: 'model:fake',
      fallbackUsed: false,
      outcome: 'completed',
    })
    expect(typeof traces[0]?.payload.latencyMs).toBe('number')
    // Content-free by construction: nothing from the prompt or the
    // objective can appear in the trace payload.
    expect(Object.keys(traces[0]?.payload ?? {}).sort()).toEqual(['fallbackUsed', 'latencyMs', 'modelId', 'outcome', 'planner', 'providerId'])
  })

  it('records a failed trace when the completion fails, and the mission declines honestly', async () => {
    mode = 'down'
    const mission = await service.createMission(accountA, {objective: 'Find my items', correlationId: `traces-down-${suffix}`})
    const detail = await service.start(accountA, mission.id)
    expect(detail.mission.status).toBe('blocked')
    const events = await service.ledger(accountA, mission.id)
    const traces = events.filter(event => event.type === 'planning.model_completion')
    expect(traces).toHaveLength(1)
    expect(traces[0]?.payload).toMatchObject({outcome: 'failed', failureCode: 'PROVIDER_DOWN'})
  })
})

async function seedRuntime(db: ModulaDb) {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({account_id: accountA, primary_handle: `traces-${suffix}`, status: 'active', created_at: now, updated_at: now}).execute()
  const publisherId = `traces-publisher-${suffix}`
  const extensionId = `traces-extension-${suffix}`
  const extensionVersionId = `traces-extension-version-${suffix}`
  const moduleVersionId = `traces-module-version-${suffix}`
  const version = `0.0.${Date.now()}`
  const permissions = [
    `records:module.${moduleId}.${collection}:read`,
    `records:module.${moduleId}.${collection}:write`,
  ]
  const manifest = {
    permissions: permissions.map(permission => ({permission, reason: 'Completion traces acceptance', risk: permission.endsWith(':read') ? 'low' : 'medium'})),
    contributions: {schemas: [], events: []},
    actions: [
      {
        id: queryActionId,
        title: 'Query recent items',
        functionId: queryFunctionId,
        permissions: [`records:module.${moduleId}.${collection}:read`],
        confirmationPolicy: {required: false, policyMode: 'warn'},
        sideEffects: ['record.query'],
        audit: {event: 'traces.item.query', includeInput: false},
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
        audit: {event: 'traces.item.query', includeInput: false, includeOutput: false},
        confirmationPolicy: {required: false, risk: 'low'},
      },
    ],
    ai: [],
  }
  await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Completion Traces Test', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
  await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: `traces-records-${suffix}`, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version, manifest, status: 'published', created_at: now}).execute()
  await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/modula-completion-traces-records', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_installations').values({installation_id: installationId, extension_version_id: extensionVersionId, account_id: accountA, status: 'enabled', config: {}, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({review_id: `traces-review-${suffix}`, installation_id: installationId, release_id: releaseId, account_id: accountA, granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false, idempotency_key: `traces-review-${suffix}`, reviewed_at: now}).execute()
  const fields = [
    {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
    {fieldId: 'body', name: 'body', type: 'text', label: 'Body', required: true},
  ]
  await db.insertInto('greenfield_module_record_collections').values({collection_id: `traces-collection-${suffix}`, release_id: releaseId, module_id: moduleId, collection, schema_ref: 'schemas/item.json', default_visibility: 'private', fields: jsonb(fields), searchable_fields: jsonb(['title', 'body']), filterable_fields: jsonb([]), sortable_fields: jsonb(['title']), folder_field: null, reference_fields: jsonb([]), schema_definition: {}, retention_policy: 'keepOnUninstall', registration_status: 'registered', created_at: now, updated_at: now}).execute()
  const records = new GreenfieldModuleRecordService(db, developmentTrust)
  for (let index = 0; index < 3; index += 1) {
    await records.create(accountA, moduleId, collection, {
      data: {title: `Traces item ${index}`, body: `Body ${index}`},
      mutationId: `traces-seed:${suffix}:${index}`,
    })
  }
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}
