import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mainTransport, studioFixture, studioGitHub} from './helpers/studio-fixture.js'
import {buildStudioPackage, studioDigest} from '../src/publisher/studio-package.js'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {sql} from 'kysely'
import {symbols} from 'pino'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {createDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {DeveloperService} from '../src/developers/service.js'
import {GreenfieldEntitlementService} from '../src/entitlements/service.js'
import {GreenfieldPublisherSigningKeyService} from '../src/modules/release-signing.js'
import {PublisherReleaseJobProcessor} from '../src/publisher/release-job-processor.js'
import {PublisherReleaseJobRunner} from '../src/publisher/release-job-runner.js'
import {RestrictedPublisherPublicationAuthority} from '../src/publisher/restricted-publication-authority.js'
import {RestrictedPublisherReleaseApprover} from '../src/publisher/restricted-release-approver.js'
import {RestrictedPublisherSigningRunner} from '../src/publisher/restricted-signing-runner.js'
import {RestrictedPublisherTrustVerifier} from '../src/publisher/restricted-trust-verifier.js'
import {PublisherOnlineSigningIdentityService} from '../src/publisher/signing-identity-service.js'
import {DisposableEd25519SigningProvider} from '../src/publisher/signing-provider.js'
import {configureRegistryTestEnv, registerAccount} from './helpers/registry-fixtures.js'
import {
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  registerAuthorizedSigningIdentity,
  revokeAuthorizedSigningIdentity,
  setAuthorizedPublisherTrust,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'
import {
  BUILDER_TEST_COMMIT,
  BUILDER_TEST_MODULE_ID,
  BUILDER_TEST_NAMESPACE,
  BUILDER_TEST_PUBLISHER_ID,
  BUILDER_TEST_REPOSITORY,
  FixtureGithubSource,
  addFixtureRelease,
  newEd25519,
  recordingPublisher,
  type FixtureSigner,
} from './helpers/builder-release-fixture.js'

let databaseUrl = process.env.MODULA_TEST_DATABASE_URL
let adminDatabaseUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL ?? databaseUrl
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)

describeIfDb('BUILDER-01 publisher release console', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let setupDb: Awaited<ReturnType<typeof createDb>>
  let apiRoleDb: Awaited<ReturnType<typeof createDb>>
  let owner: {accountId: string; token: string}
  let otherPublisher: {accountId: string; token: string}
  let founderAdmin: {accountId: string; token: string}
  let studio: ReturnType<typeof studioGitHub>
  let source: FixtureGithubSource
  let runner: PublisherReleaseJobRunner
  let publisher: ReturnType<typeof recordingPublisher>
  let signer: FixtureSigner
  let onlineIdentityId: string
  let onlineGrantId: string
  let onlineSigningKeyId: string
  let onlineIdentityLifecycle: PublisherOnlineSigningIdentityService
  let authorityRoles: AuthorizedPublicationRoleFixture
  let authorityAdminPool: pg.Pool
  let isolatedMaintenanceUrl: string
  let isolatedDbName: string
  let offlineSigningIdentityId: string
  let approverDb: ReturnType<typeof createDb>
  let signingRunnerDb: ReturnType<typeof createDb>
  let trustVerifierDb: ReturnType<typeof createDb>
  let publicationAuthorityDb: ReturnType<typeof createDb>
  let releaseApprover: RestrictedPublisherReleaseApprover
  let restrictedSigningRunner: RestrictedPublisherSigningRunner
  let restrictedTrustVerifier: RestrictedPublisherTrustVerifier
  let restrictedPublicationAuthority: RestrictedPublisherPublicationAuthority
  const onlineSigningProvider = new DisposableEd25519SigningProvider({allowInsecureTestProvider: true})
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('Live network forbidden in BUILDER-01 fixture suite') })
  const requestLogs: string[] = []
  let logWrite: ReturnType<typeof vi.spyOn>
  let patch = 0
  const adminHandle = `bfounder${suffix}`.slice(0, 20)
  const nextPatch = () => ++patch

  const api = (token: string | null, method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({method, url, payload: payload as any, headers: {...(token ? {authorization: `Bearer ${token}`} : {}), ...headers}})

  const consoleCode = (response: {json: () => any}) => response.json().error?.details?.publisherConsoleCode

  async function createJob(tag: string, headers: Record<string, string> = {}) {
    const response = await api(owner.token, 'POST', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`, {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: tag}, headers)
    expect([200, 202], response.body).toContain(response.statusCode)
    return response
  }

  async function drain() {
    let guard = 0
    for (;;) {
      let worked = await runner.runOnce()
      const awaitingApproval = await db.selectFrom('greenfield_publisher_release_jobs')
        .select(['job_id', 'approval_candidate_sha256'])
        .where('state', '=', 'awaiting_approval')
        .where('created_by_account_id', '=', owner.accountId)
        .where('approval_candidate_sha256', 'is not', null)
        .orderBy('created_at')
        .executeTakeFirst()
      if (awaitingApproval?.approval_candidate_sha256) {
        const receipt = await releaseApprover.approve({
          jobId: awaitingApproval.job_id,
          candidateSha256: awaitingApproval.approval_candidate_sha256,
        })
        expect(receipt).toMatchObject({
          decisionSource: 'AUTOMATED_TEST_POLICY',
          independentHumanApprovalAttested: false,
        })
        worked = true
      }
      if (await restrictedSigningRunner.runOnce()) worked = true
      if (await restrictedTrustVerifier.runOnce()) worked = true
      if (await restrictedPublicationAuthority.runOnce()) worked = true
      if (!worked) return
      if (++guard > 100) throw new Error('authority-separated Publisher Console runtimes did not drain')
    }
  }

  async function getJob(jobId: string, token = owner.token) {
    const response = await api(token, 'GET', `/v1/publisher/release-jobs/${jobId}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json().data
  }

  async function validatedJob(options: Parameters<typeof addFixtureRelease>[2] = {signer}) {
    const release = addFixtureRelease(source, nextPatch(), options)
    const created = await createJob(release.tag)
    const jobId = created.json().data.jobId
    const validate = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/validate`)
    expect(validate.statusCode, validate.body).toBe(202)
    await drain()
    return {jobId, release, job: await getJob(jobId)}
  }

  beforeAll(async () => {
    // This suite creates fixed publisher/namespace fixtures and restricted
    // authority logins. Its own database prevents cross-suite collisions and
    // makes role assertions independent of unrelated migration suites.
    if (!databaseUrl || !adminDatabaseUrl) throw new Error('Disposable database URLs are required')
    const shared = new URL(databaseUrl)
    isolatedDbName = `${shared.pathname.slice(1)}_builder_${suffix}`
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(isolatedDbName)) throw new Error('Invalid disposable Builder database name')
    const adminUrl = new URL(adminDatabaseUrl)
    adminUrl.pathname = '/postgres'
    isolatedMaintenanceUrl = adminUrl.toString()
    const maintenance = new pg.Client({connectionString: isolatedMaintenanceUrl})
    await maintenance.connect()
    try {
      const ownerRole = decodeURIComponent(shared.username).replaceAll('"', '""')
      await maintenance.query(`CREATE DATABASE "${isolatedDbName}" OWNER "${ownerRole}"`)
    } finally { await maintenance.end() }
    shared.pathname = `/${isolatedDbName}`
    databaseUrl = shared.toString()
    adminUrl.pathname = `/${isolatedDbName}`
    adminDatabaseUrl = adminUrl.toString()
    configureRegistryTestEnv(databaseUrl, '4063')
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    setupDb = createDb(databaseUrl!, undefined, {max: 1, applicationName: 'builder-fixture-setup'})
    const apiRoleUrl = process.env.MODULA_API_DATABASE_URL
    if (!apiRoleUrl) throw new Error('MODULA_API_DATABASE_URL is required for product governance fixtures')
    const scopedApiUrl = new URL(apiRoleUrl)
    scopedApiUrl.pathname = `/${isolatedDbName}`
    apiRoleDb = createDb(scopedApiUrl.toString(), undefined, {max: 1, applicationName: 'builder-governance-requester'})
    source = new FixtureGithubSource()
    studio = studioGitHub(source)
    const bootstrapDb = createDb(databaseUrl!, undefined, {applicationName: 'builder-authority-bootstrap'})
    if (!adminDatabaseUrl) throw new Error('MODULA_TEST_DATABASE_ADMIN_URL is required for authority role fixtures')
    authorityAdminPool = new pg.Pool({connectionString: adminDatabaseUrl, max: 2, application_name: 'builder-authority-admin'})
    authorityRoles = await provisionAuthorizedPublicationRoles({
      adminPool: authorityAdminPool,
      targetDatabaseUrl: databaseUrl!,
      targetDb: bootstrapDb,
      suffix: `builder${suffix}`,
    })
    await bootstrapDb.destroy()
    approverDb = createDb(authorityRoles.urls.approver, undefined, {max: 1, applicationName: 'builder-release-approver'})
    signingRunnerDb = createDb(authorityRoles.urls.runner, undefined, {max: 1, applicationName: 'builder-signing-runner'})
    trustVerifierDb = createDb(authorityRoles.urls.trustVerifier, undefined, {max: 1, applicationName: 'builder-trust-verifier'})
    publicationAuthorityDb = createDb(authorityRoles.urls.publicationAuthority, undefined, {max: 1, applicationName: 'builder-publication-authority'})
    releaseApprover = new RestrictedPublisherReleaseApprover(approverDb, {
      policyId: 'test.publisher-console.disposable',
      evidenceReference: `test/publisher-console/${suffix}`,
      decisionSource: 'AUTOMATED_TEST_POLICY',
      environment: 'test',
    })
    restrictedSigningRunner = new RestrictedPublisherSigningRunner(signingRunnerDb, onlineSigningProvider, {workerId: `publisher-console-${suffix}`})
    restrictedTrustVerifier = new RestrictedPublisherTrustVerifier(trustVerifierDb)
    restrictedPublicationAuthority = new RestrictedPublisherPublicationAuthority(publicationAuthorityDb)
    const authorityConfig = loadConfig({
      ...process.env,
      MODULA_SIGNING_IDENTITY_AUTHORITY_DATABASE_URL: authorityRoles.urls.signingIdentityAuthority,
    })
    const created = await createServer(authorityConfig, {publisherConsole: {
      githubReleaseSource: source,
      studioTransport: studio.transport,
      // The app creates its pool; bind the recorder immediately after construction.
      publisher: (moduleId, version) => publisher(moduleId, version),
      signingProvider: onlineSigningProvider,
    }})
    app = created.app
    db = created.db
    // Capture the real Pino destination, including request child loggers, not just job logs.
    const logStream = (app.log as any)[symbols.streamSym]
    const write = logStream.write.bind(logStream)
    logWrite = vi.spyOn(logStream, 'write').mockImplementation((...args: any[]) => {
      requestLogs.push(String(args[0]))
      return write(...args)
    })
    await app.ready()
    owner = await registerAccount(app, `bowner-${suffix}@example.com`, `bowner${suffix}`.slice(0, 20), db)
    otherPublisher = await registerAccount(app, `bother-${suffix}@example.com`, `bother${suffix}`.slice(0, 20), db)
    founderAdmin = await registerAccount(app, `bfounder-${suffix}@example.com`, adminHandle, db)

    // Isolated reserved fixture identities (idempotent across runs on one disposable DB).
    const now = new Date()
    await setupDb.insertInto('greenfield_publishers').values({publisher_id: BUILDER_TEST_PUBLISHER_ID, display_name: 'Builder Test Publisher', website: null, status: 'verified', trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null})
      .onConflict(oc => oc.column('publisher_id').doNothing()).execute()
    await db.insertInto('greenfield_publisher_owners').values({publisher_owner_id: randomUUID(), publisher_id: BUILDER_TEST_PUBLISHER_ID, owner_type: 'ACCOUNT', account_id: owner.accountId, organisation_id: null, created_at: now}).execute()
    // This hardened suite requires an isolated disposable database; namespace claims are never reassigned by fixtures.
    await setupDb.insertInto('greenfield_publisher_namespaces').values({namespace: BUILDER_TEST_NAMESPACE,
      publisher_id: BUILDER_TEST_PUBLISHER_ID, verification_method: 'operatorReview',
      verification_evidence: {fixture: 'builder-01'}, verified_at: null, revoked_at: null, created_at: now}).execute()
    const trustActor = (await sql<{account_id: string}>`
      SELECT account_id FROM public.greenfield_publisher_release_authority_principals
      WHERE database_role = ${new URL(authorityRoles.urls.publisherTrustAuthority).username}
        AND authority = 'PUBLISHER_TRUST_AUTHORITY' AND active
    `.execute(setupDb)).rows[0]!.account_id
    const trust = createDb(authorityRoles.urls.publisherTrustAuthority, undefined, {max: 1, applicationName: 'builder-namespace-trust'})
    try {
      await sql`SELECT public.greenfield_namespace_authority_verify(${trustActor}, ${BUILDER_TEST_NAMESPACE},
        'Disposable builder namespace verification')`.execute(trust)
    } finally { await trust.destroy() }
    await db.insertInto('greenfield_developer_products').values({product_id: BUILDER_TEST_MODULE_ID, publisher_id: BUILDER_TEST_PUBLISHER_ID, owner_account_id: owner.accountId, owner_organisation_id: null, extension_id: null, kind: 'module', display_name: 'Builder Release Fixture', description: 'BUILDER-01 isolated test fixture', visibility: 'PRIVATE', state: 'DRAFT', created_at: now, updated_at: now} as never)
      .onConflict(oc => oc.column('product_id').doUpdateSet({
        publisher_id: BUILDER_TEST_PUBLISHER_ID, owner_account_id: owner.accountId, owner_organisation_id: null,
        state: 'DRAFT', updated_at: now,
      })).execute()
    await db.insertInto('greenfield_developer_source_connections').values({source_connection_id: randomUUID(), product_id: BUILDER_TEST_MODULE_ID, provider: 'github', repository: `https://github.com/${BUILDER_TEST_REPOSITORY}`, repository_id: null, default_branch: 'main', credential_ref: null, state: 'ACTIVE', created_by_account_id: owner.accountId, created_at: now, updated_at: now, revoked_at: null})
      .onConflict(oc => oc.columns(['product_id', 'provider', 'repository']).doNothing()).execute()
    // A second, unrelated publisher owned by another account.
    await new DeveloperService(db, loadConfig()).createPublisher(otherPublisher.accountId, {publisherId: `test.builder-b-${suffix}`, displayName: 'Other Publisher'})

    const keys = newEd25519()
    signer = {keyId: `builder-${suffix}-main`, privateKey: keys.privateKey}
    offlineSigningIdentityId = (await registerAuthorizedSigningIdentity({
      authorityUrl: authorityRoles.urls.signingIdentityAuthority,
      publisherId: BUILDER_TEST_PUBLISHER_ID,
      signingKeyId: signer.keyId,
      publicKeyPem: keys.publicKeyPem,
      providerKeyRef: `test/builder-${suffix}-offline`,
    })).identityId

    publisher = recordingPublisher(db)
    runner = created.publisherReleaseJobRunner!
    expect(runner).toBeDefined()
    // Drain any stale runner work from earlier runs of this suite.
    await db.updateTable('background_jobs').set({status: 'CANCELLED'} as never).where('dispatch_mode', '=', 'PUBLISHER_RELEASE_RUNNER' as never).where('status', 'in', ['QUEUED', 'RETRYING']).execute()
  })

  afterAll(async () => {
    if (db) {
      if (offlineSigningIdentityId) {
        await revokeAuthorizedSigningIdentity({
          authorityUrl: authorityRoles.urls.signingIdentityAuthority,
          identityId: offlineSigningIdentityId,
          reason: 'disposable Publisher Console fixture teardown',
        }).catch(() => undefined)
      }
      if (onlineIdentityId) {
        const now = new Date()
        await revokeAuthorizedSigningIdentity({
          authorityUrl: authorityRoles.urls.signingIdentityAuthority,
          identityId: onlineIdentityId,
          reason: 'disposable Publisher Console fixture teardown',
        }).catch(() => undefined)
        if (onlineGrantId) {
          const grantorUrl = authorityRoles.urls.signingGrantorAndrei
          const grantor = createDb(grantorUrl, undefined, {max: 1, applicationName: 'builder-grant-teardown'})
          try {
            const grantorActor = (await sql<{account_id: string}>`
              SELECT account_id FROM public.greenfield_publisher_release_authority_principals
              WHERE database_role = ${new URL(grantorUrl).username}
                AND authority = 'SIGNING_AUTHORIZATION_AUTHORITY' AND active
            `.execute(setupDb)).rows[0]!.account_id
            await sql`SELECT public.greenfield_signing_grant_change(${grantorActor}, ${onlineGrantId}, 'REVOKE',
              'Disposable builder signing fixture teardown')`.execute(grantor)
          } finally { await grantor.destroy() }
        }
      }
    }
    await app?.close()
    await db?.destroy()
    await setupDb?.destroy()
    await apiRoleDb?.destroy()
    await Promise.all([approverDb, signingRunnerDb, trustVerifierDb, publicationAuthorityDb].filter(Boolean).map(authorityDb => authorityDb.destroy()))
    if (authorityAdminPool && authorityRoles) await dropAuthorizedPublicationRoles(authorityAdminPool, authorityRoles)
    await authorityAdminPool?.end()
    if (isolatedMaintenanceUrl && isolatedDbName) {
      const maintenance = new pg.Client({connectionString: isolatedMaintenanceUrl})
      await maintenance.connect()
      try { await maintenance.query(`DROP DATABASE "${isolatedDbName}" WITH (FORCE)`) }
      finally { await maintenance.end() }
    }
    logWrite?.mockRestore()
    network.mockRestore()
  })

  describe('authentication and publisher-specific ownership', () => {
    it('requires an authenticated session', async () => {
      const response = await api(null, 'GET', '/v1/publisher/modules')
      expect(response.statusCode).toBe(401)
      expect(consoleCode(response)).toBe('UNAUTHENTICATED')
    })

    it('lists only modules the caller can publish and shows public key halves only', async () => {
      const mine = await api(owner.token, 'GET', '/v1/publisher/modules')
      expect(mine.statusCode, mine.body).toBe(200)
      expect(mine.json().data.map((m: any) => m.moduleId)).toContain(BUILDER_TEST_MODULE_ID)
      const theirs = await api(otherPublisher.token, 'GET', '/v1/publisher/modules')
      expect(theirs.json().data.map((m: any) => m.moduleId)).not.toContain(BUILDER_TEST_MODULE_ID)
      const detail = await api(owner.token, 'GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}`)
      expect(detail.statusCode, detail.body).toBe(200)
      expect(detail.json().data.sourceRepositories).toContain(BUILDER_TEST_REPOSITORY)
      expect(detail.json().data.signingKeys.some((k: any) => k.keyId === signer.keyId)).toBe(true)
      expect(detail.body).not.toMatch(/PRIVATE KEY/)
    })

    it('publisher B cannot read, create, validate, publish, cancel or resume publisher A jobs', async () => {
      const {jobId} = await validatedJob()
      for (const [method, url] of [
        ['GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}`],
        ['GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/versions`],
        ['GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`],
        ['GET', `/v1/publisher/release-jobs/${jobId}`],
        ['GET', `/v1/publisher/release-jobs/${jobId}/logs`],
        ['GET', `/v1/publisher/release-jobs/${jobId}/signing`],
        ['POST', `/v1/publisher/release-jobs/${jobId}/validate`],
        ['POST', `/v1/publisher/release-jobs/${jobId}/sign`],
        ['POST', `/v1/publisher/release-jobs/${jobId}/publish`],
        ['POST', `/v1/publisher/release-jobs/${jobId}/cancel`],
        ['POST', `/v1/publisher/release-jobs/${jobId}/resume`],
      ] as const) {
        const response = await api(otherPublisher.token, method, url, method === 'POST' ? {} : undefined)
        expect(response.statusCode, `${method} ${url} ${response.body}`).toBe(403)
        expect(consoleCode(response)).toBe('FORBIDDEN_NOT_PUBLISHER')
      }
      const create = await api(otherPublisher.token, 'POST', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`, {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: 'x-v1'})
      expect(create.statusCode).toBe(403)
      expect((await getJob(jobId)).state).toBe('ready_for_review')
    })

    it('a founder admin handle that is not a publisher owner/org role is rejected on this path', async () => {
      expect(loadConfig().adminHandles).toContain(adminHandle) // genuinely an admin-handle account
      const {jobId} = await validatedJob()
      const list = await api(founderAdmin.token, 'GET', '/v1/publisher/modules')
      expect(list.statusCode).toBe(200)
      expect(list.json().data).toEqual([])
      for (const [method, url] of [
        ['GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}`],
        ['POST', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`],
        ['GET', `/v1/publisher/release-jobs/${jobId}`],
        ['POST', `/v1/publisher/release-jobs/${jobId}/publish`],
      ] as const) {
        const body = url.endsWith('/publish') ? {permissionChangeAcknowledged: true} : {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: 'x'}
        const response = await api(founderAdmin.token, method, url, method === 'POST' ? body : undefined)
        expect(response.statusCode, `${method} ${url} ${response.body}`).toBe(403)
        expect(consoleCode(response)).toBe('FORBIDDEN_NOT_PUBLISHER')
      }
      expect((await getJob(jobId)).state).toBe('ready_for_review')
    })

    it('unknown jobs and modules are 404', async () => {
      expect(consoleCode(await api(owner.token, 'GET', `/v1/publisher/release-jobs/prj_${randomUUID()}`))).toBe('JOB_NOT_FOUND')
      expect(consoleCode(await api(owner.token, 'GET', `/v1/publisher/modules/test.nowhere.${suffix}`))).toBe('MODULE_NOT_FOUND')
    })

    it('refuses a source repository that is not registered for the module', async () => {
      const response = await api(owner.token, 'POST', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`, {sourceRepository: 'someone-else/repo', releaseTag: 'v1.0.0'})
      expect(response.statusCode).toBe(400)
      expect(consoleCode(response)).toBe('INVALID_SOURCE_RELEASE')
    })
  })

  describe('write body allowlists', () => {
    const syntheticValue = 'TEST_SYNTHETIC_PRIVATE_KEY_DO_NOT_USE'
    const createPath = `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`

    function rejected(response: Awaited<ReturnType<typeof api>>, fields: string[]) {
      expect(response.statusCode, response.body).toBe(400)
      expect(response.json()).toMatchObject({ok: false, error: {code: 'VALIDATION_FAILED', details: {publisherConsoleCode: 'INVALID_REQUEST', fields}}})
      expect(response.body).not.toContain(syntheticValue)
      expect(requestLogs.length).toBeGreaterThan(0)
      expect(requestLogs.join('')).not.toContain(syntheticValue)
    }

    it('rejects synthetic privateKey before create, idempotency or natural-key replay; valid two-field create is 202', async () => {
      const release = addFixtureRelease(source, nextPatch(), {signer})
      const body = {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: release.tag}
      const headers = {'idempotency-key': `unknown-keys-${suffix}`}
      const bad = {...body, privateKey: syntheticValue}
      rejected(await api(owner.token, 'POST', createPath, bad, headers), ['privateKey'])
      expect(await db.selectFrom('greenfield_publisher_release_jobs').select('job_id').where('module_id', '=', BUILDER_TEST_MODULE_ID).where('release_tag', '=', release.tag).execute()).toHaveLength(0)
      const valid = await api(owner.token, 'POST', createPath, body, headers)
      expect(valid.statusCode, valid.body).toBe(202)
      const jobId = valid.json().data.jobId
      // Neither replay route may bypass body rejection.
      rejected(await api(owner.token, 'POST', createPath, bad, headers), ['privateKey'])
      rejected(await api(owner.token, 'POST', createPath, bad), ['privateKey'])
      for (const fields of [['signingKey'], ['secret'], ['syntheticExtra'], ['privateKey', 'signingKey', 'secret']]) {
        rejected(await api(owner.token, 'POST', createPath, {...body, ...Object.fromEntries(fields.map(field => [field, syntheticValue]))}), fields)
      }
      // Unknown fields also take precedence over malformed/missing source fields.
      rejected(await api(owner.token, 'POST', createPath, {privateKey: syntheticValue}), ['privateKey'])
      const logs = await api(owner.token, 'GET', `/v1/publisher/release-jobs/${jobId}/logs`)
      expect(logs.statusCode).toBe(200)
      expect(logs.body).not.toContain(syntheticValue)
      expect(JSON.stringify(await db.selectFrom('greenfield_publisher_release_jobs').selectAll().where('job_id', '=', jobId).executeTakeFirst())).not.toContain(syntheticValue)
      expect((await getJob(jobId)).state).toBe('created')
    })

    it.each(['validate', 'cancel', 'resume'])('%s rejects every extra field before state processing without logging values', async action => {
      const release = addFixtureRelease(source, nextPatch(), {signer})
      const jobId = (await createJob(release.tag)).json().data.jobId
      const url = `/v1/publisher/release-jobs/${jobId}/${action}`
      rejected(await api(owner.token, 'POST', url, {syntheticExtra: syntheticValue}), ['syntheticExtra'])
      rejected(await api(owner.token, 'POST', `/v1/publisher/release-jobs/prj_${randomUUID()}/${action}`, {syntheticExtra: syntheticValue}), ['syntheticExtra'])
      expect((await getJob(jobId)).state).toBe('created')
      expect(await db.selectFrom('background_jobs').select('id').where('trace_id', '=', jobId).execute()).toHaveLength(0)
      const logs = await api(owner.token, 'GET', `/v1/publisher/release-jobs/${jobId}/logs`)
      expect(logs.body).not.toContain(syntheticValue)
    })

    it.each([undefined, {}])('validate/cancel/resume accept omitted body or empty object (%j)', async body => {
      const release = addFixtureRelease(source, nextPatch(), {signer})
      const jobId = (await createJob(release.tag)).json().data.jobId
      const path = `/v1/publisher/release-jobs/${jobId}`
      expect((await api(owner.token, 'POST', `${path}/validate`, body)).statusCode).toBe(202)
      await drain()
      expect((await api(owner.token, 'POST', `${path}/cancel`, body)).statusCode).toBe(200)
      const resumed = await api(owner.token, 'POST', `${path}/resume`, body)
      expect(resumed.statusCode, resumed.body).toBe(202)
      expect(resumed.json().data.state).toBe('ready_for_review')
    })

    it('all write bodies must be non-array objects', async () => {
      for (const url of [createPath, ...['validate', 'publish', 'cancel', 'resume'].map(action => `/v1/publisher/release-jobs/prj_${randomUUID()}/${action}`)]) {
        for (const body of [[], 'synthetic', 42, true, null]) {
          const response = await api(owner.token, 'POST', url, JSON.stringify(body), {'content-type': 'application/json'})
          expect(response.statusCode, response.body).toBe(400)
          expect(consoleCode(response)).toBe('INVALID_REQUEST')
          expect(response.json().error.message).toBe('Body must be an object')
        }
      }
    })

    it('missing or malformed allowed create fields remain INVALID_SOURCE_RELEASE', async () => {
      for (const body of [{}, {sourceRepository: BUILDER_TEST_REPOSITORY}, {releaseTag: 'v1.0.0'}, {sourceRepository: 42, releaseTag: 'v1.0.0'}, {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: false}]) {
        const response = await api(owner.token, 'POST', createPath, body)
        expect(response.statusCode, response.body).toBe(400)
        expect(consoleCode(response)).toBe('INVALID_SOURCE_RELEASE')
      }
    })

    it('publish still rejects synthetic privateKey and preserves its accepted field', async () => {
      const {jobId} = await validatedJob()
      rejected(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {permissionChangeAcknowledged: true, privateKey: syntheticValue}), ['privateKey'])
      expect((await getJob(jobId)).state).toBe('ready_for_review')
      const logs = await api(owner.token, 'GET', `/v1/publisher/release-jobs/${jobId}/logs`)
      expect(logs.body).not.toContain(syntheticValue)
    })
  })

  describe('asynchronous lifecycle', () => {
    it('injected HTTP create/validate never download in-request; the app runner validates and uses the recording publisher', async () => {
      const release = addFixtureRelease(source, nextPatch(), {signer})
      const downloadsBefore = source.downloads.length
      const created = await createJob(release.tag)
      expect(created.statusCode).toBe(202)
      expect(created.json().data).toMatchObject({state: 'created', moduleId: BUILDER_TEST_MODULE_ID, publisherId: BUILDER_TEST_PUBLISHER_ID, releaseTag: release.tag})
      const jobId = created.json().data.jobId
      const validate = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/validate`)
      expect(validate.statusCode).toBe(202)
      expect(validate.json().data.state).toBe('fetching')
      expect(source.downloads.length).toBe(downloadsBefore)
      const queued = await db.selectFrom('background_jobs').select(['job_type', 'dispatch_mode', 'status']).where('trace_id', '=', jobId).execute()
      expect(queued).toEqual([{job_type: 'publisher.release-job.validate', dispatch_mode: 'PUBLISHER_RELEASE_RUNNER', status: 'QUEUED'}])

      await drain()
      expect(source.downloads.length).toBeGreaterThan(downloadsBefore)
      expect(network).not.toHaveBeenCalled()
      const job = await getJob(jobId)
      expect(job.state).toBe('ready_for_review')
      expect(job.sourceCommit).toBe(BUILDER_TEST_COMMIT)
      expect(job.version).toBe(release.version)
      expect(job.artifactSha256).toBe(release.packageSha256)
      expect(job.preview).toMatchObject({identity: {moduleId: BUILDER_TEST_MODULE_ID, publisherId: BUILDER_TEST_PUBLISHER_ID}, version: release.version, commit: BUILDER_TEST_COMMIT, releaseTag: release.tag, digests: {package: release.packageSha256}})
      expect(job.signature).toMatchObject({state: 'verified', keyId: signer.keyId, algorithm: 'Ed25519'})
      expect(job.validation.passed).toBe(true)
      expect(job.validation.checks.every((c: any) => c.status === 'passed' || c.status === 'skipped')).toBe(true)
      expect(job.permissionDelta).toMatchObject({reviewRequired: false})
      expect(job.logSummary.length).toBeGreaterThan(0)
      expect(job.actions).toMatchObject({canPublish: true, canResume: false})
      expect(job.releaseId).toBeTruthy()
      const registry = await db.selectFrom('greenfield_module_releases').select(['release_state']).where('release_id', '=', job.releaseId).executeTakeFirstOrThrow()
      expect(registry.release_state).toBe('verified')

      const publish = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {})
      expect(publish.statusCode, publish.body).toBe(202)
      expect(publish.json().data.state).toBe('publishing')
      expect(publisher.calls.filter(c => c.version === release.version)).toHaveLength(0)
      await drain()
      const done = await getJob(jobId)
      expect(done.state).toBe('published')
      // Publication is now completed by the restricted database authority;
      // the legacy in-process publisher callback must never run.
      expect(publisher.calls.filter(c => c.version === release.version)).toHaveLength(0)
      // Restricted publication atomically materializes registry availability.
      const catalogue = await db.selectFrom('greenfield_extension_catalogue').select(['extension_id']).where('extension_id', '=', BUILDER_TEST_MODULE_ID).executeTakeFirst()
      expect(catalogue).toEqual({extension_id: BUILDER_TEST_MODULE_ID})
      expect((await db.selectFrom('greenfield_module_releases').select('release_state').where('release_id', '=', job.releaseId).executeTakeFirstOrThrow()).release_state).toBe('published')
      expect(network).not.toHaveBeenCalled()

      const logs = await api(owner.token, 'GET', `/v1/publisher/release-jobs/${jobId}/logs`)
      expect(logs.json().data.entries.map((e: any) => e.step)).toEqual(expect.arrayContaining(['create', 'validate', 'fetch', 'approval', 'publish']))
      const history = await api(owner.token, 'GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`)
      expect(history.json().data.map((j: any) => j.jobId)).toContain(jobId)
      // Published is terminal.
      expect(consoleCode(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/cancel`))).toBe('CANCEL_NOT_ALLOWED')
      expect(consoleCode(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/resume`))).toBe('RESUME_NOT_ALLOWED')
      await expect(db.updateTable('greenfield_publisher_release_jobs').set({state: 'cancelled', cancelled_at: new Date()} as never).where('job_id', '=', jobId).execute()).rejects.toThrow(/terminal/)
    })

    it('lists injected GitHub releases over HTTP as metadata only, with no network', async () => {
      const release = addFixtureRelease(source, nextPatch(), {signer})
      const before = source.downloads.length
      const response = await api(owner.token, 'GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/github-releases`)
      expect(response.statusCode, response.body).toBe(200)
      const releases = response.json().data
      expect(releases.some((r: any) => r.releaseTag === release.tag)).toBe(true)
      expect(releases.every((r: any) => r.repository === BUILDER_TEST_REPOSITORY && r.valid && r.hasProvenance)).toBe(true)
      expect(source.downloads.length).toBe(before)
      const forbidden = await api(otherPublisher.token, 'GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/github-releases`)
      expect(consoleCode(forbidden)).toBe('FORBIDDEN_NOT_PUBLISHER')
      expect(network).not.toHaveBeenCalled()
    })

    it('does not construct an in-process runner when test hooks are omitted', async () => {
      const productionShape = await createServer(loadConfig())
      try {
        expect(productionShape.publisherReleaseJobRunner).toBeUndefined()
        expect(network).not.toHaveBeenCalled()
      } finally {
        await productionShape.app.close()
        await productionShape.db.destroy()
      }
    })
  })

  describe('signatures on the trusted path', () => {
    it('an unsigned release awaits the restricted signer and cannot be published', async () => {
      const {jobId, release, job} = await validatedJob({signer: null})
      expect(job.state).toBe('ready_for_signing')
      expect(job.signature.state).toBe('pending')
      expect(job.releaseId).toBeTruthy()
      const publish = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {permissionChangeAcknowledged: true})
      expect(publish.statusCode).toBe(409)
      expect(consoleCode(publish)).toBe('INVALID_JOB_STATE')
      expect((await getJob(jobId)).state).toBe('ready_for_signing')
      expect(await db.selectFrom('greenfield_module_releases').select('release_id').where('module_id', '=', BUILDER_TEST_MODULE_ID).where('version', '=', release.version).executeTakeFirst()).toBeDefined()
      expect(publisher.calls.some(c => c.version === release.version)).toBe(false)
    })

    it('an invalid signature stops at signature_invalid and cannot be published', async () => {
      const {jobId, release, job} = await validatedJob({signer, tamperSignedArtifact: true})
      expect(job.state).toBe('signature_invalid')
      expect(job.signature.state).toBe('invalid')
      const publish = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {})
      expect(consoleCode(publish)).toBe('SIGNATURE_INVALID')
      expect((await getJob(jobId)).state).toBe('signature_invalid')
      expect(publisher.calls.some(c => c.version === release.version)).toBe(false)
    })

    it('a signature by an unknown key is invalid', async () => {
      const stranger = newEd25519()
      const {job} = await validatedJob({signer: {keyId: `builder-${suffix}-unregistered`, privateKey: stranger.privateKey}})
      expect(job.state).toBe('signature_invalid')
      expect(job.signature.state).toBe('unknownKey')
    })

  })

  describe('validation and permission review gates', () => {
    it('failed validation cannot transition to published', async () => {
      const base = (await import('./helpers/registry-fixtures.js')).adapterManifest('x.y', '1.0.0')
      const {jobId, release, job} = await validatedJob({signer, manifestOverrides: {compatibility: {...base.compatibility, protocolVersions: ['greenfield.v999']}} as any})
      expect(job.state).toBe('validation_failed')
      expect(job.validation.passed).toBe(false)
      expect(job.validation.checks.find((c: any) => c.id === 'compatibility').status).toBe('failed')
      const publish = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {permissionChangeAcknowledged: true})
      expect(publish.statusCode).toBe(409)
      expect(consoleCode(publish)).toBe('VALIDATION_FAILED')
      // Even a direct runner publish call is a no-op unless the job is in publishing.
      const processor = new PublisherReleaseJobProcessor(db, {source, config: loadConfig(), publish: publisher})
      expect(await processor.publish(jobId)).toBe('validation_failed')
      expect((await getJob(jobId)).state).toBe('validation_failed')
      expect(publisher.calls.some(c => c.version === release.version)).toBe(false)
    })

    it('a permission change requires permissionChangeAcknowledged, and no other field name is accepted', async () => {
      const {jobId, job} = await validatedJob({signer, permissions: [{permission: 'jobs:create', reason: 'Schedules fixture work', risk: 'high'}] as any})
      expect(job.state).toBe('ready_for_review')
      expect(job.permissionDelta.reviewRequired).toBe(true)
      expect(job.permissionDelta.added.map((p: any) => p.permission)).toEqual(['jobs:create'])
      const missing = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {})
      expect(missing.statusCode).toBe(409)
      expect(consoleCode(missing)).toBe('PERMISSION_EXPANSION_UNACKNOWLEDGED')
      for (const wrong of [{acknowledgePermissionExpansion: true}, {acknowledgePermissionChanges: true}]) {
        const response = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, wrong)
        expect(response.statusCode).toBe(400)
        expect(consoleCode(response)).toBe('INVALID_REQUEST')
      }
      expect((await getJob(jobId)).state).toBe('ready_for_review')
      const ok = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {permissionChangeAcknowledged: true})
      expect(ok.statusCode, ok.body).toBe(202)
      expect(ok.json().data).toMatchObject({state: 'publishing', permissionChangeAcknowledged: true})
      await drain()
      expect((await getJob(jobId)).state).toBe('published')
    })
  })

  describe('idempotency and concurrency', () => {
    it('the same natural key or Idempotency-Key returns the existing job', async () => {
      const release = addFixtureRelease(source, nextPatch(), {signer})
      const key = `idem-${suffix}`
      const first = await createJob(release.tag, {'idempotency-key': key})
      expect(first.statusCode).toBe(202)
      const again = await createJob(release.tag, {'idempotency-key': key})
      expect(again.statusCode).toBe(200)
      expect(again.json().data.jobId).toBe(first.json().data.jobId)
      const natural = await createJob(release.tag)
      expect(natural.json().data.jobId).toBe(first.json().data.jobId)
      const other = addFixtureRelease(source, nextPatch(), {signer})
      const reuse = await api(owner.token, 'POST', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`, {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: other.tag}, {'idempotency-key': key})
      expect(reuse.statusCode).toBe(409)
      expect(consoleCode(reuse)).toBe('IDEMPOTENCY_KEY_CONFLICT')
      const parallel = await Promise.all([1, 2, 3].map(() => api(owner.token, 'POST', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/release-jobs`, {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: other.tag})))
      expect(new Set(parallel.map(r => r.json().data.jobId)).size).toBe(1)
      const rows = await db.selectFrom('greenfield_publisher_release_jobs').select('job_id').where('module_id', '=', BUILDER_TEST_MODULE_ID).where('release_tag', '=', other.tag).execute()
      expect(rows).toHaveLength(1)
      // Concurrent validate requests enqueue one unit of work.
      const jobId = parallel[0]!.json().data.jobId
      await Promise.all([1, 2, 3].map(() => api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/validate`)))
      const work = await db.selectFrom('background_jobs').select('id').where('trace_id', '=', jobId).execute()
      expect(work).toHaveLength(1)
      await drain()
    })

    it('two in-flight jobs for the same moduleId@version: the second is conflicted', async () => {
      const patchNo = nextPatch()
      const first = await (async () => {
        const release = addFixtureRelease(source, patchNo, {signer})
        const created = await createJob(release.tag)
        await api(owner.token, 'POST', `/v1/publisher/release-jobs/${created.json().data.jobId}/validate`)
        await drain()
        return created.json().data.jobId as string
      })()
      expect((await getJob(first)).state).toBe('ready_for_review')
      const twin = addFixtureRelease(source, patchNo, {signer, tagSuffix: '-twin'})
      const created = await createJob(twin.tag)
      const second = created.json().data.jobId
      await api(owner.token, 'POST', `/v1/publisher/release-jobs/${second}/validate`)
      await drain()
      const job = await getJob(second)
      expect(job.state).toBe('conflicted')
      expect(['JOB_IN_FLIGHT', 'VERSION_CONFLICT']).toContain(job.error.code)
      expect(consoleCode(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${second}/publish`, {}))).toBe('INVALID_JOB_STATE')
      expect(consoleCode(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${second}/resume`))).toBe('RESUME_NOT_ALLOWED')
      expect(consoleCode(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${second}/cancel`))).toBe('CANCEL_NOT_ALLOWED')
      // The schema itself refuses a second in-flight row for the same version.
      await expect(db.updateTable('greenfield_publisher_release_jobs').set({state: 'ready_for_review', version: (await getJob(first)).version} as never).where('job_id', '=', second).execute()).rejects.toThrow(/duplicate key/)
    })
  })

  describe('cancel and resume', () => {
    it('resume from cancelled-at-created re-runs validation from fetching via the runner (fetchVerified not skipped)', async () => {
      const release = addFixtureRelease(source, nextPatch(), {signer})
      const jobId = (await createJob(release.tag)).json().data.jobId
      const cancelled = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/cancel`)
      expect(cancelled.json().data).toMatchObject({state: 'cancelled', cancelledFromState: 'created', actions: {canResume: true}})
      const downloads = source.downloads.length
      const resumed = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/resume`)
      expect(resumed.statusCode, resumed.body).toBe(202)
      expect(resumed.json().data.state).toBe('fetching')
      expect(source.downloads.length).toBe(downloads)
      expect(await db.selectFrom('background_jobs').select('job_type').where('trace_id', '=', jobId).execute()).toEqual([{job_type: 'publisher.release-job.validate'}])
      await drain()
      expect(source.downloads.length).toBeGreaterThan(downloads)
      expect((await getJob(jobId)).state).toBe('ready_for_review')
    })

    it('resume from cancelled-at-ready_for_review or publishing returns to ready_for_review without publishing', async () => {
      const {jobId, release} = await validatedJob()
      await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/cancel`)
      const resumed = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/resume`)
      expect(resumed.json().data.state).toBe('ready_for_review')

      const publish = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {})
      expect(publish.json().data.state).toBe('publishing')
      const cancel = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/cancel`)
      expect(cancel.json().data).toMatchObject({state: 'cancelled', cancelledFromState: 'publishing'})
      await drain() // queued publish work finds the job cancelled and does nothing
      expect(publisher.calls.some(c => c.version === release.version)).toBe(false)
      const back = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/resume`)
      expect(back.statusCode, back.body).toBe(202)
      expect(back.json().data).toMatchObject({state: 'ready_for_review', permissionChangeAcknowledged: false})
      await drain()
      expect((await getJob(jobId)).state).toBe('ready_for_review')
      expect(publisher.calls.some(c => c.version === release.version)).toBe(false)
    })

    it('an approved unsigned candidate resumes to restricted signing', async () => {
      const {jobId} = await validatedJob({signer: null})
      expect(consoleCode(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/resume`))).toBe('RESUME_NOT_ALLOWED')
      await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/cancel`)
      const resumed = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/resume`)
      expect(resumed.statusCode).toBe(202)
      expect(resumed.json().data.state).toBe('ready_for_signing')
      const revalidate = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/validate`)
      expect(revalidate.statusCode).toBe(409)
      expect(consoleCode(revalidate)).toBe('INVALID_JOB_STATE')
      expect((await getJob(jobId)).state).toBe('ready_for_signing')
    })

    it('a cancelled job cannot be forged into published state by an ordinary database client', async () => {
      const patchNo = nextPatch()
      const release = addFixtureRelease(source, patchNo, {signer})
      const cancelledJob = (await createJob(release.tag)).json().data.jobId
      await api(owner.token, 'POST', `/v1/publisher/release-jobs/${cancelledJob}/validate`)
      await drain()
      await api(owner.token, 'POST', `/v1/publisher/release-jobs/${cancelledJob}/cancel`)
      // Publication is an authority-only transition even for the test owner.
      const job = await getJob(cancelledJob)
      await expect(db.updateTable('greenfield_module_releases').set({release_state: 'published', published_at: new Date()}).where('release_id', '=', job.releaseId).execute()).rejects.toThrow(/publication authority/)
      expect((await getJob(cancelledJob)).state).toBe('cancelled')
    })

    it('a revoked key cannot publish, before validation or between review and publication', async () => {
      const late = await validatedJob({signer})
      expect(late.job.state).toBe('ready_for_review')
      await revokeAuthorizedSigningIdentity({
        authorityUrl: authorityRoles.urls.signingIdentityAuthority,
        identityId: offlineSigningIdentityId,
        reason: 'compromised disposable test key',
      })
      offlineSigningIdentityId = ''

      const early = await validatedJob({signer})
      expect(early.job.state).toBe('signature_invalid')
      expect(early.job.signature.state).toBe('revokedKey')
      expect(consoleCode(await api(owner.token, 'POST', `/v1/publisher/release-jobs/${early.jobId}/publish`, {}))).toBe('SIGNATURE_REVOKED')

      const publish = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${late.jobId}/publish`, {})
      expect(publish.statusCode).toBe(202)
      await drain()
      const after = await getJob(late.jobId)
      expect(after.state).toBe('publishing')
      expect(after.error.code).toBe('PUBLICATION_RETRY')
      expect(await setupDb.selectFrom('greenfield_publication_failure_events').select('disposition').where('release_job_id', '=', late.jobId).execute()).toContainEqual({disposition: 'RETRYING'})
      expect(publisher.calls.some(c => c.version === late.release.version)).toBe(false)
    })
  })

  describe('publisher-scoped online signing', () => {
    beforeAll(async () => {
      const now = new Date()
      // The database permits one active PUBLISHER identity per publisher. The
      // provenance-signature fixture above is retired before this distinct
      // online-provider lifecycle begins.
      if (offlineSigningIdentityId) {
        await revokeAuthorizedSigningIdentity({
          authorityUrl: authorityRoles.urls.signingIdentityAuthority,
          identityId: offlineSigningIdentityId,
          reason: 'retired before disposable online signing lifecycle tests',
        })
        offlineSigningIdentityId = ''
      }
      onlineIdentityId = `psi_${randomUUID()}`
      onlineSigningKeyId = `builder-${suffix}-online-1`
      const providerKeyRef = `test/builder-${suffix}-online-1`
      onlineSigningProvider.createIdentity({providerKeyRef})
      await db.insertInto('greenfield_developer_profiles').values({
        account_id: owner.accountId, display_name: 'Builder Signing Fixture', biography: '', website: null,
        status: 'ACTIVE', created_at: now, updated_at: now,
      }).onConflict(oc => oc.column('account_id').doUpdateSet({status: 'ACTIVE', updated_at: now})).execute()
      await db.insertInto('greenfield_developer_programme_memberships').values({
        programme_membership_id: randomUUID(), account_id: owner.accountId, organisation_id: null, state: 'PENDING',
        state_reason: null, started_at: null, ended_at: null, created_at: now, updated_at: now,
      }).onConflict(oc => oc.columns(['account_id', 'organisation_id']).doNothing()).execute()
      const trustUrl = authorityRoles.urls.publisherTrustAuthority
      const trust = createDb(trustUrl, undefined, {max: 1, applicationName: 'builder-online-trust'})
      const trustActor = (await sql<{account_id: string}>`
        SELECT account_id FROM public.greenfield_publisher_release_authority_principals
        WHERE database_role = ${new URL(trustUrl).username} AND authority = 'PUBLISHER_TRUST_AUTHORITY' AND active
      `.execute(setupDb)).rows[0]!.account_id
      try {
        await sql`SELECT public.greenfield_programme_authority_set(${trustActor}, ${owner.accountId}, 'ACTIVE',
          'Disposable builder membership approval')`.execute(trust)
        const products = [BUILDER_TEST_MODULE_ID]
        const developer = new DeveloperService(db, loadConfig())
        for (const suffix of ['-panel', '-main-module', '-main-panel']) {
          const kind = suffix.endsWith('panel') ? 'panel' : 'module'
          const product = await developer.createProduct(owner.accountId, {
            productId: BUILDER_TEST_MODULE_ID + suffix, publisherId: BUILDER_TEST_PUBLISHER_ID,
            kind, displayName: 'Packing ' + kind, visibility: 'BETA',
          })
          await developer.connectSource(owner.accountId, product.productId, {
            provider: 'github', repository: 'https://github.com/' + BUILDER_TEST_REPOSITORY,
          })
          products.push(product.productId)
        }
        for (const productId of products) {
          const source = await db.selectFrom('greenfield_developer_source_connections')
            .select(['source_connection_id', 'product_id', 'repository', 'default_branch', 'signing_challenge'])
            .where('product_id', '=', productId).executeTakeFirstOrThrow()
          await sql`SELECT public.greenfield_source_authority_verify(${trustActor}, ${source.source_connection_id},
            ${JSON.stringify({sourceConnectionId: source.source_connection_id, productId: source.product_id,
              sourceBranch: source.default_branch, repository: source.repository,
              repositoryId: '7654321', commit: BUILDER_TEST_COMMIT,
              challenge: source.signing_challenge, proofPath: '.well-known/modula-signing-source.json'})}::jsonb,
            'Disposable builder repository control review')`.execute(trust)
          const activation = await sql<{request_id: string}>`SELECT public.greenfield_product_governance_request(
            ${productId}, ${owner.accountId}, 'ACTIVATE', NULL,
            'Disposable builder owner activation request') AS request_id`.execute(apiRoleDb)
          await sql`SELECT public.greenfield_product_governance_decide(${trustActor}, ${activation.rows[0]!.request_id}, TRUE,
            'Disposable builder independent activation')`.execute(trust)
        }
      } finally { await trust.destroy() }
      onlineIdentityLifecycle = new PublisherOnlineSigningIdentityService(db, {
        ...loadConfig(), signingIdentityAuthorityDatabaseUrl: authorityRoles.urls.signingIdentityAuthority,
      }, onlineSigningProvider)
      const registeredIdentity = await onlineIdentityLifecycle.register({
        actorAccountId: founderAdmin.accountId,
        publisherId: BUILDER_TEST_PUBLISHER_ID,
        signingKeyId: onlineSigningKeyId,
        providerKeyRef,
        purpose: 'PUBLISHER',
        firstPartyAuthorized: false,
        validFrom: new Date(now.getTime() - 60_000),
        validUntil: new Date(now.getTime() + 24 * 60 * 60_000),
      })
      onlineIdentityId = registeredIdentity.identityId
      const grantorUrl = authorityRoles.urls.signingGrantorAndrei
      const grantor = createDb(grantorUrl, undefined, {max: 1, applicationName: 'builder-online-grantor'})
      try {
        const grantorActor = (await sql<{account_id: string}>`
          SELECT account_id FROM public.greenfield_publisher_release_authority_principals
          WHERE database_role = ${new URL(grantorUrl).username}
            AND authority = 'SIGNING_AUTHORIZATION_AUTHORITY' AND active
        `.execute(setupDb)).rows[0]!.account_id
        onlineGrantId = (await sql<{grant_id: string}>`SELECT public.greenfield_signing_grant_issue(
          ${grantorActor}, ${BUILDER_TEST_PUBLISHER_ID}, ${owner.accountId}, FALSE, TRUE,
          'Disposable builder first probationary grant') AS grant_id`.execute(grantor)).rows[0]!.grant_id
        // Test-only clock travel; standard authorization still comes from the real function.
        await setupDb.updateTable('greenfield_publisher_signing_grants').set({
          valid_from: new Date(now.getTime() - 31 * 86400_000),
          valid_until: new Date(now.getTime() - 86400_000),
        }).where('grant_id', '=', onlineGrantId).execute()
        onlineGrantId = (await sql<{grant_id: string}>`SELECT public.greenfield_signing_grant_issue(
          ${grantorActor}, ${BUILDER_TEST_PUBLISHER_ID}, ${owner.accountId}, FALSE, FALSE,
          'Disposable builder standard authorization') AS grant_id`.execute(grantor)).rows[0]!.grant_id
      } finally { await grantor.destroy() }
    })

    it('lists only public permitted identity facts and rejects arbitrary signing payloads', async () => {
      const identities = await api(owner.token, 'GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/signing-identities`)
      expect(identities.statusCode, identities.body).toBe(200)
      expect(identities.json().data).toEqual([expect.objectContaining({
        identityId: onlineIdentityId,
        publisherId: BUILDER_TEST_PUBLISHER_ID,
        signingKeyId: onlineSigningKeyId,
        provider: 'DISPOSABLE_TEST',
        purpose: 'PUBLISHER',
        state: 'ACTIVE',
        publicKeyFingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      })])
      expect(identities.body).not.toMatch(/PRIVATE KEY|providerKeyRef/)

      const {jobId, job} = await validatedJob({signer: null})
      expect(job).toMatchObject({state: 'ready_for_signing', actions: {canRequestSigning: true}, signing: {approval: {sha256: expect.stringMatching(/^[0-9a-f]{64}$/)}}})
      for (const body of [
        {keyId: onlineSigningKeyId},
        {payload: 'arbitrary-bytes'},
        {digest: 'f'.repeat(64)},
        {signingKeyId: onlineSigningKeyId, permissionChangeAcknowledged: true},
      ]) {
        const response = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, body)
        expect(response.statusCode, response.body).toBe(400)
        expect(consoleCode(response)).toBe('INVALID_REQUEST')
      }
      expect((await getJob(jobId)).state).toBe('ready_for_signing')
    })

    async function allowTestPublication() {
      // Disposable verified payment evidence; the real annual entitlement gate still runs at publication.
      const paidAt = new Date()
      const annualOfferId = 'modula.builder.publish.annual'
      const receiptId = `disposable-builder-payment-${randomUUID()}`
      await setupDb.insertInto('greenfield_offers').values({offer_id: annualOfferId,
        product_id: 'modula.builder-programme', kind: 'SUBSCRIPTION', display_name: 'Builder annual publication',
        capabilities: sql`${JSON.stringify(['builder.publish'])}::jsonb`,
        commercial_terms: sql`${JSON.stringify({currency: 'EUR', priceMinor: 1000})}::jsonb`,
        trial_duration_seconds: null, state: 'ACTIVE', created_by_account_id: owner.accountId,
        created_at: paidAt, updated_at: paidAt,
      }).onConflict(oc => oc.column('offer_id').doNothing()).execute()
      await setupDb.updateTable('greenfield_billing_adapter_registrations')
        .set({state: 'ACTIVE', service_id: 'disposable-billing-verifier', updated_at: paidAt})
        .where('adapter', '=', 'WEB').execute()
      await setupDb.insertInto('greenfield_external_billing_receipts').values({
        receipt_id: receiptId, adapter: 'WEB', external_transaction_id: receiptId,
        owner_account_id: owner.accountId, owner_organisation_id: null,
        product_id: 'modula.builder-programme', offer_id: annualOfferId,
        state: 'VERIFIED', evidence_hash: 'b'.repeat(64),
        verified_by_service_id: 'disposable-billing-verifier', observed_at: paidAt, created_at: paidAt,
      }).execute()
      await new GreenfieldEntitlementService(setupDb).grant(owner.accountId, {
        offerId: annualOfferId, accountId: owner.accountId, source: 'WEB',
        externalReceiptId: receiptId, provenanceReference: receiptId,
        expiresAt: new Date(paidAt.getTime() + 365 * 86400_000).toISOString(),
      })

    }

    it('signs, independently verifies and publishes the exact approved release idempotently', async () => {
      const {jobId, release, job} = await validatedJob({signer: null})
      expect(job.state).toBe('ready_for_signing')
      const idempotencyKey = `sign-${suffix}-${jobId}`
      const responses = await Promise.all([1, 2, 3].map(() => api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, {}, {'idempotency-key': idempotencyKey})))
      expect(responses.every(response => response.statusCode === 202), responses.map(response => response.body).join('\n')).toBe(true)
      expect(new Set(responses.map(response => response.json().data.jobId))).toEqual(new Set([jobId]))
      expect(await db.selectFrom('background_jobs').select('id').where('trace_id', '=', jobId).where('job_type', '=', 'publisher.release-job.sign').execute()).toHaveLength(1)
      await drain()

      const signed = await getJob(jobId)
      expect(signed).toMatchObject({
        state: 'ready_for_review',
        signature: {state: 'verified', keyId: onlineSigningKeyId, algorithm: 'Ed25519', publicKeyFingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/)},
        validation: {passed: true},
        signing: {requestId: expect.stringMatching(/^psr_/), identityId: onlineIdentityId, receipt: {
          provider: 'DISPOSABLE_TEST', identityId: onlineIdentityId, keyId: onlineSigningKeyId,
          approvalSha256: job.signing.approval.sha256, statementSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        }},
      })
      expect(signed.signing.receipt.statementSha256).not.toBe(signed.signing.receipt.approvalSha256)
      expect(signed.releaseId).toBeTruthy()
      const signatures = await db.selectFrom('greenfield_module_release_signatures').select(['signature_key_id', 'verification_state'])
        .where('release_id', '=', signed.releaseId).execute()
      expect(signatures).toEqual([{signature_key_id: onlineSigningKeyId, verification_state: 'verified'}])

      const status = await api(owner.token, 'GET', `/v1/publisher/release-jobs/${jobId}/signing`)
      expect(status.statusCode, status.body).toBe(200)
      expect(status.json().data.receipt).toMatchObject({identityId: onlineIdentityId, keyId: onlineSigningKeyId})
      expect(status.json().data.auditHistory.map((event: any) => event.eventType)).toEqual(expect.arrayContaining([
        'signing_requested', 'signing_started', 'signature_created', 'signature_verified',
      ]))
      const auditEvent = await db.selectFrom('greenfield_publisher_signing_audit_events').select('event_id').where('job_id', '=', jobId).executeTakeFirstOrThrow()
      await expect(db.updateTable('greenfield_publisher_signing_audit_events').set({details: {tampered: true}} as never)
        .where('event_id', '=', auditEvent.event_id).execute()).rejects.toThrow(/append-only|permission denied/)

      await allowTestPublication()

      const publish = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/publish`, {})
      expect(publish.statusCode, publish.body).toBe(202)
      await drain()
      expect((await getJob(jobId)).state).toBe('published')
      expect(publisher.calls.filter(call => call.version === release.version)).toHaveLength(0)
      expect(await db.selectFrom('greenfield_module_releases').select('release_state')
        .where('module_id', '=', BUILDER_TEST_MODULE_ID).where('version', '=', release.version).executeTakeFirstOrThrow())
        .toEqual({release_state: 'published'})
      expect((await api(owner.token, 'GET', `/v1/publisher/release-jobs/${jobId}/signing`)).json().data.auditHistory.map((event: any) => event.eventType))
        .toContain('publication_authorized')
    })

    it.each([["module", false], ["panel", false], ["module", true], ["panel", true]] as const)('verifies, publishes and installs an RN %s through Studio (from main %s)', async (kind, fromMain) => {
      const productId = BUILDER_TEST_MODULE_ID + (fromMain ? '-main-' + kind : kind === 'module' ? '' : '-panel')
      const before = studio.writes()
      const dir = mkdtempSync(join(tmpdir(), 'studio-release-'))
      const template = studioFixture()
      const templateSha256 = studioDigest(template)
      const target = {repositoryId: '7654321', repository: BUILDER_TEST_REPOSITORY, productId,
        publisherId: BUILDER_TEST_PUBLISHER_ID, templateSha256, tokenFile: join(dir, 'token'), licenceEvidence: 'studio-disposable-licence'}
      writeFileSync(target.tokenFile, 'studio-disposable-token')
      writeFileSync(join(dir, 'targets'), JSON.stringify([{...target, kind, allowBeta: true, firstParty: false}]))
      writeFileSync(join(dir, 'template'), template)
      const env: Record<string, string> = {MODULA_STUDIO_TEMPLATE_FILE: join(dir, 'template'), MODULA_STUDIO_TEMPLATE_SHA256: templateSha256,
        MODULA_STUDIO_MAIN_TARGETS_FILE: join(dir, 'targets'), MODULA_STUDIO_TARGETS_FILE: join(dir, 'targets'), MODULA_ONLINE_SIGNING_ENABLED: 'true'}
      const old = Object.entries(env).map(([name]) => [name, process.env[name]] as const)
      Object.assign(process.env, env)
      try {
        const recipe = {productId, publisherId: BUILDER_TEST_PUBLISHER_ID,
          title: 'Weekend packing', kind, repository: BUILDER_TEST_REPOSITORY, items: ['Lunch', 'Tickets'],
          version: fromMain ? '2.0.0-beta.2' : '2.0.0-beta.1', notes: 'Check the essentials for a weekend outdoors.', contact: 'https://modula.digital'}
        const prepare = '/v1/publisher/studio/prepare'
        const submit = '/v1/publisher/studio/submit'
        const tree = mainTransport(buildStudioPackage(recipe, template, {
          commit: BUILDER_TEST_COMMIT, firstParty: false, licenceEvidence: target.licenceEvidence,
        }).archive)
        if (fromMain) studio.setMain(tree)
        const request = fromMain ? {mainProductId: productId, beta: true} : {recipe, beta: true}
        expect((await api(null, 'POST', prepare, request)).statusCode).toBe(401)
        expect((await api(otherPublisher.token, 'POST', prepare, request)).statusCode).toBe(403)
        if (fromMain) {
          expect((await api(owner.token, 'POST', prepare, {...request, recipe})).statusCode).toBe(400)
          const local = await api(owner.token, 'POST', prepare, {...request, beta: false})
          expect(local.statusCode, local.body.slice(0, 340)).toBe(200)
          expect(local.json().data.reviewSha256).toBeUndefined()
          studio.privacy(false)
          expect((await api(owner.token, 'POST', prepare, request)).statusCode).toBeGreaterThanOrEqual(400)
          studio.privacy(true)
        } else {
          const device = {recipe: {...recipe, version: '0.0.0'}, beta: false}
          const preview = await api(owner.token, 'POST', prepare, device)
          expect(preview.statusCode).toBe(200)
          expect(Object.keys(preview.json().data).sort()).toEqual(['archive', 'sha256'])
          expect((await api(otherPublisher.token, 'POST', prepare, device)).statusCode).toBe(403)
          expect((await api(owner.token, 'POST', prepare, {...device, beta: true})).statusCode).toBe(400)
          expect(studio.writes()).toBe(before)
          const panel = await api(owner.token, 'POST', prepare, {recipe: {...recipe, kind: 'panel'}, beta: false})
          expect(panel.statusCode, panel.body.slice(0, 280)).toBe(200)
          expect(panel.json().data.reviewSha256).toBeUndefined()
          expect((await api(owner.token, 'POST', prepare, {recipe: {...recipe, kind: kind === 'panel' ? 'module' : 'panel'}, beta: true})).statusCode).toBe(403)
          studio.privacy(false)
          expect((await api(owner.token, 'POST', prepare, request)).statusCode).toBeGreaterThanOrEqual(400)
          studio.privacy(true)
          const pin = process.env.MODULA_STUDIO_TEMPLATE_SHA256
          process.env.MODULA_STUDIO_TEMPLATE_SHA256 = 'f'.repeat(64)
          try {
            const staleTemplate = await api(owner.token, 'POST', prepare, request)
            expect(staleTemplate.json().error.details.publisherConsoleCode).toBe('SIGNING_NOT_CONFIGURED')
          } finally { process.env.MODULA_STUDIO_TEMPLATE_SHA256 = pin }
        }
        const result = await api(owner.token, 'POST', prepare, request)
        expect(result.statusCode, result.body.slice(0, 280)).toBe(200)
        const {reviewSha256, packageSha256} = result.json().data
        const send = {...request, reviewSha256}
        await setupDb.updateTable('greenfield_sessions').set({recent_authentication_at: new Date(0)})
          .where('account_id', '=', owner.accountId).execute()
        const weak = await api(owner.token, 'POST', submit, send)
        expect(weak.json()).toMatchObject({ok: false, error: {code: 'STEP_UP_REQUIRED'}})
        await setupDb.updateTable('greenfield_sessions').set({authentication_strength: 'strong', recent_authentication_at: new Date()})
          .where('account_id', '=', owner.accountId).execute()
        if (!fromMain) {
          // A fresh step-up and a genuine reviewed beta digest cannot promote 0.0.0.
          const device = {recipe: {...recipe, version: '0.0.0'}}
          for (const beta of [true, false]) {
            const refused = await api(owner.token, 'POST', submit, {...device, beta, reviewSha256})
            expect(refused.statusCode).toBe(400)
          }
        }
        if (fromMain) {
          expect(result.json().data.commit).toEqual(BUILDER_TEST_COMMIT)
          const direct = await api(owner.token, 'POST', '/v1/publisher/modules/' + productId + '/release-jobs',
            {sourceRepository: BUILDER_TEST_REPOSITORY, releaseTag: result.json().data.releaseTag})
          expect(consoleCode(direct)).toBe('INVALID_SOURCE_RELEASE')
          tree.ref.sha = 'e'.repeat(40)
          expect((await api(owner.token, 'POST', submit, send)).statusCode).toBe(409)
          tree.ref.sha = BUILDER_TEST_COMMIT
        } else {
          expect((await api(owner.token, 'POST', submit, {...send, recipe: {...recipe, items: ['Changed']}})).statusCode).toBe(409)
        }
        expect(studio.writes()).toBe(before)
        const submitted = await api(owner.token, 'POST', submit, send)
        expect(submitted.statusCode, submitted.body.slice(0, 340)).toBe(202)
        const jobId = submitted.json().data.jobId
        await drain()
        const approved = await getJob(jobId)
        expect(approved.state, JSON.stringify(approved.validation)).toBe('ready_for_signing')
        expect(approved.preview.digests.package).toBe(packageSha256)
        const replay = await api(owner.token, 'POST', submit, send)
        expect(replay.json().data).toMatchObject({jobId, state: 'ready_for_signing'})
        expect(studio.writes()).toBe(fromMain ? before : before + 1)
        const sign = await api(owner.token, 'POST', '/v1/publisher/release-jobs/' + jobId + '/sign', {})
        expect(sign.statusCode, sign.body.slice(0, 320)).toBe(202)
        await drain()
        const signed = await getJob(jobId)
        expect(signed.state, JSON.stringify(signed.logSummary)).toBe('ready_for_review')
        expect(signed.signature.state).toBe('verified')
        expect(signed.signing.receipt).toMatchObject({
          providerKeyVersion: 1, grantId: onlineGrantId, approvalSha256: approved.signing.approval.sha256,
        })
        expect(signed.signing.receipt.productEpoch).toBeGreaterThanOrEqual(0)
        const mps = await db.selectFrom('greenfield_mps_ingestions').select('frontend_mode')
          .where('release_id', '=', signed.releaseId).executeTakeFirstOrThrow()
        expect(mps.frontend_mode).toBe('react-native')
        await allowTestPublication()
        const publish = await api(owner.token, 'POST', '/v1/publisher/release-jobs/' + jobId + '/publish', {})
        expect(publish.statusCode, publish.body.slice(0, 320)).toBe(202)
        await drain()
        const published = await getJob(jobId)
        expect(published.state, JSON.stringify(published.logSummary)).toBe('published')
        const install = (token: string) => api(token, 'POST', '/v1/modules/' + productId + '/install',
          {version: recipe.version, hostVersion: '1.3.0'}, {'idempotency-key': randomUUID()})
        const stranger = await install(otherPublisher.token)
        expect(stranger.body.slice(0, 480)).toContain('INSTALL_NOT_ENTITLED')
        if (kind === 'panel') {
          const codes = new DeveloperService(db, loadConfig())
          const code = await codes.issueInstallCode(owner.accountId, productId, {maxUses: 1})
          await codes.redeemInstallCode(otherPublisher.accountId, productId, {code: code.code})
        }
        const installer = kind === 'panel' ? otherPublisher.token : owner.token
        const installed = await install(installer)
        expect(installed.statusCode, installed.body.slice(0, 460)).toBe(202)
        expect(installed.json().data.descriptor).toMatchObject({
          artifact: {sha256: packageSha256}, trust: {verified: true}, contribution: {placement: kind},
        })
        const download = await api(installer, 'GET', '/v1/registry/artifacts/' + packageSha256)
        expect(download.statusCode, download.statusCode === 200 ? '' : download.body.slice(0, 220)).toBe(200)
        expect(studioDigest(download.rawPayload)).toBe(packageSha256)
        expect(requestLogs.join('')).not.toContain('studio-disposable-token')
      } finally {
        studio.setMain()
        studio.privacy(true)
        for (const [name, value] of old) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
        rmSync(dir, {recursive: true, force: true})
      }
    })


    it('does not let another publisher inspect identities or sign the release', async () => {
      const {jobId} = await validatedJob({signer: null})
      const identities = await api(otherPublisher.token, 'GET', `/v1/publisher/modules/${BUILDER_TEST_MODULE_ID}/signing-identities`)
      expect(identities.statusCode).toBe(403)
      expect(consoleCode(identities)).toBe('FORBIDDEN_NOT_PUBLISHER')
      const sign = await api(otherPublisher.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, {})
      expect(sign.statusCode).toBe(403)
      expect(consoleCode(sign)).toBe('FORBIDDEN_NOT_PUBLISHER')
      expect((await getJob(jobId)).state).toBe('ready_for_signing')
    })

    it('does not infer elevated first-party signing authority from ordinary publisher ownership', async () => {
      const {jobId} = await validatedJob({signer: null})
      await setAuthorizedPublisherTrust({
        authorityUrl: authorityRoles.urls.publisherTrustAuthority,
        publisherId: BUILDER_TEST_PUBLISHER_ID,
        expectedCurrentTrustLevel: 'verifiedPublisher',
        trustLevel: 'firstParty',
        reason: 'disposable test of ordinary publisher ownership',
      })
      try {
        const response = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, {})
        expect(response.statusCode, response.body).toBe(403)
        expect(consoleCode(response)).toBe('SIGNING_AUTHORIZATION_REQUIRED')
        expect((await getJob(jobId)).state).toBe('ready_for_signing')
      } finally {
        await setAuthorizedPublisherTrust({
          authorityUrl: authorityRoles.urls.publisherTrustAuthority,
          publisherId: BUILDER_TEST_PUBLISHER_ID,
          expectedCurrentTrustLevel: 'firstParty',
          trustLevel: 'verifiedPublisher',
          reason: 'restore disposable Publisher Console publisher trust',
        })
      }
    })

    it('rejects a suspended Builder Programme member', async () => {
      const {jobId} = await validatedJob({signer: null})
      const trustUrl = authorityRoles.urls.publisherTrustAuthority
      const trust = createDb(trustUrl, undefined, {max: 1, applicationName: 'builder-programme-suspension'})
      const trustActor = (await sql<{account_id: string}>`
        SELECT account_id FROM public.greenfield_publisher_release_authority_principals
        WHERE database_role = ${new URL(trustUrl).username} AND authority = 'PUBLISHER_TRUST_AUTHORITY' AND active
      `.execute(setupDb)).rows[0]!.account_id
      await sql`SELECT public.greenfield_programme_authority_set(${trustActor}, ${owner.accountId}, 'SUSPENDED',
        'Disposable builder membership suspension')`.execute(trust)
      const response = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, {})
      expect(response.statusCode, response.body).toBe(403)
      expect(consoleCode(response)).toBe('SIGNING_AUTHORIZATION_REQUIRED')
      expect((await getJob(jobId)).state).toBe('ready_for_signing')
      await sql`SELECT public.greenfield_programme_authority_set(${trustActor}, ${owner.accountId}, 'ACTIVE',
        'Disposable builder membership restoration')`.execute(trust)
      await trust.destroy()
    })

    it('authority-controlled rotation retires the old identity and binds a new public key', async () => {
      const previousIdentityId = onlineIdentityId
      const previousKeyId = onlineSigningKeyId
      const newKeyId = `builder-${suffix}-online-2`
      const rotated = await onlineIdentityLifecycle.rotate(
        founderAdmin.accountId,
        onlineIdentityId,
        newKeyId,
        new Date(Date.now() + 24 * 60 * 60_000),
      )
      onlineSigningKeyId = newKeyId
      onlineIdentityId = rotated.identityId
      expect(rotated).toMatchObject({identityId: expect.stringMatching(/^psi_/), signingKeyId: newKeyId, state: 'ACTIVE'})
      expect(onlineIdentityId).not.toBe(previousIdentityId)
      expect(await new GreenfieldPublisherSigningKeyService(db).get(previousKeyId)).toMatchObject({state: 'ROTATED', rotatedToKeyId: newKeyId})
      expect(await db.selectFrom('greenfield_publisher_online_signing_identities').select(['identity_id', 'signing_key_id', 'state'])
        .where('identity_id', 'in', [previousIdentityId, onlineIdentityId]).orderBy('identity_id').execute()).toEqual(expect.arrayContaining([
        {identity_id: previousIdentityId, signing_key_id: expect.any(String), state: 'REVOKED'},
        {identity_id: onlineIdentityId, signing_key_id: newKeyId, state: 'ACTIVE'},
      ]))
      expect((await db.selectFrom('greenfield_publisher_signing_audit_events').select('event_type')
        .where('publisher_id', '=', BUILDER_TEST_PUBLISHER_ID)
        .where('identity_id', 'in', [previousIdentityId, onlineIdentityId]).execute()).map(row => row.event_type)).toEqual(expect.arrayContaining([
        'identity_registered', 'identity_revoked', 'identity_rotated',
      ]))
    })

    it('signs the exact approved immutable candidate even if the source tag later changes', async () => {
      const patchNo = nextPatch()
      const release = addFixtureRelease(source, patchNo, {signer: null})
      const created = await createJob(release.tag)
      const jobId = created.json().data.jobId
      await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/validate`)
      await drain()
      expect((await getJob(jobId)).state).toBe('ready_for_signing')

      // Same tag/version, different manifest and package bytes.
      addFixtureRelease(source, patchNo, {signer: null, permissions: [{permission: 'jobs:create', reason: 'post-approval mutation', risk: 'high'}] as any})
      expect((await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, {})).statusCode).toBe(202)
      await drain()
      const signed = await getJob(jobId)
      expect(signed).toMatchObject({
        state: 'ready_for_review', error: null,
        signing: {approval: {sha256: expect.stringMatching(/^[0-9a-f]{64}$/)}, receipt: {identityId: onlineIdentityId}},
      })
      expect(await db.selectFrom('greenfield_module_releases').select(['release_id', 'release_state'])
        .where('module_id', '=', BUILDER_TEST_MODULE_ID).where('version', '=', release.version).executeTakeFirstOrThrow())
        .toEqual({release_id: signed.releaseId, release_state: 'verified'})
    })

    it('keeps publication closed when the signing service fails', async () => {
      const {jobId, release} = await validatedJob({signer: null})
      onlineSigningProvider.simulateSigningFailure('simulated isolated provider outage')
      expect((await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, {})).statusCode).toBe(202)
      await db.updateTable('background_jobs').set({maximum_attempts: 1} as never)
        .where('trace_id', '=', jobId).where('job_type', '=', 'publisher.release-job.sign').execute()
      expect(await restrictedSigningRunner.runOnce()).toBe(true)
      onlineSigningProvider.simulateSigningFailure(null)
      expect(await getJob(jobId)).toMatchObject({state: 'signing_failed', error: {code: 'PROVIDER_UNAVAILABLE'}})
      expect(await db.selectFrom('greenfield_module_releases').select('release_state')
        .where('module_id', '=', BUILDER_TEST_MODULE_ID).where('version', '=', release.version).executeTakeFirstOrThrow())
        .toEqual({release_state: 'pendingReview'})
      expect(publisher.calls.some(call => call.version === release.version)).toBe(false)
    })

    it('refuses new signatures after the registered publisher key is revoked', async () => {
      const {jobId, release} = await validatedJob({signer: null})
      await onlineIdentityLifecycle.revoke(founderAdmin.accountId, onlineIdentityId, 'GREENFIELD-SIGNER-01 test revocation')
      const response = await api(owner.token, 'POST', `/v1/publisher/release-jobs/${jobId}/sign`, {})
      expect(response.statusCode, response.body).toBe(409)
      expect(consoleCode(response)).toBe('SIGNING_IDENTITY_UNAVAILABLE')
      expect((await getJob(jobId)).state).toBe('ready_for_signing')
      expect(await db.selectFrom('greenfield_module_releases').select('release_state')
        .where('module_id', '=', BUILDER_TEST_MODULE_ID).where('version', '=', release.version).executeTakeFirstOrThrow())
        .toEqual({release_state: 'pendingReview'})
    })
  })
})
