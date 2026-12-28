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
import {createHash, generateKeyPairSync, randomUUID, sign, type KeyObject} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {sql} from 'kysely'
import {Client} from 'pg'
import {gzipSync} from 'node:zlib'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {buildPublisherReleaseStatement, parsePublisherPublicKey, statementBytes} from '../src/modules/release-signing.js'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  createDefaultModuleSectionVersions,
  manifestChecksum,
  validateGreenfieldModuleManifest,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {browserExtensionsCapabilities, listBrowserExtensions} from '../src/extensions/browser-extensions.js'
import {ExtensionLifecycleService} from '../src/extensions/lifecycle-service.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {ForgeCodegenError, generateForgeModule, monetisationAgreementFailures, parseForgeDraftInput, resolveForgeOpeningAssets, validateGeneratedModule, type ForgeStoredOpeningAsset} from '../src/forge/codegen.js'
import {validateMpsFrontendArtifact} from '@modula/greenfield-product-standard'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {GreenfieldModuleRegistryService} from '../src/modules/registry-service.js'
import {GreenfieldMpsIngestService} from '../src/product-standard/ingest-service.js'
import {registerForgeRoutes} from '../src/forge/routes.js'
import {adapterManifest, evidenceFor} from './helpers/registry-fixtures.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import type {GithubRelease, GithubReleaseAsset, GithubReleaseSource} from '../src/modules/github-release-sync-service.js'

function forgeTarEntry(path: string, bytes: Buffer): Buffer {
  const header = Buffer.alloc(512)
  header.write(path, 0, 100, 'utf8')
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return Buffer.concat([header, bytes, Buffer.alloc(Math.ceil(bytes.length / 512) * 512 - bytes.length)])
}

class ForgeGithubFixture implements GithubReleaseSource {
  repository = ''
  tag = ''
  commit = ''
  assets = new Map<string, Buffer>()
  async getRelease(repository: string, tag: string): Promise<GithubRelease> {
    if (repository !== this.repository || tag !== this.tag) throw new Error('unregistered fixture release')
    return {tagName: tag, draft: false, prerelease: false, assets: [...this.assets].map(([name, bytes]) => ({
      name, size: bytes.length, apiUrl: `https://api.github.com/assets/${name}`,
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    }))}
  }
  async resolveTagCommit() { return this.commit }
  async downloadAsset(asset: GithubReleaseAsset) {
    const bytes = this.assets.get(asset.name)
    if (!bytes) throw new Error('missing fixture asset')
    return bytes
  }
}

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
  let trustDb: ModulaDb
  let isolatedTrustUrl: string
  const forgeGithub = new ForgeGithubFixture()
  let keys: {privateKey: KeyObject; publicKeyPem: string}
  let n = 0
  const nextModuleId = () => `digital.modula.forge-${suffix}-${++n}`

  const auth = (token: string) => ({authorization: `Bearer ${token}`})
  const owner = () => auth('token-owner')
  const admin = () => auth('token-admin')

  async function createDraft(input: Record<string, unknown>, headers: Record<string, string> = owner()) {
    return app.inject({method: 'POST', url: '/v1/forge/drafts', headers, payload: input})
  }

  // Deterministic fixture bytes + their sha256 (not a real image: the
  // endpoint validates hash / size / mime, never decodes the bytes).
  function assetBytes(size: number, fill = 0x89): {bytes: Buffer; sha256: string} {
    const bytes = Buffer.alloc(size, fill)
    return {bytes, sha256: createHash('sha256').update(bytes).digest('hex')}
  }

  // Build a multipart/form-data body: one `slot` text field + one `file` part.
  function multipartUpload(slot: string, filename: string, mime: string, bytes: Buffer) {
    const boundary = `forge-test-${randomUUID().slice(0, 8)}`
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="slot"\r\n\r\n${slot}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
      'utf8',
    )
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
    return {headers: {'content-type': `multipart/form-data; boundary=${boundary}`}, payload: Buffer.concat([head, bytes, tail])}
  }

  async function uploadAsset(draftId: string, slot: string, filename: string, mime: string, bytes: Buffer, headers: Record<string, string> = owner()) {
    const {headers: multipartHeaders, payload} = multipartUpload(slot, filename, mime, bytes)
    return app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/assets`, headers: {...headers, ...multipartHeaders}, payload})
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

  // Same refusal, at resolve time: the declaration parses, but the stored
  // uploads do not fulfil it.
  function expectUnresolvable(input: unknown, stored: Map<string, ForgeStoredOpeningAsset>) {
    try {
      resolveForgeOpeningAssets(parseForgeDraftInput(input), stored)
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
    if (!isolatedName.includes('test')) throw new Error('Forge isolation requires a disposable test database name')
    // CREATE DATABASE needs CREATEDB, which the restricted test role lacks
    // in CI; use the admin (superuser) connection when set, falling back
    // to the derived maintenance URL for local runs.
    const maintenanceUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL
      ? new URL(process.env.MODULA_TEST_DATABASE_ADMIN_URL)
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
      // Recreate this suite-owned database so a previous local run cannot
      // carry an obsolete migration checksum or authority fixture forward.
      await maintenance.query(`DROP DATABASE IF EXISTS "${isolatedName}" WITH (FORCE)`)
      await maintenance.query(`CREATE DATABASE "${isolatedName}"${ownerClause}`)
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
    // The Forge database is isolated from the shared CI database. Bind a
    // separate publisher-trust login here; the migrator never acts as that
    // authority, even for disposable namespace fixtures.
    const trustBase = process.env.MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL
    if (!trustBase) throw new Error('MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL is required for Forge fixtures')
    const trustUrl = new URL(trustBase)
    trustUrl.pathname = `/${isolatedName}`
    isolatedTrustUrl = trustUrl.toString()
    if (!/^[a-z][a-z0-9_]*$/.test(trustUrl.username)) throw new Error('Invalid disposable publisher trust role')
    const trustRole = trustUrl.username
    await sql`INSERT INTO greenfield_publisher_release_authority_principals
      (database_role, authority, account_id, active, revoked_at)
      VALUES (${trustRole}, 'PUBLISHER_TRUST_AUTHORITY', ${otherId}, TRUE, NULL)
      ON CONFLICT (database_role, authority) DO UPDATE
        SET account_id = EXCLUDED.account_id, active = TRUE, revoked_at = NULL`.execute(db)
    await sql.raw(`GRANT USAGE ON SCHEMA public TO "${trustRole}"`).execute(db)
    await sql.raw(`GRANT EXECUTE ON FUNCTION public.greenfield_namespace_authority_verify(TEXT, TEXT, TEXT),
      public.greenfield_publisher_owner_authority_link(TEXT, TEXT, TEXT, TEXT) TO "${trustRole}"`).execute(db)
    trustDb = createDb(isolatedTrustUrl)
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'digital.modula', isolatedTrustUrl)
    // The reference browser-extension draft lives under modula.reference
    // (test 14 below); authorise that namespace for publisher `modula` too.
    await db.insertInto('greenfield_publisher_namespaces').values({namespace: 'modula.reference', publisher_id: 'modula',
      verification_method: 'testFixturePolicy', verification_evidence: {fixture: 'forge-codegen-publish'},
      verified_at: null, revoked_at: null, created_at: new Date(),
    }).onConflict(oc => oc.column('namespace').doNothing()).execute()
    await sql`SELECT public.greenfield_namespace_authority_verify(${otherId}, 'modula.reference',
      'Disposable Forge reference namespace review')`.execute(trustDb)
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
      {adminHandles: ['andrei'], moduleGithubSyncEnabled: true} as never,
      {resolveAccess: async (token: string) => (token === 'token-owner' ? {accountId: ownerId} : token === 'token-admin' ? {accountId: adminId} : token === 'token-other' ? {accountId: otherId} : null)} as never,
      {profileConfig: {}, writeConfig: {}, githubReleaseSource: forgeGithub},
    )
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await trustDb?.destroy()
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
      'monetisation',
      'ads-sdk',
      'family-links',
      'measured-size',
      'dependencies',
    ])

    const status = await app.inject({method: 'GET', url: `/v1/forge/drafts/${draftId}/status`, headers: owner()})
    expect(status.json().data.status).toBe('validated')
    expect(status.json().data.validationPassed).toBe(true)
  })

  it('submits reviewed Forge bytes to a fresh governed release job without signing or publishing', async () => {
    const input = draftInput({moduleId: nextModuleId(), sourceRepository: 'modula-mod/forge-reviewed-release',
      sourceCommit: 'c'.repeat(40)})
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    await driveToApproved(draftId, input)
    const generated = generateForgeModule(parseForgeDraftInput(input))
    const frontendPath = (generated.productManifest.frontend as {artifact: {path: string}}).artifact.path
    const packageFile = generated.manifest.source.releaseAssetName!
    const tag = generated.manifest.source.releaseTag!
    const archive = gzipSync(Buffer.concat([
      forgeTarEntry('package/modula.product.json', generated.productManifestBytes),
      forgeTarEntry('package/module.manifest.json', Buffer.from(JSON.stringify(generated.manifest))),
      forgeTarEntry(`package/${frontendPath}`, generated.frontendBytes),
      Buffer.alloc(1024),
    ]))
    const archiveSha = createHash('sha256').update(archive).digest('hex')
    const provenance = Buffer.from(JSON.stringify({
      productId: generated.manifest.moduleId, version: generated.manifest.version,
      repository: generated.manifest.source.repository, releaseTag: tag,
      releaseCommit: generated.manifest.source.commit, packageFile, packageChecksum: archiveSha,
      productManifestChecksum: generated.productManifestSha256,
      greenfieldManifestChecksum: generated.manifest.integrity.manifestSha256,
      frontendArtifact: frontendPath, frontendChecksum: generated.frontendSha256,
    }))
    forgeGithub.repository = generated.manifest.source.repository
    forgeGithub.tag = tag
    forgeGithub.commit = generated.manifest.source.commit
    forgeGithub.assets = new Map([[packageFile, archive], [`${tag}.provenance.json`, provenance]])
    await sql`SELECT public.greenfield_publisher_owner_authority_link(${otherId}, 'modula', ${ownerId},
      'Disposable Forge release owner review')`.execute(trustDb)
    const now = new Date()
    await db.insertInto('greenfield_developer_products').values({product_id: generated.manifest.moduleId,
      publisher_id: 'modula', owner_account_id: ownerId, owner_organisation_id: null,
      extension_id: null, kind: 'module', display_name: generated.manifest.name,
      description: '', visibility: 'PRIVATE', state: 'DRAFT', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_developer_source_connections').values({
      source_connection_id: randomUUID(), product_id: generated.manifest.moduleId, provider: 'github',
      repository: forgeGithub.repository, repository_id: null, default_branch: 'main',
      credential_ref: null, state: 'ACTIVE', created_by_account_id: ownerId,
      created_at: now, updated_at: now, revoked_at: null,
    }).execute()
    const endpoint = `/v1/forge/drafts/${draftId}/submit-release-job`
    const rejected = await app.inject({method: 'POST', url: endpoint, headers: owner(),
      payload: {releasePackageSha256: 'f'.repeat(64)}})
    expect(rejected.statusCode, rejected.body).toBe(400)
    expect(rejected.json().error.details.forgeCode).toBe('FORGE_RELEASE_BYTES_MISMATCH')
    const submitted = await app.inject({method: 'POST', url: endpoint, headers: owner(),
      payload: {releasePackageSha256: archiveSha}})
    expect(submitted.statusCode, submitted.body).toBe(200)
    const jobId = submitted.json().data.job.jobId as string
    const job = await db.selectFrom('greenfield_publisher_release_jobs').selectAll()
      .where('job_id', '=', jobId).executeTakeFirstOrThrow()
    expect(job).toMatchObject({state: 'fetching', approved_by_account_id: null,
      signing_request_id: null, source_repository: forgeGithub.repository, release_tag: tag})
    const link = await db.selectFrom('greenfield_forge_release_job_links').selectAll()
      .where('job_id', '=', jobId).executeTakeFirstOrThrow()
    expect(link).toMatchObject({draft_id: draftId, release_package_sha256: archiveSha,
      forge_package_sha256: generated.packageSha256})
    await expect(db.updateTable('greenfield_forge_release_job_links').set({release_package_sha256: 'f'.repeat(64)})
      .where('job_id', '=', jobId).execute()).rejects.toMatchObject({code: '42501'})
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
    expect(first.templatePin).toBe(`v8:${first.templateSourceCommit}`)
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

  it('browserExtensions draft: reference tracker-block emits the group + browser section and approves', async () => {
    // Design §3.6 + §3.7 reference extension: `modula.reference.tracker-block`
    // ("Tracker Block (Reference)") — a declarative content ruleset blocking
    // known tracker hosts, no CSS, no page actions, no reader tweaks. The
    // draft goes through generate → validate → submit-for-review → approve;
    // the signed publish is the gated follow-up (D2), not faked here.
    const input = draftInput({
      moduleId: 'modula.reference.tracker-block',
      name: 'Tracker Block (Reference)',
      description: 'Reference browser extension: blocks known tracker hosts with a declarative content ruleset.',
      permissions: [],
      collections: undefined,
      functions: undefined,
      browserExtensions: [
        {
          extensionId: 'tracker-block',
          title: 'Tracker Block',
          description: 'Blocks known tracker hosts.',
          platforms: ['ios'],
          matches: ['*.tracker.example.com', '*.analytics.example.com'],
          blockRules: [
            {trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}},
            {trigger: {'url-filter': '.*analytics\\.example\\.com.*'}, action: {type: 'block'}},
          ],
        },
      ],
    })
    // Pure codegen first: the group is emitted with the derived id and the
    // top-level browser section carries the same declaration.
    const parsed = parseForgeDraftInput(input)
    const first = generateForgeModule(parsed)
    expect(first.manifest.contributions?.browserExtensions).toHaveLength(1)
    expect(first.manifest.contributions?.browserExtensions?.[0]?.id).toBe('modula.reference.tracker-block.browser.tracker-block')
    expect(first.manifest.contributions?.browserExtensions?.[0]?.matches).toEqual(['*.tracker.example.com', '*.analytics.example.com'])
    expect(first.manifest.browser?.matches).toEqual(['*.tracker.example.com', '*.analytics.example.com'])
    expect(first.manifest.browser?.publisherName).toBe('Modula')
    expect(first.manifest.browser?.summary).toBe('Blocks known tracker hosts.')
    expect(first.manifest.standardVersion).toBe('2.1.0')
    expect(first.templatePin).toBe(`v8:${first.templateSourceCommit}`)
    expect(validateGeneratedModule(parsed, first).passed).toBe(true)
    const second = generateForgeModule(parsed)
    expect(second.packageSha256).toBe(first.packageSha256)

    // HTTP drive to approved: the stored manifest still contains the group
    // and the browser section.
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    const {approve} = await driveToApproved(draftId, input)
    expect(approve.status).toBe('approved')
    const stored = approve.generatedManifest as {
      contributions?: {browserExtensions?: Array<{id: string; extensionId: string; matches: string[]}>}
      browser?: {matches?: string[]; publisherName?: string; summary?: string}
      standardVersion?: string
    }
    expect(stored.contributions?.browserExtensions).toHaveLength(1)
    expect(stored.contributions?.browserExtensions?.[0]?.extensionId).toBe('tracker-block')
    expect(stored.browser?.matches).toEqual(['*.tracker.example.com', '*.analytics.example.com'])
    expect(stored.standardVersion).toBe('2.1.0')
  })

  it('verifiedPublisher browser extension: publish → catalogue emits reviewStatus + signature → install + enable admitted', async () => {
    // Design §3.3 + §3.4 G1, end to end through the real registry path (no
    // direct catalogue-row inserts): a verified-publisher browser extension
    // is imported with a valid Ed25519 signature, verified, published, and
    // then the catalogue projection emits reviewStatus "approved" + the
    // verified signature — the two fields the native decoder requires — and
    // install + enable admit it even though the catalogue row is not
    // `executable` (a browser extension executes nothing server-side; the
    // native host compiles declarative rules as data). Before the G1
    // carve-out both lifecycle calls threw FORBIDDEN.
    const publisherId = 'test-verified-publisher'
    const namespace = 'verified.example'
    const moduleId = 'verified.example.tracker-block'
    const version = '1.0.0'
    const keyId = `verified-test-${suffix}`
    const pair = generateKeyPairSync('ed25519')
    const publicKeyPem = pair.publicKey.export({format: 'pem', type: 'spki'}).toString()
    const now = new Date()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId,
      display_name: 'Verified Publisher',
      website: null,
      status: 'verified',
      trust_level: 'verifiedPublisher',
      created_at: now,
      updated_at: now,
      verified_at: now,
      suspended_at: null,
      revoked_at: null,
    }).onConflict(oc => oc.column('publisher_id').doNothing()).execute()
    await db.insertInto('greenfield_publisher_namespaces').values({
      namespace,
      publisher_id: publisherId,
      verification_method: 'testFixturePolicy',
      verification_evidence: {fixture: 'browser-extension-verified-publisher'},
      verified_at: null,
      revoked_at: null,
      created_at: now,
    }).onConflict(oc => oc.column('namespace').doNothing()).execute()
    await sql`SELECT public.greenfield_namespace_authority_verify(${otherId}, ${namespace},
      'Disposable verified publisher namespace review')`.execute(trustDb)
    await registerTestSigningKey(db, publisherId, keyId, publicKeyPem, adminId)

    const manifest = browserExtensionManifest(moduleId, version)
    const validation = validateGreenfieldModuleManifest(manifest)
    expect(validation.issues, JSON.stringify(validation.issues)).toEqual([])
    const artifactSha256 = manifestChecksum(manifest)
    const statement = buildPublisherReleaseStatement({
      manifest,
      sourceSha: manifest.source.commit,
      artifactSha256,
      productManifestSha256: null,
      frontendSha256: null,
      signingKeyId: keyId,
    })
    const signatureValue = sign(null, statementBytes(statement), pair.privateKey).toString('base64url')
    const evidence = {
      repository: manifest.source.repository,
      releaseTag: `${moduleId}-v${version}`,
      releaseCommit: manifest.source.commit,
      artifactSha256,
      signature: {algorithm: 'Ed25519', keyId, value: signatureValue},
    }
    const releases = new GreenfieldModuleReleaseService(db)
    const imported = await releases.importPendingReview(manifest, evidence)
    expect(imported.releaseState).toBe('pendingReview')
    const verified = await releases.verifyRelease(moduleId, version)
    expect(verified.releaseState).toBe('verified')
    const published = await releases.publishRelease(moduleId, version)
    expect(published.releaseState).toBe('published')

    const catalogueRow = await db
      .selectFrom('greenfield_extension_catalogue')
      .select(['slug', 'trust', 'executable', 'catalogue_status'])
      .where('slug', '=', moduleId)
      .executeTakeFirstOrThrow()
    expect(catalogueRow.trust).toBe('verifiedPublisher')
    expect(catalogueRow.executable).toBe(false)
    expect(catalogueRow.catalogue_status).toBe('active')

    const items = await listBrowserExtensions(db)
    const item = items.find(entry => entry.id === moduleId)
    expect(item).toBeDefined()
    expect(item?.matches).toEqual(['*.tracker.example.com'])
    expect(item?.blockRules).toEqual([{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}])
    expect(item?.reviewStatus).toBe('approved')
    expect(item?.signature).toBe(signatureValue)
    expect(item?.trusted).toBe(true)
    expect(browserExtensionsCapabilities(items).enabled).toBe(true)

    const lifecycle = new ExtensionLifecycleService(db)
    await expect(lifecycle.install(ownerId, moduleId)).resolves.toMatchObject({status: 'installed'})
    await expect(lifecycle.enable(ownerId, moduleId)).resolves.toEqual({enabled: true})
  })

  it('opening draft: text-only opening emits typed onboarding 2.1.0 and approves', async () => {
    const openingModuleId = nextModuleId()
    const input = draftInput({
      moduleId: openingModuleId,
      name: 'Opening',
      description: 'A module with a text-only opening experience.',
      permissions: [
        {permission: `records:module.${openingModuleId}.notes:write`, reason: 'Opening writes its own notes.'},
      ],
      collections: [{id: 'notes', title: 'Notes'}],
      opening: {
        splash: {background: '#0E3B2E', title: 'Opening', tagline: 'A quieter home for notes.', durationMs: 1200, dismissible: true, showOn: 'every-open'},
        intro: {steps: [{id: 'welcome', title: 'Welcome', body: 'Your notes live here.'}], skippable: true, showOn: 'first-open-per-version', ctaLabel: 'Get started', skipLabel: 'Skip'},
        whatsNew: {version: '0.1.0', title: 'What is new in 0.1.0', items: ['Faster search']},
        permissionsPrimer: {permissions: [{permission: `records:module.${openingModuleId}.notes:write`, title: 'Save notes', body: 'The module stores notes in your account records.'}], showBefore: 'first-open'},
        feedbackPrompt: {afterOpens: 5, title: 'Enjoying it?', actions: [{id: 'rate', label: 'Rate', kind: 'rate'}], maxPerVersion: 1},
        replay: {fromSettings: true, fromModuleMenu: true},
      },
    })
    // Pure codegen first: the grouped blocks become typed onboarding items
    // in canonical order, sectioned 2.1.0, and the package stays
    // deterministic.
    const parsed = parseForgeDraftInput(input)
    const first = generateForgeModule(parsed)
    const onboarding = (first.manifest as unknown as {onboarding?: {version?: string; items?: Array<{kind: string}>; sectionVersions?: never}}).onboarding
    expect(onboarding?.version).toBe('2.1.0')
    expect(onboarding?.items?.map(item => item.kind)).toEqual(['splash', 'intro', 'whatsNew', 'permissionsPrimer', 'feedbackPrompt', 'replay'])
    expect((first.manifest as unknown as {sectionVersions?: Record<string, string>}).sectionVersions?.onboarding).toBe('2.1.0')
    expect(first.templatePin).toBe(`v8:${first.templateSourceCommit}`)
    expect(validateGeneratedModule(parsed, first).passed).toBe(true)
    const second = generateForgeModule(parsed)
    expect(second.packageSha256).toBe(first.packageSha256)

    // A draft without opening emits no onboarding section at all.
    const plain = generateForgeModule(parseForgeDraftInput(draftInput({moduleId: nextModuleId()})))
    expect((plain.manifest as unknown as {onboarding?: unknown}).onboarding).toBeUndefined()

    // HTTP drive to approved: the stored manifest still contains the items.
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    const {approve} = await driveToApproved(draftId, input)
    expect(approve.status).toBe('approved')
    const stored = approve.generatedManifest as {onboarding?: {version?: string; items?: Array<{kind: string}>}}
    expect(stored.onboarding?.version).toBe('2.1.0')
    expect(stored.onboarding?.items?.map(item => item.kind)).toEqual(['splash', 'intro', 'whatsNew', 'permissionsPrimer', 'feedbackPrompt', 'replay'])

    // PATCH can add opening to a plain draft: the merged draft parses and
    // generates with the items.
    const plainCreated = await createDraft(draftInput({moduleId: nextModuleId()}))
    expect(plainCreated.statusCode, plainCreated.body).toBe(201)
    const plainId = plainCreated.json().data.draftId as string
    const patched = await app.inject({method: 'PATCH', url: `/v1/forge/drafts/${plainId}`, headers: owner(), payload: {opening: {splash: {title: 'Patched', durationMs: 1200}}}})
    expect(patched.statusCode, patched.body).toBe(200)
    expect((patched.json().data.draft as Record<string, unknown>).opening).toBeDefined()
    const patchedGenerate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${plainId}/generate`, headers: owner(), payload: {}})
    expect(patchedGenerate.statusCode, patchedGenerate.body).toBe(200)
    expect(patchedGenerate.json().data.generatedManifest.onboarding.items).toHaveLength(1)
    expect(patchedGenerate.json().data.generatedManifest.onboarding.items[0].kind).toBe('splash')
  })

  it('opening drafts fail closed: media, bad duration, unknown block, version and primer mismatches', async () => {
    const openingModuleId = nextModuleId()
    const base = draftInput({
      moduleId: openingModuleId,
      permissions: [
        {permission: `records:module.${openingModuleId}.notes:write`, reason: 'Opening writes its own notes.'},
      ],
      opening: {
        splash: {title: 'Opening', durationMs: 1200},
      },
    })
    // Media declarations parse, but resolve fails closed until the bytes
    // are uploaded for the slot (the asset-endpoint tests below drive the
    // upload, then generate).
    expectUnresolvable(
      draftInput({
        ...base,
        opening: {splash: {title: 'Opening', durationMs: 1200, media: {path: 'assets/splash.png', sha256: 'a'.repeat(64), kind: 'image', sizeBytes: 1024}}},
      }),
      new Map(),
    )
    // Bad duration.
    expectUngeneratable(draftInput({...base, opening: {splash: {title: 'Opening', durationMs: 100}}}))
    // Unknown block.
    expectUngeneratable(draftInput({...base, opening: {splash: {title: 'Opening'}, confetti: {colours: ['red']}}}))
    // whatsNew must name the draft version.
    expectUngeneratable(draftInput({...base, opening: {whatsNew: {version: '1.1.0', title: 'Later', items: ['New']}}}))
    // Primer may only name declared permissions.
    expectUngeneratable(draftInput({
      ...base,
      opening: {permissionsPrimer: {permissions: [{permission: 'records:write', title: 'Save', body: 'Saves things.'}]}},
    }))
    // Unknown draft field.
    expectUngeneratable(draftInput({...base, openingExtra: {}}))
  })

  it('opening media: upload then generate emits the fulfilled asset and approves', async () => {
    const mediaModuleId = nextModuleId()
    const splash = assetBytes(1024)
    const input = draftInput({
      moduleId: mediaModuleId,
      permissions: [
        {permission: `records:module.${mediaModuleId}.notes:write`, reason: 'Opening writes its own notes.'},
      ],
      opening: {
        splash: {title: 'Opening', durationMs: 1200, media: {path: 'assets/splash.png', sha256: splash.sha256, kind: 'image', sizeBytes: splash.bytes.length}},
      },
    })
    // Pure codegen first: the declaration parses, resolve refuses without
    // an upload, and resolves once the stored upload is supplied.
    const parsed = parseForgeDraftInput(input)
    expectUnresolvable(input, new Map())
    const resolved = resolveForgeOpeningAssets(
      parsed,
      new Map([['splash.media', {slot: 'splash.media', sha256: splash.sha256, sizeBytes: splash.bytes.length, mime: 'image/png'}]]),
    )
    const generated = generateForgeModule(resolved)
    const onboarding = (generated.manifest as unknown as {onboarding?: {items?: Array<{kind: string; media?: {path: string; sha256: string; kind: string; sizeBytes: number}}>}}).onboarding
    expect(onboarding?.items?.[0]?.media).toEqual({path: 'assets/splash.png', sha256: splash.sha256, kind: 'image', sizeBytes: 1024})
    expect(validateGeneratedModule(resolved, generated).passed).toBe(true)

    // HTTP: create with the declaration, generate refuses before the
    // upload, the upload fulfils it, then the draft drives to approved.
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    const beforeUpload = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(beforeUpload.statusCode).toBe(400)
    expect(beforeUpload.json().error.details.forgeCode).toBe('FORGE_UNGENERATABLE')
    const uploaded = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', splash.bytes)
    expect(uploaded.statusCode, uploaded.body).toBe(201)
    expect(uploaded.json().data).toMatchObject({draftId, slot: 'splash.media', path: 'assets/splash.png', sha256: splash.sha256, sizeBytes: 1024, mime: 'image/png', replaced: false})
    // A byte-identical re-upload replaces the link row and answers 200.
    const reuploaded = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', splash.bytes)
    expect(reuploaded.statusCode, reuploaded.body).toBe(200)
    expect(reuploaded.json().data.replaced).toBe(true)
    const {approve} = await driveToApproved(draftId, input)
    expect(approve.status).toBe('approved')
    const stored = approve.generatedManifest as {onboarding?: {items?: Array<{kind: string; media?: {sha256: string}}>}}
    expect(stored.onboarding?.items?.[0]?.media?.sha256).toBe(splash.sha256)
  })

  it('opening media uploads fail closed: unknown slot, mime, caps, auth, state', async () => {
    const mediaModuleId = nextModuleId()
    const splash = assetBytes(1024)
    const big = assetBytes(2 * 1024 * 1024 + 1)
    const input = draftInput({
      moduleId: mediaModuleId,
      permissions: [
        {permission: `records:module.${mediaModuleId}.notes:write`, reason: 'Opening writes its own notes.'},
      ],
      opening: {
        splash: {title: 'Opening', durationMs: 1200, media: {path: 'assets/splash.png', sha256: splash.sha256, kind: 'image', sizeBytes: splash.bytes.length}},
      },
    })
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string

    // Unknown slot.
    const unknownSlot = await uploadAsset(draftId, 'intro.steps[0].image', 'step.png', 'image/png', splash.bytes)
    expect(unknownSlot.statusCode).toBe(400)
    // Wrong bytes for the declared sha256.
    const wrongBytes = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', assetBytes(512).bytes)
    expect(wrongBytes.statusCode).toBe(400)
    // Wrong mime for the declared extension.
    const wrongMime = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/jpeg', splash.bytes)
    expect(wrongMime.statusCode).toBe(400)
    expect(wrongMime.json().error.message).toMatch(/must be image\/png/)
    // Over the 2 MiB image cap.
    const overCap = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', big.bytes)
    expect(overCap.statusCode).toBe(400)
    expect(overCap.json().error.message).toMatch(/over the 2097152 byte cap/)
    // Past the 10 MiB single-asset cap the plugin refuses the file, and
    // the refusal still lands inside the envelope as a 400.
    const huge = assetBytes(10 * 1024 * 1024 + 1)
    const overPlugin = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', huge.bytes)
    expect(overPlugin.statusCode).toBe(400)
    expect(overPlugin.json().error.message).toMatch(/request file too large/)
    // Non-owner and unauthenticated.
    const other = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', splash.bytes, {authorization: 'Bearer token-other'})
    expect(other.statusCode).toBe(404)
    const anonBody = multipartUpload('splash.media', 'splash.png', 'image/png', splash.bytes)
    const anon = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/assets`, headers: anonBody.headers, payload: anonBody.payload})
    expect(anon.statusCode).toBe(401)
    // No upload landed: the link table is still empty.
    const stored = await db.selectFrom('forge_draft_assets').selectAll().where('draft_id', '=', draftId).execute()
    expect(stored).toHaveLength(0)

    // State guard: once the draft is in review, uploads are refused.
    const uploaded = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', splash.bytes)
    expect(uploaded.statusCode, uploaded.body).toBe(201)
    const generate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(generate.statusCode, generate.body).toBe(200)
    const validate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    expect(validate.statusCode, validate.body).toBe(200)
    const submit = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/submit-for-review`, headers: owner(), payload: {}})
    expect(submit.statusCode, submit.body).toBe(200)
    const inReview = await uploadAsset(draftId, 'splash.media', 'splash.png', 'image/png', splash.bytes)
    expect(inReview.statusCode).toBe(409)
  })

  it('opening media resolve: sizeBytes fills from the upload, digest and size mismatches fail', async () => {
    const mediaModuleId = nextModuleId()
    const splash = assetBytes(2048)
    const input = draftInput({
      moduleId: mediaModuleId,
      opening: {
        splash: {title: 'Opening', durationMs: 1200, media: {path: 'assets/splash.png', sha256: splash.sha256, kind: 'image'}},
      },
    })
    const parsed = parseForgeDraftInput(input)
    // No sizeBytes declared: resolve fills it from the stored upload.
    const resolved = resolveForgeOpeningAssets(
      parsed,
      new Map([['splash.media', {slot: 'splash.media', sha256: splash.sha256, sizeBytes: splash.bytes.length, mime: 'image/png'}]]),
    )
    const media = (resolved.opening as unknown as {splash?: {media?: {sizeBytes?: number}}}).splash?.media
    expect(media?.sizeBytes).toBe(2048)
    // A stored upload whose digest does not match the declaration fails.
    expectUnresolvable(
      input,
      new Map([['splash.media', {slot: 'splash.media', sha256: 'b'.repeat(64), sizeBytes: 2048, mime: 'image/png'}]]),
    )
    // A stored upload whose size does not match the declared sizeBytes fails.
    const sized = draftInput({
      moduleId: mediaModuleId,
      opening: {
        splash: {title: 'Opening', durationMs: 1200, media: {path: 'assets/splash.png', sha256: splash.sha256, kind: 'image', sizeBytes: 1024}},
      },
    })
    expectUnresolvable(
      sized,
      new Map([['splash.media', {slot: 'splash.media', sha256: splash.sha256, sizeBytes: 2048, mime: 'image/png'}]]),
    )
  })

  const premiumDeclaration = (moduleId: string) => ({
    mode: 'premium' as const,
    premium: {
      priceMinor: 499,
      currency: 'USD',
      model: 'one-time' as const,
      trialDays: 0,
      entitlement: `product:modula/${moduleId}`,
    },
  })

  it('monetisation drafts fail closed: unknown mode, zero/negative price, over cap, undeclared format', () => {
    const base = draftInput({moduleId: nextModuleId()})
    const premium = premiumDeclaration('digital.modula.forge-m1').premium
    expectUngeneratable({...base, monetisation: {mode: 'donations'}})
    expectUngeneratable({...base, monetisation: {mode: 'premium', premium: {...premium, priceMinor: 0}}})
    expectUngeneratable({...base, monetisation: {mode: 'premium', premium: {...premium, priceMinor: -100}}})
    expectUngeneratable({...base, monetisation: {mode: 'premium', premium: {...premium, priceMinor: 100001}}})
    expectUngeneratable({...base, monetisation: {mode: 'ads', ads: {slots: [{id: 'pop', format: 'popup'}]}}})
    expectUngeneratable({...base, monetisation: {mode: 'ads', ads: {slots: [{id: 'banner-home', format: 'banner'}], provider: 'third-party-network'}}})
    // Valid declarations parse: premium, ads, and ads+premium with removesAds.
    const parsed = parseForgeDraftInput({
      ...base,
      monetisation: {
        mode: 'ads+premium',
        ads: {slots: [{id: 'banner-home', format: 'banner'}], provider: 'modula-house'},
        premium: {...premium, model: 'subscription', trialDays: 7, removesAds: true},
      },
    })
    expect(parsed.monetisation?.mode).toBe('ads+premium')
    expect(parsed.monetisation?.premium?.removesAds).toBe(true)
  })

  it('monetisation agreement: generated manifest and product manifest must match the draft (check 7)', () => {
    const moduleId = nextModuleId()
    const input = parseForgeDraftInput(draftInput({moduleId, monetisation: premiumDeclaration(moduleId)}))
    const generated = generateForgeModule(input)
    expect((generated.manifest as unknown as {monetisation?: unknown}).monetisation).toEqual(premiumDeclaration(moduleId))
    expect((generated.productManifest as {monetisation?: unknown}).monetisation).toEqual(premiumDeclaration(moduleId))
    const result = validateGeneratedModule(input, generated)
    expect(result.passed, JSON.stringify(result.checks)).toBe(true)
    expect(result.checks.find(check => check.id === 'monetisation')?.passed).toBe(true)
    expect(monetisationAgreementFailures(input, generated)).toEqual([])

    // A generated manifest whose declaration contradicts the draft fails
    // validation at check 7 (the publish gate re-checks the same agreement
    // on the re-derived package before any signature work).
    const tamperedManifest = {...generated, manifest: {...generated.manifest, monetisation: {mode: 'free'}}}
    const tamperedResult = validateGeneratedModule(input, tamperedManifest as typeof generated)
    expect(tamperedResult.passed).toBe(false)
    const check = tamperedResult.checks.find(entry => entry.id === 'monetisation')
    expect(check?.passed).toBe(false)
    expect(check?.failures.join(' ')).toMatch(/declared monetisation mode is premium but the package declares free/)
    // A product manifest that disagrees with the draft fails the same way.
    const tamperedProduct = {...generated, productManifest: {...generated.productManifest, monetisation: {mode: 'ads', ads: {slots: [{id: 'banner-home', format: 'banner'}]}}}}
    expect(monetisationAgreementFailures(input, tamperedProduct as typeof generated).length).toBeGreaterThan(0)
    expect(validateGeneratedModule(input, tamperedProduct as typeof generated).passed).toBe(false)
  })

  it('monetisation draft: premium declaration publishes, registry stores the mode, listing serves it', async () => {
    const moduleId = nextModuleId()
    const input = draftInput({moduleId, monetisation: premiumDeclaration(moduleId)})
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    const {generate, validate} = await driveToApproved(draftId, input)
    expect(validate.validation.checks.find((check: {id: string}) => check.id === 'monetisation')?.passed).toBe(true)
    expect((generate.generatedManifest as {monetisation?: {mode?: string}}).monetisation?.mode).toBe('premium')
    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature: signFor(input)}})
    expect(publish.statusCode, publish.body).toBe(200)
    const releaseId = publish.json().data.release.releaseId as string

    // The registry stores the declared mode with the product record.
    const row = await db
      .selectFrom('greenfield_module_releases')
      .select(['monetisation_mode', 'monetisation_json'])
      .where('release_id', '=', releaseId)
      .executeTakeFirst()
    expect(row?.monetisation_mode).toBe('premium')
    expect((row?.monetisation_json as {premium?: {priceMinor?: number}} | null)?.premium?.priceMinor).toBe(499)

    // The listing serves the declared mode (and price) from the record.
    const listing = await new GreenfieldModuleRegistryService(db).listModules({})
    const item = listing.items.find(entry => entry.moduleId === moduleId)
    expect(item?.monetisation?.mode).toBe('premium')
    expect(item?.monetisation?.premium?.priceMinor).toBe(499)
    expect(item?.monetisation?.premium?.model).toBe('one-time')

    // The detail endpoint serves it too.
    const detail = await new GreenfieldModuleRegistryService(db).getModule(moduleId)
    expect((detail as {monetisation?: {mode?: string}}).monetisation?.mode).toBe('premium')
  })

  it('sync refuses a product manifest whose monetisation contradicts its release declaration', async () => {
    const moduleId = nextModuleId()
    const input = draftInput({moduleId, monetisation: premiumDeclaration(moduleId)})
    const gen = generateForgeModule(parseForgeDraftInput(input))
    // Unsigned import: no signature rows, so the signed-digest check passes
    // trivially and the monetisation check is what fires.
    const imported = await new GreenfieldModuleReleaseService(db).importPendingReview(gen.manifest, evidenceFor(gen.manifest))
    expect(imported.releaseState).toBe('pendingReview')
    const stored = await db
      .selectFrom('greenfield_module_releases')
      .select(['monetisation_mode'])
      .where('release_id', '=', imported.releaseId)
      .executeTakeFirst()
    expect(stored?.monetisation_mode).toBe('premium')

    // A product manifest declaring ads for the premium release is refused
    // at sync, before any ingestion row is written.
    const tampered = {
      ...gen.productManifest,
      monetisation: {mode: 'ads', ads: {slots: [{id: 'banner-home', format: 'banner'}], provider: 'modula-house'}},
    }
    const tamperedBytes = Buffer.from(`${canonicalJsonStringify(tampered)}\n`, 'utf8')
    await expect(
      new GreenfieldMpsIngestService(db).ingest({
        filename: 'modula.product.json',
        bytes: tamperedBytes,
        releaseId: imported.releaseId,
        frontend: {path: 'frontend/frontend.manifest.json', bytes: gen.frontendBytes},
      }),
    ).rejects.toThrow(/monetisation contradicts the release declaration/)
    const refused = await db
      .selectFrom('greenfield_mps_ingestions')
      .select(['ingestion_id'])
      .where('release_id', '=', imported.releaseId)
      .executeTakeFirst()
    expect(refused).toBeUndefined()

    // The agreeing product manifest ingests fine, carrying the declaration.
    const ingested = await new GreenfieldMpsIngestService(db).ingest({
      filename: 'modula.product.json',
      bytes: gen.productManifestBytes,
      releaseId: imported.releaseId,
      frontend: {path: 'frontend/frontend.manifest.json', bytes: gen.frontendBytes},
    })
    expect(ingested.productId).toBe(moduleId)
    expect((ingested.projection as {monetisation?: {mode?: string}} | null)?.monetisation?.mode).toBe('premium')
  })
})

/**
 * Hand-built Standard 2.1.0 module carrying a browser extension, mirroring
 * `newsroomManifest` in newsroom-contribution-group.test.ts. No
 * extensionProduct (validateReleaseEvidence is skipped), trust
 * verifiedPublisher, license verified — the verified-publisher publish
 * path the projection test drives. manifestSha256 is bound after the
 * manifest is assembled; releaseSha256 stays a fixed placeholder (the
 * release row's artifact hash comes from the evidence, not the manifest).
 */
function browserExtensionManifest(moduleId: string, version: string): GreenfieldModuleManifest {
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name: 'Tracker Block',
    description: 'Verified-publisher tracker-block browser extension fixture.',
    version,
    standardVersion: '2.1.0',
    sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
    publisher: {publisherId: 'test-verified-publisher', displayName: 'Verified Publisher'},
    source: {
      provider: 'github',
      repository: 'verified-example/tracker-block',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'dist/greenfield.manifest.json',
      releaseTag: `${moduleId}-v${version}`,
    },
    license: {status: 'verified', evidenceIds: ['verified-publisher-fixture']},
    trust: {requestedLevel: 'verifiedPublisher'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web', 'ios'],
    },
    permissions: [],
    dependencies: [],
    browser: {
      matches: ['*.tracker.example.com'],
      blockRules: [{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}],
      publisherName: 'Verified Publisher',
      summary: 'Blocks known tracker hosts.',
    },
    contributions: {
      browserExtensions: [
        {
          id: `${moduleId}.browser.tracker-block`,
          title: 'Tracker Block',
          description: 'Blocks known tracker hosts.',
          extensionId: 'tracker-block',
          platforms: ['ios'],
          matches: ['*.tracker.example.com'],
          blockRules: [{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}],
        },
      ],
    },
    dependencyGraph: {version: '2.0.0', requires: [], optional: [], recommended: [], conflicts: [], replaces: [], provides: []},
    capabilityDiscovery: {version: '2.0.0'},
    serviceRegistry: {version: '2.0.0', items: []},
    apiRegistry: {version: '2.0.0', items: []},
    hookRegistry: {version: '2.0.0', items: []},
    permissionModel: {version: '2.0.0', categories: {}},
    jobRegistry: {version: '2.0.0', items: []},
    storageModel: {version: '2.0.0', items: []},
    widgetRegistry: {version: '2.0.0', items: []},
    navigationRegistry: {version: '2.0.0', items: []},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'c'.repeat(64)},
  } as GreenfieldModuleManifest
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}
