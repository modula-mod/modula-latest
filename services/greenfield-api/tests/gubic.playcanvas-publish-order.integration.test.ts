/**
 * Slice 2 — PlayCanvas: full publish path for the real Orbit Arena 3D 0.3.0
 * package, on a disposable database. Ports the slice-2 proof harness
 * (~/workspace/gubic/slice2/proof-playcanvas.mts, 14/14 PASS) into the repo
 * test suite, using the established authority-separated fixture helpers.
 *
 * Locks the publish ordering that the survey wrongly called a dead end:
 *   signed release (fetchVerified) -> sync publish -> catalogue entry (draft)
 *   -> submit -> approve -> listGames -> install-plan -> install -> play.
 * Approving before release+entry exists is refused with CONFLICT (P1b).
 *
 * TEST keys/accounts only; the release is served by an in-memory stub
 * GithubReleaseSource (no network, no real GitHub tags, nothing published).
 * Skipped without MODULA_TEST_DATABASE_URL + MODULA_TEST_ADMIN_DATABASE_URL.
 */
import {createHash, generateKeyPairSync, randomUUID, sign} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {gzipSync} from 'node:zlib'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {
  authorizedRegistryAuthorityConfig,
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'
import {adapterManifest} from './helpers/registry-fixtures.js'
import {
  buildPublisherReleaseStatement,
  parsePublisherPublicKey,
  statementBytes,
} from '../src/modules/release-signing.js'
import {
  GreenfieldGithubReleaseSyncService,
  webGamePermissionsFromMps,
} from '../src/modules/github-release-sync-service.js'
import {GreenfieldGubicService} from '../src/modules/gubic-service.js'
import {GubicPlayService} from '../src/gubic/play-service.js'
import {GubicLobbyHub} from '../src/gubic/lobby-hub.js'
import {GreenfieldModuleInstallationService} from '../src/modules/installation-service.js'
import {DeveloperService} from '../src/developers/service.js'
import {
  PLAYCANVAS_GAME_ID,
  PLAYCANVAS_RELEASE_TAG,
  PLAYCANVAS_SOURCE_COMMIT,
  PLAYCANVAS_VERSION,
  playcanvasFixturePath,
  playcanvasSubmissionManifest,
  readPlaycanvasFrontend,
  readPlaycanvasGameArchive,
  readPlaycanvasModuleJson,
  readPlaycanvasProduct,
} from './helpers/gubic-playcanvas-package-fixture.js'

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

const REPO = 'modula-mod/modula-game-lab'
const PACKAGE_FILE = `${PLAYCANVAS_GAME_ID}-${PLAYCANVAS_VERSION}.tgz`
const KEY_ID = 'test-key-playcanvas-1'

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function tarEntry(path: string, bytes: Buffer): Buffer {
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

function tgz(files: Record<string, Buffer>): Buffer {
  return gzipSync(
    Buffer.concat([
      ...Object.entries(files).map(([path, bytes]) => tarEntry(`package/${path}`, bytes)),
      Buffer.alloc(1024),
    ]),
  )
}

describeIfDb('GUBIC PlayCanvas full publish path (Orbit Arena 3D 0.3.0)', () => {
  const suffix = Date.now().toString(36)
  const databaseName = `modula_gubic_playcanvas_${process.pid}_${Date.now()}`
  let db: ModulaDb
  let url: string
  let roles: AuthorizedPublicationRoleFixture
  let syncSvc: GreenfieldGithubReleaseSyncService
  let gubicSvc: GreenfieldGubicService
  let playSvc: GubicPlayService
  let installSvc: GreenfieldModuleInstallationService
  let submissionId = ''
  let packageSha256 = ''
  let approvedPermissions: string[] = []

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE "${databaseName}" OWNER modula_migrator`)
    await admin.end()
    const parsed = new URL(baseDatabaseUrl!)
    parsed.pathname = `/${databaseName}`
    url = parsed.toString()
    await migrateUp(url)
    db = createDb(url)

    const now = new Date()
    for (const [accountId, handle] of [
      ['proof-owner', 'proof-owner'],
      ['proof-admin', 'andrei'],
      ['proof-player', 'proof-player'],
    ] as const) {
      await db.insertInto('greenfield_accounts').values({
        account_id: accountId, primary_handle: handle, status: 'active', created_at: now, updated_at: now,
      }).execute()
    }
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'digital.modula')
    await new DeveloperService(db, {
      publicApiUrl: 'https://api.modula.digital', adminHandles: ['andrei'],
    } as never).linkPublisherOwner('proof-admin', 'modula', {accountId: 'proof-owner'})

    const adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    try {
      roles = await provisionAuthorizedPublicationRoles({
        adminPool, targetDatabaseUrl: url, targetDb: db, suffix,
      })
    } finally {
      await adminPool.end()
    }

    // TEST signing key, registered the way the sync verification path reads it
    // (greenfield_publisher_signing_keys). TEST-only: never a production key.
    const pair = generateKeyPairSync('ed25519')
    const pubPem = pair.publicKey.export({format: 'pem', type: 'spki'}).toString()
    const {fingerprint} = parsePublisherPublicKey(pubPem)
    const keyClient = new pg.Client({connectionString: url})
    await keyClient.connect()
    try {
      const eventId = randomUUID()
      await keyClient.query('BEGIN')
      await keyClient.query(
        "INSERT INTO greenfield_publisher_signing_key_lifecycle_transitions (transition_id, operation_id, event_id, event_type, key_id, publisher_id, related_key_id, identity_id, related_identity_id, reason, actor_account_id, actor_database_role, database_transaction_id, public_key_fingerprint, details, occurred_at) VALUES ($1,$2,$3,'registered',$4,'modula',NULL,$5,NULL,NULL,'proof-admin', SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), $6, '{}'::jsonb, $7)",
        ['psklt_' + randomUUID(), 'psklo_' + randomUUID(), eventId, KEY_ID, 'psi_' + randomUUID(), fingerprint, now],
      )
      await keyClient.query(
        "INSERT INTO greenfield_publisher_signing_keys (key_id, publisher_id, algorithm, public_key_pem, fingerprint, state, valid_from, valid_until, rotated_at, rotated_to_key_id, revoked_at, revocation_reason, registered_by_account_id, created_at, updated_at) VALUES ($1,'modula','Ed25519',$2,$3,'ACTIVE',$4,$5,NULL,NULL,NULL,NULL,'proof-admin',$6,$6)",
        [KEY_ID, pubPem, fingerprint, new Date(Date.now() - 60_000), new Date(Date.now() + 3_600_000), now],
      )
      await keyClient.query(
        "INSERT INTO greenfield_publisher_signing_key_events (event_id, key_id, publisher_id, event_type, related_key_id, reason, actor_account_id, created_at) VALUES ($1,$2,'modula','registered',NULL,NULL,'proof-admin',$3)",
        [eventId, KEY_ID, now],
      )
      await keyClient.query('COMMIT')
    } finally {
      await keyClient.end()
    }

    // Pack the signed release zip from the committed fixtures.
    const mpsBytes = readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.product.json'))
    const mps = JSON.parse(mpsBytes.toString('utf8')) as Record<string, any>
    const frontendBytes = readPlaycanvasFrontend()
    const gameBytes = readPlaycanvasGameArchive()
    const manifest = adapterManifest(PLAYCANVAS_GAME_ID, PLAYCANVAS_VERSION, {
      name: 'Orbit Arena 3D',
      description: 'Orbit Arena 3D — PlayCanvas sample game for Gubic Slice 2.',
      publisher: {publisherId: 'modula', displayName: 'Modula', website: 'https://modula.digital'},
      source: {
        provider: 'github', repository: REPO, commit: PLAYCANVAS_SOURCE_COMMIT,
        manifestPath: 'module.manifest.json', releaseTag: PLAYCANVAS_RELEASE_TAG,
        releaseAssetName: PACKAGE_FILE,
      },
      license: {status: 'firstParty', evidenceIds: ['LICENSE']},
      trust: {requestedLevel: 'firstParty'},
      permissions: webGamePermissionsFromMps(mps),
    } as never)
    approvedPermissions = webGamePermissionsFromMps(mps).map(p => p.permission)
    const packageBytes = tgz({
      'modula.product.json': mpsBytes,
      'module.manifest.json': Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
      'modula.module.json': Buffer.from(JSON.stringify(readPlaycanvasModuleJson(), null, 2) + '\n'),
      'frontend/frontend.manifest.json': frontendBytes,
      'game/game.tgz': gameBytes,
      'src/schemas/playerProgress.schema.json': readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.playerProgress.schema.json')),
      'src/schemas/gameSettings.schema.json': readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.gameSettings.schema.json')),
      'src/schemas/runHistory.schema.json': readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.runHistory.schema.json')),
      'assets/icon.svg': readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.icon.svg')),
      'assets/cover.png': readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.cover.png')),
      'LICENSE': readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.LICENSE')),
    })
    packageSha256 = sha256(packageBytes)
    const statement = buildPublisherReleaseStatement({
      manifest: manifest as never,
      sourceSha: PLAYCANVAS_SOURCE_COMMIT,
      artifactSha256: packageSha256,
      productManifestSha256: sha256(mpsBytes),
      frontendSha256: sha256(frontendBytes),
      signingKeyId: KEY_ID,
    })
    const signature = {
      algorithm: 'Ed25519',
      keyId: KEY_ID,
      value: sign(null, statementBytes(statement), pair.privateKey as never).toString('base64url'),
    }
    const provenance = {
      productId: PLAYCANVAS_GAME_ID, version: PLAYCANVAS_VERSION, repository: REPO,
      releaseCommit: PLAYCANVAS_SOURCE_COMMIT, releaseTag: PLAYCANVAS_RELEASE_TAG,
      packageFile: PACKAGE_FILE, packageChecksum: packageSha256,
      productManifestChecksum: sha256(mpsBytes),
      greenfieldManifestChecksum: (manifest as {integrity: {manifestSha256: string}}).integrity.manifestSha256,
      frontendArtifact: 'frontend/frontend.manifest.json', frontendChecksum: sha256(frontendBytes),
      signature,
    }
    const provenanceBytes = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`)
    const stubRelease = {
      tagName: PLAYCANVAS_RELEASE_TAG, draft: false, prerelease: false,
      assets: [
        {name: `${PLAYCANVAS_RELEASE_TAG}.provenance.json`, size: provenanceBytes.length, apiUrl: 'https://api.github.com/stub/prov', digest: `sha256:${sha256(provenanceBytes)}`},
        {name: PACKAGE_FILE, size: packageBytes.length, apiUrl: 'https://api.github.com/stub/tgz', digest: `sha256:${packageSha256}`},
      ],
      name: `Orbit Arena 3D ${PLAYCANVAS_VERSION}`, publishedAt: new Date().toISOString(),
    }
    const stubSource = {
      async getRelease() { return stubRelease },
      async resolveTagCommit() { return PLAYCANVAS_SOURCE_COMMIT },
      async downloadAsset(asset: {name: string}) {
        if (asset.name === PACKAGE_FILE) return packageBytes
        if (asset.name === `${PLAYCANVAS_RELEASE_TAG}.provenance.json`) return provenanceBytes
        throw new Error(`asset not found: ${asset.name}`)
      },
      async listReleases() { return [stubRelease] },
    }

    const cfg = {
      publicApiUrl: 'https://api.modula.digital', moduleInstallationEnabled: true,
      adminHandles: ['andrei'], environment: 'development',
      ...authorizedRegistryAuthorityConfig(url, roles),
    } as never
    syncSvc = new GreenfieldGithubReleaseSyncService(db, stubSource as never, authorizedRegistryAuthorityConfig(url, roles))
    gubicSvc = new GreenfieldGubicService(db, cfg)
    playSvc = new GubicPlayService(db, cfg, new GubicLobbyHub())
    installSvc = new GreenfieldModuleInstallationService(db, cfg)
  }, 120_000)

  afterAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    try {
      if (roles) {
        const adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
        try { await dropAuthorizedPublicationRoles(adminPool, roles) } catch { /* best effort */ }
        await adminPool.end()
      }
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [databaseName],
      )
      await admin.query(`DROP DATABASE "${databaseName}"`)
    } finally {
      await admin.end()
    }
    await db?.destroy()
  })

  it('P1 fetchVerified passes the signed release incl. game.archive', async () => {
    const verified = await syncSvc.fetchVerified({repository: REPO, releaseTag: PLAYCANVAS_RELEASE_TAG})
    expect(verified.checks).toContain('game.archive')
    expect(verified.checks).toContain('productManifest.sha256')
    expect(verified.checks).toContain('adapterManifest.sha256')
    expect(verified.checks).toContain('frontend.sha256')
    expect(verified.checks).toContain('presentation.assets')
    expect(Boolean(verified.evidence.signature)).toBe(true)
  })

  it('P1b approve before release+entry is refused with CONFLICT', async () => {
    const sub = await playSvc.submit('proof-owner', {
      publisherId: 'modula',
      manifest: playcanvasSubmissionManifest(284_933),
    })
    submissionId = (sub as {submissionId: string}).submissionId
    expect(submissionId).toBeTruthy()
    await expect(
      playSvc.decide('proof-admin', submissionId, {decision: 'approve'}),
    ).rejects.toThrow(/Register the game in the catalogue/)
  })

  it('P2 sync publish:true applies the release as published', async () => {
    const applied = await syncSvc.sync({
      repository: REPO, releaseTag: PLAYCANVAS_RELEASE_TAG, dryRun: false, publish: true,
    })
    expect(applied.mode).toBe('APPLIED')
    expect((applied as {releaseState?: string}).releaseState).toBe('published')
    const row = await db.selectFrom('greenfield_module_releases')
      .select(['release_id', 'release_state', 'signature_key_id', 'release_sha256'])
      .where('module_id', '=', PLAYCANVAS_GAME_ID).where('version', '=', PLAYCANVAS_VERSION)
      .executeTakeFirstOrThrow()
    expect(row.release_state).toBe('published')
    expect(row.signature_key_id).toBe(KEY_ID)
    expect(row.release_sha256).toBe(packageSha256)
    const ingestion = await db.selectFrom('greenfield_mps_ingestions').select(['registry_kind'])
      .where('release_id', '=', row.release_id as never).executeTakeFirst()
    expect((ingestion as {registry_kind?: string} | undefined)?.registry_kind).toBe('game')
  })

  it('P3 catalogue entry is created as a draft', async () => {
    const entry = await gubicSvc.upsertCatalogueEntry('proof-owner', PLAYCANVAS_GAME_ID, {
      publisherId: 'modula', origin: 'modula-developed', genre: 'Arcade',
      categories: ['arcade', '3d'], runtimeCategory: 'playcanvas',
      ageClassification: {minimumAge: 4}, availability: 'available',
    })
    expect((entry as {publication_status?: string}).publication_status).toBe('draft')
  })

  it('P4 approve publishes the entry and upserts 3 achievements totalling 70 pts', async () => {
    const decided = await playSvc.decide('proof-admin', submissionId, {
      decision: 'approve', reason: 'Slice 2 proof approval',
    })
    expect((decided as {status?: string}).status).toBe('approved')
    const entry = await gubicSvc.catalogueEntry(PLAYCANVAS_GAME_ID)
    expect(entry?.publication_status).toBe('published')
    expect(entry?.availability).toBe('available')
    const achievements = await db.selectFrom('greenfield_gubic_achievements')
      .select(['achievement_key', 'points']).where('game_id', '=', PLAYCANVAS_GAME_ID).execute()
    expect(achievements.map(a => a.achievement_key).sort()).toEqual(['arena-100', 'arena-50', 'first-orb'])
    expect(achievements.reduce((sum, a) => sum + Number(a.points), 0)).toBe(70)
  })

  it('P5 listGames lists Orbit Arena 3D', async () => {
    const list = await gubicSvc.listGames({})
    expect(list.items.some(g => g.gameId === PLAYCANVAS_GAME_ID)).toBe(true)
  })

  it('P6 Gubic install-plan is issued', async () => {
    const plan = await gubicSvc.packageInstallPlan('proof-player', PLAYCANVAS_GAME_ID, {
      hostVersion: '1.3.0', platform: 'web',
    }, [])
    expect(plan).toBeTruthy()
  })

  it('P7 install reaches installing with a trusted descriptor, then enabled 0.3.0', async () => {
    const installed = await installSvc.install('proof-player', PLAYCANVAS_GAME_ID, {
      version: PLAYCANVAS_VERSION, idempotencyKey: 'slice2-07',
      approvedPermissions, platform: 'web', hostVersion: '1.3.0',
    })
    expect((installed as {status?: string}).status).toBe('installing')
    expect((installed as {descriptor?: {trust?: {verified?: boolean}}}).descriptor?.trust?.verified).toBe(true)
    const installationId = (installed as {installationId: string}).installationId
    await installSvc.setWorkerStatus(installationId, 'installedDisabled')
    const w1 = await installSvc.getInstalled('proof-player', PLAYCANVAS_GAME_ID)
    expect(w1?.status).toBe('installedDisabled')
    const enabling = await installSvc.enable('proof-player', PLAYCANVAS_GAME_ID, 'slice2-07-enable')
    expect(enabling.status).toBe('enabling')
    await installSvc.setWorkerStatus(installationId, 'enabled')
    const w2 = await installSvc.getInstalled('proof-player', PLAYCANVAS_GAME_ID)
    expect(w2?.status).toBe('enabled')
    expect(w2?.version).toBe(PLAYCANVAS_VERSION)
  })

  it('P8 play: session, heartbeat, 2 unlocks, end, library counts it', async () => {
    const session = await playSvc.startSession('proof-player', PLAYCANVAS_GAME_ID, {
      clientPlatform: 'ios', releaseVersion: PLAYCANVAS_VERSION,
    })
    const sessionId = (session as {sessionId: string}).sessionId
    expect((session as {status?: string}).status).toBe('active')
    const heartbeat = await playSvc.heartbeat('proof-player', sessionId)
    expect(heartbeat.status).toBe('active')
    const u1 = await playSvc.unlockAchievement('proof-player', sessionId, 'first-orb')
    expect((u1 as {newlyUnlocked?: boolean}).newlyUnlocked).toBe(true)
    expect((u1 as {points?: number}).points).toBe(10)
    const u2 = await playSvc.unlockAchievement('proof-player', sessionId, 'arena-50')
    expect((u2 as {points?: number}).points).toBe(20)
    const ended = await playSvc.endSession('proof-player', sessionId)
    expect((ended as {status?: string}).status).toBe('ended')
    const library = await playSvc.library('proof-player')
    const item = library.items.find(i => i.gameId === PLAYCANVAS_GAME_ID)
    expect(item?.playCount).toBe(1)
    expect(item?.achievementsUnlocked).toBe(2)
  })

  it('P9 negatives: unknown achievement NOT_FOUND, bad clientPlatform VALIDATION_FAILED', async () => {
    const session = await playSvc.startSession('proof-player', PLAYCANVAS_GAME_ID, {
      clientPlatform: 'ios', releaseVersion: PLAYCANVAS_VERSION,
    })
    const sessionId = (session as {sessionId: string}).sessionId
    await expect(
      playSvc.unlockAchievement('proof-player', sessionId, 'no-such-achievement'),
    ).rejects.toThrow(/not declared/)
    await playSvc.endSession('proof-player', sessionId)
    await expect(
      playSvc.startSession('proof-player', PLAYCANVAS_GAME_ID, {
        clientPlatform: 'toaster', releaseVersion: PLAYCANVAS_VERSION,
      }),
    ).rejects.toThrow(/clientPlatform is invalid/)
  })
})
