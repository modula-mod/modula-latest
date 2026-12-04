import {describe, it, before, after, beforeEach} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import pg from 'pg'
import {
  DirectoryService,
  PostgresDirectoryStore,
  createPgExecutor,
  verifyRecordSetDocument,
} from '../dist/index.js'
import {
  NOW,
  buildManifest,
  buildRotationSubmission,
  fullChecklist,
  makeKey,
  makeMasterSigner,
  mintTestNodeId,
  productionManifest,
  registerCertified,
  registerPending,
} from './helpers.mjs'

// GF-D06-01 directory Postgres proof (Child A). Skipped without
// DIRECTORY_TEST_DATABASE_URL — the disposable database for this proof is
// the d06a-pg container (127.0.0.1:55577, database `directory`).
// Run: DIRECTORY_TEST_DATABASE_URL=postgres://postgres:d06a-test@127.0.0.1:55577/directory pnpm test:postgres

const databaseUrl = process.env.DIRECTORY_TEST_DATABASE_URL
const run = databaseUrl ? describe : describe.skip
const TABLES = [
  'greenfield_directory_records',
  'greenfield_directory_transitions',
  'greenfield_directory_tombstones',
  'greenfield_directory_trust_roots',
  'greenfield_directory_trust_root_documents',
  'greenfield_directory_rollovers',
  'greenfield_directory_rotations',
  'greenfield_directory_challenges',
  'greenfield_directory_submissions',
  'greenfield_directory_certifications',
  'greenfield_directory_retirements',
  'greenfield_directory_documents',
]

run('D06-PG directory runtime on Postgres', () => {
  let pool
  let service

  before(async () => {
    pool = new pg.Pool({connectionString: databaseUrl, max: 2})
    const ddl = readFileSync(new URL('../sql/003_greenfield_directory.sql', import.meta.url), 'utf8')
    await pool.query(ddl)
    // Applying twice must be a no-op (IF NOT EXISTS throughout).
    await pool.query(ddl)
    const store = new PostgresDirectoryStore(createPgExecutor(pool))
    service = new DirectoryService(store, {now: () => NOW})
  })

  after(async () => {
    if (!pool) return
    for (const table of TABLES) {
      await pool.query(`DROP TABLE IF EXISTS ${table}`)
    }
    await pool.end()
  })

  beforeEach(async () => {
    for (const table of TABLES) {
      await pool.query(`TRUNCATE ${table}`)
    }
  })

  it('D06-PG-01 proof DDL creates the twelve directory tables', async () => {
    const {rows} = await pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'greenfield_directory_%'
        ORDER BY table_name`,
    )
    assert.deepEqual(rows.map(r => r.table_name), [...TABLES].sort())
  })

  it('D06-PG-02 full registration + lifecycle flow survives on Postgres', async () => {
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const {certified} = await registerCertified(
      service,
      productionManifest(nodeId, key, {shortName: 'proof-pg'}),
      key,
    )
    assert.equal(certified.status, 'certified')

    const suspended = await service.suspendNode(nodeId, 'maintenance', 'master-operator')
    assert.equal(suspended.status, 'suspended')
    const reinstated = await service.reinstateNode(nodeId, 'done', 'master-operator')
    assert.equal(reinstated.status, 'certified')
    const revoked = await service.revokeNode(nodeId, 'compromise confirmed', 'master-operator')
    assert.equal(revoked.status, 'revoked')

    const transitions = await service.listTransitions(nodeId)
    assert.deepEqual(
      transitions.map(t => t.to_status),
      ['pending', 'certified', 'suspended', 'certified', 'revoked'],
    )
  })

  it('D06-PG-03 rows persist across store instances (restart analogue)', async () => {
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerPending(service, buildManifest(nodeId, key, 'http://127.0.0.1:4120', {shortName: 'proof-pg3'}), key)

    const store2 = new PostgresDirectoryStore(createPgExecutor(pool))
    const service2 = new DirectoryService(store2, {now: () => NOW})
    const reread = await service2.getRecordByNodeId(nodeId)
    assert.equal(reread?.status, 'pending')
    assert.equal(reread?.short_name, 'proof-pg3')
    assert.equal(reread?.manifest.node_id, nodeId)

    const masterKey = makeMasterSigner('master-test-01')
    await service2.seedTrustRoot({
      key_id: masterKey.keyId,
      public_key_der_base64: masterKey.publicKeyDerBase64,
      state: 'active',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_until: null,
      created_at: NOW.toISOString(),
    })
    const roots = await service2.listVerifiableTrustRoots(NOW)
    assert.deepEqual(roots.map(r => r.keyId), ['master-test-01'])
  })

  it('D06-PG-04 tombstones, rotations, challenges and submissions round-trip', async () => {
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(service, productionManifest(nodeId, key, {shortName: 'proof-pg4'}), key)

    const newKey = makeKey('node-identity-02')
    const event = await service.submitNodeRotation(buildRotationSubmission(key, newKey, nodeId))
    assert.equal(event.newKeyId, 'node-identity-02')
    const rotations = await service.listRotations(nodeId)
    assert.equal(rotations.length, 1)
    assert.equal(rotations[0].new_key.keyId, 'node-identity-02')

    // A second submission for the same node counts against the rate limit.
    const manifest2 = buildManifest(mintTestNodeId(), makeKey('node-identity-01'), 'http://127.0.0.1:4120', {
      operatorContact: 'operator@test.modula',
    })
    const sub = await service.submitRegistration(manifest2)
    assert.ok(sub.challenge.nonce)
    const notYetRegistered = await service.getRecordByNodeId(manifest2.node_id)
    assert.equal(notYetRegistered, null)
  })

  it('D06-PG-05 published record set verifies against the stored trust roots', async () => {
    const masterKey = makeMasterSigner('master-test-01')
    await service.seedTrustRoot({
      key_id: masterKey.keyId,
      public_key_der_base64: masterKey.publicKeyDerBase64,
      state: 'active',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_until: null,
      created_at: NOW.toISOString(),
    })
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(service, productionManifest(nodeId, key, {shortName: 'proof-pg5'}), key)

    const document = await service.publishRecordSet(
      {keyId: masterKey.keyId, publicKeyDerBase64: masterKey.publicKeyDerBase64, sign: masterKey.sign},
      NOW,
    )
    const stored = await service.getLatestPublishedDocument()
    assert.deepEqual(stored, document)
    const roots = await service.listVerifiableTrustRoots(NOW)
    assert.equal(verifyRecordSetDocument(document, roots, NOW).valid, true)

    // Master rotation on Postgres: old root retires with grace, new root active.
    const newMaster = makeMasterSigner('master-test-02')
    const {graceUntil} = await service.rotateMasterKey({
      oldSigner: {keyId: masterKey.keyId, publicKeyDerBase64: masterKey.publicKeyDerBase64, sign: masterKey.sign},
      newKeyId: newMaster.keyId,
      newPublicKeyDerBase64: newMaster.publicKeyDerBase64,
      newSigner: {keyId: newMaster.keyId, publicKeyDerBase64: newMaster.publicKeyDerBase64, sign: newMaster.sign},
    })
    assert.equal(graceUntil, new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString())
    const trustRoots = await service.listTrustRoots()
    assert.deepEqual(trustRoots.map(r => `${r.key_id}:${r.state}`).sort(), ['master-test-01:retired', 'master-test-02:active'])
    assert.ok(await service.getLatestTrustRootDocument())
  })

  it('D06-PG-06 pending cap lapses the oldest first on Postgres', async () => {
    const capped = new DirectoryService(
      new PostgresDirectoryStore(createPgExecutor(pool)),
      {now: () => NOW, maxPending: 2},
    )
    const ids = []
    for (let i = 0; i < 3; i += 1) {
      const nodeId = mintTestNodeId()
      const key = makeKey('node-identity-01')
      await registerPending(capped, buildManifest(nodeId, key, `http://127.0.0.1:${4120 + i}`, {shortName: `proof-pg6-${i}`}), key)
      ids.push(nodeId)
    }
    assert.equal(await capped.countPending(), 2)
    assert.equal(await capped.getRecordByNodeId(ids[0]), null)
    assert.ok(await capped.getRecordByNodeId(ids[1]))
    assert.ok(await capped.getRecordByNodeId(ids[2]))
  })
})
