import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import Fastify from 'fastify'
import {sql} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'
import type {AppConfig} from '../src/config/index.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {GreenfieldAccountDataService} from '../src/account-data/service.js'
import {registerDeveloperRoutes} from '../src/developers/routes.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {approvalFactsSha256, buildPublisherReleaseApprovalFacts} from '../src/modules/release-signing.js'
import {PublisherReleaseConsoleService} from '../src/publisher/release-job-service.js'
import {registerHumanReleaseApprovalRoutes} from '../src/publisher/human-release-approval-routes.js'
import {registerSigningGrantRoutes} from '../src/publisher/signing-grant-routes.js'
import {PublisherOnlineSigningAuthority} from '../src/publisher/signing-authority.js'
import {DisposableEd25519SigningProvider} from '../src/publisher/signing-provider.js'
import type {GreenfieldSessionService} from '../src/sessions/service.js'
import {adapterManifest} from './helpers/registry-fixtures.js'

const required = (key: string) => {
  const value = process.env[key]
  if (!value) throw new Error(`${key} is required for zero-skip signing lifecycle acceptance`)
  return value
}

const describeIfDb = process.env.MODULA_TEST_DATABASE_URL ? describe : describe.skip

describeIfDb('publisher-scoped signing authorization lifecycle on restricted PostgreSQL', () => {
  let admin: ModulaDb
  let api: ModulaDb
  let worker: ModulaDb
  let trust: ModulaDb
  let andrei: ModulaDb
  let muse: ModulaDb
  let identity: ModulaDb
  let approver: ModulaDb
  let runner: ModulaDb
  let founderApprover: ModulaDb
  let superuser: pg.Pool
  let app: ReturnType<typeof Fastify>
  let config: AppConfig
  let andreiId: string
  let museId: string
  let trustId: string
  let grantId: string
  let founderApproverUrl: string
  const registeredIdentityIds: string[] = []
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const builderId = `lifecycle-builder-${suffix}`
  const halfId = `lifecycle-half-${suffix}`
  const namespace = `life${suffix}.modula`
  const publisherId = `life${suffix}.publisher`
  const otherPublisherId = `life${suffix}.other`
  const productId = `${namespace}.release`
  const repository = `lifecycle-test/release-${suffix}`
  const sourceId = randomUUID()

  const actorFor = async (url: string, authority: string) => {
    const result = await sql<{account_id: string}>`
      SELECT account_id FROM public.greenfield_publisher_release_authority_principals
      WHERE database_role = ${new URL(url).username} AND authority = ${authority} AND active
    `.execute(admin)
    if (!result.rows[0]?.account_id) throw new Error(`Missing ${authority} actor binding`)
    return result.rows[0].account_id
  }

  const issueBody = (accountId = builderId, firstPartyAuthorized = false, probationary = true, targetPublisher = publisherId) => ({
    publisherId: targetPublisher, accountId, firstPartyAuthorized, probationary,
    reason: 'Disposable authenticated operator signing authorization',
  })
  const postIssue = (token: string, body: unknown) => app.inject({method: 'POST', url: '/v1/admin/signing/grants',
    headers: {authorization: `Bearer ${token}`}, payload: body})
  const change = (action: string, reason: string) => app.inject({method: 'POST',
    url: `/v1/admin/signing/grants/${grantId}/${action}`, headers: {authorization: 'Bearer andrei'}, payload: {reason}})
  const requireSigning = () => new PublisherOnlineSigningAuthority(api, config).requireAuthorization({
    accountId: builderId, publisherId, moduleId: productId, sourceRepository: repository,
  })

  beforeAll(async () => {
    const adminUrl = required('MODULA_TEST_DATABASE_URL')
    const apiUrl = required('MODULA_API_DATABASE_URL')
    const workerUrl = required('MODULA_WORKER_DATABASE_URL')
    const trustUrl = required('MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL')
    const andreiUrl = required('MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL')
    const museUrl = required('MODULA_SIGNING_GRANTOR_MUSE_DATABASE_URL')
    const identityUrl = required('MODULA_SIGNING_IDENTITY_AUTHORITY_DATABASE_URL')
    const approverUrl = required('MODULA_RELEASE_APPROVER_DATABASE_URL')
    const runnerUrl = required('MODULA_SIGNING_RUNNER_DATABASE_URL')
    admin = createDb(adminUrl, undefined, {max: 2, applicationName: 'signing-lifecycle-migrator'})
    api = createDb(apiUrl, undefined, {max: 2, applicationName: 'signing-lifecycle-api'})
    worker = createDb(workerUrl, undefined, {max: 1, applicationName: 'signing-lifecycle-worker'})
    trust = createDb(trustUrl, undefined, {max: 1, applicationName: 'signing-lifecycle-trust'})
    andrei = createDb(andreiUrl, undefined, {max: 2, applicationName: 'signing-lifecycle-andrei'})
    muse = createDb(museUrl, undefined, {max: 1, applicationName: 'signing-lifecycle-muse'})
    identity = createDb(identityUrl, undefined, {max: 1, applicationName: 'signing-lifecycle-identity'})
    approver = createDb(approverUrl, undefined, {max: 1, applicationName: 'signing-lifecycle-approver'})
    runner = createDb(runnerUrl, undefined, {max: 1, applicationName: 'signing-lifecycle-runner'})
    superuser = new pg.Pool({connectionString: required('MODULA_TEST_DATABASE_ADMIN_URL'), max: 1})
    andreiId = await actorFor(andreiUrl, 'SIGNING_AUTHORIZATION_AUTHORITY')
    museId = await actorFor(museUrl, 'SIGNING_AUTHORIZATION_AUTHORITY')
    const founderEmail = await admin.selectFrom('greenfield_auth_identities').select('identity_id')
      .where('account_id', '=', andreiId).where('kind', '=', 'email').where('verified_at', 'is not', null).executeTakeFirst()
    if (!founderEmail) await admin.insertInto('greenfield_auth_identities').values({identity_id: randomUUID(),
      account_id: andreiId, kind: 'email', identifier: `founder-${suffix}@example.test`, verified_at: new Date(),
      metadata: {}, created_at: new Date(), updated_at: new Date()}).execute()
    const founderMethod = await admin.selectFrom('greenfield_authentication_methods').select('method_id')
      .where('account_id', '=', andreiId).where('state', '=', 'active')
      .where('method_type', 'in', ['passkey', 'totp']).executeTakeFirst()
    if (!founderMethod) await admin.insertInto('greenfield_authentication_methods').values({method_id: randomUUID(),
      account_id: andreiId, method_type: 'totp', display_label: 'Disposable founder approval proof',
      state: 'active', strength: 'strong', verified_at: new Date(), last_used_at: null,
      created_at: new Date(), updated_at: new Date(), revoked_at: null, metadata: {}}).execute()
    const founderPassword = randomUUID()
    const superuserConnection = new URL(required('MODULA_TEST_DATABASE_ADMIN_URL'))
    const provision = spawnSync('psql', ['-X', '-q', '-v', `founder_account_id=${andreiId}`,
      '-f', new URL('../../../ops/security/provision-founder-release-approver.sql', import.meta.url).pathname], {
      encoding: 'utf8', env: {...process.env, PGHOST: superuserConnection.hostname, PGPORT: superuserConnection.port || '5432',
        PGDATABASE: superuserConnection.pathname.slice(1), PGUSER: decodeURIComponent(superuserConnection.username),
        PGPASSWORD: decodeURIComponent(superuserConnection.password), MODULA_RELEASE_APPROVER_FOUNDER_PASSWORD: founderPassword},
    })
    expect(provision.status, `${provision.stdout}\n${provision.stderr}`.replaceAll(founderPassword, '[redacted]')).toBe(0)
    const founderConnection = new URL(required('MODULA_TEST_DATABASE_ADMIN_URL'))
    founderConnection.username = 'r2_release_approver_founder'
    founderConnection.password = founderPassword
    founderApproverUrl = founderConnection.toString()
    founderApprover = createDb(founderApproverUrl, undefined, {max: 1})
    trustId = await actorFor(trustUrl, 'PUBLISHER_TRUST_AUTHORITY')
    const handles = await admin.selectFrom('greenfield_accounts').select(['account_id', 'primary_handle'])
      .where('account_id', 'in', [andreiId, museId, trustId]).execute()
    expect(handles).toEqual(expect.arrayContaining([
      expect.objectContaining({account_id: andreiId, primary_handle: 'modula.digital'}),
      expect.objectContaining({account_id: museId, primary_handle: 'muse'}),
    ]))
    const trustHandle = handles.find(account => account.account_id === trustId)?.primary_handle
    if (!trustHandle) throw new Error('Missing publisher governance operator handle')
    config = {
      databaseUrl: apiUrl,
      signingGrantorAndreiDatabaseUrl: andreiUrl,
      signingGrantorMuseDatabaseUrl: museUrl,
      releaseApproverFounderAccountId: andreiId,
      releaseApproverFounderDatabaseUrl: founderApproverUrl,
      publisherGovernanceDatabaseUrl: trustUrl,
      adminHandles: ['modula.digital', 'muse', trustHandle.toLowerCase()],
    } as AppConfig
    app = Fastify({logger: false})
    const sessions = {resolveAccess: async (token: string) => ({
      accountId: token === 'andrei' || token === 'andrei-stale' ? andreiId : token === 'muse' ? museId
        : token === 'recipient' ? halfId : token === 'operator' ? trustId : builderId,
      recentAuthenticationAt: token === 'andrei-stale' ? null : new Date(),
      authenticationStrength: 'strong',
    })} as GreenfieldSessionService
    await registerSigningGrantRoutes(app, api, config, sessions, {profileConfig: {}, writeConfig: {}})
    await registerHumanReleaseApprovalRoutes(app, api, config, sessions, {profileConfig: {}, writeConfig: {}})
    await registerDeveloperRoutes(app, api, config, sessions, {profileConfig: {}, writeConfig: {}})
    await app.ready()

    const now = new Date()
    await admin.insertInto('greenfield_accounts').values([
      {account_id: builderId, primary_handle: `life${suffix}`, status: 'active', created_at: now, updated_at: now},
      {account_id: halfId, primary_handle: `half${suffix}`, status: 'active', created_at: now, updated_at: now},
    ]).execute()
    await admin.insertInto('greenfield_publishers').values([
      {publisher_id: publisherId, display_name: 'Lifecycle publisher', website: null, status: 'verified',
        trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null},
      {publisher_id: otherPublisherId, display_name: 'Other publisher', website: null, status: 'verified',
        trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null},
    ]).execute()
    await api.insertInto('greenfield_publisher_namespaces').values({namespace, publisher_id: publisherId,
      verification_method: 'developerClaim', verification_evidence: {requestedByAccountId: builderId},
      verified_at: null, revoked_at: null, created_at: now}).execute()
    await sql`SELECT public.greenfield_namespace_authority_verify(${trustId}, ${namespace},
      'Disposable namespace control review')`.execute(trust)
    await api.insertInto('greenfield_developer_profiles').values({account_id: builderId,
      display_name: 'Lifecycle builder', biography: '', website: null, status: 'ACTIVE',
      created_at: now, updated_at: now}).execute()
    await api.insertInto('greenfield_developer_programme_memberships').values({
      programme_membership_id: randomUUID(), account_id: builderId, organisation_id: null,
      state: 'PENDING', state_reason: null, started_at: null, ended_at: null,
      created_at: now, updated_at: now,
    }).execute()
    await sql`SELECT public.greenfield_programme_authority_set(${trustId}, ${builderId}, 'ACTIVE',
      'Disposable independent programme review')`.execute(trust)
    await sql`SELECT public.greenfield_publisher_owner_authority_link(${trustId}, ${publisherId}, ${builderId},
      'Disposable publisher owner review')`.execute(trust)
    await api.insertInto('greenfield_developer_products').values({product_id: productId,
      publisher_id: publisherId, owner_account_id: builderId, owner_organisation_id: null,
      extension_id: null, kind: 'module', display_name: 'Lifecycle module', description: '',
      visibility: 'PRIVATE', state: 'DRAFT', created_at: now, updated_at: now}).execute()
    const source = await api.insertInto('greenfield_developer_source_connections').values({
      source_connection_id: sourceId, product_id: productId, provider: 'github', repository,
      repository_id: null, default_branch: 'main', credential_ref: null, state: 'ACTIVE',
      created_by_account_id: builderId, created_at: now, updated_at: now, revoked_at: null,
    }).returning('signing_challenge').executeTakeFirstOrThrow()
    await sql`SELECT public.greenfield_source_authority_verify(${trustId}, ${sourceId},
      ${JSON.stringify({sourceConnectionId: sourceId, productId, sourceBranch: 'main', repository,
        repositoryId: '42', commit: 'a'.repeat(40), challenge: source.signing_challenge,
        proofPath: '.well-known/modula-signing-source.json'})}::jsonb,
      'Disposable repository challenge review')`.execute(trust)
    const requested = await sql<{request_id: string}>`SELECT public.greenfield_product_governance_request(
      ${productId}, ${builderId}, 'ACTIVATE', NULL, 'Disposable owner activation request'
    ) AS request_id`.execute(api)
    await sql`SELECT public.greenfield_product_governance_decide(${trustId}, ${requested.rows[0]!.request_id}, TRUE,
      'Disposable independent product activation')`.execute(trust)
  }, 60_000)

  afterAll(async () => {
    try {
      for (const identityId of registeredIdentityIds) {
        await sql`SELECT public.greenfield_signing_identity_authority_revoke(${identityId},
          'Disposable signing lifecycle fixture cleanup')`.execute(identity)
      }
    } finally {
      await app?.close()
    await Promise.all([admin, api, worker, trust, andrei, muse, identity, approver, runner, founderApprover].filter(Boolean).map(db => db.destroy()))
      await superuser?.end()
    }
  })

  it('restricts audited signing recovery reads to a freshly verified founder', async () => {
    const url = '/v1/admin/developer/signing-recovery'
    const check = (token: string) => app.inject({method: 'GET', url,
      headers: token ? {authorization: `Bearer ${token}`} : {}})
    for (const [token, expected] of [['', 401], ['andrei-stale', 401], ['builder', 403], ['muse', 403],
      ['operator', 403]] as const) expect((await check(token)).statusCode).toBe(expected)
    const response = await check('andrei')
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toContain('no-store')
    expect(response.json().data).toEqual({observedAt: null, vault: 'unknown', credential: 'unknown'})
    expect(await admin.selectFrom('audit_events').select('id')
      .where('event_type', '=', 'admin.signing.recovery_status_viewed').where('actor_id', '=', andreiId)
      .where('resource_id', '=', 'runner').executeTakeFirst()).toBeTruthy()
  })

  it('requires an authenticated operator step-up for exact-handle account inventory', async () => {
    const url = '/v1/admin/developer/accounts/lookup'
    expect((await app.inject({method: 'POST', url, payload: {handle: `life${suffix}`}})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url, headers: {authorization: 'Bearer builder'},
      payload: {handle: `life${suffix}`}})).statusCode).toBe(403)
    expect((await app.inject({method: 'POST', url, headers: {authorization: 'Bearer muse'},
      payload: {handle: `life${suffix}`}})).statusCode).toBe(403)
    expect((await app.inject({method: 'POST', url, headers: {authorization: 'Bearer andrei-stale'},
      payload: {handle: `life${suffix}`}})).statusCode).toBe(401)
    const response = await app.inject({method: 'POST', url, headers: {authorization: 'Bearer andrei'},
      payload: {handle: `@life${suffix}`}})
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().data).toMatchObject({account: {accountId: builderId},
      programme: {state: 'ACTIVE'}, profile: {status: 'ACTIVE'}})
    expect(response.body).not.toContain('example.test')
    const audit = await admin.selectFrom('audit_events').select('id')
      .where('event_type', '=', 'admin.developer.account.access_viewed').where('actor_id', '=', andreiId)
      .where('resource_id', '=', builderId).executeTakeFirst()
    expect(audit).toBeTruthy()
  })

  it('lets only the stepped-up founder create a missing profile once, without enrolment or a signing grant', async () => {
    const target = `profile-${suffix}`
    const handle = `profile${suffix}`
    const now = new Date()
    await admin.insertInto('greenfield_accounts').values({account_id: target, primary_handle: handle,
      status: 'suspended', created_at: now, updated_at: now}).execute()
    const input = {handle: `@${handle}`, displayName: 'New developer', reason: 'Builder requested a developer profile'}
    const assign = (token: string, accountId = target, data: Record<string, unknown> = input) =>
      app.inject({method: 'POST', url: `/v1/admin/developer/accounts/${accountId}/profile`,
        headers: token ? {authorization: `Bearer ${token}`} : {}, payload: data})
    for (const [token, expected] of [['', 401], ['andrei-stale', 401], ['builder', 403], ['muse', 403],
      ['operator', 403]] as const) expect((await assign(token)).statusCode).toBe(expected)
    expect((await assign('andrei', andreiId)).statusCode).toBe(403)
    expect((await assign('andrei')).statusCode).toBe(409)
    await admin.updateTable('greenfield_accounts').set({status: 'active'}).where('account_id', '=', target).execute()
    expect((await assign('andrei', target, {...input, handle: 'other'})).statusCode).toBe(409)
    for (const extra of [{reason: ''}, {displayName: ' '}, {state: 'ACTIVE'}, {firstPartyAuthorized: true}]) {
      expect((await assign('andrei', target, {...input, ...extra})).statusCode).toBe(400)
    }
    const results = await Promise.all([assign('andrei'), assign('andrei')])
    expect(results.map(r => r.statusCode).sort(), results.map(r => r.body).join(' ')).toEqual([201, 409])
    expect((await assign('andrei', target, {...input, displayName: 'Replacement'})).statusCode).toBe(409)
    const lookedUp = await app.inject({method: 'POST', url: '/v1/admin/developer/accounts/lookup',
      headers: {authorization: 'Bearer andrei'}, payload: {handle}})
    expect(lookedUp.json().data).toMatchObject({profile: {displayName: input.displayName, status: 'ACTIVE'},
      programme: null, signingGrants: [], publisherOwnership: []})
    const events = await admin.selectFrom('audit_events').select(['actor_id', 'metadata', 'request_id'])
      .where('event_type', '=', 'admin.developer.profile.created').where('resource_id', '=', target).execute()
    expect(events).toEqual([{actor_id: andreiId, metadata: {handle, reason: input.reason}, request_id: expect.any(String)}])
  })

  it('refuses self-grant, half-onboarded builders, third-party elevation, cross-publisher grants, and unauthenticated callers', async () => {
    const approverSlots = await admin.selectFrom('greenfield_reserved_handles').select('handle')
      .where('reason', '=', 'signing-approver-slot:unassigned').orderBy('handle').execute()
    expect(approverSlots.map(slot => slot.handle)).toEqual(Array.from({length: 15}, (_, index) =>
      `modula-approver-${String(index + 1).padStart(2, '0')}`))
    const reservedNamespace = `modula.${suffix}`
    await api.insertInto('greenfield_publisher_namespaces').values({namespace: reservedNamespace,
      publisher_id: otherPublisherId, verification_method: 'developerClaim', verification_evidence: {},
      verified_at: null, revoked_at: null, created_at: new Date()}).execute()
    await expect(sql`SELECT public.greenfield_namespace_authority_verify(${trustId}, ${reservedNamespace},
      'Disposable reserved namespace refusal')`.execute(trust)).rejects.toMatchObject({code: '22023'})
    await expect(sql`SELECT public.greenfield_publisher_owner_authority_link(${trustId}, ${publisherId}, ${trustId},
      'Disposable self owner link denial')`.execute(trust)).rejects.toMatchObject({code: '42501'})
    await sql`SELECT public.greenfield_publisher_trust_authority_set(${publisherId},
      'verifiedPublisher', 'untrustedManifest', 'Disposable publisher trust downgrade')`.execute(trust)
    expect((await postIssue('andrei', issueBody(builderId, false, true))).statusCode).toBe(403)
    await sql`SELECT public.greenfield_publisher_trust_authority_set(${publisherId},
      'untrustedManifest', 'verifiedPublisher', 'Disposable independent trust review')`.execute(trust)
    expect((await postIssue('andrei', issueBody(andreiId))).statusCode).toBe(403)
    expect((await postIssue('andrei', issueBody(halfId))).statusCode).toBe(403)
    expect((await postIssue('andrei', issueBody(builderId, true))).statusCode).toBe(403)
    expect((await postIssue('andrei', issueBody(builderId, false, false))).statusCode).toBe(403)
    expect((await postIssue('andrei', issueBody(builderId, false, true, otherPublisherId))).statusCode).toBe(403)
    expect((await postIssue('builder', issueBody())).statusCode).toBe(403)
    const stale = await postIssue('andrei-stale', issueBody())
    expect(stale.statusCode).toBe(401)
    expect(stale.json().error.code).toBe('STEP_UP_REQUIRED')
    expect((await app.inject({method: 'POST', url: '/v1/admin/signing/grants', payload: issueBody()})).statusCode).toBe(401)
    await expect(api.updateTable('greenfield_developer_source_connections').set({product_id: 'invalid-product'})
      .where('source_connection_id', '=', sourceId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_developer_source_connections').set({created_by_account_id: halfId})
      .where('source_connection_id', '=', sourceId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_publisher_namespaces').set({namespace: `different.${suffix}`})
      .where('namespace', '=', namespace).execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_developer_programme_memberships').set({account_id: halfId})
      .where('account_id', '=', builderId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_developer_programme_memberships').set({state: 'PENDING'})
      .where('account_id', '=', builderId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(sql`SELECT public.greenfield_signing_grant_issue(${museId}, ${publisherId}, ${builderId}, FALSE, TRUE,
      'Disposable connection reuse impersonation')`.execute(andrei)).rejects.toMatchObject({code: '42501'})

    const changedSourceId = randomUUID()
    const changedRepository = `lifecycle-test/branch-${suffix}`
    const changedSource = await api.insertInto('greenfield_developer_source_connections').values({
      source_connection_id: changedSourceId, product_id: productId, provider: 'github',
      repository: changedRepository, repository_id: null, default_branch: 'main',
      credential_ref: null, state: 'PENDING', created_by_account_id: builderId,
      created_at: new Date(), updated_at: new Date(), revoked_at: null,
    }).returning('signing_challenge').executeTakeFirstOrThrow()
    const proof = {sourceConnectionId: changedSourceId, productId, sourceBranch: 'main',
      repository: changedRepository, repositoryId: '43', commit: 'b'.repeat(40),
      challenge: changedSource.signing_challenge, proofPath: '.well-known/modula-signing-source.json'}
    await expect(sql`SELECT public.greenfield_source_authority_verify(${trustId}, ${changedSourceId},
      ${JSON.stringify({...proof, sourceBranch: 'other'})}::jsonb,
      'Disposable mismatched branch proof denial')`.execute(trust)).rejects.toMatchObject({code: '42501'})
    await sql`SELECT public.greenfield_source_authority_verify(${trustId}, ${changedSourceId},
      ${JSON.stringify(proof)}::jsonb, 'Disposable exact branch proof review')`.execute(trust)
    await expect(api.updateTable('greenfield_developer_source_connections').set({default_branch: 'other'})
      .where('source_connection_id', '=', changedSourceId).execute()).rejects.toMatchObject({code: '42501'})
    await api.updateTable('greenfield_developer_source_connections').set({state: 'ERROR'})
      .where('source_connection_id', '=', changedSourceId).execute()
    const departed = await api.selectFrom('greenfield_developer_source_connections')
      .select(['signing_verified_at', 'signing_challenge']).where('source_connection_id', '=', changedSourceId)
      .executeTakeFirstOrThrow()
    expect(departed.signing_verified_at).toBeNull()
    expect(departed.signing_challenge).not.toBe(changedSource.signing_challenge)
    await api.updateTable('greenfield_developer_source_connections').set({state: 'ACTIVE'})
      .where('source_connection_id', '=', changedSourceId).execute()
    await expect(sql`SELECT public.greenfield_source_authority_verify(${trustId}, ${changedSourceId},
      ${JSON.stringify(proof)}::jsonb, 'Disposable stale source proof denial')`.execute(trust))
      .rejects.toMatchObject({code: '42501'})
  })

  it('issues through the authenticated operator route, preserves an authentic audit, and denies direct SQL writes', async () => {
    const publisherEvents = await admin.selectFrom('greenfield_publisher_governance_events').select('event_type')
      .where('publisher_id', '=', publisherId).execute()
    expect(publisherEvents.map(event => event.event_type)).toEqual(expect.arrayContaining([
      'namespace_verified', 'publisher_owner_linked',
    ]))
    const response = await postIssue('andrei', issueBody())
    expect(response.statusCode).toBe(201)
    const body = response.json() as {data: {grant_id: string; valid_until: string; grant_kind: string}}
    grantId = body.data.grant_id
    expect(grantId).toMatch(/^psg_[0-9a-f-]{36}$/)
    expect(body.data.grant_kind).toBe('PROBATIONARY')
    const history = await app.inject({method: 'GET', url: `/v1/admin/signing/grants?publisherId=${publisherId}`,
      headers: {authorization: 'Bearer andrei'}})
    expect(history.statusCode).toBe(200)
    const ownGrants = await app.inject({method: 'GET', url: '/v1/developer/signing-grants',
      headers: {authorization: 'Bearer builder'}})
    expect(ownGrants.statusCode, ownGrants.body).toBe(200)
    expect(ownGrants.json().data).toEqual(expect.arrayContaining([
      expect.objectContaining({grantId, publisherId, productId: null, state: 'ACTIVE', grantKind: 'PROBATIONARY'}),
    ]))
    const otherGrants = await app.inject({method: 'GET', url: '/v1/developer/signing-grants',
      headers: {authorization: 'Bearer recipient'}})
    expect(otherGrants.json().data).toEqual([])
    await expect(api.updateTable('greenfield_developer_profiles').set({status: 'SUSPENDED'})
      .where('account_id', '=', builderId).execute()).rejects.toMatchObject({code: '42501'})
    const organisationId = `signing-org-${suffix}`
    await api.insertInto('greenfield_developer_organisations').values({organisation_id: organisationId,
      slug: `signing-org-${suffix}`, display_name: 'Disposable signing organisation', status: 'ACTIVE',
      created_by_account_id: builderId, created_at: new Date(), updated_at: new Date()}).execute()
    await api.insertInto('greenfield_publisher_owners').values({publisher_owner_id: randomUUID(),
      publisher_id: publisherId, owner_type: 'ORGANISATION', account_id: null,
      organisation_id: organisationId, created_at: new Date()}).execute()
    const organisationMembershipId = randomUUID()
    await api.insertInto('greenfield_developer_organisation_memberships').values({
      membership_id: organisationMembershipId, organisation_id: organisationId, account_id: builderId,
      role: 'DEVELOPER', state: 'INVITED', invited_by_account_id: halfId,
      created_at: new Date(), updated_at: new Date(),
    }).execute()
    await expect(api.updateTable('greenfield_developer_organisation_memberships').set({state: 'ACTIVE'})
      .where('membership_id', '=', organisationMembershipId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_developer_organisation_memberships').set({account_id: halfId})
      .where('membership_id', '=', organisationMembershipId).execute()).rejects.toMatchObject({code: '42501'})
    const audit = await admin.selectFrom('greenfield_publisher_signing_grant_events').selectAll()
      .where('grant_id', '=', grantId).executeTakeFirstOrThrow()
    expect(audit).toMatchObject({event_type: 'signing_authorization_granted', actor_account_id: andreiId,
      actor_database_role: new URL(required('MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL')).username})
    await expect(sql`UPDATE public.greenfield_publisher_signing_grants SET state = 'REVOKED'
      WHERE grant_id = ${grantId}`.execute(api)).rejects.toMatchObject({code: '42501'})
    await expect(sql`UPDATE public.greenfield_publisher_signing_grants SET state = 'REVOKED'
      WHERE grant_id = ${grantId}`.execute(worker)).rejects.toMatchObject({code: '42501'})
    await expect(sql`INSERT INTO public.greenfield_publisher_signing_grant_events (
      event_id, event_type, grant_id, publisher_id, account_id, actor_account_id,
      actor_database_role, database_transaction_id, reason, valid_from, valid_until, occurred_at
    ) VALUES (${`psge_${randomUUID()}`}, 'signing_authorization_revoked', ${grantId}, ${publisherId},
      ${builderId}, ${andreiId}, 'forged', pg_current_xact_id(), 'Forged audit event', now(), now(), now())`
      .execute(andrei)).rejects.toMatchObject({code: '42501'})
    const privileges = await sql<{grant_dml: boolean; runner_claim: boolean; approver_record: boolean}>`
      SELECT has_table_privilege(current_user, 'public.greenfield_publisher_signing_grants', 'INSERT,UPDATE,DELETE') AS grant_dml,
        has_function_privilege(current_user, 'public.greenfield_signing_runner_claim(text,integer)', 'EXECUTE') AS runner_claim,
        has_function_privilege(current_user, 'public.greenfield_release_approver_record(text,text,text,text,text)', 'EXECUTE') AS approver_record
    `.execute(andrei)
    expect(privileges.rows[0]).toEqual({grant_dml: false, runner_claim: false, approver_record: false})
  })

  it('renews as a new episode atomically, rejects concurrent renewal, and expires closed', async () => {
    expect((await postIssue('andrei', issueBody(builderId, false, false))).statusCode).toBe(403)
    // Test-only clock travel completes probation after the real function issued its first episode.
    await admin.updateTable('greenfield_publisher_signing_grants').set({
      valid_from: new Date(Date.now() - 31 * 86400_000), valid_until: new Date(Date.now() - 86400_000),
    }).where('grant_id', '=', grantId).execute()
    const [one, two] = await Promise.all([postIssue('andrei', issueBody(builderId, false, false)),
      postIssue('andrei', issueBody(builderId, false, false))])
    expect([one.statusCode, two.statusCode].sort()).toEqual([201, 409])
    const current = [one, two].find(response => response.statusCode === 201)!
    const nextId = (current.json() as {data: {grant_id: string}}).data.grant_id
    expect(nextId).not.toBe(grantId)
    const old = await admin.selectFrom('greenfield_publisher_signing_grants').select(['state', 'closed_at'])
      .where('grant_id', '=', grantId).executeTakeFirstOrThrow()
    expect(old.state).toBe('EXPIRED')
    expect(old.closed_at).toBeInstanceOf(Date)
    const renewed = await admin.selectFrom('greenfield_publisher_signing_grants').select(['state', 'closed_at'])
      .where('grant_id', '=', nextId).executeTakeFirstOrThrow()
    expect(renewed).toEqual({state: 'ACTIVE', closed_at: null})
    // Test-only clock travel changes an issued episode's window; no grant row is fabricated.
    await admin.updateTable('greenfield_publisher_signing_grants').set({
      valid_from: new Date(Date.now() - 40 * 24 * 60 * 60_000),
      valid_until: new Date(Date.now() - 24 * 60 * 60_000),
    }).where('grant_id', '=', nextId).execute()
    await expect(requireSigning()).rejects.toMatchObject({code: 'SIGNING_AUTHORIZATION_REQUIRED'})
    const swept = await app.inject({method: 'GET', url: `/v1/admin/signing/grants?publisherId=${publisherId}`,
      headers: {authorization: 'Bearer andrei'}})
    expect(swept.statusCode).toBe(200)
    expect(swept.json().data.grants).toEqual(expect.arrayContaining([
      expect.objectContaining({grant_id: nextId, state: 'EXPIRED', closed_reason: 'EXPIRED'}),
    ]))
    const reissued = await postIssue('andrei', issueBody(builderId, false, false))
    expect(reissued.statusCode).toBe(201)
    const expired = await admin.selectFrom('greenfield_publisher_signing_grants').select(['state', 'closed_reason'])
      .where('grant_id', '=', nextId).executeTakeFirstOrThrow()
    expect(expired).toEqual({state: 'EXPIRED', closed_reason: 'EXPIRED'})
    grantId = (reissued.json() as {data: {grant_id: string}}).data.grant_id
  })

  it('refuses inherited signing authority and keeps the bound grant unusable while suspended or revoked', async () => {
    const grantorRole = new URL(required('MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL')).username
    const runnerRole = new URL(required('MODULA_SIGNING_RUNNER_DATABASE_URL')).username
    await admin.insertInto('greenfield_publisher_release_authority_principals').values({
      database_role: grantorRole, authority: 'TRUST_VERIFIER', account_id: null,
      active: true, granted_at: new Date(), revoked_at: null,
    }).execute()
    try {
      await expect(sql`SELECT public.greenfield_signing_grant_change(${andreiId}, ${grantId}, 'SUSPEND',
        'Disposable same-principal authority overlap denial')`.execute(andrei)).rejects.toMatchObject({code: '42501'})
    } finally {
      await admin.deleteFrom('greenfield_publisher_release_authority_principals')
        .where('database_role', '=', grantorRole).where('authority', '=', 'TRUST_VERIFIER').execute()
    }
    await superuser.query(`GRANT "${runnerRole}" TO "${grantorRole}"`)
    try {
      await expect(sql`SELECT public.greenfield_signing_grant_change(${andreiId}, ${grantId}, 'SUSPEND',
        'Disposable inherited role denial')`.execute(andrei)).rejects.toMatchObject({code: '42501'})
    } finally { await superuser.query(`REVOKE "${runnerRole}" FROM "${grantorRole}"`) }
    expect((await change('suspend', 'Disposable suspension review')).statusCode).toBe(200)
    await expect(requireSigning()).rejects.toMatchObject({code: 'SIGNING_AUTHORIZATION_REQUIRED'})
    expect((await change('resume', 'Disposable resumption review')).statusCode).toBe(200)
    expect((await change('revoke', 'Disposable revocation review')).statusCode).toBe(200)
    await expect(requireSigning()).rejects.toMatchObject({code: 'SIGNING_AUTHORIZATION_REQUIRED'})
  })

  it('requires owner consent, recipient acceptance and independent approval before a transfer invalidates signing', async () => {
    const now = new Date()
    await api.insertInto('greenfield_developer_profiles').values({account_id: halfId,
      display_name: 'Transfer recipient', biography: '', website: null, status: 'ACTIVE',
      created_at: now, updated_at: now}).execute()
    await api.insertInto('greenfield_developer_programme_memberships').values({
      programme_membership_id: randomUUID(), account_id: halfId, organisation_id: null,
      state: 'PENDING', state_reason: null, started_at: null, ended_at: null,
      created_at: now, updated_at: now,
    }).execute()
    await sql`SELECT public.greenfield_programme_authority_set(${trustId}, ${halfId}, 'ACTIVE',
      'Disposable independent transfer recipient review')`.execute(trust)
    await sql`SELECT public.greenfield_publisher_owner_authority_link(${trustId}, ${publisherId}, ${halfId},
      'Disposable recipient publisher owner review')`.execute(trust)
    const renewed = await postIssue('andrei', issueBody(builderId, false, false))
    expect(renewed.statusCode).toBe(201)
    expect((renewed.json() as {data: {grant_id: string}}).data.grant_id).toMatch(/^psg_/)
    const before = await api.selectFrom('greenfield_developer_products').select('signing_epoch')
      .where('product_id', '=', productId).executeTakeFirstOrThrow()
    const sourceBefore = await api.selectFrom('greenfield_developer_source_connections')
      .select('signing_challenge').where('source_connection_id', '=', sourceId).executeTakeFirstOrThrow()
    const request = await app.inject({method: 'POST', url: `/v1/developer/products/${productId}/governance-requests`,
      headers: {authorization: 'Bearer builder'}, payload: {action: 'TRANSFER', recipientAccountId: halfId,
        reason: 'Disposable owner requests transfer'}})
    expect(request.statusCode, request.body).toBe(201)
    const requestId = request.json().data.request_id as string
    const decideUrl = `/v1/admin/developer/product-governance/${requestId}/decide`
    await expect(sql`SELECT public.greenfield_product_governance_decide(${trustId}, ${requestId}, NULL::BOOLEAN,
      'Disposable null decision denial')`.execute(trust)).rejects.toMatchObject({code: '22023'})
    const malformed = await app.inject({method: 'POST', url: decideUrl, headers: {authorization: 'Bearer operator'},
      payload: {approve: 'yes', reason: 'Disposable malformed decision denial'}})
    expect(malformed.statusCode).toBe(400)
    expect((await app.inject({method: 'POST', url: decideUrl, headers: {authorization: 'Bearer operator'},
      payload: {approve: true, reason: 'Disposable premature transfer approval'}})).statusCode).toBe(403)
    expect((await app.inject({method: 'POST', url: `/v1/developer/product-transfers/${requestId}/accept`,
      headers: {authorization: 'Bearer builder'}})).statusCode).toBe(403)
    const accepted = await app.inject({method: 'POST', url: `/v1/developer/product-transfers/${requestId}/accept`,
      headers: {authorization: 'Bearer recipient'}})
    expect(accepted.statusCode, accepted.body).toBe(200)
    const decided = await app.inject({method: 'POST', url: decideUrl, headers: {authorization: 'Bearer operator'},
      payload: {approve: true, reason: 'Disposable independent transfer approval'}})
    expect(decided.statusCode, decided.body).toBe(200)
    const product = await api.selectFrom('greenfield_developer_products')
      .select(['state', 'owner_account_id', 'signing_epoch']).where('product_id', '=', productId).executeTakeFirstOrThrow()
    expect(product).toMatchObject({state: 'SUSPENDED', owner_account_id: halfId})
    expect(Number(product.signing_epoch)).toBe(Number(before.signing_epoch) + 1)
    const source = await api.selectFrom('greenfield_developer_source_connections')
      .select(['state', 'signing_verified_at', 'signing_challenge'])
      .where('source_connection_id', '=', sourceId).executeTakeFirstOrThrow()
    expect(source.state).toBe('PENDING')
    expect(source.signing_verified_at).toBeNull()
    expect(source.signing_challenge).not.toBe(sourceBefore.signing_challenge)
    await expect(requireSigning()).rejects.toMatchObject({code: 'SIGNING_AUTHORIZATION_REQUIRED'})
    const audit = await api.selectFrom('greenfield_product_governance_events').selectAll()
      .where('request_id', '=', requestId).execute()
    expect(audit.map(event => event.event_type)).toEqual([
      'product_transfer_requested', 'product_transfer_accepted', 'product_transferred',
    ])
    const githubFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input)
      if (path.endsWith(`/repos/${repository}`)) return new Response(JSON.stringify({id: 42, full_name: repository,
        default_branch: 'main'}), {status: 200})
      if (path.includes(`/contents/.well-known/modula-signing-source.json?ref=${'a'.repeat(40)}`)) {
        const content = Buffer.from(JSON.stringify({productId, sourceConnectionId: sourceId,
          challenge: source.signing_challenge})).toString('base64')
        return new Response(JSON.stringify({type: 'file', size: content.length, encoding: 'base64', content}), {status: 200})
      }
      if (path.endsWith(`/repos/${repository}/commits/main`)) return new Response(JSON.stringify({sha: 'a'.repeat(40)}),
        {status: 200})
      throw new Error(`Unexpected disposable GitHub URL: ${path}`)
    })
    try {
      const verified = await app.inject({method: 'POST',
        url: `/v1/admin/developer/products/${productId}/sources/${sourceId}/verify-signing`,
        headers: {authorization: 'Bearer operator'}, payload: {reason: 'Disposable post-transfer source reverification'}})
      expect(verified.statusCode, verified.body).toBe(200)
    } finally { githubFetch.mockRestore() }
    const reactivation = await app.inject({method: 'POST', url: `/v1/developer/products/${productId}/governance-requests`,
      headers: {authorization: 'Bearer recipient'}, payload: {action: 'ACTIVATE',
        reason: 'Disposable recipient reactivation request'}})
    expect(reactivation.statusCode, reactivation.body).toBe(201)
    const reactivatedApproval = await app.inject({method: 'POST',
      url: `/v1/admin/developer/product-governance/${reactivation.json().data.request_id}/decide`,
      headers: {authorization: 'Bearer operator'}, payload: {approve: true,
        reason: 'Disposable independent post-transfer activation'}})
    expect(reactivatedApproval.statusCode, reactivatedApproval.body).toBe(200)
    const reactivated = await api.selectFrom('greenfield_developer_products').select(['state', 'owner_account_id', 'signing_epoch'])
      .where('product_id', '=', productId).executeTakeFirstOrThrow()
    expect(reactivated).toMatchObject({state: 'ACTIVE', owner_account_id: halfId})
    expect(Number(reactivated.signing_epoch)).toBe(Number(before.signing_epoch) + 2)
    await expect(requireSigning()).rejects.toMatchObject({code: 'SIGNING_AUTHORIZATION_REQUIRED'})
    const recipientGrant = await postIssue('andrei', issueBody(halfId))
    expect(recipientGrant.statusCode, recipientGrant.body).toBe(201)
    const signingProvider = new DisposableEd25519SigningProvider({allowInsecureTestProvider: true})
    const providerKeyRef = `test/transfer-${suffix}`
    const publicKey = signingProvider.createIdentity({providerKeyRef})
    const transferIdentity = await sql<{identity_id: string}>`SELECT public.greenfield_signing_identity_authority_register(
      ${publisherId}, ${`transfer-${suffix}`}, ${publicKey.publicKeyPem}, ${publicKey.fingerprint},
      'DISPOSABLE_TEST', ${providerKeyRef}, 'PUBLISHER', FALSE,
      ${new Date(Date.now() - 60_000)}, ${new Date(Date.now() + 3_600_000)}, NULL
    ) AS identity_id`.execute(identity)
    registeredIdentityIds.push(transferIdentity.rows[0]!.identity_id)
    await expect(new PublisherOnlineSigningAuthority(api, config).requireAuthorization({
      accountId: halfId, publisherId, moduleId: productId, sourceRepository: repository,
    })).resolves.toMatchObject({grantId: recipientGrant.json().data.grant_id})
    const recipientGrantId = recipientGrant.json().data.grant_id as string
    for (const action of ['suspend', 'resume']) {
      const changed = await app.inject({method: 'POST', url: `/v1/admin/signing/grants/${recipientGrantId}/${action}`,
        headers: {authorization: 'Bearer andrei'}, payload: {reason: 'Disposable interrupted probation review'}})
      expect(changed.statusCode, changed.body).toBe(200)
    }
    await admin.updateTable('greenfield_publisher_signing_grants').set({
      valid_from: new Date(Date.now() - 31 * 86400_000), valid_until: new Date(Date.now() - 86400_000),
    }).where('grant_id', '=', recipientGrantId).execute()
    expect((await postIssue('andrei', issueBody(halfId, false, false))).statusCode).toBe(403)
  })

  it('claims the Modula first-party identity when an earlier publisher identity also exists', async () => {
    const now = new Date()
    const moduleId = `digital.modula.identity-${suffix}`
    const firstPartyRepository = `modula-test/identity-${suffix}`
    const sourceCommit = '4'.repeat(40)
    const artifactSha256 = '3'.repeat(64)
    const releaseTag = `identity-${suffix}`
    const version = '1.0.0'
    const jobId = `prj_${randomUUID()}`
    const signingProvider = new DisposableEd25519SigningProvider({allowInsecureTestProvider: true})
    const manifest = adapterManifest(moduleId, version, {
      publisher: {publisherId: 'modula', displayName: 'Modula'},
      source: {provider: 'github', repository: firstPartyRepository, commit: sourceCommit,
        manifestPath: 'module.manifest.json', releaseTag, releaseAssetName: `${moduleId}-${version}.tgz`},
      license: {status: 'verified', evidenceIds: ['disposable-first-party']},
      trust: {requestedLevel: 'firstParty'},
    })
    const release = await new GreenfieldModuleReleaseService(admin).importPendingReview(manifest, {
      repository: firstPartyRepository, releaseTag, releaseCommit: sourceCommit, artifactSha256,
    })
    await api.insertInto('greenfield_developer_profiles').values({account_id: museId,
      display_name: 'Disposable first-party builder', biography: '', website: null, status: 'ACTIVE',
      created_at: now, updated_at: now}).execute()
    await api.insertInto('greenfield_developer_programme_memberships').values({
      programme_membership_id: randomUUID(), account_id: museId, organisation_id: null,
      state: 'PENDING', state_reason: null, started_at: null, ended_at: null,
      created_at: now, updated_at: now,
    }).execute()
    await sql`SELECT public.greenfield_programme_authority_set(${trustId}, ${museId}, 'ACTIVE',
      'Disposable first-party membership review')`.execute(trust)
    await sql`SELECT public.greenfield_publisher_owner_authority_link(${trustId}, 'modula', ${museId},
      'Disposable first-party owner review')`.execute(trust)
    await api.insertInto('greenfield_developer_products').values({product_id: moduleId,
      publisher_id: 'modula', owner_account_id: museId, owner_organisation_id: null,
      extension_id: moduleId, kind: 'module', display_name: 'Identity selection module', description: '',
      visibility: 'PRIVATE', state: 'DRAFT', created_at: now, updated_at: now}).execute()
    const sourceId = randomUUID()
    const source = await api.insertInto('greenfield_developer_source_connections').values({
      source_connection_id: sourceId, product_id: moduleId, provider: 'github', repository: firstPartyRepository,
      repository_id: null, default_branch: 'main', credential_ref: null, state: 'ACTIVE',
      created_by_account_id: museId, created_at: now, updated_at: now, revoked_at: null,
    }).returning('signing_challenge').executeTakeFirstOrThrow()
    await sql`SELECT public.greenfield_source_authority_verify(${trustId}, ${sourceId},
      ${JSON.stringify({sourceConnectionId: sourceId, productId: moduleId, sourceBranch: 'main',
        repository: firstPartyRepository, repositoryId: 'disposable-first-party',
        commit: sourceCommit, challenge: source.signing_challenge,
        proofPath: '.well-known/modula-signing-source.json'})}::jsonb,
      'Disposable first-party source review')`.execute(trust)
    const activation = await sql<{request_id: string}>`SELECT public.greenfield_product_governance_request(
      ${moduleId}, ${museId}, 'ACTIVATE', NULL, 'Disposable first-party activation request'
    ) AS request_id`.execute(api)
    await sql`SELECT public.greenfield_product_governance_decide(${trustId}, ${activation.rows[0]!.request_id}, TRUE,
      'Disposable first-party activation approval')`.execute(trust)
    const firstPartyGrant = (await sql<{grant_id: string}>`SELECT public.greenfield_signing_grant_issue(
      ${andreiId}, 'modula', ${museId}, TRUE, FALSE, 'Disposable first-party signing authorization'
    ) AS grant_id`.execute(andrei)).rows[0]!.grant_id

    const registerIdentity = async (purpose: 'PUBLISHER' | 'MODULA_FIRST_PARTY', index: number) => {
      const providerKeyRef = `test/identity-${suffix}/${purpose}/${index}`
      const publicKey = signingProvider.createIdentity({providerKeyRef})
      const identityId = (await sql<{identity_id: string}>`SELECT public.greenfield_signing_identity_authority_register(
        'modula', ${`identity-${suffix}-${purpose}-${index}`}, ${publicKey.publicKeyPem}, ${publicKey.fingerprint},
        'DISPOSABLE_TEST', ${providerKeyRef}, ${purpose}, ${purpose === 'MODULA_FIRST_PARTY'},
        ${new Date(now.getTime() - 60_000)}, ${new Date(now.getTime() + 3_600_000)}, NULL
      ) AS identity_id`.execute(identity)).rows[0]!.identity_id
      registeredIdentityIds.push(identityId)
      return identityId
    }
    const orderedIdentity = async (purpose: 'PUBLISHER' | 'MODULA_FIRST_PARTY') => {
      for (let index = 0; index < 32; index++) {
        const identityId = await registerIdentity(purpose, index)
        if ((purpose === 'PUBLISHER') === (identityId[4]! < '8')) return identityId
        await sql`SELECT public.greenfield_signing_identity_authority_revoke(${identityId},
          'Disposable identity ordering rehearsal')`.execute(identity)
      }
      throw new Error('Could not establish opposing identity ordering in the disposable database')
    }
    const publisherIdentityId = await orderedIdentity('PUBLISHER')
    const firstPartyIdentityId = await orderedIdentity('MODULA_FIRST_PARTY')
    expect(publisherIdentityId < firstPartyIdentityId).toBe(true)

    const approvalFacts = buildPublisherReleaseApprovalFacts({manifest, sourceSha: sourceCommit, artifactSha256})
    const approvalSha = approvalFactsSha256(approvalFacts)
    await admin.insertInto('greenfield_publisher_release_jobs').values({
      job_id: jobId, module_id: moduleId, publisher_id: 'modula', created_by_account_id: museId,
      source_repository: firstPartyRepository, release_tag: releaseTag, source_commit: sourceCommit,
      version, channel: 'stable', artifact_sha256: artifactSha256, release_id: release.releaseId,
      state: 'awaiting_approval', cancelled_from_state: null, preview: {}, signature: {state: 'pending'},
      validation: {passed: true, checks: []}, permission_delta: null, permission_change_acknowledged: false,
      approval_candidate_facts: approvalFacts, approval_candidate_sha256: approvalSha, approval_candidate_at: now,
      approved_facts: null, approval_sha256: null, approved_at: null, approved_by_account_id: null,
      approval_invalidated_at: null, approval_invalidated_by_account_id: null, approval_invalidation_reason: null,
      signing_request_id: null, signing_idempotency_key: null, sign_requested_by_account_id: null,
      signing_identity_id: null, signing_started_at: null, signed_at: null, signing_receipt: null, error: null,
      idempotency_key: null, publish_requested_by_account_id: null, publish_started_at: null,
      publication_authorized_by_account_id: null, publication_authorized_at: null,
      revision: 1, created_at: now, updated_at: now, published_at: null, cancelled_at: null,
    } as never).execute()
    expect((await sql<{grant_dml: boolean; grant_issue: boolean; job_dml: boolean}>`
      SELECT pg_catalog.has_table_privilege(SESSION_USER::NAME,
          'public.greenfield_publisher_signing_grants', 'INSERT,UPDATE,DELETE') AS grant_dml,
        pg_catalog.has_function_privilege(SESSION_USER::NAME,
          'public.greenfield_signing_grant_issue(text,text,text,boolean,boolean,text)', 'EXECUTE') AS grant_issue,
        pg_catalog.has_table_privilege(SESSION_USER::NAME,
          'public.greenfield_publisher_release_jobs', 'INSERT,UPDATE,DELETE') AS job_dml
    `.execute(founderApprover)).rows[0]).toEqual({grant_dml: false, grant_issue: false, job_dml: false})
    expect((await sql<{allowed: boolean}>`SELECT public.greenfield_signing_approval_separation_satisfied(
      ${jobId}, ${firstPartyGrant}) AS allowed`.execute(api)).rows[0]?.allowed).toBe(false)
    const approvalUrl = `/v1/admin/signing/approval-candidates/${jobId}/approve`
    const approvalBody = {candidateSha256: approvalSha, evidenceReference: `review:founder-first-party/${suffix}`}
    expect((await app.inject({method: 'POST', url: approvalUrl, headers: {authorization: 'Bearer andrei-stale'},
      payload: approvalBody})).statusCode).toBe(401)
    const approved = await app.inject({method: 'POST', url: approvalUrl,
      headers: {authorization: 'Bearer andrei'}, payload: approvalBody})
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json().data).toMatchObject({jobId, approvedByAccountId: andreiId})
    expect((await sql<{allowed: boolean}>`SELECT public.greenfield_signing_approval_separation_satisfied(
      ${jobId}, ${firstPartyGrant}) AS allowed`.execute(api)).rows[0]?.allowed).toBe(true)
    await expect(sql`SELECT public.greenfield_release_approver_record_authenticated(
      ${museId}, ${jobId}, ${approvalSha}, 'review:forged')`.execute(founderApprover))
      .rejects.toMatchObject({code: '42501'})
    const signing = await new PublisherReleaseConsoleService(api, config, {} as never,
      {githubEnabled: false, onlineSigningEnabled: true}).requestSigning(museId, jobId, undefined, null)
    expect(signing.state).toBe('signing')
    expect((await admin.selectFrom('greenfield_publisher_release_jobs').select('signing_grant_id')
      .where('job_id', '=', jobId).executeTakeFirstOrThrow()).signing_grant_id).toBe(firstPartyGrant)
    expect((await sql<{allowed: boolean}>`SELECT public.greenfield_signing_job_authorized(${jobId}) AS allowed`
      .execute(api)).rows[0]?.allowed).toBe(true)
    try {
      await expect(runner.transaction().execute(async trx => {
        const claimed = await sql<{identity_id: string; identity_purpose: string}>`
          SELECT identity_id, identity_purpose FROM public.greenfield_signing_runner_claim(
            'disposable-first-party-identity', 600000
          )`.execute(trx)
        expect(claimed.rows).toEqual([{identity_id: firstPartyIdentityId, identity_purpose: 'MODULA_FIRST_PARTY'}])
        throw new Error('Roll back disposable identity-selection claim')
      })).rejects.toThrow('Roll back disposable identity-selection claim')
    } finally {
      await admin.updateTable('greenfield_publisher_release_jobs').set({state: 'conflicted'})
        .where('job_id', '=', jobId).execute()
    }
  }, 60_000)

  it('lets an authenticated deletion close a builder profile and archive owned products without restoring signing', async () => {
    await expect(api.deleteFrom('greenfield_developer_profiles').where('account_id', '=', halfId)
      .execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_developer_profiles').set({status: 'CLOSED'})
      .where('account_id', '=', halfId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_developer_products').set({state: 'ARCHIVED'})
      .where('product_id', '=', productId).execute()).rejects.toMatchObject({code: '42501'})
    const before = await api.selectFrom('greenfield_developer_products').select('signing_epoch')
      .where('product_id', '=', productId).executeTakeFirstOrThrow()
    const accountData = new GreenfieldAccountDataService(api)
    const request = await accountData.requestDeletion(halfId, `signing-closure-${suffix}`,
      {at: new Date(), strength: 'strong'}, true)
    await api.updateTable('greenfield_account_data_requests').set({not_before: new Date(0)})
      .where('data_request_id', '=', request.data_request_id).execute()
    const completed = await accountData.advance(halfId, request.data_request_id)
    expect(completed.request.state).toBe('COMPLETED')
    expect((await api.selectFrom('greenfield_developer_profiles').select('status')
      .where('account_id', '=', halfId).executeTakeFirstOrThrow()).status).toBe('CLOSED')
    const archived = await api.selectFrom('greenfield_developer_products').select(['state', 'signing_epoch'])
      .where('product_id', '=', productId).executeTakeFirstOrThrow()
    expect(archived.state).toBe('ARCHIVED')
    expect(Number(archived.signing_epoch)).toBe(Number(before.signing_epoch) + 1)
    await expect(api.updateTable('greenfield_developer_profiles').set({status: 'ACTIVE'})
      .where('account_id', '=', halfId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(api.updateTable('greenfield_developer_products').set({state: 'ACTIVE'})
      .where('product_id', '=', productId).execute()).rejects.toMatchObject({code: '42501'})
    await expect(new PublisherOnlineSigningAuthority(api, config).requireAuthorization({
      accountId: halfId, publisherId, moduleId: productId, sourceRepository: repository,
    })).rejects.toMatchObject({code: 'SIGNING_AUTHORIZATION_REQUIRED'})
  })
})
