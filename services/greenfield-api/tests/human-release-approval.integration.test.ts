import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import Fastify from 'fastify'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import type {AppConfig} from '../src/config/index.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {registerHumanReleaseApprovalRoutes} from '../src/publisher/human-release-approval-routes.js'
import type {GreenfieldSessionService} from '../src/sessions/service.js'

const describeDb = process.env.MODULA_TEST_DATABASE_URL ? describe : describe.skip

describeDb('independent human release approval authority', () => {
  let migrator: ModulaDb
  let api: ModulaDb
  let human: ModulaDb
  let app: ReturnType<typeof Fastify>
  let humanId: string
  let andreiId: string
  let superuserUrl: string
  const handle = `human${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const email = `${handle}@example.test`
  const password = `test-${randomUUID()}`

  function runProvision(accountId: string) {
    const url = new URL(superuserUrl)
    const result = spawnSync('psql', ['-X', '-q', '-v', `approver_account_id=${accountId}`,
      '-v', `approver_handle=${handle}`, '-v', `approver_email=${email}`,
      '-f', new URL('../../../ops/security/provision-independent-release-approver.sql', import.meta.url).pathname], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PGHOST: url.hostname, PGPORT: url.port || '5432', PGDATABASE: url.pathname.slice(1),
        PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
        MODULA_RELEASE_APPROVER_HUMAN_PASSWORD: password,
      },
    })
    return {status: result.status, output: `${result.stdout}\n${result.stderr}`.replaceAll(password, '[redacted]')}
  }

  beforeAll(async () => {
    const migratorUrl = process.env.MODULA_TEST_DATABASE_URL
    const apiUrl = process.env.MODULA_API_DATABASE_URL
    superuserUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL ?? ''
    if (!migratorUrl || !apiUrl || !superuserUrl) throw new Error('Restricted database URLs are required')
    migrator = createDb(migratorUrl)
    api = createDb(apiUrl)
    humanId = randomUUID()
    const now = new Date()
    await migrator.insertInto('greenfield_accounts').values({account_id: humanId, primary_handle: handle,
      status: 'active', created_at: now, updated_at: now}).execute()
    await migrator.insertInto('greenfield_auth_identities').values({identity_id: randomUUID(), account_id: humanId,
      kind: 'email', identifier: email, verified_at: now, metadata: {}, created_at: now, updated_at: now}).execute()
    await migrator.insertInto('greenfield_authentication_methods').values({method_id: randomUUID(), account_id: humanId,
      method_type: 'totp', display_label: 'Disposable human approval proof', state: 'active', strength: 'strong',
      verified_at: now, last_used_at: null, created_at: now, updated_at: now, revoked_at: null, metadata: {}}).execute()
    andreiId = (await migrator.selectFrom('greenfield_accounts').select('account_id')
      .where('primary_handle', '=', 'modula.digital').executeTakeFirstOrThrow()).account_id

    const provision = runProvision(humanId)
    expect(provision.status, provision.output).toBe(0)
    const humanUrl = new URL(superuserUrl)
    humanUrl.username = 'r2_release_approver_human'
    humanUrl.password = password
    human = createDb(humanUrl.toString(), undefined, {max: 1})
    const config = {databaseUrl: apiUrl, releaseApproverHumanDatabaseUrl: humanUrl.toString(),
      releaseApproverHumanAccountId: humanId, signingGrantorAndreiDatabaseUrl: process.env.MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL,
      signingGrantorMuseDatabaseUrl: process.env.MODULA_SIGNING_GRANTOR_MUSE_DATABASE_URL} as AppConfig
    const sessions = {resolveAccess: async (token: string) => ({
      accountId: token === 'human' || token === 'stale' ? humanId : andreiId,
      recentAuthenticationAt: token === 'stale' ? null : new Date(),
      authenticationStrength: 'strong',
    })} as GreenfieldSessionService
    app = Fastify({logger: false})
    await registerHumanReleaseApprovalRoutes(app, api, config, sessions, {profileConfig: {}, writeConfig: {}})
    await app.ready()
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await Promise.all([migrator, api, human].filter(Boolean).map(db => db.destroy()))
  })

  it('binds one verified strong-authenticated account and refuses role or actor substitution', async () => {
    const bogus = `prj_${randomUUID()}`
    const expected = 'a'.repeat(64)
    const principal = await migrator.selectFrom('greenfield_publisher_release_authority_principals')
      .select(['account_id', 'active']).where('database_role', '=', 'r2_release_approver_human')
      .where('authority', '=', 'RELEASE_APPROVER').executeTakeFirstOrThrow()
    expect(principal).toMatchObject({account_id: humanId, active: true})
    expect((await migrator.selectFrom('greenfield_release_approver_principal_events').select('event_id')
      .where('database_role', '=', 'r2_release_approver_human').execute()).length).toBe(1)

    const noSession = await app.inject({method: 'GET', url: `/v1/admin/signing/approval-candidates/${bogus}`})
    expect(noSession.statusCode).toBe(401)
    const other = await app.inject({method: 'GET', url: `/v1/admin/signing/approval-candidates/${bogus}`,
      headers: {authorization: 'Bearer other'}})
    expect(other.statusCode).toBe(403)
    const humanRead = await app.inject({method: 'GET', url: `/v1/admin/signing/approval-candidates/${bogus}`,
      headers: {authorization: 'Bearer human'}})
    expect(humanRead.statusCode).toBe(404)
    const stale = await app.inject({method: 'POST', url: `/v1/admin/signing/approval-candidates/${bogus}/approve`,
      headers: {authorization: 'Bearer stale'}, payload: {candidateSha256: expected, evidenceReference: 'review:disposable'}})
    expect(stale.statusCode).toBe(401)
    expect(stale.json().error.code).toBe('STEP_UP_REQUIRED')
    const wrongActor = await sql`SELECT public.greenfield_release_approver_record_authenticated(
      ${andreiId}, ${bogus}, ${expected}, 'review:disposable')`.execute(human).then(() => null, error => error)
    expect(wrongActor).toMatchObject({code: '42501'})
    await expect(sql`SELECT public.greenfield_release_approver_record_authenticated(
      ${humanId}, ${bogus}, ${expected}, 'review:disposable')`.execute(api)).rejects.toMatchObject({code: '42501'})
    await expect(sql`INSERT INTO public.greenfield_release_approver_principal_events
      (database_role, account_id, event_type, actor_database_role)
      VALUES ('r2_release_approver_human', ${humanId}, 'BOUND', 'modula_api')`.execute(api))
      .rejects.toMatchObject({code: '42501'})
    const rolePrivilege = await sql<{allowed: boolean}>`SELECT pg_catalog.has_table_privilege(
      SESSION_USER::NAME, 'public.greenfield_publisher_release_jobs', 'INSERT,UPDATE,DELETE') AS allowed`.execute(human)
    expect(rolePrivilege.rows[0]?.allowed).toBe(false)
    const repeat = runProvision(humanId)
    expect(repeat.status, repeat.output).toBe(0)
    const deniedRebind = runProvision(andreiId)
    expect(deniedRebind.status).not.toBe(0)
    expect((await migrator.selectFrom('greenfield_release_approver_principal_events').select('event_id')
      .where('database_role', '=', 'r2_release_approver_human').execute()).length).toBe(1)
  }, 60_000)
})
