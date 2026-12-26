/**
 * Circuit Memory (migration 177): draft, validate, activate, quarantine,
 * deprecate, delete and reuse against a scratch Postgres
 * (MODULA_TEST_DATABASE_URL) with a real booted server. Fake accounts,
 * claims and objectives only; no model call, no network, and reuse is
 * proven to create an ordinary draft mission that executes nothing.
 */
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4033',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4033',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_INVITE_ONLY: 'true',
    MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED: 'true',
    MODULA_INTELLIGENCE_CIRCUITS_ENABLED: 'true',
    ...overrides,
  }
}

describeIfDb('Circuit Memory integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  async function latestMailCode(accountId: string): Promise<string> {
    const row = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId).where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error('No verification code found')
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 20)
    const email = `${suffix}@example.com`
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
  const base = '/v1/intelligence/circuits'
  const claims = '/v1/intelligence/knowledge/claims'
  const objective = 'Query the notes collection for recently updated records.'
  const post = (token: string, url: string, payload?: object) =>
    app.inject({method: 'POST', url, headers: auth(token), ...(payload ? {payload} : {})})
  const get = (token: string, url: string) => app.inject({method: 'GET', url, headers: auth(token)})
  const reason = (res: {json: () => any}) => res.json().error.details.reasonCode

  async function validatedClaim(token: string, patch: object = {}) {
    const res = await post(token, claims, {
      scope: 'personal', kind: 'user_preference', subject: 'review', predicate: 'cadence',
      value: 'weekly', polarity: 'affirm', statement: 'I review notes weekly', ...patch,
    })
    expect(res.statusCode).toBe(201)
    const id = res.json().data.claim.id as string
    expect((await post(token, `${claims}/${id}/assess`)).statusCode).toBe(200)
    expect((await post(token, `${claims}/${id}/validate`)).statusCode).toBe(200)
    return id
  }

  async function createCircuit(token: string, patch: object = {}) {
    const res = await post(token, base, {
      name: 'Weekly review',
      definition: {version: 1, objective, expectedFamilies: ['record.query']},
      ...patch,
    })
    expect(res.statusCode).toBe(201)
    return res.json().data
  }

  async function toActive(token: string, created: any) {
    const id = created.circuit.id
    const validated = await post(token, `${base}/${id}/validate`)
    expect(validated.statusCode).toBe(200)
    expect(validated.json().data.validation).toEqual({eligible: true, reasonCodes: []})
    const activated = await post(token, `${base}/${id}/activate`, {revisionId: created.revisions.at(-1).id})
    expect(activated.statusCode).toBe(200)
    return activated.json().data
  }

  /**
   * Run one act against a change that is already in flight: the change is
   * written in an open transaction on another connection, the act is started
   * and proven to be waiting on a row lock (pg_stat_activity, not a sleep),
   * and only then does the change commit. What the act answers is therefore
   * what it decided from the locked rows, never from a stale unlocked read.
   */
  async function interleaved(change: (client: pg.Client) => Promise<unknown>, act: () => Promise<any>) {
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      await client.query('BEGIN')
      await change(client)
      const pending = act()
      let waiting = 0
      for (let attempt = 0; attempt < 200 && !waiting; attempt += 1) {
        const {rows} = await client.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`)
        waiting = rows[0].n as number
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(waiting).toBeGreaterThan(0)
      await client.query('COMMIT')
      return await pending
    } finally { await client.end() }
  }

  const missionCount = async (accountId: string) =>
    (await db.selectFrom('intelligence_missions').select(['mission_id']).where('owner_account_id', '=', accountId).execute()).length

  beforeAll(async () => {
    Object.assign(process.env, configEnv())
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
  }, 120_000)

  beforeEach(async () => { await db.deleteFrom('greenfield_auth_rate_limits').execute() })
  afterAll(async () => { await app?.close(); await db?.destroy() })

  it('runs the migration chain to 186 and requires authentication', async () => {
    const version = await db.selectFrom('schema_metadata').select(['value']).where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('198')
    expect((await app.inject({method: 'GET', url: base})).statusCode).toBe(401)
  })

  it('answers CAPABILITY_DISABLED on every route while the flag is off', async () => {
    Object.assign(process.env, configEnv({MODULA_INTELLIGENCE_CIRCUITS_ENABLED: 'false', MODULA_API_PORT: '4034'}))
    const off = await createServer(loadConfig())
    try {
      await off.app.ready()
      for (const [method, url] of [
        ['POST', base], ['GET', base],
        ['GET', `${base}/${randomUUID()}`], ['DELETE', `${base}/${randomUUID()}`],
        ['POST', `${base}/${randomUUID()}/revisions`], ['POST', `${base}/${randomUUID()}/validate`],
        ['POST', `${base}/${randomUUID()}/activate`], ['POST', `${base}/${randomUUID()}/deprecate`],
        ['POST', `${base}/${randomUUID()}/quarantine`], ['POST', `${base}/${randomUUID()}/reuse`],
        ['GET', `${base}/${randomUUID()}/events`],
      ] as const) {
        const res = await off.app.inject({method, url})
        expect(res.json().error.code).toBe('CAPABILITY_DISABLED')
      }
    } finally {
      await off.app.close()
      await off.db.destroy()
      Object.assign(process.env, configEnv())
    }
  }, 60_000)

  it('refuses retained permissions, inputs, credentials and unknown fields', async () => {
    const {accessToken} = await createVerifiedAccount('shape')
    const definition = {version: 1, objective}
    for (const body of [
      {name: 'x', definition: {...definition, permissions: ['notes.read']}},
      {name: 'x', definition: {...definition, input: {title: 'x'}}},
      {name: 'x', definition: {...definition, credential: 'x'}},
      {name: 'x', definition, state: 'active'},
      {name: 'x', definition, surprise: true},
    ]) {
      const res = await post(accessToken, base, body)
      expect(res.statusCode).toBe(400)
    }
    // A denied objective may sit in draft, visibly: validation refuses it
    // with reason codes and returns the Circuit to draft.
    const denied = await createCircuit(accessToken, {definition: {version: 1, objective: 'Pay the invoice now.'}})
    const validated = await post(accessToken, `${base}/${denied.circuit.id}/validate`)
    expect(validated.statusCode).toBe(200)
    expect(validated.json().data.circuit.state).toBe('draft')
    expect(validated.json().data.validation).toEqual({eligible: false, reasonCodes: ['FINANCIAL_EXECUTION_DENIED']})
    const events = await get(accessToken, `${base}/${denied.circuit.id}/events`)
    expect(events.json().data.items.at(-1)).toMatchObject({
      eventType: 'circuit.validation_failed', reasonCodes: ['FINANCIAL_EXECUTION_DENIED'],
    })
    expect(JSON.stringify(events.json().data)).not.toContain('invoice')
  })

  it('runs the lifecycle; reuse creates an ordinary draft mission and nothing executes', async () => {
    const {accessToken, accountId} = await createVerifiedAccount('life')
    const claimId = await validatedClaim(accessToken)
    const cited = await post(accessToken, '/v1/intelligence/missions', {objective})
    expect(cited.statusCode).toBe(201)
    const created = await createCircuit(accessToken, {
      definition: {version: 1, objective, description: 'Weekly', expectedFamilies: ['record.query'], claimIds: [claimId]},
      missionIds: [cited.json().data.id],
      note: 'Kept by hand',
    })
    const id = created.circuit.id
    expect(created.circuit).toMatchObject({state: 'draft', userId: accountId})
    expect(created.revisions).toHaveLength(1)
    expect(created.provenance.map((p: any) => p.kind).sort()).toEqual(['claim', 'mission', 'user'])
    expect(created.provenance.find((p: any) => p.kind === 'claim').claimHash).toMatch(/^[0-9a-f]{64}$/)

    // Activation without validation, and reuse before activation, refuse.
    expect((await post(accessToken, `${base}/${id}/activate`, {revisionId: created.revisions[0].id})).statusCode).toBe(409)
    expect((await post(accessToken, `${base}/${id}/activate`)).statusCode).toBe(400)
    expect((await post(accessToken, `${base}/${id}/reuse`)).statusCode).toBe(409)

    const active = await toActive(accessToken, created)
    expect(active.circuit).toMatchObject({state: 'active', activeRevisionId: created.revisions[0].id})

    const reused = await post(accessToken, `${base}/${id}/reuse`)
    expect(reused.statusCode).toBe(200)
    const mission = reused.json().data.mission
    expect(mission).toMatchObject({objective, status: 'draft', userId: accountId})
    expect(reused.json().data.reuse).toMatchObject({circuitId: id, revisionId: created.revisions[0].id, missionId: mission.id})
    // Nothing started, planned or executed: starting stays the mission act.
    expect(await db.selectFrom('intelligence_runs').selectAll().where('mission_id', '=', mission.id).execute()).toEqual([])
    expect(await db.selectFrom('intelligence_plans').selectAll().where('mission_id', '=', mission.id).execute()).toEqual([])
    const detail = await get(accessToken, `${base}/${id}`)
    expect(detail.json().data.reuses).toHaveLength(1)

    // Active Circuits are not edited in place. Quarantine, then a revision
    // returns the Circuit to draft with no active revision.
    expect((await post(accessToken, `${base}/${id}/revisions`, {definition: {version: 1, objective}})).statusCode).toBe(409)
    expect((await post(accessToken, `${base}/${id}/quarantine`)).json().data.circuit.state).toBe('quarantined')
    expect((await post(accessToken, `${base}/${id}/reuse`)).statusCode).toBe(409)
    const revised = await post(accessToken, `${base}/${id}/revisions`, {
      definition: {version: 1, objective: 'Query the notes collection for the oldest records.'},
    })
    expect(revised.statusCode).toBe(200)
    expect(revised.json().data.circuit.state).toBe('draft')
    expect(revised.json().data.circuit.activeRevisionId).toBeUndefined()
    expect(revised.json().data.revisions.map((r: any) => r.version)).toEqual([1, 2])

    await toActive(accessToken, revised.json().data)
    expect((await post(accessToken, `${base}/${id}/deprecate`)).json().data.circuit.state).toBe('deprecated')
    expect((await post(accessToken, `${base}/${id}/validate`)).statusCode).toBe(409)
    expect((await post(accessToken, `${base}/${id}/reuse`)).statusCode).toBe(409)
    const list = await get(accessToken, `${base}?state=deprecated&limit=10`)
    expect(list.json().data).toMatchObject({limit: 10, total: 1})
    const events = await get(accessToken, `${base}/${id}/events`)
    expect(events.json().data.items.map((e: any) => e.eventType)).toContain('circuit.reused')
    expect(JSON.stringify(events.json().data)).not.toContain('notes collection')
  })

  it('a quarantined or foreign claim blocks validation and reuse', async () => {
    const owner = await createVerifiedAccount('claims')
    const other = await createVerifiedAccount('foreign')
    const claimId = await validatedClaim(owner.accessToken)
    expect((await post(owner.accessToken, `${claims}/${claimId}/quarantine`)).statusCode).toBe(200)
    const blocked = await createCircuit(owner.accessToken, {
      definition: {version: 1, objective, claimIds: [claimId]},
    })
    const validated = await post(owner.accessToken, `${base}/${blocked.circuit.id}/validate`)
    expect(validated.json().data.circuit.state).toBe('draft')
    expect(validated.json().data.validation.reasonCodes).toEqual(['CLAIM_NOT_VALIDATED'])

    const foreignClaim = await validatedClaim(other.accessToken)
    const foreign = await createCircuit(owner.accessToken, {
      definition: {version: 1, objective, claimIds: [foreignClaim]},
    })
    expect(foreign.provenance.find((p: any) => p.kind === 'claim').claimHash).toBeNull()
    const foreignCheck = await post(owner.accessToken, `${base}/${foreign.circuit.id}/validate`)
    expect(foreignCheck.json().data.validation.reasonCodes).toEqual(['CLAIM_NOT_FOUND'])

    // Justification withdrawn after activation: reuse refuses, with codes,
    // and no automatic quarantine is pretended.
    const liveClaim = await validatedClaim(owner.accessToken, {subject: 'digest', statement: 'I read a digest weekly'})
    const live = await createCircuit(owner.accessToken, {definition: {version: 1, objective, claimIds: [liveClaim]}})
    await toActive(owner.accessToken, live)
    expect((await post(owner.accessToken, `${claims}/${liveClaim}/quarantine`)).statusCode).toBe(200)
    const refused = await post(owner.accessToken, `${base}/${live.circuit.id}/reuse`)
    expect(refused.statusCode).toBe(409)
    expect(reason(refused)).toBe('VALIDATION_FAILED')
    expect(refused.json().error.details.validation.reasonCodes).toEqual(['CLAIM_NOT_VALIDATED'])
    expect((await get(owner.accessToken, `${base}/${live.circuit.id}`)).json().data.circuit.state).toBe('active')
    expect((await get(owner.accessToken, `${base}/${live.circuit.id}`)).json().data.reuses).toEqual([])

    // A claim quarantined between validation and activation blocks the
    // activation re-check inside the transaction, back in draft.
    const raceClaim = await validatedClaim(owner.accessToken, {subject: 'race', statement: 'I check weekly'})
    const race = await createCircuit(owner.accessToken, {definition: {version: 1, objective, claimIds: [raceClaim]}})
    expect((await post(owner.accessToken, `${base}/${race.circuit.id}/validate`)).json().data.circuit.state).toBe('validating')
    expect((await post(owner.accessToken, `${claims}/${raceClaim}/quarantine`)).statusCode).toBe(200)
    const raceRefused = await post(owner.accessToken, `${base}/${race.circuit.id}/activate`, {revisionId: race.revisions[0].id})
    expect(raceRefused.statusCode).toBe(409)
    expect((await get(owner.accessToken, `${base}/${race.circuit.id}`)).json().data.circuit.state).toBe('draft')

    // Foreign Circuits and cited missions are invisible.
    expect((await get(other.accessToken, `${base}/${live.circuit.id}`)).statusCode).toBe(404)
    expect((await post(other.accessToken, `${base}/${live.circuit.id}/reuse`)).statusCode).toBe(404)
    const mission = await post(owner.accessToken, '/v1/intelligence/missions', {objective})
    expect((await post(other.accessToken, base, {
      name: 'x', definition: {version: 1, objective}, missionIds: [mission.json().data.id],
    })).statusCode).toBe(404)
  })

  it('mission completion creates no Circuit', async () => {
    const {accessToken} = await createVerifiedAccount('nocircuit')
    const mission = await post(accessToken, '/v1/intelligence/missions', {objective})
    expect(mission.statusCode).toBe(201)
    const missionId = mission.json().data.id
    // The real start path first (no catalogue action, so it settles without
    // executing), then the completed state through the legal transitions
    // the PostgreSQL guard allows: neither a service hook nor a trigger
    // may retain anything. There is no code path from missions into
    // Circuit Memory, and this proves the database agrees.
    await post(accessToken, `/v1/intelligence/missions/${missionId}/start`)
    const second = await post(accessToken, '/v1/intelligence/missions', {objective})
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      for (const status of ['planning', 'awaiting_verification', 'awaiting_authorization', 'running', 'completed']) {
        await client.query(`UPDATE intelligence_missions SET status = $1 WHERE mission_id = $2`, [status, second.json().data.id])
      }
    } finally { await client.end() }
    expect((await get(accessToken, base)).json().data).toMatchObject({items: [], total: 0})
  })

  it('workspace members read; writes and reuse stay with the owner', async () => {
    const owner = await createVerifiedAccount('wsowner')
    const member = await createVerifiedAccount('wsmember')
    const outsider = await createVerifiedAccount('wsout')
    const workspaceId = randomUUID()
    const now = new Date()
    await db.insertInto('greenfield_developer_organisations').values({
      organisation_id: workspaceId, slug: `circuits-${workspaceId.slice(0, 8)}`, display_name: 'Circuit workspace',
      status: 'ACTIVE', created_by_account_id: owner.accountId, created_at: now, updated_at: now,
    }).execute()
    for (const [accountId, role] of [[owner.accountId, 'OWNER'], [member.accountId, 'DEVELOPER']] as const) {
      await db.insertInto('greenfield_developer_organisation_memberships').values({
        membership_id: randomUUID(), organisation_id: workspaceId, account_id: accountId, role,
        state: 'ACTIVE', invited_by_account_id: null, created_at: now, updated_at: now,
      }).execute()
    }
    const shared = await createCircuit(owner.accessToken, {workspaceId})
    const id = shared.circuit.id
    expect(shared.circuit.workspaceId).toBe(workspaceId)
    expect((await get(member.accessToken, `${base}/${id}`)).statusCode).toBe(200)
    expect((await get(outsider.accessToken, `${base}/${id}`)).statusCode).toBe(404)
    expect((await post(member.accessToken, `${base}/${id}/validate`)).statusCode).toBe(403)
    await toActive(owner.accessToken, shared)
    expect((await post(member.accessToken, `${base}/${id}/reuse`)).statusCode).toBe(403)
    expect((await app.inject({method: 'DELETE', url: `${base}/${id}`, headers: auth(member.accessToken)})).statusCode).toBe(403)
    const reused = await post(owner.accessToken, `${base}/${id}/reuse`)
    expect(reused.statusCode).toBe(200)
    expect(reused.json().data.mission).toMatchObject({status: 'draft', workspaceId})
    expect((await post(outsider.accessToken, base, {
      name: 'x', workspaceId, definition: {version: 1, objective},
    })).statusCode).toBe(404)

    // A personal claim cannot justify a workspace Circuit.
    const personalClaim = await validatedClaim(owner.accessToken)
    const mismatched = await createCircuit(owner.accessToken, {
      workspaceId, definition: {version: 1, objective, claimIds: [personalClaim]},
    })
    const check = await post(owner.accessToken, `${base}/${mismatched.circuit.id}/validate`)
    expect(check.json().data.validation.reasonCodes).toEqual(['CLAIM_NOT_FOUND'])

    // Cited missions are same-scope, not merely owned: provenance a member
    // can read never names a personal mission, and the reverse holds too.
    const personalMission = await post(owner.accessToken, '/v1/intelligence/missions', {objective})
    expect(personalMission.statusCode).toBe(201)
    expect((await post(owner.accessToken, base, {
      name: 'x', workspaceId, definition: {version: 1, objective}, missionIds: [personalMission.json().data.id],
    })).statusCode).toBe(404)
    const workspaceMission = await post(owner.accessToken, '/v1/intelligence/missions', {objective, workspaceId})
    expect(workspaceMission.statusCode).toBe(201)
    expect((await post(owner.accessToken, base, {
      name: 'x', definition: {version: 1, objective}, missionIds: [workspaceMission.json().data.id],
    })).statusCode).toBe(404)
    const citing = await createCircuit(owner.accessToken, {workspaceId, missionIds: [workspaceMission.json().data.id]})
    expect(citing.provenance.find((p: any) => p.kind === 'mission').missionId).toBe(workspaceMission.json().data.id)
  })

  it('hard-deletes content, leaves a content-free audit, and PostgreSQL guards transitions', async () => {
    const {accessToken} = await createVerifiedAccount('delete')
    const created = await createCircuit(accessToken, {
      name: 'Private review name',
      definition: {version: 1, objective, description: 'A private description'},
    })
    const id = created.circuit.id
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      await expect(client.query(`UPDATE intelligence_circuits SET state = 'active' WHERE circuit_id = $1`, [id])).rejects.toThrow()
      await expect(client.query(`UPDATE intelligence_circuit_events SET event_type = 'circuit.deleted' WHERE circuit_id = $1`, [id])).rejects.toThrow()
      await expect(client.query(`DELETE FROM intelligence_circuit_events WHERE circuit_id = $1`, [id])).rejects.toThrow()
    } finally { await client.end() }

    await toActive(accessToken, created)
    const reused = await post(accessToken, `${base}/${id}/reuse`)
    const missionId = reused.json().data.mission.id
    expect((await app.inject({method: 'DELETE', url: `${base}/${id}`, headers: auth(accessToken)})).statusCode).toBe(200)
    expect((await get(accessToken, `${base}/${id}`)).statusCode).toBe(404)
    expect(await db.selectFrom('intelligence_circuit_revisions').selectAll().where('circuit_id', '=', id).execute()).toEqual([])
    expect(await db.selectFrom('intelligence_circuit_provenance').selectAll().where('circuit_id', '=', id).execute()).toEqual([])
    expect(await db.selectFrom('intelligence_circuit_reuses').selectAll().where('circuit_id', '=', id).execute()).toEqual([])
    // The mission a reuse created stays an ordinary mission.
    expect(await db.selectFrom('intelligence_missions').select(['status']).where('mission_id', '=', missionId).executeTakeFirst())
      .toMatchObject({status: 'draft'})
    const events = await get(accessToken, `${base}/${id}/events`)
    expect(events.statusCode).toBe(200)
    expect(events.json().data.items.at(-1).eventType).toBe('circuit.deleted')
    expect(events.json().data.items.at(-1).definitionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(events.json().data)).not.toContain('Private review')
    expect(JSON.stringify(events.json().data)).not.toContain('private description')
    expect(JSON.stringify(events.json().data)).not.toContain('notes collection')
  })

  it('reuse decides from locked rows: quarantine, claim withdrawal and deletion in flight all refuse it', async () => {
    const {accessToken, accountId} = await createVerifiedAccount('reuselock')

    // Quarantined first. The unlocked read still saw active; the row lock
    // is what the act waits on, and the state it re-reads refuses the reuse.
    const quarantined = await createCircuit(accessToken)
    await toActive(accessToken, quarantined)
    const before = await missionCount(accountId)
    const refused = await interleaved(
      client => client.query(`UPDATE intelligence_circuits SET state = 'quarantined' WHERE circuit_id = $1`, [quarantined.circuit.id]),
      () => post(accessToken, `${base}/${quarantined.circuit.id}/reuse`))
    expect(refused.statusCode).toBe(409)
    expect(reason(refused)).toBe('INVALID_STATE')
    expect(await missionCount(accountId)).toBe(before)
    expect((await get(accessToken, `${base}/${quarantined.circuit.id}`)).json().data.reuses).toEqual([])
    expect((await get(accessToken, `${base}/${quarantined.circuit.id}/events`)).json().data.items
      .map((e: any) => e.eventType)).not.toContain('circuit.reused')

    // The cited claim withdrawn first: reuse holds the Circuit, then waits
    // on the claim shared lock, and the justification it re-reads is gone.
    const claimId = await validatedClaim(accessToken, {subject: 'locked', statement: 'I review under lock weekly'})
    const cited = await createCircuit(accessToken, {definition: {version: 1, objective, claimIds: [claimId]}})
    await toActive(accessToken, cited)
    const unjustified = await interleaved(
      client => client.query(`UPDATE intelligence_claims SET state = 'quarantined' WHERE claim_id = $1`, [claimId]),
      () => post(accessToken, `${base}/${cited.circuit.id}/reuse`))
    expect(unjustified.statusCode).toBe(409)
    expect(reason(unjustified)).toBe('VALIDATION_FAILED')
    expect(unjustified.json().error.details.validation.reasonCodes).toEqual(['CLAIM_NOT_VALIDATED'])
    expect(await missionCount(accountId)).toBe(before)
    expect((await get(accessToken, `${base}/${cited.circuit.id}`)).json().data.reuses).toEqual([])

    // Deleted first: not found, and no mission created on the way.
    const deleted = await createCircuit(accessToken)
    await toActive(accessToken, deleted)
    const gone = await interleaved(
      client => client.query(`DELETE FROM intelligence_circuits WHERE circuit_id = $1`, [deleted.circuit.id]),
      () => post(accessToken, `${base}/${deleted.circuit.id}/reuse`))
    expect(gone.statusCode).toBe(404)
    expect(await missionCount(accountId)).toBe(before)
  }, 60_000)

  it('a forced failure after the mission insert leaves no orphan mission, Ledger event or audit', async () => {
    const {accessToken, accountId} = await createVerifiedAccount('orphan')
    const created = await createCircuit(accessToken)
    await toActive(accessToken, created)
    const id = created.circuit.id
    const ledgerCount = async () =>
      (await db.selectFrom('intelligence_ledger_events').select(['event_id']).where('owner_account_id', '=', accountId).execute()).length
    const missions = await missionCount(accountId)
    const ledger = await ledgerCount()
    // The reuse insert is the statement after the mission insert. Making it
    // fail in PostgreSQL is the orphan case exactly: one transaction means
    // the mission and its Ledger event roll back with it.
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      await client.query(`CREATE FUNCTION intelligence_circuit_reuse_test_failure() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced reuse failure'; END $$`)
      await client.query(`CREATE TRIGGER intelligence_circuit_reuse_test_failure
        BEFORE INSERT ON intelligence_circuit_reuses
        FOR EACH ROW EXECUTE FUNCTION intelligence_circuit_reuse_test_failure()`)
      expect((await post(accessToken, `${base}/${id}/reuse`)).statusCode).toBe(500)
    } finally {
      await client.query(`DROP TRIGGER IF EXISTS intelligence_circuit_reuse_test_failure ON intelligence_circuit_reuses`)
      await client.query(`DROP FUNCTION IF EXISTS intelligence_circuit_reuse_test_failure()`)
      await client.end()
    }
    expect(await missionCount(accountId)).toBe(missions)
    expect(await ledgerCount()).toBe(ledger)
    const detail = await get(accessToken, `${base}/${id}`)
    expect(detail.json().data.circuit.state).toBe('active')
    expect(detail.json().data.reuses).toEqual([])
    expect((await get(accessToken, `${base}/${id}/events`)).json().data.items
      .map((e: any) => e.eventType)).not.toContain('circuit.reused')
    // With the forced failure gone the same reuse is the ordinary one.
    const reused = await post(accessToken, `${base}/${id}/reuse`)
    expect(reused.statusCode).toBe(200)
    expect(await missionCount(accountId)).toBe(missions + 1)
  }, 60_000)

  it('a revision decides from the locked row, and concurrent adds serialise', async () => {
    const {accessToken} = await createVerifiedAccount('revlock')
    const revision = {definition: {version: 1, objective: 'Query the notes collection for the oldest records.'}}

    // Deprecated out of quarantine first: no revision, and no event claiming
    // a return to draft that never landed.
    const quarantined = await createCircuit(accessToken)
    expect((await post(accessToken, `${base}/${quarantined.circuit.id}/quarantine`)).statusCode).toBe(200)
    const refused = await interleaved(
      client => client.query(`UPDATE intelligence_circuits SET state = 'deprecated' WHERE circuit_id = $1`, [quarantined.circuit.id]),
      () => post(accessToken, `${base}/${quarantined.circuit.id}/revisions`, revision))
    expect(refused.statusCode).toBe(409)
    expect(reason(refused)).toBe('INVALID_STATE')
    const detail = await get(accessToken, `${base}/${quarantined.circuit.id}`)
    expect(detail.json().data.circuit.state).toBe('deprecated')
    expect(detail.json().data.revisions).toHaveLength(1)
    expect((await get(accessToken, `${base}/${quarantined.circuit.id}/events`)).json().data.items
      .map((e: any) => e.eventType)).not.toContain('circuit.revision_added')

    // Validated and activated first, through the transitions PostgreSQL
    // allows: an active Circuit is still not edited in place.
    const racing = await createCircuit(accessToken)
    const activeRefused = await interleaved(async client => {
      await client.query(`UPDATE intelligence_circuits SET state = 'validating' WHERE circuit_id = $1`, [racing.circuit.id])
      await client.query(
        `UPDATE intelligence_circuits SET state = 'active', active_revision_id = $2 WHERE circuit_id = $1`,
        [racing.circuit.id, racing.revisions[0].id])
    }, () => post(accessToken, `${base}/${racing.circuit.id}/revisions`, revision))
    expect(activeRefused.statusCode).toBe(409)
    expect((await get(accessToken, `${base}/${racing.circuit.id}`)).json().data.revisions).toHaveLength(1)

    // Two adds at once take the lock in turn and derive distinct versions.
    const shared = await createCircuit(accessToken)
    const adds = await Promise.all([
      post(accessToken, `${base}/${shared.circuit.id}/revisions`, revision),
      post(accessToken, `${base}/${shared.circuit.id}/revisions`,
        {definition: {version: 1, objective: 'Query the notes collection for pinned records.'}}),
    ])
    expect(adds.map(res => res.statusCode)).toEqual([200, 200])
    expect((await get(accessToken, `${base}/${shared.circuit.id}`)).json().data.revisions
      .map((r: any) => r.version)).toEqual([1, 2, 3])
  }, 60_000)

  it('activation records the validated event for the exact revision it activates', async () => {
    const {accessToken} = await createVerifiedAccount('actevent')
    const created = await createCircuit(accessToken)
    const id = created.circuit.id
    const revised = await post(accessToken, `${base}/${id}/revisions`,
      {definition: {version: 1, objective: 'Query the notes collection for the oldest records.'}})
    expect(revised.statusCode).toBe(200)
    const [first, second] = revised.json().data.revisions
    // Validating names the first revision; activation names the second and
    // re-runs the whole check for it, so the audit must say that revision
    // was validated, immediately before it was activated.
    expect((await post(accessToken, `${base}/${id}/validate`, {revisionId: first.id})).statusCode).toBe(200)
    const activated = await post(accessToken, `${base}/${id}/activate`, {revisionId: second.id})
    expect(activated.statusCode).toBe(200)
    expect(activated.json().data.circuit.activeRevisionId).toBe(second.id)
    const items = (await get(accessToken, `${base}/${id}/events`)).json().data.items
    expect(items.slice(-2).map((e: any) => [e.eventType, e.revisionId]))
      .toEqual([['circuit.validated', second.id], ['circuit.activated', second.id]])
  })

  it('events order as written even when the clock is behind the last event', async () => {
    // Deterministic form of the #447/#456 CI flake: millisecond JS
    // timestamps plus a random UUIDv7 tie-break let validated and
    // activated, written in one transaction, read back reversed. Seeding
    // an event an hour ahead of the clock makes a plain clock timestamp
    // fail every time, not only inside the same millisecond.
    const {accessToken} = await createVerifiedAccount('actorder')
    const created = await createCircuit(accessToken)
    const id = created.circuit.id
    expect((await post(accessToken, `${base}/${id}/validate`)).statusCode).toBe(200)
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      await client.query(
        `INSERT INTO intelligence_circuit_events
           (event_id, circuit_id, owner_account_id, workspace_id, revision_id, event_type,
            actor_type, actor_account_id, from_state, to_state, reason_codes, definition_hash, created_at)
         SELECT $2, circuit_id, owner_account_id, workspace_id, revision_id, 'circuit.validating',
            actor_type, actor_account_id, from_state, to_state, reason_codes, definition_hash,
            clock_timestamp() + interval '1 hour'
         FROM intelligence_circuit_events WHERE circuit_id = $1
         ORDER BY created_at DESC, event_id DESC LIMIT 1`,
        [id, randomUUID()])
      const activated = await post(accessToken, `${base}/${id}/activate`,
        {revisionId: created.revisions.at(-1).id})
      expect(activated.statusCode).toBe(200)
      const items = (await get(accessToken, `${base}/${id}/events`)).json().data.items
      expect(items.slice(-3).map((e: any) => e.eventType))
        .toEqual(['circuit.validating', 'circuit.validated', 'circuit.activated'])
      const raw = await client.query(
        `SELECT (extract(epoch from created_at) * 1000000)::bigint AS us
         FROM intelligence_circuit_events WHERE circuit_id = $1
         ORDER BY created_at ASC, event_id ASC`, [id])
      const stamps = raw.rows.map((r: any) => BigInt(r.us))
      expect(stamps.slice(-3)[1]! > stamps.slice(-3)[0]!).toBe(true)
      expect(stamps.slice(-3)[2]! > stamps.slice(-3)[1]!).toBe(true)
    } finally {
      await client.end()
    }
  })
})
