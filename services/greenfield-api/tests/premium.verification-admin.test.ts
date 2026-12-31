import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

// Production-admin verification review: the review surface must register
// with MODULA_VERIFICATION_ADMIN_ENABLED=true while the QA flag stays OFF,
// and every decision it records must be stamped syntheticQaDecision=false.
describeIfDb('Verification admin review (production gate, QA flag off)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = Date.now().toString(36)
  const adminHandle = `vaadmin${suffix}`.slice(0, 20)
  const databaseName = `modula_vadmin_${process.pid}_${Date.now()}`
  let databaseUrl = ''

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)} OWNER modula_migrator`)
    await admin.end()
    const parsedDatabaseUrl = new URL(baseDatabaseUrl!)
    parsedDatabaseUrl.pathname = `/${databaseName}`
    databaseUrl = parsedDatabaseUrl.toString()
    // The QA review flag must be OFF for this suite: the admin flag alone
    // has to register the review surface.
    delete process.env.MODULA_VERIFICATION_QA_REVIEW_ENABLED
    Object.assign(process.env, {
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_TEST_INBAND_AUTH_TOKENS: '1', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4034',
      MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4034', MODULA_DATABASE_URL: databaseUrl, MODULA_DATABASE_MIGRATOR_URL: databaseUrl,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081', MODULA_PREVIEW_WRITES_ENABLED: 'true',
      MODULA_INVITE_ONLY: 'true', MODULA_REGISTRATION_INVITE_CODES: 'test-invite', MODULA_ATPROTO_ENABLED: 'false',
      MODULA_RATE_LIMIT_ENABLED: 'false', MODULA_MEDIA_ROOT: `/tmp/modula-vadmin-${process.pid}`,
      MODULA_PREMIUM_ENTITLEMENTS_ENABLED: 'true',
      MODULA_VERIFICATION_ENABLED: 'true', MODULA_VERIFICATION_ADMIN_ENABLED: 'true', MODULA_ADMIN_HANDLES: adminHandle,
    })
    await migrateUp(databaseUrl)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
  })

  afterAll(async () => {
    for (const key of ['MODULA_PREMIUM_ENTITLEMENTS_ENABLED', 'MODULA_VERIFICATION_ENABLED', 'MODULA_VERIFICATION_ADMIN_ENABLED', 'MODULA_ADMIN_HANDLES']) delete process.env[key]
    await app?.close()
    await db?.destroy()
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [databaseName])
    await admin.query(`DROP DATABASE ${quoteIdentifier(databaseName)}`)
    await admin.end()
  })

  let pool: Record<string, Awaited<ReturnType<typeof createUser>>> | null = null
  async function users() {
    if (!pool) {
      pool = {}
      pool.admin = await createUser(adminHandle, 'VA Admin')
      pool.applicant = await createUser(`applicant${suffix}`.slice(0, 20), 'VA Applicant')
      pool.appellant = await createUser(`appellant${suffix}`.slice(0, 20), 'VA Appellant')
      pool.plain = await createUser(`vaordinary${suffix}`.slice(0, 20), 'VA Ordinary')
    }
    return pool
  }

  async function eventStamps(applicationId: string) {
    const rows = await db.selectFrom('greenfield_verification_events').select(['event_type', 'audit_metadata']).where('application_id', '=', applicationId).execute()
    return rows.map(row => ({eventType: row.event_type, syntheticQaDecision: (row.audit_metadata as {syntheticQaDecision?: unknown} | null)?.syntheticQaDecision}))
  }

  it('registers the review surface under the admin flag alone, capability-gated', async () => {
    const u = await users()
    // Unauthenticated and non-admin are refused; the admin gets the queue.
    // A 404 here would mean the block never registered (QA flag is off).
    expect((await app.inject({method: 'GET', url: '/v1/admin/qa/verification/applications'})).statusCode).toBe(401)
    expect((await authed(u.plain, 'GET', '/v1/admin/qa/verification/applications')).statusCode).toBe(403)
    const list = await authed(u.admin, 'GET', '/v1/admin/qa/verification/applications')
    expect(list.statusCode, list.body).toBe(200)
    expect(Array.isArray(list.json().data)).toBe(true)
    expect((await authed(u.admin, 'GET', '/v1/admin/qa/verification/appeals')).statusCode).toBe(200)
    expect((await authed(u.admin, 'GET', '/v1/admin/qa/verification/events')).statusCode).toBe(200)
  })

  it('shows the statement in the queue and the full record in the detail view', async () => {
    const u = await users()
    const applied = await authed(u.applicant, 'POST', '/v1/me/verification/applications', {type: 'person', statement: 'VA admin-gate application statement'})
    expect(applied.statusCode, applied.body).toBe(201)
    const applicationId = applied.json().data.applications[0].applicationId

    const queue = (await authed(u.admin, 'GET', '/v1/admin/qa/verification/applications?state=pending')).json().data
    const queued = queue.find((row: any) => row.applicationId === applicationId)
    expect(queued).toMatchObject({handle: u.applicant.handle, type: 'person', state: 'pending', statement: 'VA admin-gate application statement', reviewReason: null, reverificationDueAt: null})

    const detail = await authed(u.admin, 'GET', `/v1/admin/qa/verification/applications/${applicationId}`)
    expect(detail.statusCode, detail.body).toBe(200)
    expect(detail.json().data.application).toMatchObject({applicationId, handle: u.applicant.handle, statement: 'VA admin-gate application statement'})
    expect(detail.json().data.status).toMatchObject({state: 'pending'})
    expect(detail.json().data.appeals).toEqual([])
    const created = detail.json().data.events.find((event: any) => event.eventType === 'application_created')
    expect(created).toBeTruthy()
    // A user action is never a synthetic decision, under either gate.
    expect(created.syntheticQaDecision).toBe(false)
    expect((await authed(u.admin, 'GET', '/v1/admin/qa/verification/applications/01zzzzzzzzzzzzzzzzzzzzzzzz')).statusCode).toBe(404)
  })

  it('records real (non-synthetic) decisions through the full approve flow', async () => {
    const u = await users()
    const applied = await authed(u.applicant, 'GET', '/v1/me/verification')
    const applicationId = applied.json().data.applications[0].applicationId
    expect((await authed(u.admin, 'POST', `/v1/admin/qa/verification/applications/${applicationId}/transitions`, {action: 'start_review'})).statusCode).toBe(200)
    const approved = await authed(u.admin, 'POST', `/v1/admin/qa/verification/applications/${applicationId}/transitions`, {action: 'approve'})
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json().data).toMatchObject({status: 'verified', verifiedVia: 'application'})

    const stamps = await eventStamps(applicationId)
    expect(stamps.find(row => row.eventType === 'review_start_review')?.syntheticQaDecision).toBe(false)
    expect(stamps.find(row => row.eventType === 'review_approve')?.syntheticQaDecision).toBe(false)

    const feed = (await authed(u.admin, 'GET', `/v1/admin/qa/verification/events?applicationId=${applicationId}`)).json().data
    expect(feed.map((event: any) => event.eventType)).toContain('review_approve')
    expect(feed.every((event: any) => event.syntheticQaDecision === false)).toBe(true)
  })

  it('lists appeals for admins and records the accept path honestly', async () => {
    const u = await users()
    const applied = await authed(u.appellant, 'POST', '/v1/me/verification/applications', {type: 'organization', statement: 'VA appeal-path application'})
    expect(applied.statusCode, applied.body).toBe(201)
    const applicationId = applied.json().data.applications[0].applicationId
    const denied = await authed(u.admin, 'POST', `/v1/admin/qa/verification/applications/${applicationId}/transitions`, {action: 'deny', reason: 'Insufficient evidence'})
    expect(denied.statusCode, denied.body).toBe(200)

    const appealed = await authed(u.appellant, 'POST', `/v1/me/verification/applications/${applicationId}/appeals`, {statement: 'Additional context for the appeal'})
    expect(appealed.statusCode, appealed.body).toBe(201)
    // me() returns appeal rows with snake_case keys (appeal_id).
    const appealId = appealed.json().data.appeals[0].appeal_id

    const queue = (await authed(u.admin, 'GET', '/v1/admin/qa/verification/appeals?state=pending')).json().data
    const queued = queue.find((row: any) => row.appealId === appealId)
    expect(queued).toMatchObject({applicationId, handle: u.appellant.handle, state: 'pending', statement: 'Additional context for the appeal'})

    const accepted = await authed(u.admin, 'POST', `/v1/admin/qa/verification/appeals/${appealId}/transitions`, {action: 'accept', reason: 'Appeal upheld'})
    expect(accepted.statusCode, accepted.body).toBe(200)
    const detail = (await authed(u.admin, 'GET', `/v1/admin/qa/verification/applications/${applicationId}`)).json().data
    expect(detail.application.state).toBe('under_review')
    expect(detail.appeals).toHaveLength(1)
    expect(detail.appeals[0]).toMatchObject({appealId, state: 'accepted', reviewReason: 'Appeal upheld'})

    const stamps = await eventStamps(applicationId)
    expect(stamps.find(row => row.eventType === 'appeal_created')?.syntheticQaDecision).toBe(false)
    expect(stamps.find(row => row.eventType === 'appeal_accept')?.syntheticQaDecision).toBe(false)
    expect(stamps.find(row => row.eventType === 'review_deny')?.syntheticQaDecision).toBe(false)
  })

  async function authed(actor: {accessToken: string}, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${actor.accessToken}`, ...headers}, ...(payload === undefined ? {} : {payload})})
  }

  async function createUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.invalid`
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').innerJoin('profiles', 'profiles.actor_id', 'actors.id').select(['actors.id as actor_id']).where('actors.account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.actor_id, handle, accessToken}
  }
})

function quoteIdentifier(value: string) { return `"${value.replaceAll('"', '""')}"` }
