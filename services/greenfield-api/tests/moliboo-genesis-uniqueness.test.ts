// UNIQUE-DNA Slice A: forced collisions, not probability samples.
// The database claim registry must make a repeated seed or exact full DNA
// impossible -- sequentially, concurrently, by direct SQL, and after the
// original account is deleted. Appearance is deliberately NOT claimed
// while births are DNA v1 (400 nominal looks); one test proves a repeated
// look is still born, so nobody mistakes Slice A for visible uniqueness.
// Disposable PostgreSQL and synthetic accounts only.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb} from '../src/database/client.js'
import {listMigrationFiles, migrateUp} from '../src/database/migrate.js'
import {deriveDna, generateDnaSeed, type GenesisDna} from '../src/domains/moliboo-genesis/dna.js'
import {
  canonicalGenesisTraits,
  genesisAppearanceFingerprint,
  genesisDnaFingerprint,
  genesisSeedFingerprint,
} from '../src/domains/moliboo-genesis/fingerprint.js'
import {MolibooGenesisService, type GenesisCandidate} from '../src/domains/moliboo-genesis/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const describeLegacy = databaseUrl && adminDatabaseUrl ? describe : describe.skip

const suffix = `${Date.now().toString(36)}${randomUUID().replaceAll('-', '').slice(0, 6)}`
let accountCounter = 0

const fixedDna: GenesisDna = {
  appearance: {
    body: 'cub', silhouette: 'tall', eyes: 'sparkle',
    palette: {name: 'dusk', primary: '#8A6BE8', secondary: '#3A3FA8', accent: '#FF8AC2'},
  },
  temperament: {curiosity: 10, energy: 20, sociability: 30},
  personality: {humour: 'witty', patience: 'high', communication: 'warm'},
  aptitudes: ['research', 'business'],
  lineage: {family: 'Unique lineage', origin: 'Modula Genesis', generation: 1, kind: 'personal'},
}

function clone(dna: GenesisDna): GenesisDna {
  return JSON.parse(JSON.stringify(dna)) as GenesisDna
}

// One random appearance per run; every variant differs in temperament.
// That keeps variants distinct from each other while proving appearance
// alone never blocks a v1 birth.
const base = deriveDna(generateDnaSeed())
let variantCounter = 0
function variant(): GenesisDna {
  const n = variantCounter++
  const dna = clone(base)
  dna.temperament = {curiosity: n % 101, energy: (Math.floor(n / 101) + 37) % 101, sociability: 55}
  return dna
}
function candidate(dna = variant(), seed = generateDnaSeed()): GenesisCandidate {
  return {seed, dna}
}
function queue(candidates: GenesisCandidate[]): () => GenesisCandidate {
  const remaining = [...candidates]
  return () => remaining.shift() ?? candidate()
}

async function makeAccount(pool: pg.Pool): Promise<string> {
  const n = accountCounter++
  const accountId = `account-unique-${n}-${suffix}`
  await pool.query(
    'INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())',
    [accountId, `ud${n}${suffix}`.slice(0, 30), 'active'],
  )
  return accountId
}

async function makeInstance(pool: pg.Pool, accountId: string, name: string | null = null): Promise<string> {
  const instanceId = randomUUID()
  await pool.query(
    `INSERT INTO greenfield_moliboo_genesis_instances
       (instance_id, account_id, registry_id, name) VALUES ($1, $2, $3, $4)`,
    [instanceId, accountId, `MLB-GEN-${randomUUID()}`, name],
  )
  return instanceId
}

async function insertDnaSql(
  pool: pg.Pool, instanceId: string, cand: GenesisCandidate,
  overrides: {version?: number; appearance?: unknown; temperament?: unknown; aptitudes?: unknown; bogusFingerprints?: boolean} = {},
): Promise<void> {
  const columns = overrides.bogusFingerprints
    ? ', dna_fingerprint, appearance_fingerprint'
    : ''
  const values = overrides.bogusFingerprints ? `, '${'0'.repeat(64)}', '${'0'.repeat(64)}'` : ''
  await pool.query(
    `INSERT INTO greenfield_moliboo_genesis_dna
       (instance_id, dna_version, dna_seed, appearance, temperament, personality, aptitudes, lineage${columns})
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb${values})`,
    [
      instanceId, overrides.version ?? 1, cand.seed,
      JSON.stringify(overrides.appearance ?? cand.dna.appearance),
      JSON.stringify(overrides.temperament ?? cand.dna.temperament),
      JSON.stringify(cand.dna.personality),
      JSON.stringify(overrides.aptitudes ?? cand.dna.aptitudes),
      JSON.stringify(cand.dna.lineage),
    ],
  )
}

describeIfDb('Moliboo Genesis uniqueness Slice A (live Postgres)', () => {
  let pool: pg.Pool
  let db: ReturnType<typeof createDb>
  let db2: ReturnType<typeof createDb>

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    pool = new pg.Pool({connectionString: databaseUrl!})
    db = createDb(databaseUrl!)
    db2 = createDb(databaseUrl!)
  }, 180_000)

  afterAll(async () => {
    await db?.destroy()
    await db2?.destroy()
    await pool?.end()
  })

  async function dnaRow(accountId: string) {
    const {rows} = await pool.query(
      `SELECT d.* FROM greenfield_moliboo_genesis_dna d
         JOIN greenfield_moliboo_genesis_instances i ON i.instance_id = d.instance_id
        WHERE i.account_id = $1`, [accountId])
    return rows[0]
  }

  it('pins TS and SQL fingerprints to shared golden vectors', async () => {
    expect(genesisDnaFingerprint(fixedDna))
      .toBe('248cdca3c14beaa3ebb23cb622d34f92506eaf1ea5a9085a0e0582dd64f92a24')
    expect(genesisAppearanceFingerprint(fixedDna))
      .toBe('e299573a3f4cd306952c4fdda6ea038b889202aa6363e4e4e6d6b687dd7d6d2d')
    expect(genesisSeedFingerprint('a'.repeat(64)))
      .toBe('fd924967097981a28f3e253e7a6b584ade938b0c2691fa0712604fe792da4de7')

    const {rows} = await pool.query(
      `SELECT greenfield_moliboo_genesis_fingerprint('dna', t) AS dna,
              greenfield_moliboo_genesis_fingerprint('appearance', t) AS appearance,
              greenfield_moliboo_genesis_seed_fingerprint($5) AS seed
         FROM greenfield_moliboo_genesis_canonical_traits(1, $1::jsonb, $2::jsonb, $3::jsonb, $4::jsonb) t`,
      [JSON.stringify(fixedDna.appearance), JSON.stringify(fixedDna.temperament),
       JSON.stringify(fixedDna.personality), JSON.stringify(fixedDna.aptitudes), 'a'.repeat(64)])
    expect(rows[0]).toEqual({
      dna: genesisDnaFingerprint(fixedDna),
      appearance: genesisAppearanceFingerprint(fixedDna),
      seed: genesisSeedFingerprint('a'.repeat(64)),
    })

    // Aptitude order and hex case are not identity; temperament is DNA
    // identity but not appearance; 'none' normalises to absent.
    const reordered = clone(fixedDna)
    reordered.aptitudes = ['business', 'research']
    reordered.appearance.palette.primary = '#8a6be8'
    expect(genesisDnaFingerprint(reordered)).toBe(genesisDnaFingerprint(fixedDna))
    const warmer = clone(fixedDna)
    warmer.temperament.curiosity = 11
    expect(genesisDnaFingerprint(warmer)).not.toBe(genesisDnaFingerprint(fixedDna))
    expect(genesisAppearanceFingerprint(warmer)).toBe(genesisAppearanceFingerprint(fixedDna))
    const noneTrait = clone(fixedDna)
    noneTrait.personality.humour = 'none'
    expect(canonicalGenesisTraits(noneTrait)).not.toHaveProperty('humour')
  })

  it('reseeds a forced same seed and a forced same DNA from a different seed', async () => {
    const forced = candidate()
    const first = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([forced])).ensureGenesisForAccount(first)

    const second = await makeAccount(pool)
    const secondResult = await new MolibooGenesisService(db, queue([forced, candidate()]))
      .ensureGenesisForAccount(second)
    expect(secondResult.created).toBe(true)
    expect((await dnaRow(second)).dna_seed).not.toBe(forced.seed)
    expect((await dnaRow(second)).dna_fingerprint).not.toBe(genesisDnaFingerprint(forced.dna))

    // Same traits, fresh seed: it is the traits being claimed, not the seed.
    const third = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([candidate(clone(forced.dna)), candidate()]))
      .ensureGenesisForAccount(third)
    expect((await dnaRow(third)).dna_fingerprint).not.toBe(genesisDnaFingerprint(forced.dna))

    // No partial rows: exactly one instance and certificate per account.
    const {rows} = await pool.query(
      `SELECT (SELECT count(*) FROM greenfield_moliboo_genesis_instances WHERE account_id = ANY($1)) AS instances,
              (SELECT count(*) FROM greenfield_moliboo_genesis_certificates c
                 JOIN greenfield_moliboo_genesis_instances i ON i.instance_id = c.instance_id
                WHERE i.account_id = ANY($1)) AS certificates`,
      [[first, second, third]])
    expect(Number(rows[0].instances)).toBe(3)
    expect(Number(rows[0].certificates)).toBe(3)
  })

  it('concurrent different accounts with the same first candidate: exactly one gets it', async () => {
    const forced = candidate()
    const accounts = await Promise.all(Array.from({length: 6}, () => makeAccount(pool)))
    const results = await Promise.all(accounts.map((accountId, index) =>
      new MolibooGenesisService(index % 2 ? db2 : db, queue([forced, candidate()]))
        .ensureGenesisForAccount(accountId)))
    expect(results.every(result => result.created)).toBe(true)

    const rows = await Promise.all(accounts.map(dnaRow))
    const fingerprints = rows.map(row => row.dna_fingerprint)
    expect(new Set(fingerprints).size).toBe(6)
    expect(new Set(rows.map(row => row.dna_seed)).size).toBe(6)
    expect(fingerprints.filter(fp => fp === genesisDnaFingerprint(forced.dna))).toHaveLength(1)

    const claims = await pool.query(
      `SELECT claim_kind, count(*) AS n FROM greenfield_moliboo_genesis_trait_claims
        WHERE fingerprint = ANY($1) GROUP BY claim_kind`, [fingerprints])
    expect(claims.rows).toEqual([{claim_kind: 'dna', n: '6'}])
  })

  it('rejects direct-SQL duplicates, bogus fingerprints and malformed DNA', async () => {
    const forced = candidate()
    const owner = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([forced])).ensureGenesisForAccount(owner)

    const attacker = await makeAccount(pool)
    const instanceId = await makeInstance(pool, attacker)
    // Duplicate traits, fresh seed, app-supplied bogus fingerprints: the
    // database overwrites the fingerprints and still rejects.
    await expect(insertDnaSql(pool, instanceId, candidate(clone(forced.dna)), {bogusFingerprints: true}))
      .rejects.toThrow(/DNA already claimed/)
    await expect(insertDnaSql(pool, instanceId, candidate(variant(), forced.seed)))
      .rejects.toThrow(/seed already claimed/)

    const fresh = candidate()
    await expect(insertDnaSql(pool, instanceId, fresh, {temperament: {...fresh.dna.temperament, curiosity: 101}}))
      .rejects.toThrow(/out of range/)
    await expect(insertDnaSql(pool, instanceId, fresh, {appearance: {...fresh.dna.appearance, extra: 'x'}}))
      .rejects.toThrow(/keys are not exact/)
    await expect(insertDnaSql(pool, instanceId, fresh, {aptitudes: [fresh.dna.aptitudes[0]]}))
      .rejects.toThrow(/aptitudes are malformed/)
    await expect(insertDnaSql(pool, instanceId, fresh, {version: 2}))
      .rejects.toThrow(/not recognised/)
  })

  it('DNA is immutable while the name still changes', async () => {
    const accountId = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([candidate()])).ensureGenesisForAccount(accountId)
    const row = await dnaRow(accountId)
    await expect(pool.query(
      'UPDATE greenfield_moliboo_genesis_dna SET updated_at = NOW() WHERE instance_id = $1', [row.instance_id]))
      .rejects.toThrow(/DNA is immutable/)
    await pool.query(
      'UPDATE greenfield_moliboo_genesis_instances SET name = $2 WHERE instance_id = $1',
      [row.instance_id, 'Still Nameable'])
  })

  it('deletion never frees a Moliboo for reissue', async () => {
    const forced = candidate()
    const gone = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([forced])).ensureGenesisForAccount(gone)
    await pool.query('DELETE FROM greenfield_accounts WHERE account_id = $1', [gone])
    expect(await dnaRow(gone)).toBeUndefined()

    const claims = await pool.query(
      'SELECT claim_kind FROM greenfield_moliboo_genesis_trait_claims WHERE fingerprint = ANY($1) ORDER BY claim_kind',
      [[genesisSeedFingerprint(forced.seed), genesisDnaFingerprint(forced.dna)]])
    expect(claims.rows.map(row => row.claim_kind)).toEqual(['dna', 'seed'])

    const next = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([forced, candidate()])).ensureGenesisForAccount(next)
    expect((await dnaRow(next)).dna_fingerprint).not.toBe(genesisDnaFingerprint(forced.dna))
    expect((await dnaRow(next)).dna_seed).not.toBe(forced.seed)
  })

  it('bounded exhaustion fails closed with zero partial rows', async () => {
    const forced = candidate()
    const owner = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([forced])).ensureGenesisForAccount(owner)

    const unlucky = await makeAccount(pool)
    let calls = 0
    await expect(new MolibooGenesisService(db, () => { calls++; return forced })
      .ensureGenesisForAccount(unlucky))
      .rejects.toMatchObject({code: 'GENESIS_UNIQUENESS_EXHAUSTED'})
    expect(calls).toBe(16)
    const {rows} = await pool.query(
      'SELECT count(*) AS n FROM greenfield_moliboo_genesis_instances WHERE account_id = $1', [unlucky])
    expect(Number(rows[0].n)).toBe(0)
  })

  it('honest Slice A limit: a repeated v1 look is still born, no appearance claims exist', async () => {
    const a = await makeAccount(pool)
    const b = await makeAccount(pool)
    await new MolibooGenesisService(db, queue([candidate()])).ensureGenesisForAccount(a)
    await new MolibooGenesisService(db, queue([candidate()])).ensureGenesisForAccount(b)
    expect((await dnaRow(a)).appearance_fingerprint).toBe((await dnaRow(b)).appearance_fingerprint)
    expect((await dnaRow(a)).dna_fingerprint).not.toBe((await dnaRow(b)).dna_fingerprint)
    const kinds = await pool.query(
      'SELECT DISTINCT claim_kind FROM greenfield_moliboo_genesis_trait_claims ORDER BY claim_kind')
    expect(kinds.rows.map(row => row.claim_kind)).toEqual(['dna', 'seed'])
  })

  it('down migration refuses', async () => {
    const migration = (await listMigrationFiles()).find(file => file.id.includes('moliboo_genesis_uniqueness'))!
    const down = await fs.readFile(migration.file.replace(/\.sql$/, '.down.sql'), 'utf8')
    await expect(pool.query(down)).rejects.toThrow(/unsafe automated downgrade/)
  })
})

describeLegacy.sequential('Moliboo Genesis uniqueness legacy migration (disposable Postgres)', () => {
  const database = `modula_unique_dna_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  let adminPool: pg.Pool
  let pool: pg.Pool
  let url: string
  let migrationSql: string

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(databaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()

    const staged = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-unique-pre-'))
    for (const migration of await listMigrationFiles()) {
      if (migration.id.includes('moliboo_genesis_uniqueness')) {
        migrationSql = await fs.readFile(migration.file, 'utf8')
        continue
      }
      await fs.copyFile(migration.file, path.join(staged, migration.name))
    }
    await migrateUp(url, staged)
    pool = new pg.Pool({connectionString: url})
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    await adminPool?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await adminPool?.end()
  })

  async function legacyBeing(cand: GenesisCandidate, name: string): Promise<string> {
    const accountId = await makeAccount(pool)
    const instanceId = await makeInstance(pool, accountId, name)
    await insertDnaSql(pool, instanceId, cand)
    const {rows} = await pool.query(
      'SELECT registry_id, born_at FROM greenfield_moliboo_genesis_instances WHERE instance_id = $1', [instanceId])
    await pool.query(
      `INSERT INTO greenfield_moliboo_genesis_certificates
         (certificate_id, registry_id, instance_id, instance_registry_id, born_at, immutable_hash)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), `MLB-CERT-${randomUUID()}`, instanceId, rows[0].registry_id, rows[0].born_at,
       genesisSeedFingerprint(cand.seed)])
    return accountId
  }

  it('malformed legacy aborts; duplicates then backfill DISTINCT claims, beings byte-identical', async () => {
    const shared = {seed: 'b'.repeat(64), dna: clone(fixedDna)}
    const lookAlikeDna = clone(fixedDna)
    lookAlikeDna.temperament.curiosity = 11
    await legacyBeing(shared, 'Legacy One')
    await legacyBeing({seed: shared.seed, dna: clone(fixedDna)}, 'Legacy Two')
    await legacyBeing({seed: 'c'.repeat(64), dna: lookAlikeDna}, 'Legacy Three')

    // Malformed legacy row: the migration aborts and nothing half-applies.
    const badDna = clone(fixedDna)
    badDna.temperament.curiosity = 101
    const badAccount = await legacyBeing({seed: 'd'.repeat(64), dna: badDna}, 'Legacy Bad')
    await expect(pool.query(migrationSql)).rejects.toThrow(/out of range/)
    const absent = await pool.query(
      `SELECT to_regclass('public.greenfield_moliboo_genesis_trait_claims') AS claims`)
    expect(absent.rows[0].claims).toBeNull()
    await pool.query('DELETE FROM greenfield_accounts WHERE account_id = $1', [badAccount])

    const snapshot = async () => JSON.stringify({
      instances: (await pool.query('SELECT * FROM greenfield_moliboo_genesis_instances ORDER BY instance_id')).rows,
      dna: (await pool.query(
        `SELECT instance_id, dna_version, dna_seed, appearance, temperament, personality,
                aptitudes, lineage, created_at, updated_at
           FROM greenfield_moliboo_genesis_dna ORDER BY instance_id`)).rows,
      certificates: (await pool.query('SELECT * FROM greenfield_moliboo_genesis_certificates ORDER BY certificate_id')).rows,
    })
    const before = await snapshot()

    const notices: string[] = []
    const client = new pg.Client({connectionString: url})
    client.on('notice', notice => notices.push(notice.message ?? ''))
    await client.connect()
    try {
      await client.query(migrationSql)
    } finally {
      await client.end()
    }

    // Traits, seeds, names, certificates, timestamps: byte-identical.
    expect(await snapshot()).toBe(before)
    // Aggregate counts only, and they are correct.
    expect(notices.join('\n')).toContain(
      'rows=3, seed_duplicate_groups=1, seed_excess_rows=1, dna_duplicate_groups=1, '
      + 'dna_excess_rows=1, appearance_duplicate_groups=1, appearance_excess_rows=2, malformed_rows=0')

    const claims = await pool.query(
      `SELECT claim_kind, source, count(*) AS n FROM greenfield_moliboo_genesis_trait_claims
        GROUP BY claim_kind, source ORDER BY claim_kind`)
    expect(claims.rows).toEqual([
      {claim_kind: 'dna', source: 'legacy', n: '2'},
      {claim_kind: 'seed', source: 'legacy', n: '2'},
    ])

    // No future birth can add another copy of a legacy being.
    const next = await makeAccount(pool)
    const instanceId = await makeInstance(pool, next)
    await expect(insertDnaSql(pool, instanceId, {seed: 'e'.repeat(64), dna: clone(fixedDna)}))
      .rejects.toThrow(/DNA already claimed/)
  }, 120_000)
})
