import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateStatus, migrateUp, migrationChecksum} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('migrationChecksum (unit)', () => {
  it('is a stable sha256 of the file bytes', () => {
    expect(migrationChecksum('SELECT 1;')).toBe(migrationChecksum('SELECT 1;'))
    expect(migrationChecksum('SELECT 1;')).toMatch(/^[0-9a-f]{64}$/)
    expect(migrationChecksum('SELECT 2;')).not.toBe(migrationChecksum('SELECT 1;'))
  })
})

describeIfDb('migration checksums (H4)', () => {
  let dir: string
  let admin: pg.Pool
  const dbName = `modula_h4_${process.pid}`

  async function writeMigrations(oneBody: string) {
    await writeFile(join(dir, '001_h4_one.sql'), oneBody)
    await writeFile(join(dir, '001_h4_one.down.sql'), 'DROP TABLE IF EXISTS h4_one;')
    await writeFile(join(dir, '002_h4_two.sql'), 'CREATE TABLE IF NOT EXISTS h4_two (id int);')
    await writeFile(join(dir, '002_h4_two.down.sql'), 'DROP TABLE IF EXISTS h4_two;')
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'modula-h4-'))
    admin = new pg.Pool({connectionString: databaseUrl})
    await admin.query(`CREATE DATABASE ${dbName}`)
  })

  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`)
    await admin.end()
    if (dir) await rm(dir, {recursive: true, force: true})
  })

  it('records checksums on apply, backfills pre-checksum rows, and refuses a tampered applied migration', async () => {
    const url = databaseUrl!.replace(/\/[^/]*$/, `/${dbName}`)
    await writeMigrations('CREATE TABLE IF NOT EXISTS h4_one (id int);')
    const applied = await migrateUp(url, dir)
    expect(applied).toEqual(['001_h4_one', '002_h4_two'])

    const pool = new pg.Pool({connectionString: url})
    try {
      const rows = await pool.query('SELECT id, checksum FROM schema_migrations ORDER BY id')
      expect(rows.rows).toHaveLength(2)
      for (const row of rows.rows) expect(row.checksum).toMatch(/^[0-9a-f]{64}$/)
      expect((await migrateStatus(url, dir)).tampered).toEqual([])

      // Simulate the historical chain: checksums unknown (NULL). The next
      // run backfills them from the files and succeeds.
      await pool.query('UPDATE schema_migrations SET checksum = NULL')
      await expect(migrateUp(url, dir)).resolves.toEqual([])
      const backfilled = await pool.query('SELECT checksum FROM schema_migrations WHERE id = $1', ['001_h4_one'])
      expect(backfilled.rows[0].checksum).toBe(migrationChecksum('CREATE TABLE IF NOT EXISTS h4_one (id int);'))
      expect((await migrateStatus(url, dir)).tampered).toEqual([])

      // Edit an applied migration in place: verification must now fail hard,
      // in both migrateUp and migrateStatus.
      await writeMigrations('CREATE TABLE IF NOT EXISTS h4_one (id int, extra text);')
      await expect(migrateUp(url, dir)).rejects.toThrow(/checksum mismatch/i)
      expect((await migrateStatus(url, dir)).tampered).toEqual(['001_h4_one'])
    } finally {
      await pool.end()
    }
  })
})
