import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {generate} from 'otplib'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

/**
 * Production verification review (verify.modula.digital). The QA review flag
 * is OFF for the whole suite: these routes must exist without it, and the QA
 * namespace must not. Reviewer and broad-admin handles are different people
 * on purpose, so neither capability can stand in for the other.
 */
describeIfDb('Production verification review API', () => {
  let reviewConfig: ReturnType<typeof loadConfig>['premium']
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = Date.now().toString(36)
  const reviewerHandle = `vrev${suffix}`.slice(0, 20)
  const adminHandle = `vadm${suffix}`.slice(0, 20)
  const databaseName = `modula_vreview_${process.pid}_${Date.now()}`

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)} OWNER modula_migrator`)
    await admin.end()
    const parsedDatabaseUrl = new URL(baseDatabaseUrl!)
    parsedDatabaseUrl.pathname = `/${databaseName}`
    const databaseUrl = parsedDatabaseUrl.toString()
    Object.assign(process.env, {
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_TEST_INBAND_AUTH_TOKENS: '1', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4041',
      MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4041', MODULA_DATABASE_URL: databaseUrl, MODULA_DATABASE_MIGRATOR_URL: databaseUrl,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081', MODULA_PREVIEW_WRITES_ENABLED: 'true',
      MODULA_INVITE_ONLY: 'true', MODULA_REGISTRATION_INVITE_CODES: 'test-invite', MODULA_ATPROTO_ENABLED: 'false',
      MODULA_RATE_LIMIT_ENABLED: 'false', MODULA_MEDIA_ROOT: `/tmp/modula-vreview-${process.pid}`,
      MODULA_PREMIUM_ENTITLEMENTS_ENABLED: 'false', MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED: 'false',
      MODULA_VERIFICATION_ENABLED: 'true', MODULA_VERIFICATION_QA_REVIEW_ENABLED: 'false',
      MODULA_VERIFICATION_REVIEWER_HANDLES: reviewerHandle, MODULA_ADMIN_HANDLES: adminHandle,
    })
    await migrateUp(databaseUrl)
    const config = loadConfig()
    reviewConfig = config.premium
    const created = await createServer(config)
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
  })

  afterAll(async () => {
    for (const key of ['MODULA_PREMIUM_ENTITLEMENTS_ENABLED', 'MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED', 'MODULA_VERIFICATION_ENABLED', 'MODULA_VERIFICATION_QA_REVIEW_ENABLED', 'MODULA_VERIFICATION_REVIEWER_HANDLES', 'MODULA_ADMIN_HANDLES']) delete process.env[key]
    await app?.close()
    await db?.destroy()
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [databaseName])
    await admin.query(`DROP DATABASE ${quoteIdentifier(databaseName)}`)
    await admin.end()
  })

  type User = Awaited<ReturnType<typeof createUser>>
  let setup: {stepUp: () => Promise<void>; reviewer: User; admin: User; a: User; b: User; c: User; ids: Record<string, string>} | null = null
  async function ready() {
    if (setup) return setup
    const reviewer = await createUser(reviewerHandle, 'Reviewer')
    reviewConfig.verificationReviewerAccountId = reviewer.accountId
    const enrollment = await authed(reviewer, 'POST', '/v1/auth/totp/enroll', {label: 'Review test'})
    expect(enrollment.statusCode).toBe(200)
    const {challengeId, provisioningUri} = enrollment.json().data
    const secret = new URL(provisioningUri).searchParams.get('secret')
    if (!secret) throw new Error('Missing test TOTP enrollment')
    const code = () => generate({secret, algorithm: 'sha1', digits: 6, period: 30})
    expect((await authed(reviewer, 'POST', '/v1/auth/totp/verify', {challengeId, code: await code()})).statusCode).toBe(200)
    async function stepUp() {
      const result = await authed(reviewer, 'POST', '/v1/auth/step-up/totp', {code: await code()})
      expect(result.statusCode).toBe(200)
    }
    await stepUp()
    const admin = await createUser(adminHandle, 'Broad Admin')
    const a = await createUser(`vapa${suffix}`.slice(0, 20), 'Applicant A')
    const b = await createUser(`vapb${suffix}`.slice(0, 20), 'Applicant B')
    const c = await createUser(`vapc${suffix}`.slice(0, 20), 'Applicant C')
    const ids: Record<string, string> = {}
    ids.self = await apply(reviewer, {type: 'person', statement: 'Founder application'})
    ids.a = await apply(a, {type: 'person', statement: 'I am applicant A'})
    ids.b = await apply(b, {type: 'organization'})
    ids.c = await apply(c, {type: 'person', statement: 'Applicant C'})
    setup = {stepUp, reviewer, admin, a, b, c, ids}
    return setup
  }

  it('exists without the QA flag and fails closed for everyone but the dedicated reviewer', async () => {
    const {reviewer, admin, a, ids} = await ready()
    expect((await app.inject({method: 'GET', url: '/v1/admin/verification/applications'})).statusCode).toBe(401)
    // The QA namespace stays off; appeals have no production route in v1.
    expect((await authed(reviewer, 'GET', '/v1/admin/qa/verification/applications')).statusCode).toBe(404)
    expect((await authed(reviewer, 'POST', `/v1/admin/verification/appeals/${ids.a}/transitions`, {action: 'accept'})).statusCode).toBe(404)
    for (const actor of [a, admin]) {
      const list = await authed(actor, 'GET', '/v1/admin/verification/applications')
      expect(list.statusCode, list.body).toBe(403)
      expect(list.headers['cache-control']).toBe('no-store')
      expect((await authed(actor, 'GET', `/v1/admin/verification/applications/${ids.a}`)).statusCode).toBe(403)
      expect((await transition(actor, ids.a, {action: 'start_review', expectedRevision: 1})).statusCode).toBe(403)
    }
    const ok = await authed(reviewer, 'GET', '/v1/admin/verification/applications')
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.headers['cache-control']).toBe('no-store')
  })

  it('checks both bindings on every read and write, even on an already authenticated session', async () => {
    const {reviewer, admin, ids} = await ready()
    const path = '/v1/admin/verification/applications'
    const detail = path + '/' + ids.a
    try {
      reviewConfig.verificationReviewerAccountId = admin.accountId
      for (const actor of [reviewer, admin]) {
        expect((await authed(actor, 'GET', path)).statusCode).toBe(403)
        expect((await authed(actor, 'GET', detail)).statusCode).toBe(403)
        expect((await authed(actor, 'POST', detail + '/transitions', {action: 'start_review', expectedRevision: 1})).statusCode).toBe(403)
      }
    } finally {
      reviewConfig.verificationReviewerAccountId = reviewer.accountId
    }
    expect((await authed(reviewer, 'GET', detail)).statusCode).toBe(200)
  })

  it('paginates the queue with a keyset cursor and validates every query field', async () => {
    const {reviewer, ids} = await ready()
    const first = await authed(reviewer, 'GET', '/v1/admin/verification/applications?state=pending&limit=2')
    expect(first.statusCode, first.body).toBe(200)
    const page1 = first.json().data
    expect(page1.applications).toHaveLength(2)
    expect(typeof page1.nextCursor).toBe('string')
    expect(Object.keys(page1.applications[0]).sort()).toEqual(
      ['applicationId', 'createdAt', 'handle', 'revision', 'selfApplication', 'state', 'type', 'updatedAt'])
    const second = await authed(reviewer, 'GET', `/v1/admin/verification/applications?state=pending&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`)
    expect(second.statusCode, second.body).toBe(200)
    const page2 = second.json().data
    expect(page2.applications).toHaveLength(2)
    expect(page2.nextCursor).toBeNull()
    const seen = [...page1.applications, ...page2.applications]
    expect(new Set(seen.map((row: any) => row.applicationId))).toEqual(new Set(Object.values(ids)))
    expect(seen.find((row: any) => row.applicationId === ids.self).selfApplication).toBe(true)
    expect(seen.find((row: any) => row.applicationId === ids.a).selfApplication).toBe(false)

    const empty = await authed(reviewer, 'GET', '/v1/admin/verification/applications?state=verified')
    expect(empty.json().data).toEqual({applications: [], nextCursor: null})

    for (const url of [
      '/v1/admin/verification/applications?state=bogus',
      '/v1/admin/verification/applications?limit=0',
      '/v1/admin/verification/applications?limit=101',
      '/v1/admin/verification/applications?limit=abc',
      '/v1/admin/verification/applications?cursor=aGVsbG8',
      '/v1/admin/verification/applications?surprise=1',
    ]) {
      const res = await authed(reviewer, 'GET', url)
      expect(res.statusCode, `${url} -> ${res.body}`).toBe(400)
      expect(res.headers['cache-control']).toBe('no-store')
    }
  })

  it('returns a narrow detail with truthful history and no account data', async () => {
    const {reviewer, a, ids} = await ready()
    const res = await authed(reviewer, 'GET', `/v1/admin/verification/applications/${ids.a}`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const {application, history} = res.json().data
    expect(Object.keys(application).sort()).toEqual([
      'applicationId', 'createdAt', 'documentCollection', 'handle', 'reverificationDueAt',
      'reviewReason', 'revision', 'selfApplication', 'state', 'statement', 'type', 'updatedAt',
    ])
    expect(application).toMatchObject({
      applicationId: ids.a, handle: a.handle, type: 'person', state: 'pending',
      statement: 'I am applicant A', reviewReason: null, reverificationDueAt: null,
      revision: 1, selfApplication: false, documentCollection: {enabled: false},
    })
    expect(res.body).not.toContain(a.accountId)
    expect(res.body).not.toContain('@example.invalid')
    expect(history).toHaveLength(1)
    expect(Object.keys(history[0]).sort()).toEqual(['createdAt', 'eventId', 'fromState', 'reason', 'toState', 'type'])
    expect(history[0]).toMatchObject({type: 'application_created', fromState: 'unverified', toState: 'pending', reason: null})

    const missing = await authed(reviewer, 'GET', '/v1/admin/verification/applications/00000000-0000-7000-8000-000000000000')
    expect(missing.statusCode).toBe(404)
    expect(missing.headers['cache-control']).toBe('no-store')
  })

  it.each([
    {strength: 'medium' as const, ageMinutes: 0},
    {strength: 'strong' as const, ageMinutes: 16},
  ])('refuses a $strength session aged $ageMinutes minutes for decisions while allowing reads', async ({strength, ageMinutes}) => {
    const {reviewer, ids, stepUp} = await ready()
    await db.updateTable('greenfield_sessions')
      .set({recent_authentication_at: new Date(Date.now() - ageMinutes * 60_000), authentication_strength: strength})
      .where('account_id', '=', reviewer.accountId).execute()
    try {
      const refused = await transition(reviewer, ids.a, {action: 'start_review', expectedRevision: 1})
      expect(refused.statusCode, refused.body).toBe(401)
      expect(refused.json().error.code).toBe('STEP_UP_REQUIRED')
      expect(refused.headers['cache-control']).toBe('no-store')
      expect((await authed(reviewer, 'GET', '/v1/admin/verification/applications')).statusCode).toBe(200)
      const row = await db.selectFrom('greenfield_verification_applications').select(['state', 'revision'])
        .where('application_id', '=', ids.a).executeTakeFirstOrThrow()
      expect(row).toEqual({state: 'pending', revision: 1})
    } finally {
      await stepUp()
    }
  })

  it('checks expectedRevision, the state machine and reasons, and audits truthfully', async () => {
    const {reviewer, a, ids} = await ready()
    expect((await transition(reviewer, ids.a, {action: 'start_review'})).statusCode).toBe(400)
    expect((await transition(reviewer, ids.a, {action: 'start_review', expectedRevision: 1, surprise: true})).statusCode).toBe(400)
    expect((await transition(reviewer, ids.a, {action: 'explode', expectedRevision: 1})).statusCode).toBe(400)
    // Approve is not reachable from pending; the queue is reviewed first.
    expect((await transition(reviewer, ids.a, {action: 'approve', expectedRevision: 1})).statusCode).toBe(409)
    expect((await transition(reviewer, ids.a, {action: 'start_review', expectedRevision: 99})).statusCode).toBe(409)

    const started = await transition(reviewer, ids.a, {action: 'start_review', expectedRevision: 1})
    expect(started.statusCode, started.body).toBe(200)
    expect(started.headers['cache-control']).toBe('no-store')
    expect(started.json().data.application).toMatchObject({state: 'under_review', revision: 2, selfApplication: false})

    // The revision read before start_review is stale now.
    const stale = await transition(reviewer, ids.a, {action: 'approve', expectedRevision: 1})
    expect(stale.statusCode, stale.body).toBe(409)
    expect((await transition(reviewer, ids.a, {action: 'deny', expectedRevision: 2})).statusCode).toBe(400)
    expect((await transition(reviewer, ids.a, {action: 'approve', expectedRevision: 2, reverificationDueAt: '2020-01-01T00:00:00.000Z'})).statusCode).toBe(400)

    const approved = await transition(reviewer, ids.a, {action: 'approve', expectedRevision: 2, reverificationDueAt: '2030-01-01T00:00:00.000Z'})
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json().data.application).toMatchObject({
      state: 'verified', revision: 3, reverificationDueAt: '2030-01-01T00:00:00.000Z', documentCollection: {enabled: false},
    })
    const status = await db.selectFrom('greenfield_verification_statuses').selectAll()
      .where('account_id', '=', a.accountId).executeTakeFirstOrThrow()
    expect(status).toMatchObject({state: 'verified', verification_type: 'person', verified_via: 'application', verified_by_org_id: null})

    const event = await db.selectFrom('greenfield_verification_events').selectAll()
      .where('application_id', '=', ids.a).where('event_type', '=', 'review_approve').executeTakeFirstOrThrow()
    expect(event.audit_metadata).toEqual({
      source: 'verify_console', requestId: approved.json().meta.requestId, selfReview: false,
    })
    expect(event).toMatchObject({from_state: 'under_review', to_state: 'verified', actor_id: reviewer.actorId})

    // Pause needs a reason; resume restores the verified state and keeps the date.
    expect((await transition(reviewer, ids.a, {action: 'pause', expectedRevision: 3})).statusCode).toBe(400)
    const paused = await transition(reviewer, ids.a, {action: 'pause', expectedRevision: 3, reason: 'Checking a report'})
    expect(paused.json().data.application).toMatchObject({state: 'paused', revision: 4, reviewReason: 'Checking a report'})
    const resumed = await transition(reviewer, ids.a, {action: 'resume', expectedRevision: 4})
    expect(resumed.json().data.application).toMatchObject({state: 'verified', revision: 5, reverificationDueAt: '2030-01-01T00:00:00.000Z'})

    const denied = await transition(reviewer, ids.b, {action: 'deny', expectedRevision: 1, reason: 'Not enough to go on'})
    expect(denied.statusCode, denied.body).toBe(200)
    expect(denied.json().data.application).toMatchObject({state: 'denied', revision: 2, reviewReason: 'Not enough to go on'})
  })

  it('allows self-review in v1 and records it in the open', async () => {
    const {reviewer, ids} = await ready()
    const started = await transition(reviewer, ids.self, {action: 'start_review', expectedRevision: 1})
    expect(started.statusCode, started.body).toBe(200)
    expect(started.json().data.application.selfApplication).toBe(true)
    const approved = await transition(reviewer, ids.self, {action: 'approve', expectedRevision: 2})
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json().data.application).toMatchObject({state: 'verified', selfApplication: true})
    const event = await db.selectFrom('greenfield_verification_events').selectAll()
      .where('application_id', '=', ids.self).where('event_type', '=', 'review_approve').executeTakeFirstOrThrow()
    expect(event.audit_metadata).toMatchObject({source: 'verify_console', selfReview: true})
    expect(event.audit_metadata).not.toHaveProperty('syntheticQaDecision')
  })

  async function apply(actor: User, payload: Record<string, unknown>) {
    const res = await authed(actor, 'POST', '/v1/me/verification/applications', payload)
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data.applications[0].applicationId as string
  }

  async function transition(actor: User, id: string, payload: Record<string, unknown>) {
    return authed(actor, 'POST', `/v1/admin/verification/applications/${id}/transitions`, payload)
  }

  async function authed(actor: {accessToken: string}, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${actor.accessToken}`}, ...(payload === undefined ? {} : {payload})})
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
