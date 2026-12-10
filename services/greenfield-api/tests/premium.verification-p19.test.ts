import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

describeIfDb('P19 verification tiers + Trusted Verifiers integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = Date.now().toString(36)
  const adminHandle = `p19admin${suffix}`.slice(0, 20)
  const databaseName = `modula_p19_${process.pid}_${Date.now()}`
  let databaseUrl = ''

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)} OWNER modula_migrator`)
    await admin.end()
    const parsedDatabaseUrl = new URL(baseDatabaseUrl!)
    parsedDatabaseUrl.pathname = `/${databaseName}`
    databaseUrl = parsedDatabaseUrl.toString()
    Object.assign(process.env, {
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_TEST_INBAND_AUTH_TOKENS: '1', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4033',
      MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4033', MODULA_DATABASE_URL: databaseUrl, MODULA_DATABASE_MIGRATOR_URL: databaseUrl,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081', MODULA_PREVIEW_WRITES_ENABLED: 'true',
      MODULA_INVITE_ONLY: 'true', MODULA_REGISTRATION_INVITE_CODES: 'test-invite', MODULA_ATPROTO_ENABLED: 'false',
      MODULA_RATE_LIMIT_ENABLED: 'false', MODULA_MEDIA_ROOT: `/tmp/modula-p19-${process.pid}`,
      MODULA_PREMIUM_ENTITLEMENTS_ENABLED: 'true', MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED: 'true',
      MODULA_VERIFICATION_ENABLED: 'true', MODULA_VERIFICATION_QA_REVIEW_ENABLED: 'true', MODULA_ADMIN_HANDLES: adminHandle,
    })
    await migrateUp(databaseUrl)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
  })

  afterAll(async () => {
    for (const key of ['MODULA_PREMIUM_ENTITLEMENTS_ENABLED', 'MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED', 'MODULA_VERIFICATION_ENABLED', 'MODULA_VERIFICATION_QA_REVIEW_ENABLED', 'MODULA_ADMIN_HANDLES']) delete process.env[key]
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
      // Handles are deliberately distant from each other (edit distance > 2)
      // except target / lookalike, which differ by exactly one character and
      // share a display name — the impersonation the scan must catch.
      pool.target = await createUser(`victor${suffix}`.slice(0, 20), 'P19 Target')
      pool.lookalike = await createUser(`victor${suffix}1`.slice(0, 20), 'P19 Target')
      pool.target2 = await createUser(`second${suffix}`.slice(0, 20), 'P19 Second')
      pool.orgOwner = await createUser(`orgowner${suffix}`.slice(0, 20), 'P19 Newsroom')
      pool.member = await createUser(`verifier${suffix}`.slice(0, 20), 'P19 Member')
      pool.reporter = await createUser(`reporter${suffix}`.slice(0, 20), 'P19 Reporter')
      pool.plain = await createUser(`plainuser${suffix}`.slice(0, 20), 'P19 Plain')
      pool.admin = await createUser(adminHandle, 'P19 Admin')
    }
    return pool
  }

  async function createOrg(admin: any, owner: any, slug: string) {
    const created = await authed(admin, 'POST', '/v1/admin/qa/verification/trusted-verifiers', {
      name: 'P19 Newsroom', slug, website: 'https://news.example.invalid', ownerHandle: owner.handle, scopeTypes: ['person', 'organization'],
    })
    expect(created.statusCode, created.body).toBe(201)
    const orgId = created.json().data.orgId
    expect((await authed(admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/transitions`, {action: 'approve'})).json().data.status).toBe('active')
    return orgId
  }

  it('publishes the three tiers publicly, with paid billing gated on P2', async () => {
    const tiers = await app.inject({method: 'GET', url: '/v1/verification/tiers'})
    expect(tiers.statusCode, tiers.body).toBe(200)
    expect(tiers.json().data.tiers.map((tier: any) => tier.id)).toEqual(['standard', 'trusted_verifier', 'paid'])
    const paid = tiers.json().data.tiers.find((tier: any) => tier.id === 'paid')
    expect(paid.billing).toMatchObject({available: false, provider: null})
    expect(paid.billing.dependency).toContain('P2')
    expect(paid.impersonationMonitoring).toBe(true)
    expect((await app.inject({method: 'GET', url: '/v1/verification/trusted-verifiers'})).json().data).toMatchObject({organisations: []})
  })

  it('fails closed without authentication', async () => {
    for (const url of ['/v1/me/verification/impersonation-alerts']) {
      expect((await app.inject({method: 'GET', url})).statusCode).toBe(401)
    }
    expect((await app.inject({method: 'POST', url: '/v1/me/verification/paid-tier/enroll', payload: {}})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: '/v1/me/verification/impersonation-reports', payload: {impersonatedHandle: 'someone', suspectHandle: 'someone-else', statement: 'Synthetic'}})).statusCode).toBe(401)
  })

  it('fails paid-tier enrolment closed until P2 wires billing', async () => {
    const {plain} = await users()
    const enrolled = await authed(plain, 'POST', '/v1/me/verification/paid-tier/enroll', {})
    expect(enrolled.statusCode, enrolled.body).toBe(503)
    expect(enrolled.json().error.code).toBe('CAPABILITY_UNAVAILABLE')
    expect(enrolled.json().error.message).toContain('P2')
    const me = (await authed(plain, 'GET', '/v1/me/verification')).json().data
    expect(me.paidTier).toMatchObject({active: false, impersonationMonitoring: false, billing: {available: false, provider: null}})
    expect(me.verifiedVia).toBeNull()
    expect(me.trustedVerifier).toBeNull()
    expect(me.impersonationAlerts).toMatchObject({open: 0})
  })

  it('grants the paid tier through the QA fixture and projects its badge', async () => {
    const u = await users()
    expect((await authed(u.plain, 'PUT', `/v1/admin/qa/verification/paid-tier/${u.plain.handle}`, {status: 'active'}, {'idempotency-key': `p19-paid-${suffix}`})).statusCode).toBe(403)
    expect((await authed(u.admin, 'PUT', `/v1/admin/qa/verification/paid-tier/${u.plain.handle}`, {status: 'active'})).statusCode).toBe(400)
    const granted = await authed(u.admin, 'PUT', `/v1/admin/qa/verification/paid-tier/${u.plain.handle}`, {status: 'active'}, {'idempotency-key': `p19-paid-${suffix}`})
    expect(granted.statusCode, granted.body).toBe(200)
    expect(granted.json().data).toMatchObject({active: true, impersonationMonitoring: true})
    const profile = (await app.inject({method: 'GET', url: `/v1/profiles/${u.plain.handle}`})).json().data
    expect(profile.publicIdentity.paidVerification).toEqual({active: true, mark: 'paid_verified_check', impersonationMonitoring: true})
    // The paid badge never becomes identity verification.
    expect(profile).toMatchObject({isVerified: false, verificationStatus: 'unverified'})
    const cancelled = await authed(u.plain, 'POST', '/v1/me/verification/paid-tier/cancel', {})
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect(cancelled.json().data.active).toBe(false)
    const after = (await app.inject({method: 'GET', url: `/v1/profiles/${u.plain.handle}`})).json().data
    expect(after.publicIdentity.paidVerification).toEqual({active: false, mark: null, impersonationMonitoring: false})
    expect((await authed(u.plain, 'POST', '/v1/me/verification/paid-tier/cancel', {})).statusCode).toBe(409)
  })

  it('detects impersonation by scan and report, and reviews alerts', async () => {
    const u = await users()
    const orgId = await createOrg(u.admin, u.orgOwner, `p19-scan-${suffix}`.slice(0, 30))
    const granted = await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target.handle, type: 'person'})
    expect(granted.statusCode, granted.body).toBe(201)
    const verificationId = granted.json().data.verificationId
    // Unverified accounts are not monitored.
    expect((await authed(u.plain, 'POST', '/v1/me/verification/impersonation-alerts/scan', {})).statusCode).toBe(409)
    const scanned = await authed(u.target, 'POST', '/v1/me/verification/impersonation-alerts/scan', {})
    expect(scanned.statusCode, scanned.body).toBe(200)
    expect(scanned.json().data.created).toBe(1)
    expect(scanned.json().data.alerts[0]).toMatchObject({suspectHandle: u.lookalike.handle, signal: 'handle_similarity', state: 'open'})
    const rescanned = await authed(u.target, 'POST', '/v1/me/verification/impersonation-alerts/scan', {})
    expect(rescanned.json().data.created).toBe(0)
    const listed = (await authed(u.target, 'GET', '/v1/me/verification/impersonation-alerts')).json().data.alerts
    expect(listed).toHaveLength(1)
    const alertId = listed[0].alertId

    const reported = await authed(u.reporter, 'POST', '/v1/me/verification/impersonation-reports', {
      impersonatedHandle: u.target.handle, suspectHandle: u.lookalike.handle, statement: 'Synthetic impersonation report',
    })
    expect(reported.statusCode, reported.body).toBe(201)
    expect((await authed(u.reporter, 'POST', '/v1/me/verification/impersonation-reports', {
      impersonatedHandle: u.plain.handle, suspectHandle: u.lookalike.handle, statement: 'not verified',
    })).statusCode).toBe(409)
    expect((await authed(u.reporter, 'POST', '/v1/me/verification/impersonation-reports', {
      impersonatedHandle: 'no-such-account', suspectHandle: u.lookalike.handle, statement: 'missing',
    })).statusCode).toBe(404)

    const adminList = (await authed(u.admin, 'GET', '/v1/admin/qa/verification/impersonation-alerts')).json().data
    expect(adminList.length).toBeGreaterThanOrEqual(2)
    expect((await authed(u.plain, 'GET', '/v1/admin/qa/verification/impersonation-alerts')).statusCode).toBe(403)
    const dismissed = await authed(u.admin, 'POST', `/v1/admin/qa/verification/impersonation-alerts/${alertId}/transitions`, {action: 'dismiss', reason: 'Synthetic dismissal'})
    expect(dismissed.statusCode, dismissed.body).toBe(200)
    expect(dismissed.json().data.state).toBe('dismissed')
    expect((await authed(u.admin, 'POST', `/v1/admin/qa/verification/impersonation-alerts/${alertId}/transitions`, {action: 'dismiss', reason: 'again'})).statusCode).toBe(409)
    const me = (await authed(u.target, 'GET', '/v1/me/verification')).json().data
    expect(me.impersonationAlerts.open).toBe(1)
    // Leave the target unverified for the lifecycle test below.
    await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications/${verificationId}/revoke`, {reason: 'Synthetic cleanup'})
    await authed(u.admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/transitions`, {action: 'revoke', reason: 'Synthetic shutdown'})
    expect((await app.inject({method: 'GET', url: `/v1/profiles/${u.target.handle}`})).json().data.isVerified).toBe(false)
  })

  it('runs the trusted-verifier organisation lifecycle with provenance', async () => {
    const u = await users()
    const created = await authed(u.admin, 'POST', '/v1/admin/qa/verification/trusted-verifiers', {
      name: 'P19 Newsroom', slug: `p19-news-${suffix}`.slice(0, 30), website: 'https://news.example.invalid', ownerHandle: u.orgOwner.handle, scopeTypes: ['person', 'organization'],
    })
    expect(created.statusCode, created.body).toBe(201)
    const orgId = created.json().data.orgId
    expect(created.json().data).toMatchObject({status: 'pending', scopeTypes: ['person', 'organization']})
    expect((await authed(u.plain, 'POST', '/v1/admin/qa/verification/trusted-verifiers', {
      name: 'P19 Other', slug: `p19-other-${suffix}`.slice(0, 30), ownerHandle: u.plain.handle, scopeTypes: ['person'],
    })).statusCode).toBe(403)
    expect((await authed(u.admin, 'POST', '/v1/admin/qa/verification/trusted-verifiers', {
      name: 'P19 Bad', slug: `p19-bad-${suffix}`.slice(0, 30), ownerHandle: u.plain.handle, scopeTypes: ['not_a_type'],
    })).statusCode).toBe(400)
    expect((await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target.handle, type: 'person'})).statusCode).toBe(409)
    expect((await authed(u.admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/transitions`, {action: 'approve'})).json().data.status).toBe('active')
    // Non-member cannot verify; scope is enforced; own account cannot be verified.
    expect((await authed(u.plain, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target.handle, type: 'person'})).statusCode).toBe(403)
    expect((await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target.handle, type: 'public_body'})).statusCode).toBe(409)
    expect((await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.orgOwner.handle, type: 'person'})).statusCode).toBe(409)

    const granted = await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target.handle, type: 'person', note: 'Synthetic newsroom check'})
    expect(granted.statusCode, granted.body).toBe(201)
    const verificationId = granted.json().data.verificationId
    const targetProfile = (await app.inject({method: 'GET', url: `/v1/profiles/${u.target.handle}`})).json().data
    expect(targetProfile).toMatchObject({isVerified: true, verifiedType: 'person'})
    expect(targetProfile.publicIdentity.verification).toEqual({status: 'verified', type: 'person', mark: 'blue_identity_seal'})
    const targetMe = (await authed(u.target, 'GET', '/v1/me/verification')).json().data
    expect(targetMe).toMatchObject({status: 'verified', verifiedVia: 'trusted_verifier', verifiedByOrgId: orgId})
    const ownerProfile = (await app.inject({method: 'GET', url: `/v1/profiles/${u.orgOwner.handle}`})).json().data
    expect(ownerProfile.publicIdentity.trustedVerifier).toEqual({orgId, name: 'P19 Newsroom', mark: 'trusted_verifier_scallop', status: 'active'})
    // One active verification per account: no second grant, no application.
    expect((await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target.handle, type: 'person'})).statusCode).toBe(409)
    expect((await authed(u.target, 'POST', '/v1/me/verification/applications', {type: 'person'})).statusCode).toBe(409)
    // Public directory shows the org and the account it verified.
    const directory = (await app.inject({method: 'GET', url: '/v1/verification/trusted-verifiers'})).json().data.organisations
    expect(directory.find((org: any) => org.orgId === orgId)).toMatchObject({name: 'P19 Newsroom', verifiedCount: 1, mark: 'trusted_verifier_scallop'})
    const detail = (await app.inject({method: 'GET', url: `/v1/verification/trusted-verifiers/${orgId}`})).json().data
    expect(detail.verifiedAccounts.map((item: any) => item.handle)).toContain(u.target.handle)

    // A designated member can verify too; revocation rolls the status back.
    await authed(u.admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/members`, {handle: u.member.handle, role: 'verifier'})
    const granted2 = await authed(u.member, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target2.handle, type: 'organization'})
    expect(granted2.statusCode, granted2.body).toBe(201)
    const revoked = await authed(u.member, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications/${granted2.json().data.verificationId}/revoke`, {reason: 'Synthetic revocation'})
    expect(revoked.statusCode, revoked.body).toBe(200)
    expect(revoked.json().data.state).toBe('revoked')
    expect((await app.inject({method: 'GET', url: `/v1/profiles/${u.target2.handle}`})).json().data.isVerified).toBe(false)
    expect((await authed(u.member, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications/${granted2.json().data.verificationId}/revoke`, {reason: 'again'})).statusCode).toBe(409)

    // Suspend: scallop hides, grants stop, revocation still works.
    expect((await authed(u.admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/transitions`, {action: 'suspend', reason: 'Synthetic suspension'})).json().data.status).toBe('suspended')
    const suspendedOwner = (await app.inject({method: 'GET', url: `/v1/profiles/${u.orgOwner.handle}`})).json().data
    expect(suspendedOwner.publicIdentity.trustedVerifier).toMatchObject({status: 'suspended', mark: null})
    expect((await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications`, {handle: u.target2.handle, type: 'person'})).statusCode).toBe(409)
    const revokedWhileSuspended = await authed(u.orgOwner, 'POST', `/v1/verification/trusted-verifiers/${orgId}/verifications/${verificationId}/revoke`, {reason: 'Synthetic cleanup'})
    expect(revokedWhileSuspended.statusCode, revokedWhileSuspended.body).toBe(200)
    expect((await app.inject({method: 'GET', url: `/v1/profiles/${u.target.handle}`})).json().data.isVerified).toBe(false)
    expect((await authed(u.admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/transitions`, {action: 'reactivate'})).json().data.status).toBe('active')
    // Revoking the org ends it; the transition is terminal.
    expect((await authed(u.admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/transitions`, {action: 'revoke', reason: 'Synthetic shutdown'})).json().data.status).toBe('revoked')
    expect((await authed(u.admin, 'POST', `/v1/admin/qa/verification/trusted-verifiers/${orgId}/transitions`, {action: 'reactivate'})).statusCode).toBe(409)
  })

  it('records application provenance and keeps identity verification unpurchasable', async () => {
    const u = await users()
    const applied = await authed(u.plain, 'POST', '/v1/me/verification/applications', {type: 'person', statement: 'Synthetic P19 application'})
    expect(applied.statusCode, applied.body).toBe(201)
    const applicationId = applied.json().data.applications[0].applicationId
    await authed(u.admin, 'POST', `/v1/admin/qa/verification/applications/${applicationId}/transitions`, {action: 'start_review'})
    await authed(u.admin, 'POST', `/v1/admin/qa/verification/applications/${applicationId}/transitions`, {action: 'approve'})
    const me = (await authed(u.plain, 'GET', '/v1/me/verification')).json().data
    expect(me).toMatchObject({status: 'verified', verifiedVia: 'application', verifiedByOrgId: null})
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
