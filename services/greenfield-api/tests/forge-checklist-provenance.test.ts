/**
 * Find 25 (migration 185): server-evaluated Forge checklist + creator
 * declarations, and ledger-grounded answer provenance + corrections,
 * against a scratch Postgres with a real booted server. Fake accounts,
 * drafts and ledger rows only; no model call, no network.
 */
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4051',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4051', MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!, MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081', MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_INVITE_ONLY: 'true', MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    MODULA_ATPROTO_ENABLED: 'false', MODULA_RATE_LIMIT_ENABLED: 'false',
  }
}

describeIfDb('Forge checklist and answer provenance', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const auth = (t: string) => ({authorization: `Bearer ${t}`})

  async function account(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password: 'secure-pass-word-1', handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId as string
    const mail = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId).where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    const code = String(mail.text_body).match(/\b\d{6,8}\b/)![0]
    expect((await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code}})).statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password: 'secure-pass-word-1'}})
    expect(login.statusCode).toBe(200)
    return {accountId, token: login.json().data.accessToken as string}
  }

  beforeAll(async () => {
    Object.assign(process.env, configEnv())
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app; db = created.db
    await app.ready()
  }, 120_000)
  beforeEach(async () => { await db.deleteFrom('greenfield_auth_rate_limits').execute() })
  afterAll(async () => { await app?.close(); await db?.destroy() })

  it('evaluates a fresh draft honestly: declarations fail, package pending, guidance not approval', async () => {
    const me = await account('check')
    const other = await account('other')
    const moduleId = `digital.modula.check-${Date.now().toString(36)}`
    const created = await app.inject({method: 'POST', url: '/v1/forge/drafts', headers: auth(me.token), payload: {
      moduleId, version: '0.1.0', name: 'Checklist Module', description: 'A draft for the checklist.',
      permissions: [{permission: `records:module.${moduleId}.item:read`, reason: 'Read account-owned item records.'}],
      collections: [{id: 'item', title: 'Items'}],
    }})
    expect(created.statusCode).toBe(201)
    const draftId = created.json().data.draftId as string

    expect((await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}/checklist`})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}/checklist`, headers: auth(other.token)})).statusCode).toBe(404)

    const first = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}/checklist`, headers: auth(me.token)})
    expect(first.statusCode).toBe(200)
    const body = first.json().data
    expect(body.guidanceNotApproval).toBe(true)
    expect(body.declarationsEnforced).toBe(false)
    expect(body.canSubmitForReview).toBe(false)
    const byId = Object.fromEntries(body.rules.map((r: any) => [r.id, r]))
    expect(byId['draft-shape'].status).toBe('pass')
    expect(byId.permissions.status).toBe('pass')
    expect(byId.permissions.current.declared).toBe(1)
    expect(byId.assets.status).toBe('not_applicable')
    expect(byId.privacy.status).toBe('fail')
    expect(byId['licence-copyright'].status).toBe('fail')
    expect(byId['generated-package'].status).toBe('pending')
    expect(byId['server-validation'].status).toBe('pending')

    // A licence codegen would misrepresent fails with the reason named.
    const put = (payload: object) => app.inject({method: 'PUT', url: `/v1/forge/drafts/${draftId}/declarations`, headers: auth(me.token), payload})
    expect((await put({collectsData: true, dataCategories: [], licenceSpdx: 'Apache-2.0', copyrightHolder: 'Me', rightsAttested: true})).statusCode).toBe(200)
    let rules = Object.fromEntries((await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}/checklist`, headers: auth(me.token)})).json().data.rules.map((r: any) => [r.id, r]))
    expect(rules.privacy.status).toBe('fail')
    expect(rules['licence-copyright'].status).toBe('fail')
    expect(rules['licence-copyright'].guidance).toContain('MIT')

    const fixed = await put({collectsData: false, dataCategories: [], licenceSpdx: 'MIT', copyrightHolder: 'Me', rightsAttested: true})
    expect(fixed.json().data.revision).toBe(2)
    rules = Object.fromEntries((await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}/checklist`, headers: auth(me.token)})).json().data.rules.map((r: any) => [r.id, r]))
    expect(rules.privacy.status).toBe('pass')
    expect(rules['licence-copyright'].status).toBe('pass')
    expect((await put({collectsData: false, licenceSpdx: 'MIT', copyrightHolder: 'Me', rightsAttested: true, approved: true})).statusCode).toBe(400)
  }, 60_000)

  it('serves ledger sources as owner-only chips and runs the correction workflow', async () => {
    const me = await account('prov')
    const other = await account('spy')
    const requestId = randomUUID(); const executionId = randomUUID()
    const summary = JSON.stringify({
      allowedFragments: [
        {sourceType: 'note', sourceId: 'note-1', classification: 'private', tokenEstimate: 10},
        {sourceType: 'transient', sourceId: null, classification: 'internal', tokenEstimate: 5},
      ],
      redactedFragments: [{sourceType: 'note', sourceId: 'secret-1', classification: 'restricted', reason: 'x'}],
      molibooIdentityAttached: true,
    })
    await sql`INSERT INTO greenfield_ai_request_ledger (request_id, requesting_module_id, account_id, correlation_id, context_summary, status, timeout_ms)
      VALUES (${requestId}, 'digital.modula.test', ${me.accountId}, ${requestId}, ${summary}::jsonb, 'completed', 30000)`.execute(db)
    await sql`INSERT INTO ai_executions (execution_id, request_id, account_id, module_id, status)
      VALUES (${executionId}, ${requestId}, ${me.accountId}, 'digital.modula.test', 'completed')`.execute(db)

    expect((await app.inject({method: 'GET', url: `/v1/ai/executions/${executionId}/provenance`, headers: auth(other.token)})).statusCode).toBe(404)
    const res = await app.inject({method: 'GET', url: `/v1/ai/executions/${executionId}/provenance`, headers: auth(me.token)})
    expect(res.statusCode).toBe(200)
    const body = res.json().data
    expect(body.meaning).toBe('context_provided_not_citation')
    expect(body.sources).toEqual([{sourceType: 'note', sourceId: 'note-1', classification: 'private', correctionOpen: false}])
    expect(body.unidentifiedFragments).toBe(1)
    expect(body.redactedFragments).toBe(1)
    expect(JSON.stringify(body)).not.toContain('secret-1')

    const post = (payload: object) => app.inject({method: 'POST', url: `/v1/ai/executions/${executionId}/corrections`, headers: auth(me.token), payload})
    expect((await post({note: 'Wrong source', sourceType: 'note', sourceId: 'not-there'})).statusCode).toBe(400)
    const opened = await post({note: 'The answer misread this note', sourceType: 'note', sourceId: 'note-1'})
    expect(opened.statusCode).toBe(201)
    expect(opened.json().data.flagScope).toBe('owner_only')
    const correctionId = opened.json().data.correctionId as string
    const after = (await app.inject({method: 'GET', url: `/v1/ai/executions/${executionId}/provenance`, headers: auth(me.token)})).json().data
    expect(after.sources[0].correctionOpen).toBe(true)

    const withdraw = () => app.inject({method: 'POST', url: `/v1/ai/executions/${executionId}/corrections/${correctionId}/withdraw`, headers: auth(me.token)})
    expect((await withdraw()).json().data.state).toBe('withdrawn')
    expect((await withdraw()).statusCode).toBe(409)
    const events = await db.selectFrom('ai_answer_correction_events').selectAll().where('correction_id', '=', correctionId).execute()
    expect(events.map(e => e.event_type).sort()).toEqual(['correction.opened', 'correction.withdrawn'])
    await expect(sql`DELETE FROM ai_answer_correction_events WHERE correction_id = ${correctionId}`.execute(db)).rejects.toThrow()
  }, 60_000)
})
