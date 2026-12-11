import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {DeveloperService} from '../src/developers/service.js'
import {formatInstallCode, generateInstallCode, hashInstallCode, normalizeInstallCode} from '../src/developers/install-codes.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {GreenfieldMpsIngestService} from '../src/product-standard/ingest-service.js'
import {
  adapterManifest,
  configureRegistryTestEnv,
  evidenceFor,
  fixtureProduct,
  registerAccount,
  stageVerifiedRelease,
} from './helpers/registry-fixtures.js'
import {
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  publisherGovernanceFixture,
  publishAuthorizedRelease,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL ?? process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll('-', '').slice(0, 10)

describe('Builder Programme step 6: install-code format (no DB)', () => {
  it('generates MOD-XXXX-XXXX-XXXX codes and round-trips them through normalize + hash', () => {
    const code = generateInstallCode()
    expect(code).toMatch(/^MOD-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    const compact = normalizeInstallCode(code)!
    expect(compact).toHaveLength(12)
    expect(formatInstallCode(compact)).toBe(code)
    expect(hashInstallCode(compact)).toMatch(/^[0-9a-f]{64}$/)
    // Typed forms: lowercase, no dashes, no prefix.
    expect(normalizeInstallCode(compact)).toBe(compact)
    expect(normalizeInstallCode(code.toLowerCase())).toBe(compact)
    expect(normalizeInstallCode(compact.toLowerCase())).toBe(compact)
    // Crockford aliases fold: O→0, I/L→1 (fixed strings, so the MOD-prefix
    // strip can never eat a real code's first group).
    expect(normalizeInstallCode('MOD-0000-1111-2222')).toBe('000011112222')
    expect(normalizeInstallCode('MOD-OOOO-IIII-2222')).toBe('000011112222')
    expect(normalizeInstallCode('MOD-OOOO-LLLL-2222')).toBe('000011112222')
    // Anything else is not a code (U is not in the Crockford alphabet).
    expect(normalizeInstallCode('MOD-UUUU-UUUU-UUUU')).toBeNull()
    expect(normalizeInstallCode('not-a-code')).toBeNull()
    expect(normalizeInstallCode('MOD-1234')).toBeNull()
    expect(normalizeInstallCode(undefined)).toBeNull()
    expect(normalizeInstallCode(123)).toBeNull()
  })
})

describeIfDb('Builder Programme step 6: install codes + install-time entitlement', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let service: DeveloperService
  let adminPool: pg.Pool | null = null
  let authorities: AuthorizedPublicationRoleFixture | null = null
  const admin = {accountId: '', token: '', handle: `codesadmin${suffix}`}
  const owner = {accountId: '', token: ''}
  const tester = {accountId: '', token: ''}
  const tester2 = {accountId: '', token: ''}
  const tester3 = {accountId: '', token: ''}
  const stranger = {accountId: '', token: ''}
  const redeemerA = {accountId: '', token: ''}
  const redeemerB = {accountId: '', token: ''}
  const namespace = `codes.${suffix}`
  // The developer product id doubles as the fixture module id, so the
  // module→product link is exercised end to end.
  const betaModuleId = `${namespace}.beta-module`
  const openModuleId = `${namespace}.open-module`
  const betaReleases: Record<string, string> = {}
  let betaDeveloperReleaseId = ''
  let betaDeveloperReleaseIdV2 = ''
  let betaProductId = betaModuleId
  let issuedCode = ''
  let issuedCodeId = ''

  async function publish(id: string, version: string) {
    const product = fixtureProduct(id, version)
    const releases = new GreenfieldModuleReleaseService(db)
    const manifest = adapterManifest(id, version)
    const evidence = evidenceFor(manifest)
    const imported = await releases.importPendingReview(manifest, evidence)
    await stageVerifiedRelease(db, imported.releaseId)
    const release = await publishAuthorizedRelease({
      adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId: imported.releaseId,
    })
    await new GreenfieldMpsIngestService(db).ingest({filename: 'modula.product.json', bytes: product.mpsBytes, releaseId: release.releaseId, frontend: product.frontend, schemas: product.schemas, assets: product.assets})
    return release.releaseId as string
  }

  function install(id: string, token: string, key: string, version?: string) {
    return app.inject({method: 'POST', url: `/v1/modules/${id}/install`, headers: {authorization: `Bearer ${token}`, 'idempotency-key': key}, payload: {version, hostVersion: '1.3.0'}})
  }

  async function linkDeveloperRelease(productId: string, moduleReleaseId: string, version: string) {
    const now = new Date()
    const buildId = `build-codes-${suffix}-${version}`
    await db.insertInto('greenfield_developer_builds').values({build_id: buildId, product_id: productId, source_connection_id: null, source_sha: 'a'.repeat(40), state: 'SUCCEEDED', builder_identity: 'test.builder', artifact_ref: 'artifact://fixture', artifact_sha256: 'b'.repeat(64), sbom_ref: 'sbom://fixture', provenance_ref: 'provenance://fixture', created_by_account_id: owner.accountId, created_at: now, started_at: now, finished_at: now}).execute()
    const developerReleaseId = `release-codes-${suffix}-${version}`
    await db.insertInto('greenfield_developer_releases').values({developer_release_id: developerReleaseId, product_id: productId, build_id: buildId, module_release_id: moduleReleaseId, version, channel: 'BETA', state: 'RELEASED', released_at: now, created_at: now, updated_at: now}).execute()
    return developerReleaseId
  }

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!)
    process.env.MODULA_ADMIN_HANDLES = admin.handle
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    if (!adminDatabaseUrl) throw new Error('MODULA_TEST_DATABASE_ADMIN_URL is required for authority fixtures')
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl, max: 1})
    authorities = await provisionAuthorizedPublicationRoles({adminPool, targetDatabaseUrl: databaseUrl!, targetDb: db, suffix: `codes-${suffix}`})
    service = new DeveloperService(db, loadConfig())
    const registeredAdmin = await registerAccount(app, `codes-admin-${suffix}@example.com`, admin.handle, db)
    admin.accountId = registeredAdmin.accountId
    admin.token = registeredAdmin.token
    const registeredOwner = await registerAccount(app, `codes-owner-${suffix}@example.com`, `codesowner${suffix}`, db)
    owner.accountId = registeredOwner.accountId
    owner.token = registeredOwner.token
    for (const [slot, label] of [[tester, 'tester'], [tester2, 'tester2'], [tester3, 'tester3'], [stranger, 'stranger'], [redeemerA, 'redeemera'], [redeemerB, 'redeemerb']] as const) {
      const registered = await registerAccount(app, `codes-${label}-${suffix}@example.com`, `codes${label}${suffix}`.slice(0, 20), db)
      slot.accountId = registered.accountId
      slot.token = registered.token
    }
    // Owner path for the first-party publisher, then a BETA product under a
    // namespace the owner claims on it.
    const governance = await publisherGovernanceFixture(db, databaseUrl!, authorities.urls.publisherTrustAuthority)
    await governance.service.linkPublisherOwner(governance.actorId, 'modula', {
      accountId: owner.accountId, reason: 'Independent install-code fixture owner review',
    })
    await service.claimNamespace(owner.accountId, 'modula', namespace)
    const product = await service.createProduct(owner.accountId, {productId: betaModuleId, publisherId: 'modula', kind: 'module', displayName: 'Codes Beta Module', visibility: 'BETA'})
    betaProductId = product.productId
    betaReleases['0.1.0'] = await publish(betaModuleId, '0.1.0')
    betaDeveloperReleaseId = await linkDeveloperRelease(betaProductId, betaReleases['0.1.0']!, '0.1.0')
    betaReleases['0.2.0'] = await publish(betaModuleId, '0.2.0')
    betaDeveloperReleaseIdV2 = await linkDeveloperRelease(betaProductId, betaReleases['0.2.0']!, '0.2.0')
    await publish(openModuleId, '0.1.0')
  })

  afterAll(async () => {
    if (adminPool && authorities) await dropAuthorizedPublicationRoles(adminPool, authorities)
    await adminPool?.end()
    await app?.close()
    await db?.destroy()
  })

  it('issues codes in MOD-XXXX-XXXX-XXXX form and stores only the hash', async () => {
    const issued = await service.issueInstallCode(owner.accountId, betaProductId, {maxUses: 2, maxAccounts: 2})
    issuedCode = issued.code
    issuedCodeId = issued.installCodeId
    expect(issued.code).toMatch(/^MOD-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(issued).toMatchObject({productId: betaProductId, developerReleaseId: null, maxUses: 2, uses: 0, maxAccounts: 2})
    expect(issued.expiresAt).toBeTruthy()
    const rows = await db.selectFrom('greenfield_developer_install_codes').select(['code_hash', 'install_code_id']).where('install_code_id', '=', issued.installCodeId).execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.code_hash).toBe(hashInstallCode(normalizeInstallCode(issued.code)!))
    expect(JSON.stringify(rows)).not.toContain(issued.code)
    // Lists never carry the plaintext.
    const ownerList = await service.listProductInstallCodes(owner.accountId, betaProductId, {})
    expect(ownerList.items.map(item => item.installCodeId)).toContain(issued.installCodeId)
    expect(ownerList.items.find(item => item.installCodeId === issued.installCodeId)).toMatchObject({status: 'active'})
    expect(JSON.stringify(ownerList)).not.toContain(issued.code)
    const adminList = await app.inject({method: 'GET', url: `/v1/admin/developer/codes?productId=${betaProductId}`, headers: {authorization: `Bearer ${admin.token}`}})
    expect(adminList.statusCode, adminList.body).toBe(200)
    expect(adminList.json().data.items.map((item: any) => item.installCodeId)).toContain(issued.installCodeId)
    expect(JSON.stringify(adminList.json())).not.toContain(issued.code)
    await expect(app.inject({method: 'GET', url: '/v1/admin/developer/codes', headers: {authorization: `Bearer ${stranger.token}`}})).resolves.toMatchObject({statusCode: 403})
    // Only product members may issue or list; validation is enforced.
    await expect(service.issueInstallCode(stranger.accountId, betaProductId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.listProductInstallCodes(stranger.accountId, betaProductId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.issueInstallCode(owner.accountId, betaProductId, {maxUses: 0})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.issueInstallCode(owner.accountId, betaProductId, {maxUses: 1001})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.issueInstallCode(owner.accountId, betaProductId, {expiresAt: new Date(Date.now() - 1_000).toISOString()})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.issueInstallCode(owner.accountId, betaProductId, {expiresAt: new Date(Date.now() + 91 * 24 * 60 * 60 * 1_000).toISOString()})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.issueInstallCode(owner.accountId, betaProductId, {developerReleaseId: 'no-such-release'})).rejects.toMatchObject({code: 'NOT_FOUND'})
  })

  it('redeems idempotently and enforces the use cap', async () => {
    const first = await service.redeemInstallCode(tester.accountId, betaProductId, {code: issuedCode})
    expect(first).toMatchObject({installCodeId: issuedCodeId, productId: betaProductId, accountId: tester.accountId, source: 'code'})
    const again = await service.redeemInstallCode(tester.accountId, betaProductId, {code: issuedCode})
    expect(again.grantId).toBe(first.grantId)
    const afterFirst = await db.selectFrom('greenfield_developer_install_codes').select('uses').where('install_code_id', '=', issuedCodeId).executeTakeFirstOrThrow()
    expect(afterFirst.uses).toBe(1)
    // Lowercase + no dashes still redeems the same code.
    const aliased = issuedCode.toLowerCase().replaceAll('-', '')
    const aliasedRedeem = await service.redeemInstallCode(tester2.accountId, betaProductId, {code: aliased})
    expect(aliasedRedeem.accountId).toBe(tester2.accountId)
    const afterSecond = await db.selectFrom('greenfield_developer_install_codes').select('uses').where('install_code_id', '=', issuedCodeId).executeTakeFirstOrThrow()
    expect(afterSecond.uses).toBe(2)
    // maxUses is 2: a third account is refused.
    await expect(service.redeemInstallCode(stranger.accountId, betaProductId, {code: issuedCode})).rejects.toMatchObject({code: 'CONFLICT'})
    await expect(service.redeemInstallCode(stranger.accountId, betaProductId, {code: 'MOD-XXXX-XXXX-XXXX'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.redeemInstallCode(stranger.accountId, betaProductId, {code: 'not-a-code'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  it('refuses concurrent redeems past max_uses', async () => {
    const single = await service.issueInstallCode(owner.accountId, betaProductId, {maxUses: 1})
    const outcomes = await Promise.allSettled([
      service.redeemInstallCode(redeemerA.accountId, betaProductId, {code: single.code}),
      service.redeemInstallCode(redeemerB.accountId, betaProductId, {code: single.code}),
    ])
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1)
    const rejected = outcomes.find(outcome => outcome.status === 'rejected') as PromiseRejectedResult
    expect((rejected.reason as any)?.code).toBe('CONFLICT')
    const row = await db.selectFrom('greenfield_developer_install_codes').select('uses').where('install_code_id', '=', single.installCodeId).executeTakeFirstOrThrow()
    expect(row.uses).toBe(1)
  })

  it('refuses expired codes and caps expiry at issue', async () => {
    const expired = await service.issueInstallCode(owner.accountId, betaProductId, {expiresAt: new Date(Date.now() + 60_000).toISOString()})
    await db.updateTable('greenfield_developer_install_codes').set({expires_at: new Date(Date.now() - 1_000)}).where('install_code_id', '=', expired.installCodeId).execute()
    await expect(service.redeemInstallCode(stranger.accountId, betaProductId, {code: expired.code})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const listed = await service.listProductInstallCodes(owner.accountId, betaProductId, {})
    expect(listed.items.find(item => item.installCodeId === expired.installCodeId)?.status).toBe('expired')
  })

  it('gates the BETA install on entitlement: stranger refused, owner and grantee install', async () => {
    const refused = await install(betaModuleId, stranger.token, `codes-${suffix}-stranger`, '0.1.0')
    expect(refused.statusCode, refused.body).toBe(403)
    expect(refused.json().error.code).toBe('INSTALL_NOT_ENTITLED')
    const ownerInstall = await install(betaModuleId, owner.token, `codes-${suffix}-owner`, '0.1.0')
    expect(ownerInstall.statusCode, ownerInstall.body).toBe(202)
    const testerInstall = await install(betaModuleId, tester.token, `codes-${suffix}-tester`, '0.1.0')
    expect(testerInstall.statusCode, testerInstall.body).toBe(202)
  })

  it('keeps an unlinked module unrestricted', async () => {
    const response = await install(openModuleId, stranger.token, `codes-${suffix}-open`, '0.1.0')
    expect(response.statusCode, response.body).toBe(202)
  })

  it('revokes for new redemptions but keeps existing grants entitled', async () => {
    const revoked = await app.inject({method: 'DELETE', url: `/v1/developer/products/${betaProductId}/codes/${issuedCodeId}`, headers: {authorization: `Bearer ${owner.token}`}})
    expect(revoked.statusCode, revoked.body).toBe(200)
    expect(revoked.json().data).toMatchObject({installCodeId: issuedCodeId, status: 'revoked'})
    await expect(service.redeemInstallCode(redeemerA.accountId, betaProductId, {code: issuedCode})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    // The grant survives revocation: the tester (already installed 0.1.0)
    // reinstalls idempotently through the same plan.
    const again = await install(betaModuleId, tester.token, `codes-${suffix}-tester`, '0.1.0')
    expect(again.statusCode, again.body).toBe(202)
    expect(again.json().data.idempotent).toBe(true)
    // Admin revocation is idempotent too.
    const adminRevoke = await app.inject({method: 'POST', url: `/v1/admin/developer/codes/${issuedCodeId}/revoke`, headers: {authorization: `Bearer ${admin.token}`}})
    expect(adminRevoke.statusCode, adminRevoke.body).toBe(200)
    expect(adminRevoke.json().data).toMatchObject({installCodeId: issuedCodeId, status: 'revoked'})
    await expect(app.inject({method: 'POST', url: `/v1/admin/developer/codes/${issuedCodeId}/revoke`, headers: {authorization: `Bearer ${stranger.token}`}})).resolves.toMatchObject({statusCode: 403})
  })

  it('keeps re-redeem idempotent for grant-holders after revocation and expiry', async () => {
    // Revocation: the grant-holder re-redeems the same grant; a never-granted
    // account is still refused.
    const revokedCode = await service.issueInstallCode(owner.accountId, betaProductId, {})
    const granted = await service.redeemInstallCode(tester.accountId, betaProductId, {code: revokedCode.code})
    const revoke = await app.inject({method: 'DELETE', url: `/v1/developer/products/${betaProductId}/codes/${revokedCode.installCodeId}`, headers: {authorization: `Bearer ${owner.token}`}})
    expect(revoke.statusCode, revoke.body).toBe(200)
    const reRedeemed = await service.redeemInstallCode(tester.accountId, betaProductId, {code: revokedCode.code})
    expect(reRedeemed.grantId).toBe(granted.grantId)
    await expect(service.redeemInstallCode(redeemerA.accountId, betaProductId, {code: revokedCode.code})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const afterRevoke = await db.selectFrom('greenfield_developer_install_codes').select('uses').where('install_code_id', '=', revokedCode.installCodeId).executeTakeFirstOrThrow()
    expect(afterRevoke.uses).toBe(1)
    // Expiry: same shape — the grant survives the code expiring.
    const expiringCode = await service.issueInstallCode(owner.accountId, betaProductId, {expiresAt: new Date(Date.now() + 60_000).toISOString()})
    const granted2 = await service.redeemInstallCode(tester2.accountId, betaProductId, {code: expiringCode.code})
    await db.updateTable('greenfield_developer_install_codes').set({expires_at: new Date(Date.now() - 1_000)}).where('install_code_id', '=', expiringCode.installCodeId).execute()
    const reRedeemed2 = await service.redeemInstallCode(tester2.accountId, betaProductId, {code: expiringCode.code})
    expect(reRedeemed2.grantId).toBe(granted2.grantId)
    await expect(service.redeemInstallCode(redeemerB.accountId, betaProductId, {code: expiringCode.code})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const afterExpiry = await db.selectFrom('greenfield_developer_install_codes').select('uses').where('install_code_id', '=', expiringCode.installCodeId).executeTakeFirstOrThrow()
    expect(afterExpiry.uses).toBe(1)
  })

  it('scopes release-scoped codes to their own developer release', async () => {
    const scoped = await service.issueInstallCode(owner.accountId, betaProductId, {developerReleaseId: betaDeveloperReleaseId, maxUses: 5})
    expect(scoped.developerReleaseId).toBe(betaDeveloperReleaseId)
    // tester3 holds no other grant: only the scoped one.
    await service.redeemInstallCode(tester3.accountId, betaProductId, {code: scoped.code})
    // The grant covers 0.1.0 only: 0.2.0 refuses tester3 (no installation yet, so the gate is what fires).
    const refused = await install(betaModuleId, tester3.token, `codes-${suffix}-tester3-v2`, '0.2.0')
    expect(refused.statusCode, refused.body).toBe(403)
    expect(refused.json().error.code).toBe('INSTALL_NOT_ENTITLED')
    const allowed = await install(betaModuleId, tester3.token, `codes-${suffix}-tester3-v1`, '0.1.0')
    expect(allowed.statusCode, allowed.body).toBe(202)
  })

  it('lets a PUBLIC product install without a code', async () => {
    await db.updateTable('greenfield_developer_products').set({visibility: 'PUBLIC'}).where('product_id', '=', betaProductId).execute()
    const response = await install(betaModuleId, stranger.token, `codes-${suffix}-public`, '0.2.0')
    expect(response.statusCode, response.body).toBe(202)
  })
})
