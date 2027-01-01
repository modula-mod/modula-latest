import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {DEFAULT_PASSPORT, dictionaryInstruction, passportInstruction} from '../src/domains/moliboo-presence/service.js'
import {loadMolibooIdentityFragment} from '../src/ai/moliboo-companion-loader.js'

describe('presence pure instructions', () => {
  it('default passport adds nothing; explicit prefs are carried', () => {
    expect(passportInstruction(DEFAULT_PASSPORT)).toBeUndefined()
    const s = passportInstruction({...DEFAULT_PASSPORT, language: 'ro-en', plainLanguage: true, humour: 'off', pace: 'slow'})!
    expect(s).toContain('mixes Romanian and English')
    expect(s).toContain('plain language')
    expect(s).toContain('No jokes')
    expect(s).not.toMatch(/diagnos|therap/i)
  })
  it('dictionary instruction is capped and private-labelled', () => {
    expect(dictionaryInstruction([])).toBeUndefined()
    expect(dictionaryInstruction([{term: 'acasa', meaning: 'home, the real one'}])).toContain('never in public text')
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Moliboo presence 4-8 integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const row = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId).where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    const code = String(row.text_body).match(/\b\d{6,8}\b/)![0]
    expect((await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code}})).statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, accessToken: login.json().data.accessToken as string}
  }
  const auth = (a: {accessToken: string}) => ({authorization: `Bearer ${a.accessToken}`})

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1',
      MODULA_API_PORT: '4025', MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4025',
      MODULA_PUBLIC_WEB_URL: 'https://modula.digital', MODULA_DATABASE_URL: databaseUrl!,
      MODULA_DATABASE_MIGRATOR_URL: databaseUrl!, MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
      MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_ATPROTO_ENABLED: 'false',
      MODULA_RATE_LIMIT_ENABLED: 'false', MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    })
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app; db = created.db
    await app.ready()
  }, 180_000)
  beforeEach(async () => { await db.deleteFrom('greenfield_auth_rate_limits').execute() })
  afterAll(async () => { await app?.close(); await db?.destroy() })

  it('stillness: first return invents nothing; a month away reports only real runs', async () => {
    const a = await createVerifiedAccount('still-')
    const first = await app.inject({method: 'POST', url: '/v1/me/moliboo/presence/return', headers: auth(a)})
    expect(first.statusCode).toBe(200)
    expect(first.json().data).toMatchObject({previousActiveAt: null, factualLine: null, jobsWhileAway: []})
    await sql`UPDATE greenfield_moliboo_presence_state SET last_active_at = NOW() - interval '30 days' WHERE account_id = ${a.accountId}`.execute(db)
    // One real governed run chain, completed 2 days ago.
    const m = randomUUID(), p = randomUUID(), s = randomUUID(), pr = randomUUID(), aki = randomUUID(), g = randomUUID()
    await sql`INSERT INTO intelligence_missions (mission_id, owner_account_id, objective, status, correlation_id)
      VALUES (${m}, ${a.accountId}, 'Tidy the notes', 'completed', ${m})`.execute(db)
    await sql`INSERT INTO intelligence_plans (plan_id, mission_id, version, summary) VALUES (${p}, ${m}, 1, 'x')`.execute(db)
    await sql`INSERT INTO intelligence_plan_steps (step_id, plan_id, mission_id, order_index, description, capability, state)
      VALUES (${s}, ${p}, ${m}, 1, 'x', 'notes.read', 'completed')`.execute(db)
    await sql`INSERT INTO intelligence_proposals (proposal_id, mission_id, plan_id, step_id, family, capability, input, requested_by)
      VALUES (${pr}, ${m}, ${p}, ${s}, 'notes', 'notes.read', '{}'::jsonb, 'gaia')`.execute(db)
    await sql`INSERT INTO intelligence_aki_decisions (decision_id, mission_id, proposal_id, verdict, risk, reversibility, checks, evidence_state)
      VALUES (${aki}, ${m}, ${pr}, 'allow', 'read_only', 'reversible', '[]'::jsonb, 'EVIDENCE_PRESENT')`.execute(db)
    await sql`INSERT INTO intelligence_governor_decisions (governor_decision_id, mission_id, proposal_id, aki_decision_id, authorization_state)
      VALUES (${g}, ${m}, ${pr}, ${aki}, 'autonomous')`.execute(db)
    await sql`INSERT INTO intelligence_runs (execution_id, mission_id, proposal_id, governor_decision_id, status, completed_at)
      VALUES (${randomUUID()}, ${m}, ${pr}, ${g}, 'completed', NOW() - interval '2 days')`.execute(db)
    const back = await app.inject({method: 'POST', url: '/v1/me/moliboo/presence/return', headers: auth(a)})
    const d = back.json().data
    expect(d.wasStill).toBe(true)
    expect(d.jobsWhileAway).toHaveLength(1)
    expect(d.jobsWhileAway[0].objective).toBe('Tidy the notes')
    expect(d.factualLine).toBe('1 job finished while you were away.')
    expect(JSON.stringify(d)).not.toMatch(/missed you|sad|guilt|streak/i)
  })

  it('quiet, passport and dictionary reach the Moliboo fragment; dictionary stays private', async () => {
    const a = await createVerifiedAccount('quiet-')
    const b = await createVerifiedAccount('other-')
    expect((await app.inject({method: 'PUT', url: '/v1/me/moliboo/passport', headers: auth(a),
      payload: {language: 'ro', plainLanguage: true, humour: 'off'}})).statusCode).toBe(200)
    expect((await app.inject({method: 'PUT', url: '/v1/me/moliboo/dictionary', headers: auth(a),
      payload: {term: 'acasa', meaning: 'home, the real one', useInChat: true}})).statusCode).toBe(200)
    expect((await app.inject({method: 'PUT', url: '/v1/me/moliboo/dictionary', headers: auth(a),
      payload: {term: 'secretword', meaning: 'not for chat'}})).statusCode).toBe(200)
    expect((await app.inject({method: 'POST', url: '/v1/me/moliboo/presence/quiet', headers: auth(a), payload: {hours: 2}})).json().data.state).toBe('quiet')
    const otherList = await app.inject({method: 'GET', url: '/v1/me/moliboo/dictionary', headers: auth(b)})
    expect(otherList.json().data.entries).toEqual([])
    const fragment = await loadMolibooIdentityFragment(db, a.accountId)
    // Genesis births on registration in current code; if not born, fragment is undefined and this must say so.
    expect(fragment).toBeDefined()
    expect(fragment).toContain('Reply in Romanian')
    expect(fragment).toContain('Quiet Company is on')
    expect(fragment).toContain('acasa')
    expect(fragment).not.toContain('secretword')
    expect((await app.inject({method: 'DELETE', url: '/v1/me/moliboo/presence/quiet', headers: auth(a)})).json().data.quiet).toBeNull()
    expect((await app.inject({method: 'POST', url: '/v1/me/moliboo/presence/quiet', headers: auth(a), payload: {hours: 999}})).statusCode).toBe(400)
  })

  it('keys: only real rows, remove revokes the AI cloud key', async () => {
    const a = await createVerifiedAccount('keys-')
    expect((await app.inject({method: 'GET', url: '/v1/me/keys', headers: auth(a)})).json().data.keys).toEqual([])
    await sql`INSERT INTO greenfield_ai_account_preferences (account_id, allow_remote_cloud) VALUES (${a.accountId}, TRUE)
      ON CONFLICT (account_id) DO UPDATE SET allow_remote_cloud = TRUE`.execute(db)
    const keys = (await app.inject({method: 'GET', url: '/v1/me/keys', headers: auth(a)})).json().data.keys
    expect(keys).toHaveLength(1)
    expect(keys[0]).toMatchObject({keyId: 'ai-remote-cloud', permission: 'ai.remote-cloud'})
    expect((await app.inject({method: 'POST', url: '/v1/me/keys/revoke', headers: auth(a), payload: {keyId: 'ai-remote-cloud'}})).statusCode).toBe(200)
    expect((await app.inject({method: 'GET', url: '/v1/me/keys', headers: auth(a)})).json().data.keys).toEqual([])
    expect((await app.inject({method: 'POST', url: '/v1/me/keys/revoke', headers: auth(a), payload: {keyId: 'ai-remote-cloud'}})).statusCode).toBe(404)
  })
})
