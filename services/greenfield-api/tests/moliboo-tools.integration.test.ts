import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {
  FINANCIAL_FIXTURE_OBJECTIVE,
  REVERSIBLE_WRITE_FIXTURE_OBJECTIVE,
  UNKNOWN_CAPABILITY_FIXTURE_OBJECTIVE,
} from '@modula/intelligence-governance'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {GreenfieldAIContextBuilder} from '../src/ai/context-builder.js'
import {buildMolibooIdentityFragment} from '../src/ai/moliboo-identity.js'
import {GovernedIntelligenceService} from '../src/intelligence/service.js'
import {GreenfieldMissionRuntimeStore} from '../src/intelligence/mission-runtime-store.js'
import {GreenfieldModuleRecordService} from '../src/modules/record-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const developmentTrust = {environment: 'development' as const, moduleAllowUntrustedDevelopmentReleases: true}

const genericQueryObjective = 'Query the authorized module collection for recently updated records.'

// Three synthetic modules — one per tool. No real module owns saved-items
// or schedule on main yet, and Vault Notes declares every function
// aiCallable: false, so the real note.create needs a manifest change in the
// modula-vault-notes repo first (follow-up for Andrei, not this PR). The
// notes module below mirrors the GAI-01 fixture collection so the existing
// reversible-write fixture objective exercises the note.create path.
const notesModuleId = 'test.modula.synthetic-vault-notes'
const savedModuleId = 'test.modula.synthetic-saved-items'
const scheduleModuleId = 'test.modula.synthetic-schedule'
const notesAccount = `mt-notes-${suffix}`
const savedAccount = `mt-saved-${suffix}`
const scheduleAccount = `mt-schedule-${suffix}`

const noteFields = [
  {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
  {fieldId: 'document', name: 'document', type: 'json', label: 'Document', required: true},
  {fieldId: 'plainTextProjection', name: 'plainTextProjection', type: 'multilineText', label: 'Plain text', required: true},
  {fieldId: 'tagIds', name: 'tagIds', type: 'tags', label: 'Tags'},
  {fieldId: 'pinned', name: 'pinned', type: 'boolean', label: 'Pinned'},
  {fieldId: 'favourite', name: 'favourite', type: 'boolean', label: 'Favourite'},
  {fieldId: 'archived', name: 'archived', type: 'boolean', label: 'Archived'},
  {fieldId: 'dataSchemaVersion', name: 'dataSchemaVersion', type: 'text', label: 'Schema', required: true},
]
const savedFields = [
  {fieldId: 'url', name: 'url', type: 'text', label: 'URL', required: true},
  {fieldId: 'title', name: 'title', type: 'text', label: 'Title'},
  {fieldId: 'note', name: 'note', type: 'text', label: 'Note'},
]
const scheduleFields = [
  {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
  {fieldId: 'startTime', name: 'startTime', type: 'text', label: 'Start', required: true},
  {fieldId: 'endTime', name: 'endTime', type: 'text', label: 'End'},
  {fieldId: 'description', name: 'description', type: 'text', label: 'Description'},
]

describeIfDb("Moliboo's first tools through the governed runtime", () => {
  let db: ModulaDb
  let service: GovernedIntelligenceService
  let notesInstallationId = ''
  let notesReleaseId = ''

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    service = new GovernedIntelligenceService(db, developmentTrust)
    const seeded = await seedTools(db)
    notesInstallationId = seeded.notesInstallationId
    notesReleaseId = seeded.notesReleaseId
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('note.create: approval gates the write and retry remains exactly once', async () => {
    const before = await countFixtureNotes(db)
    const mission = await service.createMission(notesAccount, {objective: REVERSIBLE_WRITE_FIXTURE_OBJECTIVE, correlationId: `mt-note-${suffix}`})
    const pending = await service.start(notesAccount, mission.id)
    expect(pending.mission.status).toBe('awaiting_approval')
    expect(pending.executions).toHaveLength(0)
    expect(await countFixtureNotes(db)).toBe(before)
    expect(pending.proposals[0]).toMatchObject({family: 'record.create', moduleId: notesModuleId, capability: `records:module.${notesModuleId}.note:write`})
    expect(pending.akiDecisions[0]).toMatchObject({verdict: 'require_approval', risk: 'write_reversible'})
    expect(pending.governorDecisions[0]).toMatchObject({authorization: 'human_required'})

    const completed = await service.approve(notesAccount, mission.id, pending.approvals[0]!.id)
    expect(completed.mission.status).toBe('completed')
    expect(completed.executions[0]).toMatchObject({status: 'completed'})
    expect(await countFixtureNotes(db)).toBe(before + 1)

    await service.execute(notesAccount, mission.id, pending.proposals[0]!.id)
    expect(await countFixtureNotes(db)).toBe(before + 1)
    expect(await db.selectFrom('intelligence_runs').selectAll().where('proposal_id', '=', pending.proposals[0]!.id).execute()).toHaveLength(1)
    const types = (await service.ledger(notesAccount, mission.id)).map(event => event.type)
    expect(types).toEqual(expect.arrayContaining(['approval.requested', 'approval.approved', 'execution.started', 'execution.completed', 'artifact.created', 'mission.completed']))
  })

  it('saved-items list: read-only query runs autonomously, no approval', async () => {
    const mission = await service.createMission(savedAccount, {objective: genericQueryObjective, correlationId: `mt-saved-${suffix}`})
    const detail = await service.start(savedAccount, mission.id)
    expect(detail.mission.status).toBe('completed')
    expect(detail.proposals[0]).toMatchObject({
      family: 'record.query',
      moduleId: savedModuleId,
      capability: `records:module.${savedModuleId}.saved-item:read`,
      input: {collection: 'saved-item', limit: 25, sort: 'updatedAt', direction: 'desc'},
    })
    expect(detail.akiDecisions[0]).toMatchObject({verdict: 'allow', risk: 'read_only'})
    expect(detail.governorDecisions[0]).toMatchObject({authorization: 'autonomous'})
    expect(detail.approvals).toHaveLength(0)
    expect((detail.executions[0]?.result as {items?: unknown[]}).items).toHaveLength(5)
  })

  it('schedule create: no execution without approval (Command Layer refuses)', async () => {
    const store = new GreenfieldMissionRuntimeStore(db)
    const now = new Date()
    const missionId = `mt-sched-mission-${suffix}`
    const proposalId = `mt-sched-proposal-${suffix}`
    const planId = `mt-sched-plan-${suffix}`
    const decisionId = `mt-sched-decision-${suffix}`
    const authorizationId = `mt-sched-authorization-${suffix}`
    const approvalId = `mt-sched-approval-${suffix}`
    const write = `records:module.${scheduleModuleId}.schedule-entry:write`
    await store.insertMission({
      id: missionId,
      userId: scheduleAccount,
      objective: 'Create a schedule entry titled "Planning" starting 2026-11-29T10:00:00Z.',
      status: 'awaiting_approval',
      correlationId: `mt-sched-${suffix}`,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    })
    const proposal = {
      id: proposalId,
      missionId,
      moduleId: scheduleModuleId,
      family: 'record.create',
      capability: write,
      actionId: `${scheduleModuleId}.action.schedule-entry.create`,
      input: {collection: 'schedule-entry', data: {title: 'Planning', startTime: '2026-11-29T10:00:00Z'}},
      requestedBy: 'gaia' as const,
      idempotencyKey: `mt-sched:${suffix}`,
    }
    await store.writeProposal(proposal)
    await store.writePlan({
      id: planId,
      missionId,
      version: 1,
      summary: 'Moliboo tools schedule fixture',
      createdAt: now.toISOString(),
      steps: [{
        id: `${planId}-step`,
        order: 1,
        description: 'Create the schedule entry',
        capability: write,
        actionProposal: proposal,
        dependencies: [],
        state: 'pending',
      }],
    })
    await store.writeDecision({
      id: decisionId,
      missionId,
      proposalId,
      verdict: 'require_approval',
      risk: 'write_reversible',
      reversibility: 'reversible',
      checks: [],
      evidence: [],
      evidenceState: 'NO_EVIDENCE',
      conflicts: [],
      conditions: [],
      createdAt: now.toISOString(),
    })
    await store.writeAuthorization({
      id: authorizationId,
      missionId,
      proposalId,
      authorization: 'human_required',
      allowedCapabilities: [write],
      constraints: [],
      akiDecisionId: decisionId,
      createdAt: now.toISOString(),
    })
    await store.writeApproval({
      id: approvalId,
      missionId,
      proposalId,
      requestedUserId: scheduleAccount,
      reason: 'Schedule create needs a human.',
      status: 'pending',
      requestedAt: now.toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    })

    const before = await countScheduleRecords(db)
    await expect(service.execute(scheduleAccount, missionId, proposalId)).rejects.toMatchObject({code: 'APPROVAL_REQUIRED'})
    expect(await countScheduleRecords(db)).toBe(before)
    expect(await db.selectFrom('intelligence_runs').selectAll().where('proposal_id', '=', proposalId).execute()).toHaveLength(0)
    const detail = await service.detail(scheduleAccount, missionId)
    expect(detail.mission.status).toBe('awaiting_approval')
  })

  it('denied financial and unknown intents block with zero executions', async () => {
    for (const objective of [FINANCIAL_FIXTURE_OBJECTIVE, UNKNOWN_CAPABILITY_FIXTURE_OBJECTIVE]) {
      const before = await countRuns(db)
      const mission = await service.createMission(savedAccount, {objective, correlationId: `mt-deny-${suffix}-${objective.slice(0, 12)}`})
      const detail = await service.start(savedAccount, mission.id)
      expect(detail.mission.status).toBe('blocked')
      expect(detail.executions).toHaveLength(0)
      expect(await countRuns(db)).toBe(before)
      const types = (await service.ledger(savedAccount, mission.id)).map(event => event.type)
      expect(types).not.toContain('execution.started')
      expect(types).not.toContain('execution.completed')
    }
  })

  it('permission revoked between approval and execution blocks at the Command Layer', async () => {
    const mission = await service.createMission(notesAccount, {objective: REVERSIBLE_WRITE_FIXTURE_OBJECTIVE, correlationId: `mt-revoke-${suffix}`})
    const pending = await service.start(notesAccount, mission.id)
    expect(pending.mission.status).toBe('awaiting_approval')
    const before = await countFixtureNotes(db)
    await db.insertInto('greenfield_module_permission_reviews').values({
      review_id: `mt-revoked-${suffix}`,
      installation_id: notesInstallationId,
      release_id: notesReleaseId,
      account_id: notesAccount,
      granted_permissions: jsonb([`records:module.${notesModuleId}.note:read`]),
      denied_permissions: jsonb([`records:module.${notesModuleId}.note:write`]),
      high_risk_increase: false,
      idempotency_key: `mt-revoked-${suffix}`,
      reviewed_at: new Date(Date.now() + 1000),
    }).execute()
    try {
      await expect(service.approve(notesAccount, mission.id, pending.approvals[0]!.id)).rejects.toMatchObject({code: 'PERMISSION_DENIED'})
      expect(await countFixtureNotes(db)).toBe(before)
      expect(await db.selectFrom('intelligence_runs').selectAll().where('proposal_id', '=', pending.proposals[0]!.id).execute()).toHaveLength(0)
      const detail = await service.detail(notesAccount, mission.id)
      expect(detail.mission.status).toBe('blocked')
      expect((await service.ledger(notesAccount, mission.id)).map(row => row.type)).toContain('execution.blocked')
    } finally {
      await db.insertInto('greenfield_module_permission_reviews').values({
        review_id: `mt-restored-${suffix}`,
        installation_id: notesInstallationId,
        release_id: notesReleaseId,
        account_id: notesAccount,
        granted_permissions: jsonb([`records:module.${notesModuleId}.note:read`, `records:module.${notesModuleId}.note:write`]),
        denied_permissions: jsonb([]),
        high_risk_increase: false,
        idempotency_key: `mt-restored-${suffix}`,
        reviewed_at: new Date(Date.now() + 2000),
      }).execute()
    }
  })

  it('carries the Moliboo identity fragment through the context builder', async () => {
    const builder = new GreenfieldAIContextBuilder(db)
    const fragment = buildMolibooIdentityFragment({
      registryId: 'MLB-GEN-11111111-2222-3333-4444-555555555555',
      name: 'Nebbi',
      characterLine: 'A Stardust Moliboo who collects quiet mornings.',
      traits: ['warm', 'curious', 'loyal'],
      persona: 'Speak plainly, like a friend.',
    })
    const built = await builder.build({
      accountId: savedAccount,
      moduleId: savedModuleId,
      requestId: `mt-ctx-${suffix}`,
      correlationId: `mt-ctx-${suffix}`,
      molibooIdentityFragment: fragment,
    })
    expect(built.molibooIdentityFragment).toBe(fragment)
    expect(built.tokenEstimate).toBeGreaterThan(0)
    const without = await builder.build({
      accountId: savedAccount,
      moduleId: savedModuleId,
      requestId: `mt-ctx-none-${suffix}`,
      correlationId: `mt-ctx-none-${suffix}`,
    })
    expect(without.molibooIdentityFragment).toBeUndefined()
  })
})

async function seedTools(db: ModulaDb): Promise<{notesInstallationId: string; notesReleaseId: string}> {
  const now = new Date()
  for (const [accountId, handle] of [
    [notesAccount, `mtn${suffix}`],
    [savedAccount, `mts${suffix}`],
    [scheduleAccount, `mtc${suffix}`],
  ] as const) {
    await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: handle, status: 'active', created_at: now, updated_at: now}).execute()
  }
  const seeded: Record<string, {installationId: string; releaseId: string}> = {}
  for (const [moduleId, collection, fields, seedCount] of [
    [notesModuleId, 'note', noteFields, 0],
    [savedModuleId, 'saved-item', savedFields, 5],
    [scheduleModuleId, 'schedule-entry', scheduleFields, 3],
  ] as const) {
    const key = moduleId.split('.')[2] ?? moduleId
    const publisherId = `mt-publisher-${key}-${suffix}`
    const extensionId = `mt-extension-${key}-${suffix}`
    const extensionVersionId = `mt-extension-version-${key}-${suffix}`
    const moduleVersionId = `mt-module-version-${key}-${suffix}`
    const releaseId = `mt-release-${key}-${suffix}`
    const installationId = `mt-installation-${key}-${suffix}`
    const accountId = moduleId === notesModuleId ? notesAccount : moduleId === savedModuleId ? savedAccount : scheduleAccount
    const version = `0.0.${Date.now()}`
    const permissions = [
      `records:module.${moduleId}.${collection}:read`,
      `records:module.${moduleId}.${collection}:write`,
    ]
    const manifest = toolManifest(moduleId, collection, permissions)
    await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: `Moliboo Tools ${key}`, website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
    await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: `mt-${key}-${suffix}`, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version, manifest, status: 'published', created_at: now}).execute()
    await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/modula-synthetic-records', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_extension_installations').values({installation_id: installationId, extension_version_id: extensionVersionId, account_id: accountId, status: 'enabled', config: {}, created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_module_permission_reviews').values({review_id: `mt-review-${key}-${suffix}`, installation_id: installationId, release_id: releaseId, account_id: accountId, granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false, idempotency_key: `mt-review-${key}-${suffix}`, reviewed_at: now}).execute()
    await db.insertInto('greenfield_module_record_collections').values({collection_id: `mt-collection-${key}-${suffix}`, release_id: releaseId, module_id: moduleId, collection, schema_ref: `schemas/${collection}.json`, default_visibility: 'private', fields: jsonb(fields), searchable_fields: jsonb([]), filterable_fields: jsonb([]), sortable_fields: jsonb([]), folder_field: null, reference_fields: jsonb([]), schema_definition: {}, retention_policy: 'keepOnUninstall', registration_status: 'registered', created_at: now, updated_at: now}).execute()
    seeded[key] = {installationId, releaseId}
    if (seedCount > 0) {
      const records = new GreenfieldModuleRecordService(db, developmentTrust)
      for (let index = 0; index < seedCount; index += 1) {
        const data = collection === 'saved-item'
          ? {url: `https://example.invalid/saved-${index}`, title: `Saved ${index}`, note: `Note ${index}`}
          : {title: `Entry ${index}`, startTime: `2026-11-${29 + index}T10:00:00Z`, endTime: `2026-11-${29 + index}T11:00:00Z`, description: `Entry ${index}`}
        await records.create(accountId, moduleId, collection, {data, mutationId: `mt-seed:${suffix}:${key}:${index}`})
      }
    }
  }
  return {notesInstallationId: seeded['synthetic-vault-notes']!.installationId, notesReleaseId: seeded['synthetic-vault-notes']!.releaseId}
}

function toolManifest(moduleId: string, collection: string, permissions: string[]) {
  const families = ['record.query', 'record.create'] as const
  const functions = families.map(family => ({
    id: `${moduleId}.function.${collection}.${family === 'record.query' ? 'query' : 'create'}`,
    title: `${family} ${collection}`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        collection: {type: 'string', const: collection},
        ...(family === 'record.query' ? {limit: {type: 'integer', minimum: 1, maximum: 100, default: 25}} : {}),
      },
    },
    outputSchema: {type: 'object'},
    permissions: [`records:module.${moduleId}.${collection}:${family === 'record.query' ? 'read' : 'write'}`],
    aiCallable: true,
    automationCallable: false,
    idempotent: true,
    sideEffects: [family],
    timeoutMs: 10_000,
    rateLimit: {windowSeconds: 60, maxCalls: 30},
    audit: {event: `synthetic.${collection}.${family}`, includeInput: false, includeOutput: false},
    confirmationPolicy: {required: false, risk: 'low'},
  }))
  return {
    permissions: permissions.map(permission => ({permission, reason: 'Moliboo tools fixture', risk: permission.endsWith(':read') ? 'low' : 'medium'})),
    contributions: {schemas: [], events: []},
    actions: functions.map(fn => ({
      id: `${moduleId}.action.${collection}.${fn.sideEffects[0] === 'record.query' ? 'query' : 'create'}`,
      title: fn.title,
      functionId: fn.id,
      permissions: fn.permissions,
      confirmationPolicy: {required: false, policyMode: 'warn'},
      sideEffects: fn.sideEffects,
      audit: {event: `synthetic.${collection}.${fn.sideEffects[0]}`, includeInput: false},
    })),
    functions,
    ai: [],
  }
}

async function countRuns(db: ModulaDb) {
  const row = await db.selectFrom('intelligence_runs').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
  return Number(row.count)
}

async function countFixtureNotes(db: ModulaDb) {
  const result = await sql<{count: string}>`SELECT COUNT(*)::text AS count FROM greenfield_module_records WHERE account_id=${notesAccount} AND module_id=${notesModuleId} AND data->>'title'='GAI-01 approval acceptance'`.execute(db)
  return Number(result.rows[0]?.count ?? 0)
}

async function countScheduleRecords(db: ModulaDb) {
  const result = await sql<{count: string}>`SELECT COUNT(*)::text AS count FROM greenfield_module_records WHERE account_id=${scheduleAccount} AND module_id=${scheduleModuleId}`.execute(db)
  return Number(result.rows[0]?.count ?? 0)
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}
