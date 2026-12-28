import {readFileSync} from 'node:fs'
import {sql} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {
  DurableQuotaStore,
  FEDERATION_QUOTA_BUCKET_RETENTION_MS,
  QuotaStoreUnavailableError,
} from '@modula/greenfield-federation-delivery'

/**
 * GF-D06-01 durable quota store proof (AC8, decisions U9/U10).
 *
 * The store is exercised directly against a disposable database (only
 * the 003 proof DDL is applied — the table has no dependencies, so no
 * full migrateUp is needed here). Time is driven explicitly through the
 * store's `now` parameter, so the burst/refill accounting is exact
 * rather than timing-dependent.
 *
 * Skipped without MODULA_TEST_DATABASE_URL + MODULA_TEST_ADMIN_DATABASE_URL.
 * Runs in CI via the migration-validation job's D06 proof step with the
 * zero-skip guard — NOT via the plain `pnpm api:test` job, which has no
 * database.
 */

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

describeIfDb.sequential('GF-D06-01 durable quota store (AC8)', () => {
  const dbName = `modula_d06_store_${process.pid}_${Date.now()}`
  let db: ModulaDb | undefined
  let dbUrl = ''

  function storeFor(pool: pg.Pool): DurableQuotaStore {
    return new DurableQuotaStore(async (text, parameters) => {
      const result = await pool.query(text, parameters as unknown[])
      return {rows: result.rows as Array<Record<string, unknown>>}
    })
  }

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE "${dbName}" OWNER modula_migrator`)
    await admin.end()
    const url = new URL(baseDatabaseUrl!)
    url.pathname = `/${dbName}`
    dbUrl = url.toString()
    db = createDb(dbUrl)
    const ddl3 = readFileSync(
      new URL('../../../packages/greenfield-federation-delivery/sql/003_federation_quota_store.sql', import.meta.url),
      'utf8',
    )
    await sql.raw(ddl3).execute(db)
  }, 120_000)

  afterAll(async () => {
    await db?.destroy()
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    )
    await admin.query(`DROP DATABASE "${dbName}"`)
    await admin.end()
  })

  it('AC8 — buckets survive a process restart (the D05 in-process loss is gone)', async () => {
    const t0 = new Date('2026-12-04T09:00:00.000Z')
    const pool1 = new pg.Pool({connectionString: dbUrl, max: 5})
    const pool2 = new pg.Pool({connectionString: dbUrl, max: 5})
    try {
      const store1 = storeFor(pool1)
      const peer = 'gf-node:00000000-0000-7000-8000-000000000001'
      for (let i = 0; i < 20; i += 1) {
        const claim = await store1.tryConsume('receiver', peer, t0)
        expect(claim.allowed).toBe(true)
      }
      expect((await store1.tryConsume('receiver', peer, t0)).allowed).toBe(false)
      // A brand-new store instance (a restarted process) sees the same
      // spent bucket — nothing is forgotten across the restart.
      const store2 = storeFor(pool2)
      expect((await store2.tryConsume('receiver', peer, t0)).allowed).toBe(false)
      // …and the refill clock kept running: 2s later 20 tokens refilled.
      const afterRestart = await store2.tryConsume('receiver', peer, new Date(t0.getTime() + 2000))
      expect(afterRestart.allowed).toBe(true)
      expect(afterRestart.tokensRemaining).toBeCloseTo(19, 6)
      const state = await store2.getState('receiver', peer)
      expect(state).not.toBeNull()
      expect(state!.tokens).toBeCloseTo(19, 6)
      expect(state!.capacity).toBe(20)
      expect(state!.refillPerSecond).toBe(10)
    } finally {
      await pool1.end()
      await pool2.end()
    }
  })

  it('AC8 — two processes enforcing against the same store do not double-spend', async () => {
    const t0 = new Date('2026-12-04T09:10:00.000Z')
    const poolA = new pg.Pool({connectionString: dbUrl, max: 10})
    const poolB = new pg.Pool({connectionString: dbUrl, max: 10})
    try {
      const storeA = storeFor(poolA)
      const storeB = storeFor(poolB)
      const peer = 'gf-node:00000000-0000-7000-8000-000000000002'
      // 60 concurrent claims at a frozen instant (no refill): the burst
      // is 20, so exactly 20 may be allowed across BOTH processes.
      const claims = await Promise.all([
        ...Array.from({length: 30}, () => storeA.tryConsume('receiver', peer, t0)),
        ...Array.from({length: 30}, () => storeB.tryConsume('receiver', peer, t0)),
      ])
      expect(claims.filter(claim => claim.allowed)).toHaveLength(20)
      expect(claims.filter(claim => !claim.allowed)).toHaveLength(40)
      expect((await storeA.tryConsume('receiver', peer, t0)).allowed).toBe(false)
      const state = await storeB.getState('receiver', peer)
      expect(state!.tokens).toBeCloseTo(0, 6)
    } finally {
      await poolA.end()
      await poolB.end()
    }
  })

  it('AC8 — buckets expire after 24h inactivity and the reaper sweeps them', async () => {
    const pool = new pg.Pool({connectionString: dbUrl, max: 5})
    try {
      const store = storeFor(pool)
      const now = new Date('2026-12-04T09:20:00.000Z')
      const stalePeer = 'gf-node:00000000-0000-7000-8000-000000000003'
      const freshPeer = 'gf-node:00000000-0000-7000-8000-000000000004'
      // A bucket idle 25h, inserted directly (no claim in the last day).
      await pool.query(
        `INSERT INTO federation_quota_buckets
           (scope, peer_node_id, tokens, capacity, refill_per_second, last_refill_at, last_seen_at)
         VALUES ('receiver', $1, 20, 20, 10, $2, $2)`,
        [stalePeer, new Date(now.getTime() - 25 * 3600_000)],
      )
      expect(await store.reapExpired(now)).toBe(1)
      expect(await store.getState('receiver', stalePeer)).toBeNull()
      expect((await store.tryConsume('receiver', freshPeer, now)).allowed).toBe(true)
      expect(await store.getState('receiver', freshPeer)).not.toBeNull()
      // The inline reaper (nonce-store pattern) sweeps on claim too.
      await pool.query(
        `INSERT INTO federation_quota_buckets
           (scope, peer_node_id, tokens, capacity, refill_per_second, last_refill_at, last_seen_at)
         VALUES ('receiver', $1, 20, 20, 10, $2, $2)`,
        [stalePeer, new Date(now.getTime() - 25 * 3600_000)],
      )
      await store.tryConsume('receiver', freshPeer, now)
      expect(await store.getState('receiver', stalePeer)).toBeNull()
      expect(await store.getState('receiver', freshPeer)).not.toBeNull()
      expect(FEDERATION_QUOTA_BUCKET_RETENTION_MS).toBe(24 * 60 * 60 * 1000)
    } finally {
      await pool.end()
    }
  })

  it('AC8 — a down store fails closed, never open', async () => {
    const failing = new DurableQuotaStore(async () => {
      throw new Error('connection refused (simulated store outage)')
    })
    await expect(failing.tryConsume('receiver', 'gf-node:00000000-0000-7000-8000-000000000005')).rejects.toBeInstanceOf(
      QuotaStoreUnavailableError,
    )
    await expect(failing.getState('receiver', 'gf-node:00000000-0000-7000-8000-000000000005')).rejects.toBeInstanceOf(
      QuotaStoreUnavailableError,
    )
    await expect(failing.reapExpired()).rejects.toBeInstanceOf(QuotaStoreUnavailableError)
  })

  it('AC8 — sender and receiver scopes are separate budgets for the same peer', async () => {
    const t0 = new Date('2026-12-04T09:30:00.000Z')
    const pool = new pg.Pool({connectionString: dbUrl, max: 5})
    try {
      const store = storeFor(pool)
      const peer = 'gf-node:00000000-0000-7000-8000-000000000006'
      for (let i = 0; i < 20; i += 1) {
        expect((await store.tryConsume('sender', peer, t0)).allowed).toBe(true)
      }
      expect((await store.tryConsume('sender', peer, t0)).allowed).toBe(false)
      // The receiver budget for the same peer is untouched.
      expect((await store.tryConsume('receiver', peer, t0)).allowed).toBe(true)
      expect((await store.getState('sender', peer))!.tokens).toBeCloseTo(0, 6)
      expect((await store.getState('receiver', peer))!.tokens).toBeCloseTo(19, 6)
    } finally {
      await pool.end()
    }
  })

  it('AC8 — refill accounting is exact at a driven clock (10/s, burst 20)', async () => {
    const t0 = new Date('2026-12-04T09:40:00.000Z')
    const pool = new pg.Pool({connectionString: dbUrl, max: 5})
    try {
      const store = storeFor(pool)
      const peer = 'gf-node:00000000-0000-7000-8000-000000000007'
      for (let i = 0; i < 20; i += 1) {
        expect((await store.tryConsume('receiver', peer, t0)).allowed).toBe(true)
      }
      expect((await store.tryConsume('receiver', peer, t0)).allowed).toBe(false)
      // 500ms later 5 tokens refilled; the claim spends one, leaving 4.
      const claim = await store.tryConsume('receiver', peer, new Date(t0.getTime() + 500))
      expect(claim.allowed).toBe(true)
      expect(claim.tokensRemaining).toBeCloseTo(4, 6)
      expect((await store.getState('receiver', peer))!.tokens).toBeCloseTo(4, 6)
    } finally {
      await pool.end()
    }
  })

  it('AC8 — a backwards clock earns no refill twice but may spend tokens present', async () => {
    const t0 = new Date('2026-12-04T09:50:00.000Z')
    const pool = new pg.Pool({connectionString: dbUrl, max: 5})
    try {
      const store = storeFor(pool)
      const peer = 'gf-node:00000000-0000-7000-8000-000000000008'
      for (let i = 0; i < 20; i += 1) {
        expect((await store.tryConsume('receiver', peer, t0)).allowed).toBe(true)
      }
      // 500ms later 5 tokens refilled; the claim spends one, leaving 4,
      // and the refill mark stands at t0+500ms.
      const refilled = await store.tryConsume('receiver', peer, new Date(t0.getTime() + 500))
      expect(refilled.tokensRemaining).toBeCloseTo(4, 6)
      // The wall clock steps back to t0. Tokens already present may
      // still spend (4 -> 3), exactly as in the in-process TokenBucket,
      // but the marks must not move backwards with it.
      const backwards = await store.tryConsume('receiver', peer, t0)
      expect(backwards.allowed).toBe(true)
      expect(backwards.tokensRemaining).toBeCloseTo(3, 6)
      const stepped = await store.getState('receiver', peer)
      expect(stepped!.lastRefillAt.getTime()).toBe(t0.getTime() + 500)
      expect(stepped!.lastSeenAt.getTime()).toBe(t0.getTime() + 500)
      // Diagnostics must not rewind either: updated_at stays at the
      // latest mark rather than following the stepped-back clock.
      expect(stepped!.updatedAt.getTime()).toBe(t0.getTime() + 500)
      // The clock returns to t0+500ms: that interval was already paid
      // for, so no second refill — 3 -> 2, never 3 + 5 - 1.
      const returned = await store.tryConsume('receiver', peer, new Date(t0.getTime() + 500))
      expect(returned.allowed).toBe(true)
      expect(returned.tokensRemaining).toBeCloseTo(2, 6)
      // And genuinely new time still refills: 500ms more is 5 tokens.
      const later = await store.tryConsume('receiver', peer, new Date(t0.getTime() + 1000))
      expect(later.tokensRemaining).toBeCloseTo(6, 6)
      expect((await store.getState('receiver', peer))!.updatedAt.getTime()).toBe(
        t0.getTime() + 1000,
      )
    } finally {
      await pool.end()
    }
  })
})
