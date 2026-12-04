/**
 * Forge codegen + publish (migration 107).
 *
 * DB-backed suite on a disposable Postgres (MODULA_TEST_DATABASE_URL;
 * describe.skip without it), following the GAI-02 pattern: a bare Fastify
 * app with registerForgeRoutes and stub sessions, so no authority DBs or
 * live services are needed. The release service is constructed the same
 * way the publisher release-job processor constructs it (null governance
 * authority).
 *
 * Signing keys are generated in-test only (Ed25519, node:crypto). No real
 * keys, no real signatures, no network.
 *
 * Test-only key registration: the 094 hardening trigger refuses a direct
 * insert into greenfield_publisher_signing_keys unless a matching row in
 * greenfield_publisher_signing_key_lifecycle_transitions exists in the
 * same transaction (same SESSION_USER, same pg_current_xact_id). The
 * helpers below write exactly the rows the signing-identity authority
 * function writes (transition + key + event, one transaction) — the same
 * tables, the same trigger checks, a disposable DB, test-only keys. The
 * production verify path is untouched.
 */
import {generateKeyPairSync, randomUUID, sign, type KeyObject} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {sql} from 'kysely'
import {Client} from 'pg'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {buildPublisherReleaseStatement, parsePublisherPublicKey, statementBytes} from '../src/modules/release-signing.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {ForgeCodegenError, generateForgeModule, parseForgeDraftInput, validateGeneratedModule} from '../src/forge/codegen.js'
import {validateMpsFrontendArtifact} from '@modula/greenfield-product-standard'
import {registerForgeRoutes} from '../src/forge/routes.js'
import {adapterManifest, evidenceFor} from './helpers/registry-fixtures.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'

async function registerTestSigningKey(db: ModulaDb, publisherId: string, keyId: string, publicKeyPem: string, actorAccountId: string): Promise<string> {
  const {fingerprint} = parsePublisherPublicKey(publicKeyPem)
  const eventId = randomUUID()
  const transitionId = `psklt_${randomUUID()}`
  const operationId = `psklo_${randomUUID()}`
  const identityId = `psi_${randomUUID()}`
  const now = new Date()
  await db.transaction().execute(async trx => {
    await sql`INSERT INTO greenfield_publisher_signing_key_lifecycle_transitions
      (transition_id, operation_id, event_id, event_type, key_id, publisher_id, related_key_id, identity_id, related_identity_id, reason, actor_account_id, actor_database_role, database_transaction_id, public_key_fingerprint, details, occurred_at)
      VALUES (${transitionId}, ${operationId}, ${eventId}, 'registered', ${keyId}, ${publisherId}, NULL, ${identityId}, NULL, NULL, ${actorAccountId}, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), ${fingerprint}, '{}'::jsonb, ${now})`.execute(trx)
    await trx.insertInto('greenfield_publisher_signing_keys').values({
      key_id: keyId, publisher_id: publisherId, algorithm: 'Ed25519', public_key_pem: publicKeyPem, fingerprint,
      state: 'ACTIVE', valid_from: new Date(Date.now() - 60_000), valid_until: new Date(Date.now() + 3_600_000),
      rotated_at: null, rotated_to_key_id: null, revoked_at: null, revocation_reason: null,
      registered_by_account_id: actorAccountId, created_at: now, updated_at: now,
    }).execute()
    await trx.insertInto('greenfield_publisher_signing_key_events').values({
      event_id: eventId, key_id: keyId, publisher_id: publisherId, event_type: 'registered',
      related_key_id: null, reason: null, actor_account_id: actorAccountId, created_at: now,
    }).execute()
  })
  return identityId
}

async function grantTestReleaseAuthorities(db: ModulaDb, approverAccountId: string): Promise<void> {
  // The 092 governance triggers refuse the verify/publish state
  // transitions unless the session's database role holds the matching
  // authority principal. In production the grant installer provisions
  // these for the service roles; here the test role (postgres, the
  // stand-in for the API role) gets the same principals on the disposable
  // DB: TRUST_VERIFIER for the signature verification update, and
  // PUBLICATION_AUTHORITY + RELEASE_APPROVER bound to the admin account
  // for the publish transition. No production code or trigger changes.
  await sql`INSERT INTO greenfield_publisher_release_authority_principals (database_role, authority, account_id, active, revoked_at)
    VALUES (SESSION_USER::NAME, 'TRUST_VERIFIER', NULL, TRUE, NULL),
           (SESSION_USER::NAME, 'PUBLICATION_AUTHORITY', ${approverAccountId}, TRUE, NULL),
           (SESSION_USER::NAME, 'RELEASE_APPROVER', ${approverAccountId}, TRUE, NULL)
    ON CONFLICT (database_role, authority) DO UPDATE SET account_id = EXCLUDED.account_id, active = TRUE, revoked_at = NULL`.execute(db)
}

async function revokeTestSigningKey(db: ModulaDb, publisherId: string, keyId: string, identityId: string, reason: string, actorAccountId: string): Promise<void> {
  const eventId = randomUUID()
  const transitionId = `psklt_${randomUUID()}`
  const operationId = `psklo_${randomUUID()}`
  await db.transaction().execute(async trx => {
    const {rows} = await sql<{now: Date}>`SELECT pg_catalog.clock_timestamp() AS now`.execute(trx)
    const now = rows[0]!.now
    await sql`INSERT INTO greenfield_publisher_signing_key_lifecycle_transitions
      (transition_id, operation_id, event_id, event_type, key_id, publisher_id, related_key_id, identity_id, related_identity_id, reason, actor_account_id, actor_database_role, database_transaction_id, public_key_fingerprint, details, occurred_at)
      VALUES (${transitionId}, ${operationId}, ${eventId}, 'revoked', ${keyId}, ${publisherId}, NULL, ${identityId}, NULL, ${reason}, ${actorAccountId}, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), NULL, '{}'::jsonb, ${now})`.execute(trx)
    await trx.updateTable('greenfield_publisher_signing_keys')
      .set({state: 'REVOKED', revoked_at: now, revocation_reason: reason, updated_at: now})
      .where('key_id', '=', keyId).execute()
    await trx.insertInto('greenfield_publisher_signing_key_events').values({
      event_id: eventId, key_id: keyId, publisher_id: publisherId, event_type: 'revoked',
      related_key_id: null, reason, actor_account_id: actorAccountId, created_at: now,
    }).execute()
    // greenfield_module_revocations is authority-gated (its own trigger
    // refuses a direct insert); the revocation row is a side effect of the
    // service revoke, not part of what verify() reads, so it is omitted.
    await trx.updateTable('greenfield_module_release_signatures')
      .set({verification_state: 'revokedKey', revoked_at: now, verification_detail: `Signing key revoked: ${reason}`})
      .where('signature_key_id', '=', keyId).where('revoked_at', 'is', null).execute()
  })
}

let databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const ownerId = `forge-owner-${suffix}`
const adminId = `forge-admin-${suffix}`
const otherId = `forge-other-${suffix}`
const keyId = `forge-test-${suffix}`
const moduleId = `digital.modula.forge-${suffix}`

function draftInput(overrides: Record<string, unknown> = {}) {
  return {
    moduleId,
    version: '0.1.0',
    name: 'Forge Test Module',
    description: 'A generated module fixture for the Forge pipeline.',
    permissions: [{permission: `records:module.${moduleId}.item:read`, reason: 'Read account-owned item records.'}],
    collections: [{id: 'item', title: 'Items'}],
    ...overrides,
  }
}

describeIfDb('forge codegen + publish', () => {
  let app: FastifyInstance
  let db: ModulaDb
  let keys: {privateKey: KeyObject; publicKeyPem: string}
  let n = 0
  const nextModuleId = () => `digital.modula.forge-${suffix}-${++n}`

  const auth = (token: string) => ({authorization: `Bearer ${token}`})
  const owner = () => auth('token-owner')
  const admin = () => auth('token-admin')

  async function createDraft(input: Record<string, unknown>, headers: Record<string, string> = owner()) {
    return app.inject({method: 'POST', url: '/v1/forge/drafts', headers, payload: input})
  }

  // The refusal code travels on ForgeCodegenError.forgeCode, not in the
  // message, so toThrow(/FORGE_UNGENERATABLE/) cannot see it: assert the
  // code on the thrown error instead.
  function expectUngeneratable(input: unknown) {
    try {
      parseForgeDraftInput(input)
      expect.unreachable('expected FORGE_UNGENERATABLE')
    } catch (error) {
      expect(error).toBeInstanceOf(ForgeCodegenError)
      expect((error as ForgeCodegenError).forgeCode).toBe('FORGE_UNGENERATABLE')
    }
  }

  async function driveToApproved(draftId: string, input: Record<string, unknown>) {
    const generate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(generate.statusCode, generate.body).toBe(200)
    const validate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    expect(validate.statusCode, validate.body).toBe(200)
    expect(validate.json().data.validation.passed).toBe(true)
    const submit = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/submit-for-review`, headers: owner(), payload: {}})
    expect(submit.statusCode, submit.body).toBe(200)
    const approve = await app.inject({method: 'POST', url: `/v1/admin/forge/reviews/${draftId}/approve`, headers: admin(), payload: {}})
    expect(approve.statusCode, approve.body).toBe(200)
    expect(approve.json().data.status).toBe('approved')
    return {generate: generate.json().data, validate: validate.json().data, approve: approve.json().data}
  }

  function signFor(input: Record<string, unknown>, overrides: {artifactSha256?: string; keyId?: string; privateKey?: KeyObject} = {}) {
    const generated = generateForgeModule(parseForgeDraftInput(input))
    const statement = buildPublisherReleaseStatement({
      manifest: generated.manifest,
      sourceSha: generated.manifest.source.commit,
      artifactSha256: overrides.artifactSha256 ?? generated.packageSha256,
      productManifestSha256: generated.productManifestSha256,
      frontendSha256: generated.frontendSha256,
      signingKeyId: overrides.keyId ?? keyId,
    })
    return {
      algorithm: 'Ed25519',
      keyId: overrides.keyId ?? keyId,
      value: sign(null, statementBytes(statement), overrides.privateKey ?? keys.privateKey).toString('base64url'),
    }
  }

  beforeAll(async () => {
    // Isolated database: this suite grants TRUST_VERIFIER /
    // PUBLICATION_AUTHORITY / RELEASE_APPROVER principals to the test
    // role (see grantTestReleaseAuthorities), which is a role-level change
    // that would weaken the "ordinary database client cannot forge a
    // publish" assertions of the sibling publisher suites if it landed in
    // the shared test DB. So Forge runs on <db>_forge, created on demand.
    const sharedUrl = new URL(databaseUrl!)
    const isolatedName = `${sharedUrl.pathname.replace(/^\//, '')}_forge`
    // CREATE DATABASE needs CREATEDB, which the restricted test role lacks
    // in CI; use the admin (superuser) connection when set, falling back
    // to the derived maintenance URL for local runs.
    const maintenanceUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
      ? new URL(process.env.MODULA_TEST_ADMIN_DATABASE_URL)
      : new URL(sharedUrl)
    maintenanceUrl.pathname = '/postgres'
    // The isolated DB must belong to the test role (sibling suites use
    // OWNER modula_migrator): otherwise migrateUp runs as the restricted
    // role against a superuser-owned DB and CREATE TABLE is denied on
    // schema public. The owner is the test URL's own user, so local runs
    // with a superuser test URL keep working.
    const isolatedOwner = decodeURIComponent(sharedUrl.username)
    const ownerClause = isolatedOwner ? ` OWNER "${isolatedOwner.replaceAll('"', '""')}"` : ''
    const maintenance = new Client({connectionString: maintenanceUrl.toString()})
    await maintenance.connect()
    try {
      await maintenance.query(`CREATE DATABASE "${isolatedName}"${ownerClause}`)
    } catch (error) {
      if ((error as {code?: string}).code !== '42P04') throw error
    } finally {
      await maintenance.end()
    }
    const isolatedUrl = new URL(sharedUrl)
    isolatedUrl.pathname = `/${isolatedName}`
    databaseUrl = isolatedUrl.toString()
    await migrateUp(databaseUrl)
    db = createDb(databaseUrl!)
    for (const [accountId, handle] of [[ownerId, 'forge-owner'], [adminId, 'andrei'], [otherId, 'forge-other']] as const) {
      await db
        .insertInto('greenfield_accounts')
        .values({account_id: accountId, primary_handle: handle, status: 'active', created_at: new Date(), updated_at: new Date()})
        .execute()
    }
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'digital.modula')
    await grantTestReleaseAuthorities(db, adminId)
    keys = (() => {
      const pair = generateKeyPairSync('ed25519')
      return {privateKey: pair.privateKey, publicKeyPem: pair.publicKey.export({format: 'pem', type: 'spki'}).toString()}
    })()
    await registerTestSigningKey(db, 'modula', keyId, keys.publicKeyPem, adminId)
    app = Fastify()
    await registerForgeRoutes(
      app,
      db,
      {adminHandles: ['andrei']} as never,
      {resolveAccess: async (token: string) => (token === 'token-owner' ? {accountId: ownerId} : token === 'token-admin' ? {accountId: adminId} : token === 'token-other' ? {accountId: otherId} : null)} as never,
      {profileConfig: {}, writeConfig: {}},
    )
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('draft → generate → validate happy path, byte-identical across generations', async () => {
    const input = draftInput()
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    expect(created.json().data.status).toBe('draft')

    const first = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data.status).toBe('generated')
    expect(first.json().data.packageSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(first.json().data.generatedManifest.standardVersion).toBe('2.1.0')
    expect(first.json().data.generatedManifest.manifestVersion).toBe(2)
    const second = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(second.statusCode, second.body).toBe(200)
    expect(second.json().data.packageSha256).toBe(first.json().data.packageSha256)

    const validated = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    expect(validated.statusCode, validated.body).toBe(200)
    expect(validated.json().data.status).toBe('validated')
    expect(validated.json().data.validation.passed).toBe(true)
    expect(validated.json().data.validation.checks.map((c: {id: string}) => c.id)).toEqual([
      'mp02-contract',
      'module-standard',
      'permission-scheme',
      'size-limits',
      'generated-module-tests',
      'signature-readiness',
    ])

    const status = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}/status`, headers: owner()})
    expect(status.json().data.status).toBe('validated')
    expect(status.json().data.validationPassed).toBe(true)
  })

  it('ungeneratable drafts fail closed, and id collisions with existing releases are refused', async () => {
    const bad = await createDraft(draftInput({moduleId: 'not a module id'}))
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.details.forgeCode).toBe('FORGE_UNGENERATABLE')

    // Unknown top-level fields are stripped by Fastify's default AJV
    // (removeAdditional) before the handler, so the create succeeds and the
    // field is simply absent from the stored draft. The service-level
    // unknown-field refusal is still enforced for any caller that reaches
    // parseForgeDraftInput directly (unit-tested below).
    const unknown = await createDraft({...draftInput({moduleId: nextModuleId()}), surpriseField: true})
    expect(unknown.statusCode).toBe(201)
    expect((unknown.json().data.draft as Record<string, unknown>).surpriseField).toBeUndefined()

    // A release already exists for this module+version: neither create nor
    // generate may proceed (corrections are new versions).
    const takenId = nextModuleId()
    const taken = adapterManifest(takenId, '0.1.0')
    await new GreenfieldModuleReleaseService(db).importPendingReview(taken, evidenceFor(taken))
    const createTaken = await createDraft(draftInput({moduleId: takenId}))
    expect(createTaken.statusCode).toBe(409)
    const draftForGenerate = await createDraft(draftInput({moduleId: nextModuleId(), version: '0.2.0'}))
    expect(draftForGenerate.statusCode, draftForGenerate.body).toBe(201)
    const draftId = draftForGenerate.json().data.draftId as string
    const colliding = adapterManifest(draftForGenerate.json().data.moduleId, '0.2.0')
    await new GreenfieldModuleReleaseService(db).importPendingReview(colliding, evidenceFor(colliding))
    const generate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(generate.statusCode).toBe(400)
    expect(generate.json().error.details.forgeCode).toBe('FORGE_UNGENERATABLE')
    const reread = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}`, headers: owner()})
    expect(reread.json().data.status).toBe('draft')
    expect(reread.json().data.packageSha256).toBeNull()
  })

  it('validation catches the rc.6 trio: product version, permission scheme, size', async () => {
    // (a) Product contract version — the repo-real form of the rc.6
    // productUiVersion failure: productStandard / schema / frontend
    // artifact schemaVersion must be the known MPS 1.0 values.
    const good = generateForgeModule(parseForgeDraftInput(draftInput()))
    const tamperedProduct = {...good, productManifest: {...good.productManifest, productStandard: '9.9'}}
    const tampered = validateGeneratedModule(parseForgeDraftInput(draftInput()), tamperedProduct)
    expect(tampered.passed).toBe(false)
    const standardCheck = tampered.checks.find(c => c.id === 'module-standard')!
    expect(standardCheck.passed).toBe(false)
    expect(standardCheck.failures.join(' ')).toMatch(/productStandard must be 1\.0-RC/)
    const tamperedFrontend = {
      ...good,
      productManifest: {...good.productManifest, frontend: {mode: 'declarative', artifact: {schemaVersion: '9.9.9'}}},
    }
    expect(validateGeneratedModule(parseForgeDraftInput(draftInput()), tamperedFrontend).checks.find(c => c.id === 'module-standard')!.failures.join(' ')).toMatch(/schemaVersion must be 1\.0\.0/)

    // (b) Permission outside the catalogue scheme — the rc.6 `module.*`
    // mismatch — fails validation with the offending declaration named.
    const badPerm = draftInput({moduleId: nextModuleId(), permissions: [{permission: 'module.foo:read', reason: 'Read module things.'}]})
    const createdBad = await createDraft(badPerm)
    expect(createdBad.statusCode, createdBad.body).toBe(201)
    const badId = createdBad.json().data.draftId as string
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${badId}/generate`, headers: owner(), payload: {}})
    const validatedBad = await app.inject({method: 'POST', url: `/v1/forge/drafts/${badId}/validate`, headers: owner(), payload: {}})
    expect(validatedBad.statusCode, validatedBad.body).toBe(200)
    expect(validatedBad.json().data.validation.passed).toBe(false)
    expect(validatedBad.json().data.status).toBe('generated')
    const permCheck = validatedBad.json().data.validation.checks.find((c: {id: string}) => c.id === 'permission-scheme')
    expect(permCheck.failures.join(' ')).toMatch(/Unknown module permission: module\.foo:read/)

    // (c) Oversized package — the 10 MiB generator limit binds (the
    // Distribution 03 limit is 50 MiB; both are reported by the check).
    const padded = {...good, packageBytes: Buffer.alloc(11 * 1024 * 1024, 0x78)}
    const oversized = validateGeneratedModule(parseForgeDraftInput(draftInput()), padded)
    const sizeCheck = oversized.checks.find(c => c.id === 'size-limits')!
    expect(sizeCheck.passed).toBe(false)
    expect(sizeCheck.failures.join(' ')).toMatch(/over the 10 MiB generator limit/)
    const under = {...good, packageBytes: Buffer.alloc(9 * 1024 * 1024, 0x78)}
    expect(validateGeneratedModule(parseForgeDraftInput(draftInput()), under).checks.find(c => c.id === 'size-limits')!.passed).toBe(true)
  })

  it('publish without approval is refused and writes no registry row', async () => {
    const input = draftInput({moduleId: nextModuleId()})
    const created = await createDraft(input)
    const draftId = created.json().data.draftId as string
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(input)}})
    expect(publish.statusCode).toBe(409)
    expect(publish.json().error.details.forgeCode).toBe('FORGE_NOT_APPROVED')
    expect(await new GreenfieldModuleReleaseService(db).getRelease(input.moduleId, '0.1.0')).toBeUndefined()
  })

  it('publish without a signature is refused and writes no registry row', async () => {
    const input = draftInput({moduleId: nextModuleId()})
    const created = await createDraft(input)
    const draftId = created.json().data.draftId as string
    await driveToApproved(draftId, input)
    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {}})
    expect(publish.statusCode).toBe(400)
    expect(publish.json().error.details.forgeCode).toBe('FORGE_SIGNATURE_REQUIRED')
    expect(await new GreenfieldModuleReleaseService(db).getRelease(input.moduleId, '0.1.0')).toBeUndefined()
  })

  it('publish with a bad signature is refused: unknown key, wrong bytes, revoked key', async () => {
    const input = draftInput({moduleId: nextModuleId()})
    const created = await createDraft(input)
    const draftId = created.json().data.draftId as string
    await driveToApproved(draftId, input)

    const unknownKey = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(input, {keyId: 'forge-test-unknown-key'})}})
    expect(unknownKey.statusCode).toBe(400)
    expect(unknownKey.json().error.details.forgeCode).toBe('FORGE_SIGNATURE_INVALID')
    expect(await new GreenfieldModuleReleaseService(db).getRelease(input.moduleId, '0.1.0')).toBeUndefined()

    const tampered = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(input, {artifactSha256: 'f'.repeat(64)})}})
    expect(tampered.statusCode).toBe(400)
    expect(tampered.json().error.details.forgeCode).toBe('FORGE_SIGNATURE_INVALID')
    expect(await new GreenfieldModuleReleaseService(db).getRelease(input.moduleId, '0.1.0')).toBeUndefined()

    const revokedKeys = generateKeyPairSync('ed25519')
    const revokedKeyId = `forge-test-revoked-${suffix}`
    const revokedIdentityId = await registerTestSigningKey(db, 'modula', revokedKeyId, revokedKeys.publicKey.export({format: 'pem', type: 'spki'}).toString(), adminId)
    await revokeTestSigningKey(db, 'modula', revokedKeyId, revokedIdentityId, 'test revocation', adminId)
    const revoked = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(input, {keyId: revokedKeyId, privateKey: revokedKeys.privateKey})}})
    expect(revoked.statusCode).toBe(400)
    expect(revoked.json().error.details.forgeCode).toBe('FORGE_SIGNATURE_INVALID')
    expect(await new GreenfieldModuleReleaseService(db).getRelease(input.moduleId, '0.1.0')).toBeUndefined()
  })

  it('publish happy path: approved + valid signature → published release, immutable version', async () => {
    const input = draftInput({moduleId: nextModuleId()})
    const created = await createDraft(input)
    const draftId = created.json().data.draftId as string
    const {generate} = await driveToApproved(draftId, input)
    const packageSha256 = generate.packageSha256 as string

    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(input)}})
    expect(publish.statusCode, publish.body).toBe(200)
    expect(publish.json().data.release.releaseState).toBe('published')
    expect(publish.json().data.release.releaseSha256).toBe(packageSha256)
    expect(publish.json().data.release.signatureState).toBe('signed')
    expect(publish.json().data.draft.status).toBe('published')
    expect(publish.json().data.draft.releaseId).toBe(publish.json().data.release.releaseId)

    const release = await new GreenfieldModuleReleaseService(db).getRelease(input.moduleId, '0.1.0')
    expect(release?.releaseState).toBe('published')
    expect(release?.releaseSha256).toBe(packageSha256)
    const blob = await db.selectFrom('greenfield_release_asset_blobs').select(['sha256', 'byte_size']).where('sha256', '=', packageSha256).executeTakeFirst()
    expect(blob?.byte_size).toBeGreaterThan(0)
    const artifact = await db.selectFrom('greenfield_release_artifacts').selectAll().where('release_id', '=', release!.releaseId).where('kind', '=', 'module-package').executeTakeFirst()
    expect(artifact?.sha256).toBe(packageSha256)

    // Forge publish runs MPS ingest: the ingestion + frontend rows the
    // install-time trust check compares the signed statement against.
    // Without them the release is 'invalid' and cannot be installed.
    const gen = generateForgeModule(parseForgeDraftInput(input))
    const ingestion = await db.selectFrom('greenfield_mps_ingestions').select(['manifest_sha256', 'release_id']).where('release_id', '=', release!.releaseId).executeTakeFirst()
    expect(ingestion?.manifest_sha256).toBe(gen.productManifestSha256)
    const frontend = await db.selectFrom('greenfield_release_frontends').select(['artifact_sha256', 'release_id']).where('release_id', '=', release!.releaseId).executeTakeFirst()
    expect(frontend?.artifact_sha256).toBe(gen.frontendSha256)

    // Second publish of the same version is refused.
    const again = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(input)}})
    expect(again.statusCode).toBe(409)
  })

  it('generated frontend artifact passes the MPS 1.0 frontend validator', async () => {
    // Regression: codegen used to emit schemaVersion/entryView keys, views
    // without kind/root and no routes, which the MPS validator rejects
    // with MPS-FRONTEND-100 — and every Forge-published module was then
    // un-installable (install trust: invalid, no ingestion rows).
    const gen = generateForgeModule(parseForgeDraftInput(draftInput({moduleId: nextModuleId()})))
    const artifact = (gen.productManifest.frontend as {artifact: {path: string; mediaType: string; sha256: string; schemaVersion: string; entryView?: string}}).artifact
    const result = validateMpsFrontendArtifact({
      bytes: gen.frontendBytes,
      metadata: {
        path: artifact.path,
        mediaType: 'application/vnd.modula.frontend+json',
        sha256: artifact.sha256,
        schemaVersion: artifact.schemaVersion,
        entryView: artifact.entryView,
      },
      productId: gen.manifest.moduleId,
      version: gen.manifest.version,
      mode: 'declarative',
    })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.artifact?.entry).toBe('home')
  })

  it('approval goes stale on edit, and publish refuses a stale approval', async () => {
    const input = draftInput({moduleId: nextModuleId()})
    const created = await createDraft(input)
    const draftId = created.json().data.draftId as string
    await driveToApproved(draftId, input)

    // Editing an approved draft reopens it and voids the approval; the
    // review history is preserved.
    const patched = await app.inject({method: 'PATCH', url: `/v1/forge/drafts/${draftId}`, headers: owner(), payload: {description: 'Edited after approval.'}})
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.status).toBe('draft')
    expect(patched.json().data.packageSha256).toBeNull()
    expect(patched.json().data.reviews).toHaveLength(1)
    expect(patched.json().data.reviews[0].decision).toBe('approved')
    const publishDraft = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor({...input, description: 'Edited after approval.'})}})
    expect(publishDraft.statusCode).toBe(409)
    expect(publishDraft.json().error.details.forgeCode).toBe('FORGE_NOT_APPROVED')

    // Re-approve, then simulate bytes changing under the approval (not
    // reachable via the API — edits reopen the draft — so this is a
    // direct row update proving the publish guard itself).
    const edited = {...input, description: 'Edited after approval.'}
    await driveToApproved(draftId, edited)
    await db.updateTable('forge_drafts').set({package_sha256: '0'.repeat(64)}).where('draft_id', '=', draftId).execute()
    const stale = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(edited)}})
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.details.forgeCode).toBe('FORGE_APPROVAL_STALE')
    expect(await new GreenfieldModuleReleaseService(db).getRelease(input.moduleId, '0.1.0')).toBeUndefined()
  })

  it('stale template pin is refused at validate and at publish (FORGE_TEMPLATE_STALE)', async () => {
    // The retired pin (Standard 1.0.0 template, 2026-10-15): a draft
    // generated before the Builder Programme step 1 refresh carries it on
    // its row. The pin check fires before any re-derivation, so the draft
    // is refused even though its stored package bytes are untouched.
    const oldPin = 'v1:bccf730cfa6ecb27b319daa01a05a84d1845ea11'

    // Validate refusal: the draft stays generated, nothing is validated.
    const input = draftInput({moduleId: nextModuleId()})
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    await db.updateTable('forge_drafts').set({template_pin: oldPin}).where('draft_id', '=', draftId).execute()
    const validated = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    expect(validated.statusCode).toBe(400)
    expect(validated.json().error.details.forgeCode).toBe('FORGE_TEMPLATE_STALE')
    const reread = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}`, headers: owner()})
    expect(reread.json().data.status).toBe('generated')
    expect(reread.json().data.templatePin).toBe(oldPin)

    // Publish refusal: an approved draft whose pin went stale (template
    // refreshed after approval) cannot publish, and writes no registry row.
    const approvedInput = draftInput({moduleId: nextModuleId()})
    const approvedCreated = await createDraft(approvedInput)
    const approvedDraftId = approvedCreated.json().data.draftId as string
    await driveToApproved(approvedDraftId, approvedInput)
    await db.updateTable('forge_drafts').set({template_pin: oldPin}).where('draft_id', '=', approvedDraftId).execute()
    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${approvedDraftId}/publish`, headers: owner(), payload: {signature: signFor(approvedInput)}})
    expect(publish.statusCode).toBe(400)
    expect(publish.json().error.details.forgeCode).toBe('FORGE_TEMPLATE_STALE')
    expect(await new GreenfieldModuleReleaseService(db).getRelease(approvedInput.moduleId, '0.1.0')).toBeUndefined()
  })

  it('reject → edit → resubmit: the rejected review is preserved, a new review supersedes it', async () => {
    const input = draftInput({moduleId: nextModuleId()})
    const created = await createDraft(input)
    const draftId = created.json().data.draftId as string
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/submit-for-review`, headers: owner(), payload: {}})

    const queue = await app.inject({method: 'GET', url: '/v1/admin/forge/reviews', headers: admin()})
    expect(queue.statusCode).toBe(200)
    expect(queue.json().data.items.some((item: {draftId: string}) => item.draftId === draftId)).toBe(true)

    const rejected = await app.inject({method: 'POST', url: `/v1/admin/forge/reviews/${draftId}/reject`, headers: admin(), payload: {reason: 'Needs a better description.'}})
    expect(rejected.statusCode, rejected.body).toBe(200)
    expect(rejected.json().data.status).toBe('rejected')
    expect(rejected.json().data.reviews[0].decision).toBe('rejected')
    expect(rejected.json().data.reviews[0].reason).toBe('Needs a better description.')

    const edited = await app.inject({method: 'PATCH', url: `/v1/forge/drafts/${draftId}`, headers: owner(), payload: {description: 'A better description, after review.'}})
    expect(edited.json().data.status).toBe('draft')
    await driveToApproved(draftId, {...input, description: 'A better description, after review.'})
    const reread = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}`, headers: owner()})
    expect(reread.json().data.reviews).toHaveLength(2)
    expect(reread.json().data.reviews[0].decision).toBe('approved')
    expect(reread.json().data.reviews[1].decision).toBe('rejected')
  })

  it('newsroom draft: group emitted with derived ids, source repo rides, approval keeps the group', async () => {
    const newsroomModuleId = nextModuleId()
    const input = draftInput({
      moduleId: newsroomModuleId,
      name: 'Newsroom',
      description: 'The Modula mail editor as a module — compose announcements, release notes and the Morning Paper.',
      permissions: [
        {permission: `records:module.${newsroomModuleId}.editions:read`, reason: 'Newsroom reads its own edition drafts.'},
        {permission: `records:module.${newsroomModuleId}.editions:write`, reason: 'Newsroom saves edition drafts.'},
      ],
      collections: [{id: 'editions', title: 'Editions'}],
      functions: [
        {id: 'compose-edition', title: 'Compose edition', executionMode: 'server', mutating: true},
        {id: 'preview-edition', title: 'Preview edition', executionMode: 'server', mutating: false},
      ],
      newsroom: [
        {editorId: 'newsroom-announcements', title: 'Announcements', kind: 'announcement', audience: 'module-installers', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
        {editorId: 'newsroom-release-notes', title: 'Release notes', kind: 'release-note', audience: 'module-installers', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
        {editorId: 'newsroom-paper', title: 'Morning Paper', kind: 'paper', audience: 'everyone', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
      ],
      sourceRepository: 'modula-mod/modula-newsroom',
    })
    // Pure codegen first: the group is emitted with derived ids and the
    // repo link rides in both the manifest and the product manifest.
    const parsed = parseForgeDraftInput(input)
    const first = generateForgeModule(parsed)
    expect(first.manifest.contributions?.newsroom).toHaveLength(3)
    expect(first.manifest.contributions?.newsroom?.map(editor => editor.id)).toEqual([
      `${newsroomModuleId}.newsroom.newsroom-announcements`,
      `${newsroomModuleId}.newsroom.newsroom-release-notes`,
      `${newsroomModuleId}.newsroom.newsroom-paper`,
    ])
    expect(first.manifest.contributions?.newsroom?.map(editor => editor.kind)).toEqual(['announcement', 'release-note', 'paper'])
    expect(first.manifest.source.repository).toBe('modula-mod/modula-newsroom')
    expect((first.productManifest.source as {repository: string}).repository).toBe('modula-mod/modula-newsroom')
    expect(first.templatePin).toBe(`v4:${first.templateSourceCommit}`)
    expect(validateGeneratedModule(parsed, first).passed).toBe(true)
    const second = generateForgeModule(parsed)
    expect(second.packageSha256).toBe(first.packageSha256)

    // Default repo when the draft names none: still modula-mod/modula-latest.
    const plain = generateForgeModule(parseForgeDraftInput(draftInput({moduleId: nextModuleId()})))
    expect(plain.manifest.source.repository).toBe('modula-mod/modula-latest')
    expect(plain.manifest.contributions?.newsroom).toBeUndefined()

    // HTTP drive to approved: the stored manifest still contains the group.
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    const {approve} = await driveToApproved(draftId, input)
    expect(approve.status).toBe('approved')
    const stored = approve.generatedManifest as {contributions?: {newsroom?: Array<{id: string; editorId: string}>}; source?: {repository: string}}
    expect(stored.contributions?.newsroom).toHaveLength(3)
    expect(stored.contributions?.newsroom?.map(editor => editor.editorId)).toEqual(['newsroom-announcements', 'newsroom-release-notes', 'newsroom-paper'])
    expect(stored.source?.repository).toBe('modula-mod/modula-newsroom')

    // PATCH can add the group to a plain draft: the merged draft parses
    // and generates with the group.
    const plainCreated = await createDraft(draftInput({moduleId: nextModuleId()}))
    expect(plainCreated.statusCode, plainCreated.body).toBe(201)
    const plainId = plainCreated.json().data.draftId as string
    const patched = await app.inject({method: 'PATCH', url: `/v1/forge/drafts/${plainId}`, headers: owner(), payload: {newsroom: [{editorId: 'newsroom-paper', title: 'Morning Paper', kind: 'paper', audience: 'everyone', blocks: ['headline']}], sourceRepository: 'modula-mod/modula-newsroom'}})
    expect(patched.statusCode, patched.body).toBe(200)
    expect((patched.json().data.draft as Record<string, unknown>).newsroom).toHaveLength(1)
    const patchedGenerate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${plainId}/generate`, headers: owner(), payload: {}})
    expect(patchedGenerate.statusCode, patchedGenerate.body).toBe(200)
    expect(patchedGenerate.json().data.generatedManifest.contributions.newsroom).toHaveLength(1)
    expect(patchedGenerate.json().data.generatedManifest.source.repository).toBe('modula-mod/modula-newsroom')
  })

  it('newsroom drafts fail closed: unknown block, duplicate editor, mismatched id, bad repo', async () => {
    const base = (newsroom: unknown, extra: Record<string, unknown> = {}) => draftInput({moduleId: nextModuleId(), newsroom, ...extra})
    const editor = (overrides: Record<string, unknown> = {}) => ({
      editorId: 'newsroom-announcements', title: 'Announcements', kind: 'announcement', audience: 'module-installers', blocks: ['headline'],
      ...overrides,
    })
    // Unknown block: the parser refuses with FORGE_UNGENERATABLE (defence
    // in depth); the route schema is the user-facing gate and also refuses
    // it with a bare 400 before the handler runs.
    const footer = base([editor({blocks: ['headline', 'footer']})])
    expectUngeneratable(footer)
    const footerHttp = await createDraft(footer)
    expect(footerHttp.statusCode).toBe(400)

    // Duplicate editorId.
    const dupes = base([editor(), editor({title: 'Second'})])
    expectUngeneratable(dupes)

    // Draft-supplied id that disagrees with the derived id.
    const wrongId = base([editor({id: 'someone.else.newsroom'})])
    expectUngeneratable(wrongId)

    // Non-first-party source repository.
    const badRepo = base(undefined, {sourceRepository: 'example.com/not-modula'})
    expectUngeneratable(badRepo)
    const badRepoHttp = await createDraft(badRepo)
    expect(badRepoHttp.statusCode).toBe(400)
  })

  it('codegen determinism + template pin, and auth boundaries', async () => {
    const input = parseForgeDraftInput(draftInput())
    const first = generateForgeModule(input)
    const second = generateForgeModule(input)
    expect(second.packageSha256).toBe(first.packageSha256)
    expect(second.packageBytes.equals(first.packageBytes)).toBe(true)
    const repinned = generateForgeModule(input, {templatePin: 'v999:0000000000000000000000000000000000000000', templateSourceCommit: '0'.repeat(40)})
    expect(repinned.packageSha256).not.toBe(first.packageSha256)
    expect(() => parseForgeDraftInput({...draftInput(), unexpected: 1})).toThrow(/Unknown draft field/)

    // Auth boundaries: anonymous → 401, non-owner → 404, non-admin
    // reviewer → 403, reject without a reason → 400.
    const created = await createDraft(draftInput({moduleId: nextModuleId()}))
    const draftId = created.json().data.draftId as string
    const anon = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}`})
    expect(anon.statusCode).toBe(401)
    const stranger = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}`, headers: {authorization: 'Bearer token-other'}})
    expect(stranger.statusCode).toBe(404)
    const queueAsOwner = await app.inject({method: 'GET', url: '/v1/admin/forge/reviews', headers: owner()})
    expect(queueAsOwner.statusCode).toBe(403)
    const approveAsOwner = await app.inject({method: 'POST', url: `/v1/admin/forge/reviews/${draftId}/approve`, headers: owner(), payload: {}})
    expect(approveAsOwner.statusCode).toBe(403)
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/submit-for-review`, headers: owner(), payload: {}})
    const noReason = await app.inject({method: 'POST', url: `/v1/admin/forge/reviews/${draftId}/reject`, headers: admin(), payload: {}})
    expect(noReason.statusCode).toBe(400)
  })
})
