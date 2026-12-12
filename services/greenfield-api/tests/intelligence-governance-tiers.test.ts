/**
 * Governance tiers T0-T4, persistent objectives and autonomy grants
 * (migration 178) against a scratch Postgres (MODULA_TEST_DATABASE_URL)
 * with a real booted server. Fake accounts and a fixture module only: the
 * fixture declares one sensitive collection, which no production catalogue
 * entry does today, so the T2 sensitive path is proven here rather than
 * claimed for production modules.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {GreenfieldModuleRecordService} from '../src/modules/record-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const moduleId = 'test.modula.governance-records'
const READ = `records:module.${moduleId}.item:read`
const WRITE = `records:module.${moduleId}.item:write`
const DIARY_READ = `records:module.${moduleId}.diary:read`
const suffix = randomUUID().slice(0, 8)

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
    MODULA_INVITE_ONLY: 'true',
    MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    MODULA_INTELLIGENCE_GOVERNANCE_ENABLED: 'true',
    GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES: 'true',
    ...overrides,
  }
}

describeIfDb('Intelligence governance tiers integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let owner: {accountId: string; accessToken: string}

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
  const objectives = '/v1/intelligence/objectives'
  const grants = '/v1/intelligence/autonomy-grants'
  const missions = '/v1/intelligence/missions'
  const post = (token: string, url: string, payload?: object) =>
    app.inject({method: 'POST', url, headers: auth(token), ...(payload ? {payload} : {})})
  const get = (token: string, url: string) => app.inject({method: 'GET', url, headers: auth(token)})
  const reason = (res: {json: () => any}) => res.json().error.details.reasonCode
  const soon = () => new Date(Date.now() + 24 * 60 * 60_000).toISOString()

  async function createGrant(token: string, patch: object = {}) {
    const res = await post(token, grants, {
      capabilities: [READ], maxTier: 'T0', maxSteps: 8, expiresAt: soon(), ...patch,
    })
    expect(res.statusCode).toBe(201)
    return res.json().data
  }

  async function startMission(token: string, body: object) {
    const created = await post(token, missions, body)
    expect(created.statusCode).toBe(201)
    const started = await post(token, `${missions}/${created.json().data.id}/start`)
    expect(started.statusCode).toBe(200)
    return started.json().data
  }

  beforeAll(async () => {
    Object.assign(process.env, configEnv())
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    owner = await createVerifiedAccount('govowner')
    await seedModule(db, owner.accountId)
  }, 120_000)

  beforeEach(async () => { await db.deleteFrom('greenfield_auth_rate_limits').execute() })
  afterAll(async () => { await app?.close(); await db?.destroy() })

  it('runs the migration chain to 185 and requires authentication', async () => {
    const version = await db.selectFrom('schema_metadata').select(['value']).where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('185')
    expect((await app.inject({method: 'GET', url: objectives})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: grants})).statusCode).toBe(401)
  })

  it('answers CAPABILITY_DISABLED while the flag is off, and refuses citations', async () => {
    Object.assign(process.env, configEnv({MODULA_INTELLIGENCE_GOVERNANCE_ENABLED: 'false', MODULA_API_PORT: '4042'}))
    const off = await createServer(loadConfig())
    try {
      await off.app.ready()
      for (const [method, url] of [
        ['POST', objectives], ['GET', objectives],
        ['GET', `${objectives}/${randomUUID()}`], ['PATCH', `${objectives}/${randomUUID()}`],
        ['POST', grants], ['GET', grants],
        ['POST', `${grants}/${randomUUID()}/revoke`],
      ] as const) {
        const res = await off.app.inject({method, url})
        expect(res.json().error.code).toBe('CAPABILITY_DISABLED')
      }
      const cited = await off.app.inject({method: 'POST', url: missions, headers: auth(owner.accessToken),
        payload: {objective: 'Find my items.', grantId: randomUUID()}})
      expect(cited.statusCode).toBe(403)
      expect(cited.json().error.details.reasonCode).toBe('GOVERNANCE_DISABLED')
    } finally {
      await off.app.close()
      await off.db.destroy()
      Object.assign(process.env, configEnv())
    }
  }, 60_000)

  it('objectives persist, patch status and title only, and stay owner-only', async () => {
    const other = await createVerifiedAccount('govother')
    const created = await post(owner.accessToken, objectives,
      {title: 'Weekly review', objective: 'Review my records every week.'})
    expect(created.statusCode).toBe(201)
    const objective = created.json().data
    expect(objective).toMatchObject({title: 'Weekly review', status: 'active'})
    expect((await get(other.accessToken, `${objectives}/${objective.id}`)).statusCode).toBe(404)
    expect((await get(owner.accessToken, objectives)).json().data.items.map((i: any) => i.id)).toContain(objective.id)
    // The list cursor is bounded like every other field.
    expect((await get(owner.accessToken, `${objectives}?cursor=100001`)).statusCode).toBe(400)
    expect((await get(owner.accessToken, `${grants}?cursor=999999999999`)).statusCode).toBe(400)
    expect((await get(owner.accessToken, `${objectives}?cursor=100000`)).statusCode).toBe(200)
    // Closed shapes: no scheduling, no state injection, no statement edit.
    for (const body of [
      {title: 'x', objective: 'y', schedule: 'daily'},
      {title: 'x', objective: 'y', status: 'active'},
    ]) expect((await post(owner.accessToken, objectives, body)).statusCode).toBe(400)
    const rewrite = await app.inject({method: 'PATCH', url: `${objectives}/${objective.id}`,
      headers: auth(owner.accessToken), payload: {objective: 'Rewritten.'}})
    expect(rewrite.statusCode).toBe(400)

    const patched = await app.inject({method: 'PATCH', url: `${objectives}/${objective.id}`,
      headers: auth(owner.accessToken), payload: {title: 'Review', status: 'paused'}})
    expect(patched.json().data).toMatchObject({title: 'Review', status: 'paused'})
    // A paused objective cannot be cited.
    const cited = await post(owner.accessToken, missions, {objective: 'Find my items.', objectiveId: objective.id})
    expect(cited.statusCode).toBe(409)
    expect(reason(cited)).toBe('OBJECTIVE_NOT_ACTIVE')

    await app.inject({method: 'PATCH', url: `${objectives}/${objective.id}`,
      headers: auth(owner.accessToken), payload: {status: 'archived'}})
    const terminal = await app.inject({method: 'PATCH', url: `${objectives}/${objective.id}`,
      headers: auth(owner.accessToken), payload: {status: 'active'}})
    expect(terminal.statusCode).toBe(409)
    expect(reason(terminal)).toBe('OBJECTIVE_ARCHIVED')
  })

  it('grants refuse T2 and above, wildcards, bad expiry and unknown fields', async () => {
    for (const maxTier of ['T2', 'T3', 'T4']) {
      const res = await post(owner.accessToken, grants,
        {capabilities: [READ], maxTier, maxSteps: 1, expiresAt: soon()})
      expect(res.statusCode).toBe(400)
      expect(reason(res)).toBe('GRANT_TIER_NOT_AUTHORISABLE')
    }
    for (const body of [
      {capabilities: ['records:*'], maxTier: 'T0', maxSteps: 1, expiresAt: soon()},
      {capabilities: [READ, READ], maxTier: 'T0', maxSteps: 1, expiresAt: soon()},
      {capabilities: [READ], maxTier: 'T0', maxSteps: 9, expiresAt: soon()},
      {capabilities: [READ], maxTier: 'T0', maxSteps: 1, expiresAt: new Date(Date.now() - 1000).toISOString()},
      {capabilities: [READ], maxTier: 'T0', maxSteps: 1, expiresAt: soon(), permissions: ['all']},
    ]) expect((await post(owner.accessToken, grants, body)).statusCode).toBe(400)

    const other = await createVerifiedAccount('govgrant')
    const grant = await createGrant(owner.accessToken)
    expect((await post(other.accessToken, `${grants}/${grant.id}/revoke`)).statusCode).toBe(404)
    expect((await get(other.accessToken, grants)).json().data.items).toHaveLength(0)
    const revoked = await post(owner.accessToken, `${grants}/${grant.id}/revoke`)
    expect(revoked.json().data.revokedAt).toBeTruthy()
    const again = await post(owner.accessToken, `${grants}/${grant.id}/revoke`)
    expect(again.json().data.revokedAt).toBe(revoked.json().data.revokedAt)
    const events = await db.selectFrom('intelligence_governance_events').selectAll()
      .where('subject_id', '=', grant.id).execute()
    expect(events.map(e => e.event_type).sort()).toEqual(['autonomy_grant.created', 'autonomy_grant.revoked'])
    // Content-free and append-only.
    expect(JSON.stringify(events)).not.toContain(READ)
    await expect(db.updateTable('intelligence_governance_events').set({to_state: 'x'})
      .where('subject_id', '=', grant.id).execute()).rejects.toThrow(/append-only/)
  })

  it('ordinary missions are unchanged at T0, with the tier persisted', async () => {
    const detail = await startMission(owner.accessToken, {objective: 'Find my three most recently updated items.'})
    expect(detail.mission.status).toBe('completed')
    expect(detail.governorDecisions[0]).toMatchObject({authorization: 'autonomous', tier: 'T0', policyVersion: 'tiers-v1'})
    expect(detail.executions).toHaveLength(1)
    // Pre-tier rows stay readable with a null tier.
    await db.updateTable('intelligence_governor_decisions').set({tier: null, policy_version: null})
      .where('governor_decision_id', '=', detail.governorDecisions[0].id).execute()
    const reread = (await get(owner.accessToken, `${missions}/${detail.mission.id}`)).json().data
    expect(reread.governorDecisions[0].tier).toBeUndefined()
  })

  it('a declared sensitive read is T2, requires approval, then runs', async () => {
    const detail = await startMission(owner.accessToken,
      {objective: 'Find my three most recently updated diary records.'})
    expect(detail.mission.status).toBe('awaiting_approval')
    expect(detail.executions).toHaveLength(0)
    expect(detail.governorDecisions[0]).toMatchObject({authorization: 'human_required', tier: 'T2'})
    expect(detail.governorDecisions[0].constraints).toContain('SENSITIVE_READ')
    const approved = await post(owner.accessToken,
      `${missions}/${detail.mission.id}/approvals/${detail.approvals[0].id}/approve`)
    expect(approved.statusCode).toBe(200)
    expect(approved.json().data.mission.status).toBe('completed')
  })

  it('cited objectives attribute, and in-budget grants change nothing', async () => {
    const objective = (await post(owner.accessToken, objectives,
      {title: 'Cited', objective: 'Keep on top of my items.'})).json().data
    const grant = await createGrant(owner.accessToken)
    const detail = await startMission(owner.accessToken, {
      objective: 'Find my three most recently updated items.',
      objectiveId: objective.id, grantId: grant.id,
    })
    expect(detail.mission).toMatchObject({status: 'completed', objectiveId: objective.id, grantId: grant.id})
    expect(detail.governorDecisions[0].constraints).toContain(`GRANT:${grant.id}`)
    const other = await createVerifiedAccount('govcite')
    expect((await post(other.accessToken, missions,
      {objective: 'Find my items.', grantId: grant.id})).statusCode).toBe(404)
  })

  it('violated grants block with reason codes: capability, tier, steps, expiry', async () => {
    const wrongCapability = await createGrant(owner.accessToken, {capabilities: [DIARY_READ]})
    let detail = await startMission(owner.accessToken,
      {objective: 'Find my three most recently updated items.', grantId: wrongCapability.id})
    expect(detail.mission.status).toBe('blocked')
    expect(detail.executions).toHaveLength(0)
    expect(detail.governorDecisions[0].constraints).toContain('GRANT_CAPABILITY_NOT_LISTED')

    const readOnly = await createGrant(owner.accessToken)
    detail = await startMission(owner.accessToken, {
      objective: 'Find my three most recently updated diary records.', grantId: readOnly.id,
    })
    expect(detail.mission.status).toBe('blocked')
    expect(detail.governorDecisions[0].constraints).toContain('GRANT_TIER_EXCEEDED')

    const oneStep = await createGrant(owner.accessToken, {capabilities: [READ, WRITE], maxTier: 'T1', maxSteps: 1})
    detail = await startMission(owner.accessToken, {
      objective: 'Find my items, then create an item titled "Budget" with body "Too many steps."',
      grantId: oneStep.id,
    })
    expect(detail.mission.status).toBe('blocked')
    expect(detail.executions).toHaveLength(0)
    expect(detail.governorDecisions[0].constraints).toContain('GRANT_STEP_BUDGET_EXCEEDED')

    const expiring = await createGrant(owner.accessToken)
    const created = await post(owner.accessToken, missions,
      {objective: 'Find my three most recently updated items.', grantId: expiring.id})
    await db.updateTable('intelligence_autonomy_grants')
      .set({expires_at: new Date(Date.now() - 1000)}).where('grant_id', '=', expiring.id).execute()
    detail = (await post(owner.accessToken, `${missions}/${created.json().data.id}/start`)).json().data
    expect(detail.mission.status).toBe('blocked')
    expect(detail.governorDecisions[0].constraints).toContain('GRANT_EXPIRED')
  })

  it('revocation after authorisation stops dispatch even after approval', async () => {
    const grant = await createGrant(owner.accessToken, {capabilities: [WRITE], maxTier: 'T1'})
    const detail = await startMission(owner.accessToken, {
      objective: 'Create an item titled "Revoked" with body "Must not run."',
      grantId: grant.id,
    })
    expect(detail.mission.status).toBe('awaiting_approval')
    expect(detail.governorDecisions[0]).toMatchObject({authorization: 'human_required', tier: 'T1'})
    await post(owner.accessToken, `${grants}/${grant.id}/revoke`)
    const approved = await post(owner.accessToken,
      `${missions}/${detail.mission.id}/approvals/${detail.approvals[0].id}/approve`)
    expect(approved.statusCode).toBe(403)
    const after = (await get(owner.accessToken, `${missions}/${detail.mission.id}`)).json().data
    expect(after.mission.status).toBe('blocked')
    expect(after.executions).toHaveLength(0)
  })

  it('workspace citations must match the mission workspace exactly', async () => {
    const workspaceId = randomUUID()
    const now = new Date()
    await db.insertInto('greenfield_developer_organisations').values({
      organisation_id: workspaceId, slug: `gov-${workspaceId.slice(0, 8)}`, display_name: 'Governance workspace',
      status: 'ACTIVE', created_by_account_id: owner.accountId, created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_developer_organisation_memberships').values({
      membership_id: randomUUID(), organisation_id: workspaceId, account_id: owner.accountId, role: 'OWNER',
      state: 'ACTIVE', invited_by_account_id: null, created_at: now, updated_at: now,
    }).execute()
    const objective = (await post(owner.accessToken, objectives,
      {title: 'Shared', objective: 'Workspace objective.', workspaceId})).json().data
    expect((await post(owner.accessToken, missions,
      {objective: 'Find my items.', objectiveId: objective.id})).statusCode).toBe(404)
    const outsider = await createVerifiedAccount('govwsout')
    expect((await post(outsider.accessToken, objectives,
      {title: 'x', objective: 'y', workspaceId})).statusCode).toBe(404)
    // A reversible write in workspace scope is T2, still human-required.
    const detail = await startMission(owner.accessToken, {
      objective: 'Create an item titled "Shared" with body "Workspace write."',
      workspaceId, objectiveId: objective.id,
    })
    expect(detail.mission.status).toBe('awaiting_approval')
    expect(detail.governorDecisions[0]).toMatchObject({authorization: 'human_required', tier: 'T2'})
    expect(detail.governorDecisions[0].constraints).toContain('SHARED_SCOPE_WRITE')
  })
})

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function seedModule(db: Awaited<ReturnType<typeof createServer>>['db'], accountId: string) {
  const now = new Date()
  const publisherId = `gov-publisher-${suffix}`
  const extensionId = `gov-extension-${suffix}`
  const extensionVersionId = `gov-extension-version-${suffix}`
  const moduleVersionId = `gov-module-version-${suffix}`
  const releaseId = `gov-release-${suffix}`
  const installationId = `gov-installation-${suffix}`
  const version = `0.0.${Date.now()}`
  const permissions = [READ, WRITE, DIARY_READ, `records:module.${moduleId}.diary:write`]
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
    permissions: permissions.map(permission => ({permission, reason: 'Governance acceptance', risk: 'low'})),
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
  await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Governance Test', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
  await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: `gov-records-${suffix}`, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version, manifest, status: 'published', created_at: now}).execute()
  await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_releases').values({release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version, publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/modula-governance-records', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_installations').values({installation_id: installationId, extension_version_id: extensionVersionId, account_id: accountId, status: 'enabled', config: {}, created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({review_id: `gov-review-${suffix}`, installation_id: installationId, release_id: releaseId, account_id: accountId, granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false, idempotency_key: `gov-review-${suffix}`, reviewed_at: now}).execute()
  const fields = [
    {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
    {fieldId: 'body', name: 'body', type: 'text', label: 'Body', required: true},
  ]
  for (const collection of ['item', 'diary']) {
    await db.insertInto('greenfield_module_record_collections').values({collection_id: `gov-collection-${collection}-${suffix}`, release_id: releaseId, module_id: moduleId, collection, schema_ref: `schemas/${collection}.json`, default_visibility: 'private', fields: jsonb(fields), searchable_fields: jsonb(['title', 'body']), filterable_fields: jsonb([]), sortable_fields: jsonb(['title']), folder_field: null, reference_fields: jsonb([]), schema_definition: {}, retention_policy: 'keepOnUninstall', registration_status: 'registered', created_at: now, updated_at: now}).execute()
  }
  const records = new GreenfieldModuleRecordService(db,
    {environment: 'development', moduleAllowUntrustedDevelopmentReleases: true})
  for (const collection of ['item', 'diary']) {
    for (let index = 0; index < 3; index += 1) {
      await records.create(accountId, moduleId, collection, {
        data: {title: `${collection} ${index}`, body: `Body ${index}`},
        mutationId: `gov-seed:${suffix}:${collection}:${index}`,
      })
    }
  }
}
