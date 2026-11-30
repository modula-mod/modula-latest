import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {manifestChecksum, type GreenfieldModuleManifestV1} from '@modula/greenfield-module-manifest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {GreenfieldAIToolBroker} from '../src/ai/tool-broker.js'
import {authorizedReleaseServiceFromEnv} from './helpers/authorized-publication-fixture.js'
import {configureRegistryTestEnv, registerAccount, stageVerifiedRelease} from './helpers/registry-fixtures.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const suffix = randomUUID().slice(0, 8)

const aiPermissions = [
  'ai.request',
  'ai.stream',
  'ai.structured-output',
  'ai.tools.read',
  'ai.tools.execute',
  'ai.context.public',
  'ai.context.private',
  'finance:charge',
  'notes:delete',
]

/**
 * H2 — POST /v1/ai/tools/:toolId/validate must never trust caller-supplied
 * permissions and must never fabricate a `completed` run. The route resolves
 * permissions server-side from the caller's own permission review; the body
 * `grantedPermissions` field is ignored entirely. These tests exercise the
 * real route (Fastify inject + bearer auth) so a regression has to survive
 * the same trust boundary a caller would hit.
 */
describeIfDb('H2 AI tool validation trust boundary', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let tools: GreenfieldAIToolBroker
  let accountA = ''
  let accountB = ''
  let tokenA = ''
  let moduleId = ''
  let noReviewModuleId = ''
  let installationA = ''
  let installationA2 = ''
  let installationB = ''
  let chargeToolId = ''
  let noReviewToolId = ''
  let foreignToolId = ''

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!, '4071')
    process.env.GREENFIELD_AI_GATEWAY_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    tools = new GreenfieldAIToolBroker(db)

    moduleId = `digital.modula.h2-validate-${suffix}`
    noReviewModuleId = `digital.modula.h2-noreview-${suffix}`
    installationA = `installation:${moduleId}:${suffix}:a`
    installationA2 = `installation:${noReviewModuleId}:${suffix}:a`
    installationB = `installation:${moduleId}:${suffix}:b`
    chargeToolId = `${moduleId}.payment.charge`
    noReviewToolId = `${noReviewModuleId}.payment.charge`
    foreignToolId = `${moduleId}.note.delete`

    const a = await registerAccount(app, `h2-a-${suffix}@example.com`, `h2a${suffix}`, db)
    const b = await registerAccount(app, `h2-b-${suffix}@example.com`, `h2b${suffix}`, db)
    accountA = a.accountId
    accountB = b.accountId
    tokenA = a.token

    const seededA = await seedInstalledModule(moduleId, accountA, installationA, {withReview: true})
    await seedInstalledModule(noReviewModuleId, accountA, installationA2, {withReview: false})
    // B installs the same already-published release — importing it a second
    // time is rejected as a duplicate, exactly as in production.
    await seedInstalledModule(moduleId, accountB, installationB, {withReview: false, existing: seededA})

    await tools.declareTool({
      toolId: chargeToolId,
      moduleId,
      installationId: installationA,
      version: '1.0.0',
      description: 'Charge a payment after user confirmation',
      inputSchema: {type: 'object', required: ['amount'], properties: {amount: {type: 'string'}}},
      outputSchema: {type: 'object'},
      sideEffects: 'financial',
      confirmation: 'user',
      requiredPermissions: ['finance:charge'],
      lifecycleStatus: 'active',
    })
    await tools.declareTool({
      toolId: noReviewToolId,
      moduleId: noReviewModuleId,
      installationId: installationA2,
      version: '1.0.0',
      description: 'Charge a payment after user confirmation',
      inputSchema: {type: 'object', required: ['amount'], properties: {amount: {type: 'string'}}},
      outputSchema: {type: 'object'},
      sideEffects: 'financial',
      confirmation: 'user',
      requiredPermissions: ['finance:charge'],
      lifecycleStatus: 'active',
    })
    await tools.declareTool({
      toolId: foreignToolId,
      moduleId,
      installationId: installationB,
      version: '1.0.0',
      description: 'Delete a note after user confirmation',
      inputSchema: {type: 'object', required: ['noteId'], properties: {noteId: {type: 'string'}}},
      outputSchema: {type: 'object'},
      sideEffects: 'destructive',
      confirmation: 'user',
      requiredPermissions: ['notes:delete'],
      lifecycleStatus: 'active',
    })
    await tools.declareTool({
      toolId: 'greenfield.metadata.read',
      moduleId: 'greenfield',
      version: '1.0.0',
      description: 'Read deterministic Greenfield runtime metadata.',
      inputSchema: {type: 'object', additionalProperties: true},
      outputSchema: {type: 'object'},
      sideEffects: 'none',
      confirmation: 'none',
      requiredPermissions: ['ai.tools.read', 'ai.tools.execute'],
      lifecycleStatus: 'active',
    })
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  const authA = () => ({authorization: `Bearer ${tokenA}`})

  async function validate(toolId: string, payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: `/v1/ai/tools/${encodeURIComponent(toolId)}/validate`,
      headers: authA(),
      payload,
    })
  }

  async function runsFor(toolId: string) {
    return db
      .selectFrom('greenfield_ai_tool_runs')
      .select(['tool_run_id', 'status', 'confirmation_status', 'completed_at'])
      .where('tool_id', '=', toolId)
      .execute()
  }

  it('ignores caller-supplied permissions when no permission review exists', async () => {
    // The caller claims finance:charge in the body and confirms — before H2
    // this recorded a fabricated `completed` run. Now the route resolves
    // permissions from the (absent) review, which grants nothing.
    const res = await validate(noReviewToolId, {
      grantedPermissions: ['finance:charge'],
      confirmed: true,
      arguments: {amount: '10'},
    })
    expect(res.statusCode, res.body).toBe(403)
    expect(res.json().error.code).toBe('FORBIDDEN')
    expect(await runsFor(noReviewToolId)).toHaveLength(0)
  })

  it('records a confirmed financial validation as validated, never completed', async () => {
    const res = await validate(chargeToolId, {
      grantedPermissions: ['finance:charge'],
      confirmed: true,
      arguments: {amount: '10'},
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data.status).toBe('validated')
    const toolRunId = res.json().data.toolRunId as string
    expect(toolRunId).toBeTruthy()

    const runs = await runsFor(chargeToolId)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({tool_run_id: toolRunId, status: 'validated', confirmation_status: 'confirmed'})
    expect(runs[0]!.completed_at).toBeNull()

    const completedEvents = await db
      .selectFrom('greenfield_domain_events')
      .select(['event_type'])
      .where('aggregate_id', '=', toolRunId)
      .where('event_type', '=', 'ai.tool-completed')
      .execute()
    expect(completedEvents).toHaveLength(0)
  })

  it('ignores the body permission set even when the review grants the permission', async () => {
    // Same call as above, but the body now claims no permissions at all.
    // The server-resolved review still grants finance:charge, so the call
    // validates — the body set is irrelevant in both directions.
    const res = await validate(chargeToolId, {
      grantedPermissions: [],
      confirmed: true,
      arguments: {amount: '25'},
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data.status).toBe('validated')
  })

  it('rejects a tool belonging to another account installation as not found', async () => {
    const res = await validate(foreignToolId, {
      grantedPermissions: ['notes:delete'],
      confirmed: true,
      arguments: {noteId: 'note-1'},
    })
    expect(res.statusCode, res.body).toBe(404)
    expect(res.json().error.code).toBe('NOT_FOUND')
    expect(await runsFor(foreignToolId)).toHaveLength(0)
  })

  it('returns confirmation_required for an unconfirmed financial tool', async () => {
    const res = await validate(chargeToolId, {
      grantedPermissions: ['finance:charge'],
      confirmed: false,
      arguments: {amount: '10'},
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data.status).toBe('confirmation_required')
    const runs = await runsFor(chargeToolId)
    expect(runs.some(run => run.status === 'confirmation_required')).toBe(true)
  })

  it('executeSafeTool still completes after real execution', async () => {
    // Regression guard for narrowing validateAndRecord's return type: the
    // platform tool is installation-agnostic (null installationId) and the
    // `completed` status here follows genuine deterministic execution.
    const result = await tools.executeSafeTool({
      toolId: 'greenfield.metadata.read',
      accountId: accountA,
      arguments: {},
      grantedPermissions: ['ai.tools.read', 'ai.tools.execute'],
    })
    expect(result.status).toBe('completed')
    expect(result.result).toMatchObject({platform: 'greenfield', capability: 'ai-provider-runtime'})
    const runs = await runsFor('greenfield.metadata.read')
    expect(runs.some(run => run.status === 'completed' && run.completed_at !== null)).toBe(true)
  })

  async function seedInstalledModule(
    targetModuleId: string,
    targetAccountId: string,
    targetInstallationId: string,
    options: {withReview: boolean; existing?: {extensionVersionId: string; releaseId: string}},
  ): Promise<{extensionVersionId: string; releaseId: string}> {
    const version = '1.0.0'
    let extensionVersionId: string
    let releaseId: string
    if (options.existing) {
      extensionVersionId = options.existing.extensionVersionId
      releaseId = options.existing.releaseId
    } else {
      const manifest = aiModuleManifest(targetModuleId, version)
      const releases = authorizedReleaseServiceFromEnv(db, databaseUrl!)
      const imported = await releases.importPendingReview(manifest)
      // H1: unsigned fixtures can no longer verify; stage the verified state
      // directly (this suite tests the AI tool trust boundary, not verification).
      await stageVerifiedRelease(db, imported.releaseId)
      const published = await releases.publishRelease(targetModuleId, version)
      extensionVersionId = imported.extensionVersionId
      releaseId = published.releaseId
    }
    await db
      .insertInto('greenfield_extension_installations')
      .values({
        installation_id: targetInstallationId,
        extension_version_id: extensionVersionId,
        account_id: targetAccountId,
        status: 'enabled',
        config: {},
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()
    if (options.withReview) {
      await db
        .insertInto('greenfield_module_permission_reviews')
        .values({
          review_id: `review:${targetInstallationId}`,
          installation_id: targetInstallationId,
          release_id: releaseId,
          account_id: targetAccountId,
          granted_permissions: jsonb(aiPermissions),
          denied_permissions: jsonb([]),
          high_risk_increase: false,
          idempotency_key: `review-${targetInstallationId}`,
          reviewed_at: new Date(),
        })
        .execute()
    }
    return {extensionVersionId, releaseId}
  }
})

function aiModuleManifest(moduleId: string, version: string): GreenfieldModuleManifestV1 {
  const manifest = {
    manifestVersion: 1,
    moduleId,
    name: 'H2 Validate Trust Test Module',
    description: 'First-party module used to verify AI tool validation trust boundaries.',
    version,
    publisher: {publisherId: 'modula', displayName: 'Modula'},
    source: {
      provider: 'github',
      repository: 'modula-mod/modula-module-h2-validate-test',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'module.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['first-party-policy']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server'],
    },
    permissions: aiPermissions.map(permission => ({permission, reason: `Verify ${permission} trust boundary`})),
    contributions: {},
    ai: {
      features: ['summarise', 'extract'],
      tools: ['greenfield.metadata.read'],
      requiredCapabilities: ['chat', 'streaming', 'structured-output', 'tool-calling'],
    },
    integrity: {manifestSha256: 'a'.repeat(64)},
  } satisfies GreenfieldModuleManifestV1
  return {
    ...manifest,
    integrity: {
      manifestSha256: manifestChecksum({...manifest, integrity: {manifestSha256: ''}}),
    },
  }
}
