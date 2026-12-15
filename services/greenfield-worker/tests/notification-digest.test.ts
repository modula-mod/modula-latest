// Find 30: due digest/held rows bundle into one summary push per identity;
// read rows and not-yet-due rows never push; nothing is bundled twice.
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {runNotificationDigestPass} from '../src/digests/notification-digest.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeLive = testDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

describeLive('notification digest pass', () => {
  let adminPool: pg.Pool
  let db: ModulaWorkerDb
  const database = `modula_f30_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const account = `f30-acct-${suffix}`
  const actor = `f30-actor-${suffix}`
  const noDeviceAccount = `f30-nd-acct-${suffix}`
  const noDevice = `f30-nd-${suffix}`
  const now = new Date('2026-12-12T18:05:00Z')

  async function seed(recipient: string, id: string, createdAt: Date, read = false): Promise<void> {
    // module_event classifies digest with due = next 18:00 UTC.
    await sql`INSERT INTO notifications (id, recipient_actor_id, actor_id, type, category, resource_type, body, read_at, created_at, updated_at)
      VALUES (${id}, ${recipient}, NULL, 'module_event', 'module', 'timer', 'timer finished', ${read ? createdAt : null}, ${createdAt}, ${createdAt})`.execute(db)
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(testDatabaseUrl!)
    target.pathname = `/${database}`
    await migrateUp(target.toString())
    db = createDb(target.toString())
    for (const [acct, act, handle] of [[account, actor, `f30${suffix}`], [noDeviceAccount, noDevice, `f30n${suffix}`]] as const) {
      await sql`INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES (${acct}, ${handle}, 'active', ${now}, ${now})`.execute(db)
      await sql`INSERT INTO actors (id, account_id, kind, created_at, updated_at, deleted_at, version) VALUES (${act}, ${acct}, 'person', ${now}, ${now}, NULL, 1)`.execute(db)
    }
    await sql`INSERT INTO push_device_tokens (id, account_id, actor_id, token, platform, environment, bundle_id)
      VALUES (${randomUUID()}, ${account}, ${actor}, ${'c'.repeat(64)}, 'ios', 'production', 'digital.modula')`.execute(db)
    await seed(actor, `due-1-${suffix}`, new Date('2026-12-12T09:00:00Z'))
    await seed(actor, `due-2-${suffix}`, new Date('2026-12-12T10:00:00Z'))
    await seed(actor, `read-${suffix}`, new Date('2026-12-12T09:30:00Z'), true)
    await seed(actor, `future-${suffix}`, new Date('2026-12-12T18:30:00Z')) // due tomorrow 18:00
    await seed(noDevice, `nd-${suffix}`, new Date('2026-12-12T09:00:00Z'))
    // Review regression (6310587329): the in-app Activity mirror of an
    // operator broadcast. admin-sends.ts already enqueued the broadcast
    // push directly, so this unread copy must add neither an immediate
    // push nor a digest summary -- even with a stored always_interrupt
    // rule for its scope.
    await sql`INSERT INTO notification_priority_rules (id, recipient_actor_id, scope_key, scope_label, action)
      VALUES (${randomUUID()}, ${actor}, 'category:system:admin_announcement', 'system admin announcement notifications', 'always_interrupt')`.execute(db)
    await sql`INSERT INTO notifications (id, recipient_actor_id, actor_id, type, category, channels, resource_type, resource_id, dedupe_key, body, read_at, created_at, updated_at)
      VALUES (${`admin-${suffix}`}, ${actor}, NULL, 'admin_announcement', 'system', '["in-app"]'::jsonb, 'admin_send', ${randomUUID()}, ${`admin-send:test:${suffix}`}, 'announcement', NULL, ${new Date('2026-12-12T09:00:00Z')}, ${new Date('2026-12-12T09:00:00Z')})`.execute(db)
  }, 120_000)

  afterAll(async () => {
    if (db) await db.destroy()
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
  }, 120_000)

  it('digest rows enqueue no immediate push, then bundle once', async () => {
    const before = await sql<{count: string}>`SELECT COUNT(*)::text AS count FROM push_deliveries`.execute(db)
    expect(Number(before.rows[0]!.count)).toBe(0)

    const result = await runNotificationDigestPass(db, {now})
    expect(result).toEqual({bundled: 3, digestsQueued: 1, alreadyRead: 1})

    const deliveries = await sql<any>`SELECT recipient_actor_id, body, deep_link, category, status FROM push_deliveries`.execute(db)
    expect(deliveries.rows).toHaveLength(1)
    expect(deliveries.rows[0]).toMatchObject({
      recipient_actor_id: actor, body: '2 notifications in your digest',
      deep_link: 'modula://activity', category: 'system', status: 'queued',
    })

    const future = await sql<any>`SELECT digest_bundled_at, digest_due_at FROM notifications WHERE id = ${`future-${suffix}`}`.execute(db)
    expect(future.rows[0].digest_bundled_at).toBeNull()
    expect(new Date(future.rows[0].digest_due_at).toISOString()).toBe('2026-12-13T18:00:00.000Z')

    // The announcement mirror stayed standard, undated and uncounted:
    // the summary above says 2, not 3, and no other push exists.
    const admin = await sql<any>`SELECT priority_tier, priority_reason, digest_due_at, digest_bundled_at FROM notifications WHERE id = ${`admin-${suffix}`}`.execute(db)
    expect(admin.rows[0].priority_tier).toBe('standard')
    expect(admin.rows[0].priority_reason).toContain('never sends another push or joins your digest')
    expect(admin.rows[0].digest_due_at).toBeNull()
    expect(admin.rows[0].digest_bundled_at).toBeNull()

    // Even a mirror hand-dated into the digest (the pre-fix classifier
    // shape) is stamped without a push, never counted in a summary.
    await sql`UPDATE notifications SET priority_tier = 'digest', digest_due_at = ${new Date('2026-12-12T18:00:00Z')} WHERE id = ${`admin-${suffix}`}`.execute(db)
    expect(await runNotificationDigestPass(db, {now})).toEqual({bundled: 0, digestsQueued: 0, alreadyRead: 0})
    const stamped = await sql<any>`SELECT digest_bundled_at FROM notifications WHERE id = ${`admin-${suffix}`}`.execute(db)
    expect(stamped.rows[0].digest_bundled_at).not.toBeNull()
    const pushes = await sql<{count: string}>`SELECT COUNT(*)::text AS count FROM push_deliveries`.execute(db)
    expect(Number(pushes.rows[0]!.count)).toBe(1)

    // Idempotent: a second pass bundles and queues nothing.
    expect(await runNotificationDigestPass(db, {now})).toEqual({bundled: 0, digestsQueued: 0, alreadyRead: 0})
  })

  it('cleared and snoozed due rows never join a digest until restored or due again', async () => {
    await seed(actor, `cleared-${suffix}`, new Date('2026-12-12T09:00:00Z'))
    await seed(actor, `snoozed-${suffix}`, new Date('2026-12-12T09:00:00Z'))
    await sql`UPDATE notifications SET dismissed_at = ${now} WHERE id = ${`cleared-${suffix}`}`.execute(db)
    await sql`UPDATE notifications SET snoozed_until = ${new Date('2026-12-13T09:00:00Z')} WHERE id = ${`snoozed-${suffix}`}`.execute(db)
    expect(await runNotificationDigestPass(db, {now})).toEqual({bundled: 0, digestsQueued: 0, alreadyRead: 0})
    const held = await sql<any>`SELECT digest_bundled_at FROM notifications WHERE id IN (${`cleared-${suffix}`}, ${`snoozed-${suffix}`})`.execute(db)
    expect(held.rows.every((row: any) => row.digest_bundled_at === null)).toBe(true)
    // Restoring one and letting the snooze pass bundles both, once.
    await sql`UPDATE notifications SET dismissed_at = NULL WHERE id = ${`cleared-${suffix}`}`.execute(db)
    const later = new Date('2026-12-13T10:00:00Z')
    expect(await runNotificationDigestPass(db, {now: later})).toMatchObject({bundled: 2, digestsQueued: 1})
  })
})
