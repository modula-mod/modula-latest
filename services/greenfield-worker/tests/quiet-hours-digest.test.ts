// Quiet Hours unification, worker side (flaw-hunt H10 / no-fakes D-D1):
// the digest pass must hold mail on the canonical push-preferences window
// (migration 162) — the same window push delivery honours — and must no
// longer read the old notification_preferences.quiet_hours column.
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {runDigestPass} from '../src/digests/digests.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeLive = testDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

describeLive('digest pass honours the canonical quiet-hours store', () => {
  let adminPool: pg.Pool
  let db: ModulaWorkerDb
  const database = `modula_qh_digest_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const memberA = {accountId: `qh-a-account-${suffix}`, actorId: `qh-a-actor-${suffix}`, handle: `qha${suffix}`}
  const memberB = {accountId: `qh-b-account-${suffix}`, actorId: `qh-b-actor-${suffix}`, handle: `qhb${suffix}`}

  async function seedMember(member: {accountId: string; actorId: string; handle: string}): Promise<void> {
    const now = new Date()
    await sql`INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at)
      VALUES (${member.accountId}, ${member.handle}, 'active', ${now}, ${now})`.execute(db)
    await sql`INSERT INTO actors (id, account_id, kind, created_at, updated_at, deleted_at, version)
      VALUES (${member.actorId}, ${member.accountId}, 'person', ${now}, ${now}, ${null}, 1)`.execute(db)
    await sql`INSERT INTO greenfield_auth_identities (identity_id, account_id, kind, identifier, verified_at, metadata, created_at, updated_at)
      VALUES (${`identity-${member.accountId}`}, ${member.accountId}, 'email', ${`${member.handle}@example.com`}, ${now}, ${jsonb({})}, ${now}, ${now})`.execute(db)
    await sql`INSERT INTO greenfield_account_app_preferences (account_id, preferences, version)
      VALUES (${member.accountId}, ${jsonb({'digests.morning': true})}, 1)`.execute(db)
  }

  async function seedNotification(member: {actorId: string}, id: string, at: Date): Promise<void> {
    await sql`INSERT INTO notifications (id, recipient_actor_id, actor_id, type, body, created_at, updated_at)
      VALUES (${id}, ${member.actorId}, ${member.actorId}, 'follow', 'followed you', ${at}, ${at})`.execute(db)
  }

  async function paperJobs(accountId: string): Promise<number> {
    const rows = await sql<{count: string}>`
      SELECT COUNT(*)::text AS count FROM greenfield_mail_jobs
      WHERE recipient_account_id = ${accountId} AND template_id = 'digest-morning'`.execute(db)
    return Number(rows.rows[0]!.count)
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(testDatabaseUrl!)
    target.pathname = `/${database}`
    await migrateUp(target.toString())
    db = createDb(target.toString())
    await seedMember(memberA)
    await seedMember(memberB)
    await seedNotification(memberA, `notif-a-${suffix}`, new Date('2026-12-02T12:00:00Z'))
    await seedNotification(memberB, `notif-b-${suffix}`, new Date('2026-12-02T12:00:00Z'))
    // Member A: a covering window ONLY in the old store. After migration
    // 161 that column is not a source any more, so it must not hold mail.
    await sql`INSERT INTO notification_preferences (id, actor_id, quiet_hours)
      VALUES (${`np-a-${suffix}`}, ${memberA.actorId}, ${jsonb({enabled: true, start: '00:00', end: '23:59', timezone: 'UTC'})})`.execute(db)
    // Member B: the same covering window in the canonical push store.
    await sql`INSERT INTO push_notification_preferences (actor_id, quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone, version)
      VALUES (${memberB.actorId}, true, '00:00', '23:59', 'UTC', 2)`.execute(db)
  }, 120_000)

  afterAll(async () => {
    if (db) await db.destroy()
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
  }, 120_000)

  it('does not hold the digest for a window that exists only in the old store', async () => {
    const result = await runDigestPass(db, {now: new Date('2026-12-03T08:00:00Z'), webUrl: 'https://modula.digital'})
    expect(await paperJobs(memberA.accountId)).toBe(1)
    expect(result.held).toBe(1) // member B, below — nobody else is held
  }, 120_000)

  it('holds the digest while the canonical window is on, and sends once it is off', async () => {
    expect(await paperJobs(memberB.accountId)).toBe(0)
    await sql`UPDATE push_notification_preferences SET quiet_hours_enabled = false WHERE actor_id = ${memberB.actorId}`.execute(db)
    await seedNotification(memberB, `notif-b2-${suffix}`, new Date('2026-12-03T12:00:00Z'))
    const result = await runDigestPass(db, {now: new Date('2026-12-04T08:00:00Z'), webUrl: 'https://modula.digital'})
    expect(result.held).toBe(0)
    expect(await paperJobs(memberB.accountId)).toBe(1)
  }, 120_000)
})
