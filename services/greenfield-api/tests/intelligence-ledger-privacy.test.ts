/**
 * Ledger privacy tombstones and read redaction (migration 179) against a
 * scratch Postgres (MODULA_TEST_DATABASE_URL) with a real booted server,
 * plus pure redaction tests that run everywhere. A marker string is planted
 * in every content-bearing field a mission can carry, and after erasure no
 * API read path may serve it, while ids, verdicts, tiers, checks and reason
 * codes remain. Fake accounts only.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  codes, redactAkiDecision, redactEvidence, redactGovernorDecision,
  redactLedgerEvent, type LedgerTombstone,
} from '../src/intelligence/ledger-privacy/redact.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const MARKER = 'private marker alpha diary contents'
const tombstone: LedgerTombstone = {
  id: 't1', missionId: 'm1', scope: 'mission_payloads',
  reason: 'user_erasure', createdAt: '2026-12-10T00:00:00.000Z',
}

describe('Ledger redaction (pure)', () => {
  it('keeps system codes and drops free text from code lists', () => {
    expect(codes([
      'HUMAN_APPROVAL_REQUIRED', 'AKI_DECISION:0192-ab', 'RISK:read_only',
      'TIER:T2', 'POLICY:tiers-v1', 'GRANT:0192-cd', 'SENSITIVE_READ',
      MARKER, 'lower case', 'X'.repeat(200), '',
    ])).toEqual([
      'HUMAN_APPROVAL_REQUIRED', 'AKI_DECISION:0192-ab', 'RISK:read_only',
      'TIER:T2', 'POLICY:tiers-v1', 'GRANT:0192-cd', 'SENSITIVE_READ',
    ])
  })

  it('redacts payloads and notes, keeping identity, verdict, tier and hashes', () => {
    const event = redactLedgerEvent({
      id: 'e1', schemaVersion: '1.0.0', type: 'execution.completed',
      timestamp: tombstone.createdAt, actor: {type: 'runtime'}, missionId: 'm1',
      correlationId: 'c1', proposalId: 'p1', executionId: 'x1',
      payload: {result: MARKER},
    }, tombstone)
    expect(event.payload).toEqual({redacted: true, reason: 'user_erasure'})
    expect(event).toMatchObject({id: 'e1', type: 'execution.completed', proposalId: 'p1', executionId: 'x1'})

    expect(redactEvidence({id: 'ev1', kind: 'record', sourceId: MARKER, uri: MARKER, hash: 'a'.repeat(64)}))
      .toEqual({id: 'ev1', kind: 'record', hash: 'a'.repeat(64), capturedAt: undefined})

    const aki = redactAkiDecision({
      id: 'a1', missionId: 'm1', proposalId: 'p1', verdict: 'require_approval',
      risk: 'read_only', reversibility: 'reversible',
      checks: [{id: 'permission', source: 'permission', status: 'pass', reasonCode: 'PERMISSION_GRANTED', detail: MARKER}],
      evidence: [{id: 'ev1', kind: 'derived', sourceId: MARKER, hash: 'b'.repeat(64)}],
      evidenceState: 'EVIDENCE_PRESENT', conflicts: [MARKER],
      conditions: ['HUMAN_APPROVAL_REQUIRED', MARKER], createdAt: tombstone.createdAt,
    })
    expect(JSON.stringify(aki)).not.toContain(MARKER)
    expect(aki.checks[0]).toEqual({id: 'permission', source: 'permission', status: 'pass', reasonCode: 'PERMISSION_GRANTED'})
    expect(aki.conditions).toEqual(['HUMAN_APPROVAL_REQUIRED'])

    const governor = redactGovernorDecision({
      id: 'g1', missionId: 'm1', proposalId: 'p1', authorization: 'human_required',
      allowedCapabilities: ['records:read'], constraints: ['TIER:T2', MARKER],
      akiDecisionId: 'a1', tier: 'T2', policyVersion: 'tiers-v1', createdAt: tombstone.createdAt,
    })
    expect(governor).toMatchObject({tier: 'T2', policyVersion: 'tiers-v1', constraints: ['TIER:T2']})
  })
})

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4043',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4043',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_INVITE_ONLY: 'true',
    MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED: 'true',
    ...overrides,
  }
}

describeIfDb('Intelligence ledger privacy integration', () => {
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
  const missions = '/v1/intelligence/missions'
  const post = (token: string, url: string, payload?: object) =>
    app.inject({method: 'POST', url, headers: auth(token), ...(payload ? {payload} : {})})
  const get = (token: string, url: string) => app.inject({method: 'GET', url, headers: auth(token)})
  const reason = (res: {json: () => any}) => res.json().error.details.reasonCode

  /** One completed mission with the marker in every content-bearing field. */
  async function seedCompleted(accountId: string, marker: string) {
    const now = new Date()
    const id = randomUUID(), plan = randomUUID(), step = randomUUID(), proposal = randomUUID()
    const aki = randomUUID(), governor = randomUUID(), approval = randomUUID()
    const execution = randomUUID(), artifact = randomUUID(), evidence = randomUUID()
    const jsonb = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`
    await db.insertInto('intelligence_missions').values({
      mission_id: id, owner_account_id: accountId, workspace_id: null, objective_id: null,
      grant_id: null, objective: marker, status: 'completed', correlation_id: randomUUID(),
      created_at: now, updated_at: now, completed_at: now}).execute()
    await db.insertInto('intelligence_plans').values({
      plan_id: plan, mission_id: id, version: 1, summary: marker, created_at: now}).execute()
    await db.insertInto('intelligence_plan_steps').values({
      step_id: step, plan_id: plan, mission_id: id, order_index: 1, description: marker,
      capability: 'records:read', dependencies: jsonb([]), state: 'completed',
      created_at: now, updated_at: now}).execute()
    await db.insertInto('intelligence_proposals').values({
      proposal_id: proposal, mission_id: id, plan_id: plan, step_id: step, module_id: 'test.modula.records',
      family: 'record.query', capability: 'records:read', action_id: null,
      input: jsonb({query: marker}), requested_by: 'gaia', idempotency_key: marker, created_at: now}).execute()
    await db.insertInto('intelligence_evidence').values({
      evidence_id: evidence, mission_id: id, proposal_id: proposal, kind: 'record',
      source_id: marker, uri: marker, content_hash: 'c'.repeat(64), captured_at: now,
      metadata: jsonb({note: marker}), created_at: now}).execute()
    await db.insertInto('intelligence_aki_decisions').values({
      decision_id: aki, mission_id: id, proposal_id: proposal, verdict: 'require_approval',
      risk: 'read_only', reversibility: 'reversible',
      checks: jsonb([{id: 'permission', source: 'permission', status: 'pass', reasonCode: 'PERMISSION_GRANTED', detail: marker}]),
      evidence_state: 'EVIDENCE_PRESENT', conflicts: jsonb([marker]),
      conditions: jsonb(['HUMAN_APPROVAL_REQUIRED', marker]), confidence: null, created_at: now}).execute()
    await db.insertInto('intelligence_governor_decisions').values({
      governor_decision_id: governor, mission_id: id, proposal_id: proposal, aki_decision_id: aki,
      authorization_state: 'human_required', allowed_capabilities: jsonb(['records:read']),
      constraints: jsonb([`AKI_DECISION:${aki}`, 'RISK:read_only', 'TIER:T2', 'POLICY:tiers-v1', 'SENSITIVE_READ', marker]),
      tier: 'T2', policy_version: 'tiers-v1', created_at: now}).execute()
    await db.insertInto('intelligence_approvals').values({
      approval_id: approval, mission_id: id, proposal_id: proposal, requested_account_id: accountId,
      resolver_account_id: accountId, reason: marker, status: 'approved',
      requested_at: now, resolved_at: now, expires_at: now}).execute()
    await db.insertInto('intelligence_runs').values({
      execution_id: execution, mission_id: id, proposal_id: proposal, governor_decision_id: governor,
      approval_id: approval, status: 'completed', idempotency_key: marker,
      result: jsonb({records: [marker]}), error_code: null, started_at: now, completed_at: now, created_at: now}).execute()
    await db.insertInto('intelligence_artifacts').values({
      artifact_id: artifact, mission_id: id, execution_id: execution, kind: 'runtime.result',
      media_type: 'application/json', uri: marker, content_hash: 'd'.repeat(64),
      metadata: jsonb({result: marker}), created_at: now}).execute()
    for (const [type, actor] of [['mission.created', 'user'], ['execution.completed', 'runtime']] as const) {
      await db.insertInto('intelligence_ledger_events').values({
        event_id: randomUUID(), schema_version: '1.0.0', event_type: type, occurred_at: now,
        actor_type: actor, actor_id: actor === 'user' ? accountId : null, mission_id: id,
        correlation_id: 'seed', owner_account_id: accountId, workspace_id: null,
        proposal_id: type === 'mission.created' ? null : proposal,
        aki_decision_id: type === 'mission.created' ? null : aki,
        governor_decision_id: type === 'mission.created' ? null : governor,
        approval_id: type === 'mission.created' ? null : approval,
        execution_id: type === 'mission.created' ? null : execution,
        artifact_id: type === 'mission.created' ? null : artifact,
        payload: jsonb({content: marker})}).execute()
    }
    return {id, proposal, aki, governor, approval, execution, evidence}
  }

  beforeAll(async () => {
    Object.assign(process.env, configEnv())
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    owner = await createVerifiedAccount('ledgerowner')
  }, 120_000)

  beforeEach(async () => { await db.deleteFrom('greenfield_auth_rate_limits').execute() })
  afterAll(async () => { await app?.close(); await db?.destroy() })

  it('runs the migration chain to 180 and requires authentication', async () => {
    const version = await db.selectFrom('schema_metadata').select(['value']).where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('185')
    expect((await app.inject({method: 'GET', url: `${missions}/${randomUUID()}/erasure`})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: `${missions}/${randomUUID()}/erasure`})).statusCode).toBe(401)
    // The application roles can never edit or withdraw a tombstone.
    const grants = await sql<{ok: boolean}>`
      SELECT has_table_privilege('modula_api', 'intelligence_ledger_tombstones', 'INSERT')
        AND NOT has_table_privilege('modula_api', 'intelligence_ledger_tombstones', 'UPDATE')
        AND NOT has_table_privilege('modula_api', 'intelligence_ledger_tombstones', 'DELETE')
        AND NOT has_table_privilege('modula_api', 'intelligence_ledger_events', 'UPDATE')
        AND NOT has_table_privilege('modula_api', 'intelligence_ledger_events', 'DELETE') AS ok`.execute(db)
    expect(grants.rows[0]?.ok).toBe(true)
  })

  it('refuses non-terminal, foreign, missing and client-set erasure', async () => {
    const other = await createVerifiedAccount('ledgerother')
    const created = await post(owner.accessToken, missions, {objective: 'A draft mission.'})
    expect(created.statusCode).toBe(201)
    const draft = created.json().data.id
    const refused = await post(owner.accessToken, `${missions}/${draft}/erasure`)
    expect(refused.statusCode).toBe(409)
    expect(reason(refused)).toBe('MISSION_NOT_TERMINAL')
    expect((await get(owner.accessToken, `${missions}/${draft}/erasure`)).json().data)
      .toMatchObject({redacted: false, tombstone: null, physicalErasure: 'not_performed'})
    // Foreign and missing are one 404; scope and reason are not client-set.
    expect((await post(other.accessToken, `${missions}/${draft}/erasure`)).statusCode).toBe(404)
    expect((await get(other.accessToken, `${missions}/${draft}/erasure`)).statusCode).toBe(404)
    expect((await post(owner.accessToken, `${missions}/${randomUUID()}/erasure`)).statusCode).toBe(404)
    for (const body of [{reason: 'retention'}, {scope: 'mission_payloads'}, {force: true}]) {
      expect((await post(owner.accessToken, `${missions}/${draft}/erasure`, body)).statusCode).toBe(400)
    }
  })

  it('redacts every read path and keeps accountability, idempotently', async () => {
    const seeded = await seedCompleted(owner.accountId, MARKER)
    const untouched = await seedCompleted(owner.accountId, 'other mission contents stay')
    // Before erasure the marker really is served, so the test can fail.
    expect(JSON.stringify((await get(owner.accessToken, `${missions}/${seeded.id}`)).json())).toContain(MARKER)

    const erased = await post(owner.accessToken, `${missions}/${seeded.id}/erasure`)
    expect(erased.statusCode).toBe(200)
    expect(erased.json().data).toMatchObject({
      redacted: true, physicalErasure: 'not_performed',
      tombstone: {scope: 'mission_payloads', reason: 'user_erasure', missionId: seeded.id},
    })
    const repeat = await post(owner.accessToken, `${missions}/${seeded.id}/erasure`)
    expect(repeat.json().data.tombstone.id).toBe(erased.json().data.tombstone.id)
    expect((await get(owner.accessToken, `${missions}/${seeded.id}/erasure`)).json().data.redacted).toBe(true)

    const reads = [
      `${missions}/${seeded.id}`,
      `${missions}/${seeded.id}/ledger`,
      `${missions}/${seeded.id}/ledger?limit=10&order=desc`,
      `${missions}/${seeded.id}/decisions`,
      `${missions}/${seeded.id}/approvals`,
      `${missions}/${seeded.id}/evidence`,
      missions,
      `${missions}?limit=100`,
      '/v1/intelligence/approvals?status=approved&limit=100',
    ]
    for (const url of reads) {
      const res = await get(owner.accessToken, url)
      expect(res.statusCode, url).toBe(200)
      expect(JSON.stringify(res.json()), url).not.toContain(MARKER)
    }
    // The idempotent execute path must not serve the result a second time.
    const executed = await post(owner.accessToken, `${missions}/${seeded.id}/proposals/${seeded.proposal}/execute`)
    expect(executed.statusCode, executed.body).toBe(200)
    expect(executed.json().data).toEqual({
      idempotent: true, executionId: seeded.execution,
      result: {redacted: true, reason: 'user_erasure'},
    })

    // Accountability survives: ids, verdict, risk, tier, checks, reason
    // codes, evidence kind and hash, capabilities, event identity.
    const detail = (await get(owner.accessToken, `${missions}/${seeded.id}`)).json().data
    expect(detail.mission).toMatchObject({id: seeded.id, status: 'completed', objective: '[redacted]'})
    expect(detail.erasure).toMatchObject({reason: 'user_erasure'})
    expect(detail.akiDecisions[0]).toMatchObject({
      id: seeded.aki, verdict: 'require_approval', risk: 'read_only',
      conditions: ['HUMAN_APPROVAL_REQUIRED'], conflicts: [],
    })
    expect(detail.akiDecisions[0].checks[0].reasonCode).toBe('PERMISSION_GRANTED')
    expect(detail.akiDecisions[0].evidence[0]).toMatchObject({kind: 'record', hash: 'c'.repeat(64)})
    expect(detail.governorDecisions[0]).toMatchObject({
      id: seeded.governor, tier: 'T2', policyVersion: 'tiers-v1', authorization: 'human_required'})
    expect(detail.governorDecisions[0].constraints).toContain('SENSITIVE_READ')
    expect(detail.proposals[0]).toMatchObject({capability: 'records:read', input: {redacted: true, reason: 'user_erasure'}})
    expect(detail.executions[0]).toMatchObject({id: seeded.execution, status: 'completed'})
    const ledger = (await get(owner.accessToken, `${missions}/${seeded.id}/ledger`)).json().data
    expect(ledger).toHaveLength(2)
    expect(ledger.find((e: any) => e.type === 'execution.completed')).toMatchObject({
      type: 'execution.completed', proposalId: seeded.proposal,
      akiDecisionId: seeded.aki, governorDecisionId: seeded.governor,
      approvalId: seeded.approval, executionId: seeded.execution,
      payload: {redacted: true, reason: 'user_erasure'},
    })

    // Other missions are unaffected, and the stored Ledger is still
    // append-only: redaction rewrote nothing.
    expect(JSON.stringify((await get(owner.accessToken, `${missions}/${untouched.id}`)).json()))
      .toContain('other mission contents stay')
    const stored = await db.selectFrom('intelligence_ledger_events').select(['payload'])
      .where('mission_id', '=', seeded.id).execute()
    expect(JSON.stringify(stored)).toContain(MARKER)
    await expect(db.updateTable('intelligence_ledger_events')
      .set({payload: sql`'{}'::jsonb`}).where('mission_id', '=', seeded.id).execute()).rejects.toThrow()
    await expect(db.deleteFrom('intelligence_ledger_events')
      .where('mission_id', '=', seeded.id).execute()).rejects.toThrow()
  })

  it('erases a real cancelled mission, and cancel stays redacted', async () => {
    const marker = 'real mission private objective'
    const created = await post(owner.accessToken, missions, {objective: marker})
    const id = created.json().data.id
    expect((await post(owner.accessToken, `${missions}/${id}/cancel`)).statusCode).toBe(200)
    expect((await post(owner.accessToken, `${missions}/${id}/erasure`)).statusCode).toBe(200)
    for (const url of [`${missions}/${id}`, `${missions}/${id}/ledger`]) {
      expect(JSON.stringify((await get(owner.accessToken, url)).json())).not.toContain(marker)
    }
    const cancelled = await post(owner.accessToken, `${missions}/${id}/cancel`)
    expect(cancelled.json().data).toMatchObject({id, status: 'cancelled', objective: '[redacted]'})
  })

  it('answers CAPABILITY_DISABLED while the flag is off, without un-redacting', async () => {
    const seeded = await seedCompleted(owner.accountId, MARKER)
    expect((await post(owner.accessToken, `${missions}/${seeded.id}/erasure`)).statusCode).toBe(200)
    Object.assign(process.env, configEnv({MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED: 'false', MODULA_API_PORT: '4044'}))
    const off = await createServer(loadConfig())
    try {
      await off.app.ready()
      for (const method of ['POST', 'GET'] as const) {
        const res = await off.app.inject({method, url: `${missions}/${seeded.id}/erasure`, headers: auth(owner.accessToken)})
        expect(res.json().error.code).toBe('CAPABILITY_DISABLED')
      }
      // Turning the feature off never un-redacts an existing tombstone.
      const detail = await off.app.inject({method: 'GET', url: `${missions}/${seeded.id}`, headers: auth(owner.accessToken)})
      expect(JSON.stringify(detail.json())).not.toContain(MARKER)
      const ledger = await off.app.inject({method: 'GET', url: `${missions}/${seeded.id}/ledger`, headers: auth(owner.accessToken)})
      expect(JSON.stringify(ledger.json())).not.toContain(MARKER)
    } finally {
      await off.app.close()
      await off.db.destroy()
      Object.assign(process.env, configEnv())
    }
  }, 60_000)
})
