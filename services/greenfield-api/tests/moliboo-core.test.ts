/**
 * Doors, Trust Ladder and Repair (migration 187) against a scratch
 * Postgres with a real booted server and the governance fixture module.
 * The boundary is exercised directly as well as over HTTP: a policy that
 * only the routes honour would not be enforcement.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {IntelligenceActionBoundary} from '../src/intelligence/action-boundary.js'
import {GreenfieldModuleRecordService} from '../src/modules/record-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const moduleId = 'test.modula.core-records'
const READ = `records:module.${moduleId}.item:read`
const WRITE = `records:module.${moduleId}.item:write`
const DELETE = `records:module.${moduleId}.item:delete`
const DIARY_READ = `records:module.${moduleId}.diary:read`
const suffix = randomUUID().slice(0, 8)

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4051',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4051',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_INVITE_ONLY: 'true',
    MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    MODULA_INTELLIGENCE_GOVERNANCE_ENABLED: 'true',
    GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES: 'true',
    ...overrides,
  }
}


describeIfDb('Moliboo doors, trust and repair integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let owner: {accountId: string; accessToken: string}
  let stranger: {accountId: string; accessToken: string}
  let boundary: IntelligenceActionBoundary

  async function latestMailCode(accountId: string): Promise<string> {
    const row = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId).where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error('No verification code found')
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const unique = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 20)
    const email = `${unique}@example.com`
    const handle = (`n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId as string
    const verify = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: await latestMailCode(accountId)}})
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, accessToken: login.json().data.accessToken as string}
  }

  const auth = (token: string) => ({authorization: `Bearer ${token}`})
  const call = (method: string, url: string, token = owner.accessToken, payload?: object) =>
    app.inject({method: method as never, url, headers: auth(token), ...(payload ? {payload} : {})})
  const createProposal = (id = randomUUID()) => ({
    id, missionId: randomUUID(), moduleId, family: 'record.create', capability: WRITE,
    input: {collection: 'item', data: {title: 'Moliboo made this', body: 'Body'}},
    requestedBy: 'gaia' as const, idempotencyKey: `core:${id}`,
  })

  async function seedRun(result: unknown, family = 'record.create', capability = WRITE) {
    const now = new Date()
    const missionId = randomUUID(); const planId = randomUUID(); const stepId = randomUUID()
    const proposalId = randomUUID(); const akiId = randomUUID(); const govId = randomUUID()
    const executionId = randomUUID()
    await db.insertInto('intelligence_missions').values({mission_id: missionId, owner_account_id: owner.accountId,
      workspace_id: null, objective_id: null, grant_id: null, objective: 'fixture', status: 'completed',
      correlation_id: randomUUID(), created_at: now, updated_at: now, completed_at: now}).execute()
    await db.insertInto('intelligence_plans').values({plan_id: planId, mission_id: missionId, version: 1,
      summary: 'fixture', created_at: now}).execute()
    await db.insertInto('intelligence_plan_steps').values({step_id: stepId, plan_id: planId, mission_id: missionId,
      order_index: 1, description: 'fixture', capability, dependencies: sql`'[]'::jsonb`, state: 'completed',
      created_at: now, updated_at: now}).execute()
    await db.insertInto('intelligence_proposals').values({proposal_id: proposalId, mission_id: missionId,
      plan_id: planId, step_id: stepId, module_id: moduleId, family, capability, action_id: null,
      input: sql`${JSON.stringify({collection: 'item', data: {title: 'x', body: 'y'}})}::jsonb`,
      requested_by: 'gaia', idempotency_key: null, created_at: now}).execute()
    await db.insertInto('intelligence_aki_decisions').values({decision_id: akiId, mission_id: missionId,
      proposal_id: proposalId, verdict: 'allow', risk: 'write_reversible', reversibility: 'reversible',
      checks: sql`'[]'::jsonb`, evidence_state: 'EVIDENCE_PRESENT', conflicts: sql`'[]'::jsonb`,
      conditions: sql`'[]'::jsonb`, confidence: null, created_at: now}).execute()
    await db.insertInto('intelligence_governor_decisions').values({governor_decision_id: govId,
      mission_id: missionId, proposal_id: proposalId, aki_decision_id: akiId,
      authorization_state: 'human_required', allowed_capabilities: sql`'[]'::jsonb`,
      constraints: sql`'[]'::jsonb`, tier: null, policy_version: null, created_at: now}).execute()
    await db.insertInto('intelligence_runs').values({execution_id: executionId, mission_id: missionId,
      proposal_id: proposalId, governor_decision_id: govId, approval_id: null, status: 'completed',
      idempotency_key: null, result: sql`${JSON.stringify(result)}::jsonb`, error_code: null,
      started_at: now, completed_at: now, created_at: now}).execute()
    return {executionId, proposalId}
  }

  beforeAll(async () => {
    Object.assign(process.env, configEnv())
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app; db = created.db
    await app.ready()
    owner = await createVerifiedAccount('coreowner')
    stranger = await createVerifiedAccount('corestranger')
    await seedModule(db, owner.accountId)
    boundary = new IntelligenceActionBoundary(db,
      {environment: 'development', moduleAllowUntrustedDevelopmentReleases: true})
  }, 120_000)
  beforeEach(async () => { await db.deleteFrom('greenfield_auth_rate_limits').execute() })
  afterAll(async () => { await app?.close(); await db?.destroy() })

  it('runs to the current schema, requires auth, and defaults every door open', async () => {
    const version = await db.selectFrom('schema_metadata').select(['value'])
      .where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('227')
    expect((await app.inject({method: 'GET', url: '/v1/me/moliboo/doors'})).statusCode).toBe(401)
    const doors = (await call('GET', '/v1/me/moliboo/doors')).json().data
    expect(doors.doors.map((d: any) => d.domain)).toEqual(['goals', 'care', 'personal_memory'])
    expect(doors.doors.every((d: any) => d.state === 'open' && !d.explicit)).toBe(true)
  })

  it('enforces doors by purpose and audits content-free', async () => {
    expect((await call('PUT', '/v1/me/moliboo/doors/goals', owner.accessToken, {state: 'ask_first'})).statusCode).toBe(200)
    expect((await call('PUT', '/v1/me/moliboo/doors/personal_memory', owner.accessToken, {state: 'never'})).statusCode).toBe(200)
    expect((await call('PUT', '/v1/me/moliboo/doors/health', owner.accessToken, {state: 'never'})).statusCode).toBe(404)
    const greeting = (await call('POST', '/v1/me/moliboo/doors/evaluate', owner.accessToken,
      {purpose: 'greeting', domains: ['goals', 'care']})).json().data
    expect(greeting.decisions).toEqual([
      {domain: 'goals', state: 'ask_first', access: 'denied'},
      {domain: 'care', state: 'open', access: 'allowed'}])
    const retrieval = (await call('POST', '/v1/me/moliboo/doors/evaluate', owner.accessToken,
      {purpose: 'retrieval'})).json().data
    expect(retrieval.decisions.map((d: any) => d.access)).toEqual(['prompted_only', 'allowed', 'denied'])
    const audit = (await call('GET', '/v1/me/moliboo/audit')).json().data.events
    expect(audit.some((e: any) => e.type === 'door.evaluated')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain('Moliboo made this')
    // Another account sees its own open doors, not the owner's.
    const other = (await call('GET', '/v1/me/moliboo/doors', stranger.accessToken)).json().data
    expect(other.doors.every((d: any) => d.state === 'open')).toBe(true)
    await expect(db.updateTable('moliboo_core_events').set({subject: 'x'})
      .where('account_id', '=', owner.accountId).execute()).rejects.toThrow(/append-only/)
  })

  it('trust levels narrow the real boundary, with no named routine', async () => {
    expect((await call('PUT', `/v1/me/moliboo/trust/${moduleId}`, owner.accessToken,
      {level: 'named_routine'})).statusCode).toBe(400)
    expect((await call('PUT', '/v1/me/moliboo/trust/not.installed', owner.accessToken,
      {level: 'observe'})).statusCode).toBe(404)

    await call('PUT', `/v1/me/moliboo/trust/${moduleId}`, owner.accessToken, {level: 'observe'})
    let actions = await boundary.availableActions(owner.accountId)
    expect(actions.some(a => a.family === 'record.create')).toBe(false)
    expect(actions.some(a => a.family === 'record.query')).toBe(true)
    expect((await boundary.revalidate(owner.accountId, undefined, createProposal())).permissionGranted).toBe(false)
    await expect(boundary.execute(owner.accountId, createProposal())).rejects.toThrow(/observe/)

    await call('PUT', `/v1/me/moliboo/trust/${moduleId}`, owner.accessToken, {level: 'suggest'})
    actions = await boundary.availableActions(owner.accountId)
    expect(actions.some(a => a.family === 'record.create')).toBe(true)
    expect((await boundary.revalidate(owner.accountId, undefined, createProposal())).permissionGranted).toBe(false)
  })

  it('a draft-level write becomes a draft the owner applies once', async () => {
    await call('PUT', `/v1/me/moliboo/trust/${moduleId}`, owner.accessToken, {level: 'draft'})
    const proposal = createProposal()
    expect((await boundary.revalidate(owner.accountId, undefined, proposal)).permissionGranted).toBe(true)
    const result: any = await boundary.execute(owner.accountId, proposal)
    expect(result.status).toBe('draft')
    const again: any = await boundary.execute(owner.accountId, proposal)
    expect(again.draftId).toBe(result.draftId)
    expect((await call('POST', `/v1/me/moliboo/drafts/${result.draftId}/apply`, stranger.accessToken)).statusCode).toBe(404)
    const applied = (await call('POST', `/v1/me/moliboo/drafts/${result.draftId}/apply`)).json().data
    expect(applied.status).toBe('applied')
    expect(applied.appliedRecordId).toBeTruthy()
    expect((await call('POST', `/v1/me/moliboo/drafts/${result.draftId}/apply`)).statusCode).toBe(409)
  })

  it('serialises apply and discard and leaves no orphan record', async () => {
    await call('PUT', `/v1/me/moliboo/trust/${moduleId}`, owner.accessToken, {level: 'draft'})
    const proposal = createProposal()
    const title = 'Race ' + proposal.id
    proposal.input.data.title = title
    const draft: any = await boundary.execute(owner.accountId, proposal)
    const path = `/v1/me/moliboo/drafts/${draft.draftId}`
    const [apply, discard] = await Promise.all([call('POST', path + '/apply'), call('POST', path + '/discard')])
    expect([apply.statusCode, discard.statusCode].sort()).toEqual([200, 409])
    const created = await sql<{record_id: string}>`SELECT record_id FROM greenfield_module_records
      WHERE account_id = ${owner.accountId} AND module_id = ${moduleId} AND data->>'title' = ${title}`.execute(db)
    expect(created.rows).toHaveLength(apply.statusCode === 200 ? 1 : 0)
  })

  it('repair undoes an unchanged created record and prevention blocks the capability', async () => {
    await call('DELETE', `/v1/me/moliboo/trust/${moduleId}`)
    const created: any = await boundary.execute(owner.accountId, createProposal())
    expect(created.record_id).toBeTruthy()
    const {executionId} = await seedRun({record_id: created.record_id, revision: created.revision})
    expect((await call('POST', '/v1/me/moliboo/repairs', stranger.accessToken, {executionId})).statusCode).toBe(404)
    const repair = (await call('POST', '/v1/me/moliboo/repairs', owner.accessToken,
      {executionId, note: 'That was not what I asked for.'})).json().data
    expect(repair.undoState).toBe('available')
    const undone = (await call('POST', `/v1/me/moliboo/repairs/${repair.id}/undo`)).json().data
    expect(undone.undoState).toBe('done')
    const row = await db.selectFrom('greenfield_module_records').selectAll()
      .where('record_id', '=', created.record_id).executeTakeFirst()
    expect(row?.deleted_at).toBeTruthy()
    const prevented = (await call('POST', `/v1/me/moliboo/repairs/${repair.id}/prevention`,
      owner.accessToken, {prevention: 'block_capability'})).json().data
    expect(prevented.prevention).toBe('block_capability')
    expect((await boundary.revalidate(owner.accountId, undefined, createProposal())).permissionGranted).toBe(false)
    await expect(boundary.execute(owner.accountId, createProposal())).rejects.toThrow(/prevention/)
    const trust = (await call('GET', '/v1/me/moliboo/trust')).json().data
    expect(trust.preventionRules).toHaveLength(1)
    await call('POST', `/v1/me/moliboo/prevention-rules/${trust.preventionRules[0].id}/revoke`)
    expect((await boundary.revalidate(owner.accountId, undefined, createProposal())).permissionGranted).toBe(true)
  })

  it('never destroys an edited record, and a query has nothing to undo', async () => {
    const created: any = await boundary.execute(owner.accountId, createProposal())
    await db.updateTable('greenfield_module_records').set({revision: created.revision + 1})
      .where('record_id', '=', created.record_id).execute()
    const run = await seedRun({record_id: created.record_id, revision: created.revision})
    const repair = (await call('POST', '/v1/me/moliboo/repairs', owner.accessToken,
      {executionId: run.executionId})).json().data
    expect((await call('POST', `/v1/me/moliboo/repairs/${repair.id}/undo`)).json().data.undoState)
      .toBe('blocked_changed')
    const demoted = (await call('POST', `/v1/me/moliboo/repairs/${repair.id}/prevention`,
      owner.accessToken, {prevention: 'demote_to_observe'})).json().data
    expect(demoted.prevention).toBe('demote_to_observe')
    expect((await call('POST', `/v1/me/moliboo/repairs/${repair.id}/prevention`,
      owner.accessToken, {prevention: 'demote_to_draft'})).statusCode).toBe(409)
    expect((await call('GET', '/v1/me/moliboo/trust')).json().data.grants[0].level).toBe('observe')

    const query = await seedRun({records: []}, 'record.query', READ)
    const queryRepair = (await call('POST', '/v1/me/moliboo/repairs', owner.accessToken,
      {executionId: query.executionId})).json().data
    expect(queryRepair.undoState).toBe('not_applicable')
    expect((await call('POST', `/v1/me/moliboo/repairs/${queryRepair.id}/undo`)).statusCode).toBe(409)
  })
})

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function seedModule(db: Awaited<ReturnType<typeof createServer>>['db'], accountId: string) {
  const now = new Date()
  const publisherId = `core-publisher-${suffix}`
  const extensionId = `core-extension-${suffix}`
  const extensionVersionId = `core-extension-version-${suffix}`
  const moduleVersionId = `core-module-version-${suffix}`
  const releaseId = `core-release-${suffix}`
  const installationId = `core-installation-${suffix}`
  const version = `0.0.${Date.now()}`
  const permissions = [READ, WRITE, DELETE, DIARY_READ, `records:module.${moduleId}.diary:write`]
  const action = (collection: string, verb: string, family: string, capability: string, sensitive = false) => ({
    id: `${moduleId}.action.${collection}.${verb}`,
    title: `${verb} ${collection}`,
    functionId: `${moduleId}.function.${collection}.${verb}`,
    permissions: [capability],
    confirmationPolicy: {required: family !== 'record.query', policyMode: 'warn'},
    sideEffects: [family],
    ...(sensitive ? {sensitivity: 'sensitive'} : {}),
    audit: {event: `gov.${collection}.${verb}`, includeInput: false},
  })
  const fn = (collection: string, verb: string, family: string, capability: string) => ({
    id: `${moduleId}.function.${collection}.${verb}`,
    title: `${verb} ${collection}`,
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        collection: {type: 'string', const: collection},
        ...(family === 'record.query'
          ? {limit: {type: 'integer', minimum: 1, maximum: 100, default: 25}}
          : {data: {type: 'object'}}),
      },
    },
    outputSchema: {type: 'object'},
    permissions: [capability],
    aiCallable: true, automationCallable: false, idempotent: true,
    sideEffects: [family], timeoutMs: 10_000,
    rateLimit: {windowSeconds: 60, maxCalls: 30},
    audit: {event: `gov.${collection}.${verb}`, includeInput: false, includeOutput: false},
    confirmationPolicy: {required: family !== 'record.query', risk: 'low'},
  })
  const manifest = {
    permissions: permissions.map(permission => ({permission, reason: 'MolibooCore acceptance', risk: 'low'})),
    contributions: {schemas: [], events: []},
    actions: [
      action('item', 'query', 'record.query', READ),
      action('item', 'create', 'record.create', WRITE),
      action('diary', 'query', 'record.query', DIARY_READ, true),
    ],
    functions: [
      fn('item', 'query', 'record.query', READ),
      fn('item', 'create', 'record.create', WRITE),
      fn('diary', 'query', 'record.query', DIARY_READ),
    ],
    ai: [],
  }
  await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'MolibooCore Test', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
  await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: `core-records-${suffix}`, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version, manifest, status: 'published', created_at: now}).execute()
  await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/modula-core-records', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_installations').values({installation_id: installationId, extension_version_id: extensionVersionId, account_id: accountId, status: 'enabled', config: {}, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({review_id: `core-review-${suffix}`, installation_id: installationId, release_id: releaseId, account_id: accountId, granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false, idempotency_key: `core-review-${suffix}`, reviewed_at: now}).execute()
  const fields = [
    {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
    {fieldId: 'body', name: 'body', type: 'text', label: 'Body', required: true},
  ]
  for (const collection of ['item', 'diary']) {
    await db.insertInto('greenfield_module_record_collections').values({collection_id: `core-collection-${collection}-${suffix}`, release_id: releaseId, module_id: moduleId, collection, schema_ref: `schemas/${collection}.json`, default_visibility: 'private', fields: jsonb(fields), searchable_fields: jsonb(['title', 'body']), filterable_fields: jsonb([]), sortable_fields: jsonb(['title']), folder_field: null, reference_fields: jsonb([]), schema_definition: {}, retention_policy: 'keepOnUninstall', registration_status: 'registered', created_at: now, updated_at: now}).execute()
  }
  const records = new GreenfieldModuleRecordService(db,
    {environment: 'development', moduleAllowUntrustedDevelopmentReleases: true})
  for (const collection of ['item', 'diary']) {
    for (let index = 0; index < 3; index += 1) {
      await records.create(accountId, moduleId, collection, {
        data: {title: `${collection} ${index}`, body: `Body ${index}`},
        mutationId: `core-seed:${suffix}:${collection}:${index}`,
      })
    }
  }
}
