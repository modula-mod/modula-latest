import {generateKeyPairSync, randomUUID, sign} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {createDb} from '../src/database/client.js'
import {readTarGz} from '../src/lib/tar-gz.js'
import {
  GreenfieldGithubReleaseSyncService,
  type GithubRelease,
  type GithubReleaseAsset,
  type GithubReleaseSource,
} from '../src/modules/github-release-sync-service.js'
import {buildPublisherReleaseStatement, statementBytes} from '../src/modules/release-signing.js'
import {adapter as prepareAdapter, tarGz as prepareTarGz} from '../scripts/prepare-web-game-release.js'
import {configureRegistryTestEnv, registerAccount, sha256} from './helpers/registry-fixtures.js'
import {createDb as createWorkerDb} from '../../greenfield-worker/src/database.js'
import {loadConfig as loadWorkerConfig} from '../../greenfield-worker/src/config.js'
import {handleModuleInstall} from '../../greenfield-worker/src/modules/installation-handler.js'
import {
  authorizedRegistryAuthorityConfig,
  clearAuthorizedRegistryAuthorityEnv,
  configureAuthorizedRegistryAuthorityEnv,
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  registerAuthorizedSigningIdentity,
  revokeAuthorizedSigningIdentity,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'

/**
 * Moliboo Hop end to end on a disposable database, using the REAL game
 * package bytes (tests/fixtures/moliboo-hop/moliboo-hop-1.0.0-generator.tgz,
 * the canonical MPS generator tarball produced by
 * ~/workspace/gubic/moliboo-hop/tools/pack-release.py).
 *
 * Signed GitHub sync -> catalogue registration -> submission -> approval
 * -> catalogue lists the game with its Bridge v1 capabilities -> generic
 * install plan -> install -> worker installs the verified package.
 * The signing key is generated fresh in memory for this run; a real release
 * still needs Andrei's offline signing ceremony — the server never signs.
 */
const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_DATABASE_ADMIN_URL ?? process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const GAME_ID = 'digital.modula.games.moliboo-hop'
const VERSION = '1.0.0'
const REPOSITORY = 'modula-mod/modula-moliboo-hop'
const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const TAG = `${GAME_ID}-v${VERSION}`
const PACKAGE_FILE = `${GAME_ID}-${VERSION}.tgz`
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/moliboo-hop/moliboo-hop-1.0.0-generator.tgz')

class FakeSource implements GithubReleaseSource {
  downloads: string[] = []
  constructor(public release: GithubRelease, public bytes: Map<string, Buffer>, public commit: string) {}
  async getRelease(repository: string, tag: string) {
    if (repository !== REPOSITORY || tag !== this.release.tagName) throw Object.assign(new Error('not found'), {code: 'NOT_FOUND'})
    return this.release
  }
  async resolveTagCommit() { return this.commit }
  async downloadAsset(asset: GithubReleaseAsset) {
    this.downloads.push(asset.name)
    return this.bytes.get(asset.name)!
  }
}

/** Build the signed release package from the real generator tarball. */
function buildMolibooHopRelease(signing: {keyId: string; privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']}) {
  const generatorBytes = readFileSync(FIXTURE)
  const files = readTarGz(generatorBytes, {maxUncompressedBytes: 200 * 1024 * 1024, maxEntries: 512})
  const mpsBytes = files.get('modula.product.json')!
  const mps = JSON.parse(mpsBytes.toString('utf8'))
  const gameBytes = files.get('game/game.tgz')!
  const frontendBytes = files.get('frontend/frontend.manifest.json')!
  const manifest = prepareAdapter(mps, TAG, COMMIT, PACKAGE_FILE)
  const releaseFiles = new Map(files)
  releaseFiles.set('module.manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`))
  const packageBytes = prepareTarGz(releaseFiles)
  const statement = buildPublisherReleaseStatement({
    manifest, sourceSha: COMMIT, artifactSha256: sha256(packageBytes),
    productManifestSha256: sha256(mpsBytes), frontendSha256: sha256(frontendBytes), signingKeyId: signing.keyId,
  })
  const provenance = {
    productId: GAME_ID, version: VERSION, repository: REPOSITORY, releaseCommit: COMMIT, releaseTag: TAG,
    packageFile: PACKAGE_FILE, packageChecksum: sha256(packageBytes),
    productManifestChecksum: sha256(mpsBytes),
    greenfieldManifestChecksum: manifest.integrity.manifestSha256,
    frontendArtifact: 'frontend/frontend.manifest.json',
    frontendChecksum: sha256(frontendBytes),
    signature: {algorithm: 'Ed25519', keyId: signing.keyId, value: sign(null, statementBytes(statement), signing.privateKey).toString('base64url')},
  }
  const provenanceBytes = Buffer.from(JSON.stringify(provenance, null, 2))
  const assets: GithubReleaseAsset[] = [
    {name: PACKAGE_FILE, size: packageBytes.length, apiUrl: `https://api.github.com/assets/${PACKAGE_FILE}`, digest: `sha256:${sha256(packageBytes)}`},
    {name: `${TAG}.provenance.json`, size: provenanceBytes.length, apiUrl: `https://api.github.com/assets/${TAG}.provenance.json`, digest: `sha256:${sha256(provenanceBytes)}`},
  ]
  const source = new FakeSource(
    {tagName: TAG, draft: false, prerelease: false, assets},
    new Map([[PACKAGE_FILE, packageBytes], [`${TAG}.provenance.json`, provenanceBytes]]),
    COMMIT,
  )
  return {source, packageBytes, gameBytes, mps, manifest}
}

function fixtureGameBytesLength() {
  const files = readTarGz(readFileSync(FIXTURE), {maxUncompressedBytes: 200 * 1024 * 1024, maxEntries: 512})
  return files.get('game/game.tgz')!.length
}

const submissionManifest = (overrides: Record<string, unknown> = {}) => ({
  schema: 'modula.gubic.game.v1',
  gameId: GAME_ID,
  version: VERSION,
  title: 'Moliboo Hop',
  summary: 'Hop lanes, catch stars, dodge blocks. A 60-second Phaser round with three shields.',
  genre: 'Arcade',
  categories: ['arcade'],
  runtime: {engine: 'phaser', engineVersion: '4.2.1', entry: 'index.html', orientation: 'portrait'},
  bridge: {version: 1, capabilities: ['lifecycle', 'score', 'achievements']},
  network: 'none',
  multiplayer: null,
  achievements: [
    {key: 'first-hop', title: 'First hop', description: 'Catch your first star.', points: 10, hidden: false},
    {key: 'star-25', title: 'Star collector', description: 'Catch 25 stars across rounds.', points: 25, hidden: false},
    {key: 'hop-100', title: 'Century hop', description: 'Score 100 in a single round.', points: 40, hidden: true},
  ],
  ageRating: '4+',
  monetisation: 'free',
  userGeneratedContent: false,
  packageSizeBytes: fixtureGameBytesLength(),
  ...overrides,
})

describeIfDb('Moliboo Hop: first published Phaser game through Gubic', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let adminPool: pg.Pool | null = null
  let authorities: AuthorizedPublicationRoleFixture | null = null
  let owner: {accountId: string; token: string}
  let admin: {accountId: string; token: string}
  const activeIdentityIds = new Map<string, string>()

  const syncService = (source: GithubReleaseSource) => new GreenfieldGithubReleaseSyncService(
    db,
    source,
    authorizedRegistryAuthorityConfig(databaseUrl!, authorities!),
  )

  async function registerKey(publisherId: string, keyId: string, publicKeyPem: string) {
    const identity = await registerAuthorizedSigningIdentity({
      authorityUrl: authorities!.urls.signingIdentityAuthority,
      publisherId, signingKeyId: keyId, publicKeyPem,
      providerKeyRef: `test/moliboo-hop/${suffix}/${keyId}`,
      purpose: 'PUBLISHER',
    })
    activeIdentityIds.set(publisherId, identity.identityId)
    return identity
  }

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!)
    process.env.MODULA_ADMIN_HANDLES = `mhadmin${suffix}`
    process.env.MODULA_GUBIC_PLAY_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    if (!adminDatabaseUrl) throw new Error('MODULA_TEST_DATABASE_ADMIN_URL is required for authority fixtures')
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl, max: 1})
    const bootstrapDb = createDb(databaseUrl!)
    try {
      authorities = await provisionAuthorizedPublicationRoles({adminPool, targetDatabaseUrl: databaseUrl!, targetDb: bootstrapDb, suffix: `moliboo-${suffix}`})
    } finally {
      await bootstrapDb.destroy()
    }
    configureAuthorizedRegistryAuthorityEnv(authorities)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    owner = await registerAccount(app, `moliboo-owner-${suffix}@example.invalid`, `mhowner${suffix}`, db)
    admin = await registerAccount(app, `moliboo-admin-${suffix}@example.invalid`, `mhadmin${suffix}`, db)
    await db.insertInto('greenfield_publisher_owners').values({
      publisher_owner_id: randomUUID(), publisher_id: 'modula', owner_type: 'ACCOUNT',
      account_id: owner.accountId, organisation_id: null, created_at: new Date(),
    }).execute()
  })

  afterAll(async () => {
    if (authorities) {
      for (const identityId of activeIdentityIds.values()) {
        await revokeAuthorizedSigningIdentity({
          authorityUrl: authorities.urls.signingIdentityAuthority,
          identityId,
          reason: 'Moliboo Hop fixture cleanup',
        })
      }
    }
    await app?.close()
    await db?.destroy()
    if (adminPool && authorities) await dropAuthorizedPublicationRoles(adminPool, authorities)
    await adminPool?.end()
    clearAuthorizedRegistryAuthorityEnv()
  })

  it('publishes the real Moliboo Hop package through the catalogue and installs it', async () => {
    const keys = generateKeyPairSync('ed25519')
    const keyId = `moliboo-hop-${suffix}`
    await registerKey('modula', keyId, keys.publicKey.export({format: 'pem', type: 'spki'}).toString())
    const built = buildMolibooHopRelease({keyId, privateKey: keys.privateKey})
    const result = await syncService(built.source).sync({repository: REPOSITORY, releaseTag: TAG, publish: true, dryRun: false})
    expect(result).toMatchObject({signed: true, releaseState: 'published'})
    const releaseId = (result as {releaseId: string}).releaseId

    const headers = {authorization: `Bearer ${owner.token}`}
    const adminHeaders = {authorization: `Bearer ${admin.token}`}

    const register = await app.inject({
      method: 'PUT', url: `/v1/developer/gubic/games/${GAME_ID}`, headers,
      payload: {publisherId: 'modula', origin: 'modula-developed', genre: 'arcade', categories: ['arcade'], runtimeCategory: 'phaser', ageClassification: {}, availability: 'available'},
    })
    expect(register.statusCode, register.body).toBe(200)

    const submitted = await app.inject({
      method: 'POST', url: '/v1/developer/gubic/submissions', headers,
      payload: {publisherId: 'modula', manifest: submissionManifest()},
    })
    expect(submitted.statusCode, submitted.body).toBe(201)
    expect(submitted.json().data).toMatchObject({gameId: GAME_ID, status: 'submitted'})
    const submissionId = submitted.json().data.submissionId as string

    const decided = await app.inject({
      method: 'POST', url: `/v1/admin/gubic/submissions/${submissionId}/decision`, headers: adminHeaders,
      payload: {decision: 'approve', reason: 'Moliboo Hop 1.0.0 first-party review'},
    })
    expect(decided.statusCode, decided.body).toBe(200)
    expect(decided.json().data).toMatchObject({status: 'approved'})

    const detail = await app.inject({method: 'GET', url: `/v1/gubic/games/${GAME_ID}`})
    expect(detail.statusCode, detail.body).toBe(200)
    expect(detail.json().data).toMatchObject({
      gameId: GAME_ID,
      title: 'Moliboo Hop',
      runtime: {engine: 'phaser', engineVersion: '4.2.1'},
      bridge: {version: 1, capabilities: ['achievements', 'lifecycle', 'score']},
    })
    const listed = await app.inject({method: 'GET', url: '/v1/gubic/games?limit=100'})
    expect(listed.statusCode, listed.body).toBe(200)
    expect(listed.json().data.items.map((game: any) => game.gameId)).toContain(GAME_ID)

    const plan = await app.inject({
      method: 'POST', url: `/v1/modules/${GAME_ID}/package-install-plan`, headers,
      payload: {version: VERSION, hostVersion: '1.1.0', platform: 'ios', cachedPublicDigests: []},
    })
    expect(plan.statusCode, plan.body).toBe(200)
    const installed = await app.inject({
      method: 'POST', url: `/v1/modules/${GAME_ID}/install`,
      headers: {...headers, 'idempotency-key': `moliboo-install-${suffix}`},
      payload: {version: VERSION, approvedPermissions: [], platform: 'ios', hostVersion: '1.1.0', packageLockSha256: plan.json().data.lockSha256},
    })
    expect(installed.statusCode, installed.body).toBe(202)
    const installationId = installed.json().data.installationId as string
    const workerDb = createWorkerDb(databaseUrl!)
    try {
      await handleModuleInstall(workerDb, loadWorkerConfig(), {
        planId: installed.json().data.planId, installationId, releaseId, moduleId: GAME_ID, accountId: owner.accountId,
      })
    } finally {
      await workerDb.destroy()
    }
    const descriptor = await app.inject({method: 'GET', url: `/v1/modules/${GAME_ID}/installation-descriptor`, headers})
    expect(descriptor.statusCode, descriptor.body).toBe(200)
    expect(descriptor.json().data).toMatchObject({currentRelease: expect.objectContaining({version: VERSION})})
  }, 180_000)

  it('refuses approval when the submission engine does not match the published release', async () => {
    const headers = {authorization: `Bearer ${owner.token}`}
    const adminHeaders = {authorization: `Bearer ${admin.token}`}
    const submitted = await app.inject({
      method: 'POST', url: '/v1/developer/gubic/submissions', headers,
      payload: {
        publisherId: 'modula',
        manifest: submissionManifest({
          version: '1.0.1',
          runtime: {engine: 'html5', engineVersion: null, entry: 'index.html', orientation: 'portrait'},
        }),
      },
    })
    expect(submitted.statusCode, submitted.body).toBe(201)
    const submissionId = submitted.json().data.submissionId as string
    const decided = await app.inject({
      method: 'POST', url: `/v1/admin/gubic/submissions/${submissionId}/decision`, headers: adminHeaders,
      payload: {decision: 'approve'},
    })
    expect(decided.statusCode, decided.body).toBe(409)
    expect(decided.json().error).toMatchObject({code: 'CONFLICT', message: expect.stringContaining('does not match the published release engine')})
    // The failed approval leaves the published catalogue entry untouched.
    const detail = await app.inject({method: 'GET', url: `/v1/gubic/games/${GAME_ID}`})
    expect(detail.statusCode, detail.body).toBe(200)
    expect(detail.json().data).toMatchObject({gameId: GAME_ID, publicationStatus: 'published'})
    const withdrawn = await app.inject({
      method: 'POST', url: `/v1/developer/gubic/submissions/${submissionId}/withdraw`, headers,
    })
    expect(withdrawn.statusCode, withdrawn.body).toBe(200)
    expect(withdrawn.json().data).toMatchObject({status: 'withdrawn'})
  }, 180_000)
})
