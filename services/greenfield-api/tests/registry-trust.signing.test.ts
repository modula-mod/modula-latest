import {generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import pg from 'pg'
import {manifestChecksum, type GreenfieldModuleManifest} from '@modula/greenfield-module-manifest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {createDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {GreenfieldRegistryAuthorityService} from '../src/modules/registry-authority-service.js'
import {GreenfieldRegistryTrustService} from '../src/modules/registry-trust-service.js'
import {GreenfieldMpsIngestService} from '../src/product-standard/ingest-service.js'
import {buildPublisherReleaseStatement, parsePublisherPublicKey, statementBytes} from '../src/modules/release-signing.js'
import {adapterManifest, configureRegistryTestEnv, evidenceFor, fixtureProduct, registerAccount, sha256, storeFixturePackageArtifact} from './helpers/registry-fixtures.js'
import {
  dropAuthorizedPublicationRoles,
  authorizedRegistryAuthorityConfig,
  provisionAuthorizedPublicationRoles,
  publishAuthorizedRelease,
  registerAuthorizedSigningIdentity,
  revokeAuthorizedSigningIdentity,
  rotateAuthorizedSigningIdentity,
  verifyAuthorizedExternalSignature,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL ?? process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)

function keyPair() {
  const keys = generateKeyPairSync('ed25519')
  return {privateKey: keys.privateKey, publicKeyPem: keys.publicKey.export({format: 'pem', type: 'spki'}).toString()}
}

function signRelease(input: {manifest: GreenfieldModuleManifest; artifactSha256: string; productBytes?: string | Buffer | null; frontendBytes?: string | Buffer | null; keyId: string; privateKey: KeyObject}) {
  const statement = buildPublisherReleaseStatement({
    manifest: input.manifest,
    sourceSha: input.manifest.source.commit,
    artifactSha256: input.artifactSha256,
    productManifestSha256: input.productBytes ? sha256(input.productBytes) : null,
    frontendSha256: input.frontendBytes ? sha256(input.frontendBytes) : null,
    signingKeyId: input.keyId,
  })
  return {algorithm: 'Ed25519', keyId: input.keyId, value: sign(null, statementBytes(statement), input.privateKey).toString('base64url')}
}

function rechecksum(manifest: GreenfieldModuleManifest) {
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}

describe('publisher signing key parsing', () => {
  it('accepts Ed25519 SPKI public keys and refuses private or non-Ed25519 keys', () => {
    const {privateKey, publicKeyPem} = keyPair()
    expect(parsePublisherPublicKey(publicKeyPem).fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(() => parsePublisherPublicKey(privateKey.export({format: 'pem', type: 'pkcs8'}).toString())).toThrow(/Private keys are never accepted/)
    const rsa = generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey.export({format: 'pem', type: 'spki'}).toString()
    expect(() => parsePublisherPublicKey(rsa)).toThrow(/Ed25519/)
    expect(() => parsePublisherPublicKey('not a key')).toThrow()
  })
})

describeIfDb('registry trust pipeline: Ed25519 publisher signatures', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let releases: GreenfieldModuleReleaseService
  let adminPool: pg.Pool | null = null
  let authorities: AuthorizedPublicationRoleFixture | null = null
  let token = ''
  const primary = keyPair()
  const primaryKeyId = `modula-test-${suffix}-a`
  let n = 0
  const nextId = () => `digital.modula.signed-${suffix}-${++n}`
  const identityIds = new Map<string, string>()
  const activeIdentityIds = new Map<'PUBLISHER' | 'MODULA_FIRST_PARTY', string>()

  async function registerKey(
    keyId: string,
    publicKeyPem: string,
    providerKeyRef = `test/registry-signing/${suffix}/${keyId}`,
    purpose: 'PUBLISHER' | 'MODULA_FIRST_PARTY' = 'PUBLISHER',
  ) {
    const currentIdentityId = activeIdentityIds.get(purpose)
    const currentIdentity = currentIdentityId
      ? await db.selectFrom('greenfield_publisher_online_signing_identities')
          .select('state').where('identity_id', '=', currentIdentityId).executeTakeFirst()
      : null
    const registered = currentIdentityId && currentIdentity?.state === 'ACTIVE'
      ? {
          identityId: await rotateAuthorizedSigningIdentity({
            authorityUrl: authorities!.urls.signingIdentityAuthority,
            identityId: currentIdentityId,
            signingKeyId: keyId,
            publicKeyPem,
            providerKeyRef,
          }),
        }
      : await registerAuthorizedSigningIdentity({
          authorityUrl: authorities!.urls.signingIdentityAuthority,
          publisherId: 'modula', signingKeyId: keyId, publicKeyPem, providerKeyRef,
          purpose,
        })
    identityIds.set(keyId, registered.identityId)
    activeIdentityIds.set(purpose, registered.identityId)
    return registered
  }

  async function publish(moduleId: string, version = '1.0.0') {
    let release = await releases.getRelease(moduleId, version)
    if (!release) throw new Error(`Missing release ${moduleId}@${version}`)
    const signature = await db.selectFrom('greenfield_module_release_signatures')
      .select('verification_state').where('release_id', '=', release.releaseId).executeTakeFirst()
    if (signature?.verification_state === 'pending') {
      await verifyAuthorizedExternalSignature({adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId: release.releaseId})
    } else if (release.releaseState === 'pendingReview') {
      release = await releases.verifyRelease(moduleId, version)
    }
    return publishAuthorizedRelease({adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId: release.releaseId})
  }

  async function tamperPublishedRelease(releaseId: string, releaseSha256: string) {
    const privilegedUrl = new URL(adminDatabaseUrl ?? databaseUrl!)
    privilegedUrl.pathname = new URL(databaseUrl!).pathname
    const privilegedDb = createDb(privilegedUrl.toString())
    try {
      await privilegedDb.transaction().execute(async trx => {
        await sql`SET LOCAL session_replication_role = replica`.execute(trx)
        await trx.updateTable('greenfield_module_releases')
          .set({release_sha256: releaseSha256}).where('release_id', '=', releaseId).execute()
      })
    } finally {
      await privilegedDb.destroy()
    }
  }

  async function tamperPublishedSignature(releaseId: string, signature: string) {
    const privilegedUrl = new URL(adminDatabaseUrl ?? databaseUrl!)
    privilegedUrl.pathname = new URL(databaseUrl!).pathname
    const privilegedDb = createDb(privilegedUrl.toString())
    try {
      await privilegedDb.transaction().execute(async trx => {
        await sql`SET LOCAL session_replication_role = replica`.execute(trx)
        await trx.updateTable('greenfield_module_release_signatures')
          .set({signature}).where('release_id', '=', releaseId).execute()
      })
    } finally {
      await privilegedDb.destroy()
    }
  }

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!)
    process.env.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES = 'false'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    if (!adminDatabaseUrl) throw new Error('MODULA_TEST_DATABASE_ADMIN_URL is required for authority fixtures')
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl, max: 1})
    authorities = await provisionAuthorizedPublicationRoles({adminPool, targetDatabaseUrl: databaseUrl!, targetDb: db, suffix: `signing-${suffix}`})
    releases = new GreenfieldModuleReleaseService(
      db,
      new GreenfieldRegistryAuthorityService(db, authorizedRegistryAuthorityConfig(databaseUrl!, authorities)),
    )
    await registerKey(primaryKeyId, primary.publicKeyPem, undefined, 'MODULA_FIRST_PARTY')
    token = (await registerAccount(app, `signed-${suffix}@example.com`, `signed${suffix}`.slice(0, 20), db)).token
  })

  afterAll(async () => {
    if (authorities) {
      for (const identityId of activeIdentityIds.values()) {
        await revokeAuthorizedSigningIdentity({
          authorityUrl: authorities.urls.signingIdentityAuthority,
          identityId,
          reason: 'Registry signing fixture cleanup',
        })
      }
    }
    if (adminPool && authorities) await dropAuthorizedPublicationRoles(adminPool, authorities)
    await adminPool?.end()
    await app?.close()
    await db?.destroy()
  })

  function signedImport(id: string, opts: {keyId?: string; privateKey?: KeyObject; tamper?: (s: ReturnType<typeof signRelease>) => void; signedArtifact?: string; signedManifest?: GreenfieldModuleManifest} = {}) {
    const product = fixtureProduct(id, '1.0.0')
    const manifest = adapterManifest(id, '1.0.0')
    const evidence = evidenceFor(manifest)
    const signature = signRelease({
      manifest: opts.signedManifest ?? manifest,
      artifactSha256: opts.signedArtifact ?? evidence.artifactSha256,
      productBytes: product.mpsBytes,
      frontendBytes: product.frontend?.bytes ?? null,
      keyId: opts.keyId ?? primaryKeyId,
      privateKey: opts.privateKey ?? primary.privateKey,
    })
    opts.tamper?.(signature)
    return {product, manifest, evidence: {...evidence, productManifestSha256: sha256(product.mpsBytes), frontendSha256: product.frontend ? sha256(product.frontend.bytes) : null, signature}}
  }

  it('verifies a valid signature at import and verify, binds the product bytes and surfaces it in the trust block', async () => {
    const id = nextId()
    const {product, manifest, evidence} = signedImport(id)
    const imported = await releases.importPendingReview(manifest, evidence)
    expect(imported.signatureKeyId).toBe(primaryKeyId)
    const published = await publish(id)
    expect(published.releaseState).toBe('published')
    const row = await db.selectFrom('greenfield_module_release_signatures').selectAll().where('release_id', '=', published.releaseId).executeTakeFirstOrThrow()
    expect(row.verification_state).toBe('verified')
    expect(row.public_key_fingerprint).toBe(parsePublisherPublicKey(primary.publicKeyPem).fingerprint)
    expect(row.statement_sha256).toMatch(/^[0-9a-f]{64}$/)
    const ingest = new GreenfieldMpsIngestService(db)
    await expect(ingest.ingest({filename: 'modula.product.json', bytes: `${product.mpsBytes}\n`, releaseId: published.releaseId, frontend: product.frontend, schemas: product.schemas, assets: product.assets}))
      .rejects.toThrow(/does not match the digest the publisher signed/)
    await ingest.ingest({filename: 'modula.product.json', bytes: product.mpsBytes, releaseId: published.releaseId, frontend: product.frontend, schemas: product.schemas, assets: product.assets})
    const detail = await app.inject({method: 'GET', url: `/v1/registry/modules/${id}`})
    expect(detail.statusCode, detail.body).toBe(200)
    expect(detail.json().data.registryTrust.signature).toMatchObject({state: 'verified', algorithm: 'Ed25519', keyId: primaryKeyId, publicKeyFingerprint: row.public_key_fingerprint})
    expect(detail.json().data.registryTrust.warnings.map((w: {code: string}) => w.code)).not.toContain('RELEASE_UNSIGNED')
  })

  it('fails closed when a signed release has no integrity evidence row', async () => {
    const id = nextId()
    const {product, manifest, evidence} = signedImport(id)
    const imported = await releases.importPendingReview(manifest, evidence)
    await publish(id)
    await new GreenfieldMpsIngestService(db).ingest({filename: 'modula.product.json', bytes: product.mpsBytes, releaseId: imported.releaseId, frontend: product.frontend, schemas: product.schemas, assets: product.assets})
    await db.deleteFrom('greenfield_module_release_integrity').where('release_id', '=', imported.releaseId).execute()

    const detail = await app.inject({method: 'GET', url: `/v1/registry/modules/${id}`})
    expect(detail.statusCode, detail.body).toBe(200)
    expect(detail.json().data.registryTrust).toMatchObject({
      verified: false,
      signature: {state: 'verified'},
    })
    expect(detail.json().data.registryTrust.warnings.map((warning: {code: string}) => warning.code)).toContain('NO_INTEGRITY_EVIDENCE')
  })

  it('keeps a valid signed release installable under strict production trust policy', async () => {
    const id = nextId()
    const {product, manifest, evidence} = signedImport(id)
    await releases.importPendingReview(manifest, evidence)
    const published = await publish(id)
    await new GreenfieldMpsIngestService(db).ingest({filename: 'modula.product.json', bytes: product.mpsBytes, releaseId: published.releaseId, frontend: product.frontend, schemas: product.schemas, assets: product.assets})
    // GF-MOD-01: strict policy also requires the stored immutable package bytes.
    await storeFixturePackageArtifact(db, published)

    const response = await app.inject({
      method: 'POST',
      url: `/v1/modules/${id}/install`,
      headers: {authorization: `Bearer ${token}`, 'idempotency-key': `signed-install-${suffix}`},
      payload: {version: '1.0.0', approvedPermissions: []},
    })
    expect(response.statusCode, response.body).toBe(202)
    expect(response.json().data).toMatchObject({status: 'installing'})
  })

  it('keeps an isolated signed manifest-only audit release trusted without a declared product projection', async () => {
    const id = `test.modula.api-fix-01d-${suffix}`
    const manifest = adapterManifest(id, '1.0.0')
    const evidence = evidenceFor(manifest)
    const signature = signRelease({manifest, artifactSha256: evidence.artifactSha256,
      keyId: primaryKeyId, privateKey: primary.privateKey})
    const imported = await releases.importPendingReview(manifest, {...evidence, signature})
    await publish(id)
    const trust = await new GreenfieldRegistryTrustService(db).forRelease((await releases.getRelease(id, '1.0.0'))!)
    expect(trust).toMatchObject({verified: true, signature: {state: 'verified'}})
    const detail = await app.inject({method: 'GET', url: `/v1/registry/modules/${id}`})
    expect(detail.statusCode).toBe(404)
    const catalogue = await app.inject({method: 'GET', url: `/v1/registry/modules?q=${encodeURIComponent(id)}`})
    expect(catalogue.statusCode).toBe(200)
    expect(JSON.stringify(catalogue.json().data)).not.toContain(id)
    expect(imported.releaseId).toBeTruthy()
  })

  it('denies the real install route after an isolated signature becomes invalid', async () => {
    const id = `test.modula.api-fix-01d-${suffix}-invalid`
    const {manifest, evidence} = signedImport(id)
    const imported = await releases.importPendingReview(manifest, evidence)
    await publish(id)
    const forgedSignature = randomBytes(64).toString('base64url')
    await expect(db.updateTable('greenfield_module_release_signatures')
      .set({signature: forgedSignature})
      .where('release_id', '=', imported.releaseId).execute()).rejects.toThrow(/immutable/)
    await tamperPublishedSignature(imported.releaseId, forgedSignature)
    await expect(verifyAuthorizedExternalSignature({
      adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId: imported.releaseId,
    })).rejects.toThrow(/verification failed \(invalid\)/)
    const response = await app.inject({method: 'POST', url: `/v1/modules/${id}/install`,
      headers: {authorization: `Bearer ${token}`, 'idempotency-key': `invalid-signature-${suffix}`},
      payload: {version: '1.0.0', approvedPermissions: []}})
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('UNTRUSTED_RELEASE')
    expect(await db.selectFrom('greenfield_extension_installations').select('installation_id')
      .where('extension_version_id', '=', imported.extensionVersionId).execute()).toHaveLength(0)
  })

  it('denies the real install route when signed artifact facts change', async () => {
    const id = `test.modula.api-fix-01d-${suffix}-digest`
    const {manifest, evidence} = signedImport(id)
    const imported = await releases.importPendingReview(manifest, evidence)
    await publish(id)
    await tamperPublishedRelease(imported.releaseId, sha256(`altered-${suffix}`))
    await expect(verifyAuthorizedExternalSignature({
      adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId: imported.releaseId,
    })).rejects.toThrow(/verification failed \(invalid\)/)
    const response = await app.inject({method: 'POST', url: `/v1/modules/${id}/install`,
      headers: {authorization: `Bearer ${token}`, 'idempotency-key': `digest-mismatch-${suffix}`},
      payload: {version: '1.0.0', approvedPermissions: []}})
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('UNTRUSTED_RELEASE')
    expect(await db.selectFrom('greenfield_extension_installations').select('installation_id')
      .where('extension_version_id', '=', imported.extensionVersionId).execute()).toHaveLength(0)
  })

  it('denies the real install route after only an audit signer is revoked', async () => {
    const audit = keyPair()
    const auditKeyId = `modula-test-${suffix}-install-revoke`
    const auditIdentity = await registerKey(auditKeyId, audit.publicKeyPem)
    const id = `test.modula.api-fix-01d-${suffix}-revoked`
    const {product, manifest, evidence} = signedImport(id, {keyId: auditKeyId, privateKey: audit.privateKey})
    const imported = await releases.importPendingReview(manifest, evidence)
    await publish(id)
    await new GreenfieldMpsIngestService(db).ingest({filename: 'modula.product.json', bytes: product.mpsBytes,
      releaseId: imported.releaseId, frontend: product.frontend, schemas: product.schemas, assets: product.assets})
    expect((await new GreenfieldRegistryTrustService(db).forRelease((await releases.getRelease(id, '1.0.0'))!)).verified).toBe(true)
    await revokeAuthorizedSigningIdentity({
      authorityUrl: authorities!.urls.signingIdentityAuthority,
      identityId: auditIdentity.identityId,
      reason: 'isolated install rejection test',
    })
    const response = await app.inject({method: 'POST', url: `/v1/modules/${id}/install`,
      headers: {authorization: `Bearer ${token}`, 'idempotency-key': `revoked-signer-${suffix}`},
      payload: {version: '1.0.0', approvedPermissions: []}})
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('UNTRUSTED_RELEASE')
    expect(await db.selectFrom('greenfield_extension_installations').select('installation_id')
      .where('extension_version_id', '=', imported.extensionVersionId).execute()).toHaveLength(0)
  })

  it('rejects a signature from an unknown key', async () => {
    const stranger = keyPair()
    const {manifest, evidence} = signedImport(nextId(), {keyId: `unregistered-${suffix}`, privateKey: stranger.privateKey})
    await expect(releases.importPendingReview(manifest, evidence)).rejects.toThrow(/unknownKey/)
  })

  it('rejects an invalid signature and a signature from the wrong private key', async () => {
    const forged = signedImport(nextId(), {tamper: s => { s.value = randomBytes(64).toString('base64url') }})
    await expect(releases.importPendingReview(forged.manifest, forged.evidence)).rejects.toThrow(/invalid/)
    const wrongKey = signedImport(nextId(), {privateKey: keyPair().privateKey})
    await expect(releases.importPendingReview(wrongKey.manifest, wrongKey.evidence)).rejects.toThrow(/invalid/)
  })

  it('rejects an altered artifact at import and quarantines one altered after import', async () => {
    const altered = signedImport(nextId(), {signedArtifact: sha256('the artifact the publisher actually built')})
    await expect(releases.importPendingReview(altered.manifest, altered.evidence)).rejects.toThrow(/invalid/)

    const id = nextId()
    const {manifest, evidence} = signedImport(id)
    const imported = await releases.importPendingReview(manifest, evidence)
    const swappedArtifactSha256 = sha256('swapped artifact')
    await expect(db.updateTable('greenfield_module_releases').set({release_sha256: swappedArtifactSha256})
      .where('release_id', '=', imported.releaseId).execute()).rejects.toThrow(/immutable/)
    await tamperPublishedRelease(imported.releaseId, swappedArtifactSha256)
    await expect(verifyAuthorizedExternalSignature({
      adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId: imported.releaseId,
    })).rejects.toThrow(/verification failed \(invalid\)/)
    const after = await releases.getRelease(id, '1.0.0')
    expect(after?.releaseState).toBe('quarantined')
    const row = await db.selectFrom('greenfield_module_release_signatures').select(['verification_state']).where('release_id', '=', imported.releaseId).executeTakeFirstOrThrow()
    expect(row.verification_state).toBe('invalid')
  })

  it('rejects an altered manifest', async () => {
    const id = nextId()
    const original = adapterManifest(id, '1.0.0')
    const tampered = signedImport(id, {signedManifest: original})
    tampered.manifest.description = 'Altered after signing'
    rechecksum(tampered.manifest)
    // A consistent forgery: evidence agrees with the altered manifest; only the signature can catch it.
    tampered.evidence.manifestSha256 = tampered.manifest.integrity.manifestSha256
    await expect(releases.importPendingReview(tampered.manifest, tampered.evidence)).rejects.toThrow(/invalid/)
  })

  it('rejects new signatures from a revoked key and keeps pending releases blocked by authoritative revocation', async () => {
    const revocable = keyPair()
    const keyId = `modula-test-${suffix}-revoked`
    const revocableIdentity = await registerKey(keyId, revocable.publicKeyPem)
    const id = nextId()
    const pending = signedImport(id, {keyId, privateKey: revocable.privateKey})
    const imported = await releases.importPendingReview(pending.manifest, pending.evidence)
    await revokeAuthorizedSigningIdentity({
      authorityUrl: authorities!.urls.signingIdentityAuthority,
      identityId: revocableIdentity.identityId,
      reason: 'key compromised in test',
    })
    expect(await db.selectFrom('greenfield_publisher_signing_keys').select('state').where('key_id', '=', keyId).executeTakeFirstOrThrow())
      .toEqual({state: 'REVOKED'})
    const row = await db.selectFrom('greenfield_module_release_signatures').select(['verification_state', 'revoked_at']).where('release_id', '=', imported.releaseId).executeTakeFirstOrThrow()
    expect(row.verification_state).toBe('revokedKey')
    await expect(verifyAuthorizedExternalSignature({
      adminDb: db, targetDatabaseUrl: databaseUrl!, fixture: authorities!, releaseId: imported.releaseId,
    })).rejects.toThrow(/verification failed \(revokedKey\)/)
    expect((await releases.getRelease(id, '1.0.0'))?.releaseState).toBe('pendingReview')
    expect((await new GreenfieldRegistryTrustService(db).forRelease((await releases.getRelease(id, '1.0.0'))!)).verified).toBe(false)
    const fresh = signedImport(nextId(), {keyId, privateKey: revocable.privateKey})
    await expect(releases.importPendingReview(fresh.manifest, fresh.evidence)).rejects.toThrow(/revokedKey/)
    const revocation = await db.selectFrom('greenfield_module_revocations').select(['scope']).where('target_id', '=', keyId).executeTakeFirstOrThrow()
    expect(revocation.scope).toBe('signingKey')
  })

  it('rotates keys with history and rejects new signatures from the rotated key', async () => {
    const oldKey = keyPair()
    const newKey = keyPair()
    const oldId = `modula-test-${suffix}-old`
    const newId = `modula-test-${suffix}-new`
    const providerKeyRef = `test/registry-signing/${suffix}/rotation`
    const oldIdentity = await registerKey(oldId, oldKey.publicKeyPem, providerKeyRef)
    const newIdentityId = await rotateAuthorizedSigningIdentity({
      authorityUrl: authorities!.urls.signingIdentityAuthority,
      identityId: oldIdentity.identityId,
      signingKeyId: newId,
      publicKeyPem: newKey.publicKeyPem,
      providerKeyRef,
    })
    identityIds.set(newId, newIdentityId)
    activeIdentityIds.set('PUBLISHER', newIdentityId)
    const stale = signedImport(nextId(), {keyId: oldId, privateKey: oldKey.privateKey})
    await expect(releases.importPendingReview(stale.manifest, stale.evidence)).rejects.toThrow(/rotated/)
    const current = signedImport(nextId(), {keyId: newId, privateKey: newKey.privateKey})
    await expect(releases.importPendingReview(current.manifest, current.evidence)).resolves.toMatchObject({signatureKeyId: newId})
    await expect(registerAuthorizedSigningIdentity({
      authorityUrl: authorities!.urls.signingIdentityAuthority,
      publisherId: 'modula', signingKeyId: `dup-${suffix}`, publicKeyPem: newKey.publicKeyPem,
      providerKeyRef: `${providerKeyRef}/duplicate`, purpose: 'PUBLISHER',
    })).rejects.toMatchObject({code: '23505'})

    const listing = await app.inject({method: 'GET', url: '/v1/registry/publishers/modula/signing-keys'})
    expect(listing.statusCode, listing.body).toBe(200)
    const body = listing.json().data
    expect(body.protocol).toMatchObject({statementType: 'modula.publisher-release.v1', algorithm: 'Ed25519'})
    expect(body.keys.find((k: {keyId: string}) => k.keyId === oldId)).toMatchObject({state: 'ROTATED', rotatedToKeyId: newId})
    expect(body.history.filter((e: {keyId: string}) => e.keyId === oldId).map((e: {eventType: string}) => e.eventType)).toEqual(['registered', 'rotated'])
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE KEY/)
  })

  it('never marks an unsigned release trusted, and never serves it publicly', async () => {
    const id = nextId()
    const manifest = adapterManifest(id, '1.0.0')
    await releases.importPendingReview(manifest, evidenceFor(manifest))
    // H1: an unsigned release can no longer be verified or published.
    // Catalogue truth (#442): quarantined without ever publishing, it is
    // unpublished work, so the public detail does not serve it either.
    await expect(releases.verifyRelease(id, '1.0.0')).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const after = await releases.getRelease(id, '1.0.0')
    expect(after?.releaseState).toBe('quarantined')
    const detail = await app.inject({method: 'GET', url: `/v1/registry/modules/${id}`})
    expect(detail.statusCode, detail.body).toBe(404)
    expect(detail.json().error).toMatchObject({code: 'NOT_FOUND'})
  })
})
