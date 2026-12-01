import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {listMigrationFiles, migrateDown, migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl && adminDatabaseUrl ? describe : describe.skip

// Migration 109 marks the two acceptance-fixture accounts as test accounts
// as part of applying the migration itself. This test proves the marking
// happens on a database that already holds those accounts (the production
// shape), stays false for normal accounts, and that the migration is
// forward-only.
describeIfDb.sequential('Search test-account marker migration 109', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `modula_search_testmark_${suffix}`
  let adminPool: pg.Pool
  let url: string
  let migrationsThrough098: string
  let migrationsThrough109: string

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(databaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()
    migrationsThrough098 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-098-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 98) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough098, migration.name))
      const downFile = migration.file.replace(/\.sql$/, '.down.sql')
      const downName = migration.name.replace(/\.sql$/, '.down.sql')
      try {
        await fs.copyFile(downFile, path.join(migrationsThrough098, downName))
      } catch {
        // Not every migration ships a down file; the temp dir is only used
        // for the upward run to 098, so a missing down file is fine.
      }
    }
    migrationsThrough109 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-109-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 109) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough109, migration.name))
      const downFile109 = migration.file.replace(/\.sql$/, '.down.sql')
      const downName109 = migration.name.replace(/\.sql$/, '.down.sql')
      try {
        await fs.copyFile(downFile109, path.join(migrationsThrough109, downName109))
      } catch {
        // Not every migration ships a down file; the temp dir is only used
        // for the upward run to 109, so a missing down file is fine.
      }
    }
  }, 120_000)

  afterAll(async () => {
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
    if (migrationsThrough098) await fs.rm(migrationsThrough098, {recursive: true, force: true})
    if (migrationsThrough109) await fs.rm(migrationsThrough109, {recursive: true, force: true})
  }, 120_000)

  it('marks the two fixture accounts when migrating 098 to 109', async () => {
    expect((await migrateUp(url, migrationsThrough098)).at(-1)).toBe('098_messaging_expiry_index_concurrently')
    const client = new pg.Client({connectionString: url})
    await client.connect()
    const now = new Date()
    for (const accountId of ['account-phase6s-fixture', '01a00605-6671-7117-bf46-2dbfb3430a42']) {
      await client.query(
        `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, 'active', $3, $3)`,
        [accountId, `fixture-${accountId.slice(0, 8)}`, now],
      )
    }
    await client.query(
      `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ('search-testmark-normal-${suffix}', 'normal', 'active', $1, $1)`,
      [now],
    )
    await client.end()

    // The second leg stops at 109: the full chain now continues past 109
    // (122 adds the In-Mail data model), so an uncapped migrateUp would
    // report a later tip and schema version.
    expect((await migrateUp(url, migrationsThrough109)).at(-1)).toBe('109_search_test_account_marker')
    const after = new pg.Client({connectionString: url})
    await after.connect()
    const flags = await after.query(`SELECT account_id, is_test_account FROM greenfield_accounts WHERE account_id IN ('account-phase6s-fixture', '01a00605-6671-7117-bf46-2dbfb3430a42', 'search-testmark-normal-${suffix}') ORDER BY account_id`)
    expect(flags.rows).toHaveLength(3)
    expect(flags.rows.filter(row => row.is_test_account === true).map(row => row.account_id).sort()).toEqual(['01a00605-6671-7117-bf46-2dbfb3430a42', 'account-phase6s-fixture'])
    expect(flags.rows.find(row => row.account_id === `search-testmark-normal-${suffix}`)?.is_test_account).toBe(false)
    const version = await after.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('109')
    const tip = await after.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('109_search_test_account_marker')
    await after.end()

    await expect(migrateDown(url, migrationsThrough109)).rejects.toThrow(/unsafe automated downgrade of 109 is prohibited/i)
    const hardened = new pg.Client({connectionString: url})
    await hardened.connect()
    const hardenedTip = await hardened.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    const hardenedVersion = await hardened.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(hardenedTip.rows[0]?.id).toBe('109_search_test_account_marker')
    expect(hardenedVersion.rows[0]?.value).toBe('109')
    await hardened.end()
  })
})
