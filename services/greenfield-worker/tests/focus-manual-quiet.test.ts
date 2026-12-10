// Tab-bar S2a, worker side: a manual Quiet Hours activation (Focus Do
// Not Disturb, migration 169) must defer pushes and hold digests through
// the SAME code paths as a scheduled window, and expiry must restore
// delivery. Runs on its own disposable database, like
// quiet-hours-digest.test.ts.
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {runDigestPass} from '../src/digests/digests.js'
import type {ApnsRequest, ApnsResponse, PushSender} from '../src/push/apns.js'
import {runPushPass} from '../src/push/dispatch.js'
import {effectiveQuietHoursEnd, manualQuietHoursResume, quietHoursEnd} from '../src/push/quiet-hours.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeLive = testDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

class FakeSender implements PushSender {
  sent: ApnsRequest[] = []
  async send(request: ApnsRequest): Promise<ApnsResponse> {
    this.sent.push(request)
    return {status: 200}
  }
  close() {}
}

describeLive('manual quiet hours: push dispatch + digest (disposable Postgres)', () => {
  let adminPool: pg.Pool
  let db: ModulaWorkerDb
  const database = `modula_focus_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const member = {accountId: `focus-account-${suffix}`, actorId: `focus-actor-${suffix}`, handle: `focus${suffix}`}
  const token = 'c'.repeat(64)
  const NOW = new Date('2026-12-03T08:00:00Z')

  async function insertDelivery(id: string): Promise<void> {
    await db.insertInto('push_deliveries').values({
      id, recipient_actor_id: member.actorId, category: 'messages', actor_id: member.actorId,
      title: 'Hi', body: 'hello', deep_link: null, thread_id: null, data: {}, admin_send_id: null,
      status: 'queued', attempts: 0, next_attempt_at: NOW, lease_expires_at: null, last_error: null, sent_count: 0,
      created_at: NOW, updated_at: NOW,
    } as any).execute()
  }

  async function setManual(active: boolean, until: Date | null): Promise<void> {
    await sql`UPDATE push_notification_preferences
      SET quiet_hours_manual_active = ${active}, quiet_hours_manual_until = ${until}
      WHERE actor_id = ${member.actorId}`.execute(db)
  }

  async function paperJobs(): Promise<number> {
    const rows = await sql<{count: string}>`
      SELECT COUNT(*)::text AS count FROM greenfield_mail_jobs
      WHERE recipient_account_id = ${member.accountId} AND template_id = 'digest-morning'`.execute(db)
    return Number(rows.rows[0]!.count)
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(testDatabaseUrl!)
    target.pathname = `/${database}`
    await migrateUp(target.toString())
    db = createDb(target.toString())
    const now = new Date()
    await sql`INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at)
      VALUES (${member.accountId}, ${member.handle}, 'active', ${now}, ${now})`.execute(db)
    await sql`INSERT INTO actors (id, account_id, kind, created_at, updated_at, deleted_at, version)
      VALUES (${member.actorId}, ${member.accountId}, 'person', ${now}, ${now}, ${null}, 1)`.execute(db)
    await sql`INSERT INTO greenfield_auth_identities (identity_id, account_id, kind, identifier, verified_at, metadata, created_at, updated_at)
      VALUES (${`identity-${member.accountId}`}, ${member.accountId}, 'email', ${`${member.handle}@example.com`}, ${now}, ${jsonb({})}, ${now}, ${now})`.execute(db)
    await sql`INSERT INTO greenfield_account_app_preferences (account_id, preferences, version)
      VALUES (${member.accountId}, ${jsonb({'digests.morning': true})}, 1)`.execute(db)
    await db.insertInto('push_device_tokens').values({
      id: randomUUID(), account_id: member.accountId, actor_id: member.actorId, token, platform: 'ios', environment: 'development',
      bundle_id: 'digital.modula.app.native', created_at: now, updated_at: now, last_seen_at: now,
    } as any).execute()
    // Canonical prefs row: scheduled window DISABLED — only the manual
    // form can defer or hold anything in this suite.
    await db.insertInto('push_notification_preferences').values({
      actor_id: member.actorId, quiet_hours_enabled: false, quiet_hours_start: '22:00', quiet_hours_end: '07:00', timezone: 'UTC',
    } as any).execute()
    await sql`INSERT INTO notifications (id, recipient_actor_id, actor_id, type, body, created_at, updated_at)
      VALUES (${`notif-${suffix}`}, ${member.actorId}, ${member.actorId}, 'follow', 'followed you', ${new Date('2026-12-02T12:00:00Z')}, ${new Date('2026-12-02T12:00:00Z')})`.execute(db)
  }, 120_000)

  afterAll(async () => {
    if (db) await db.destroy()
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
  }, 120_000)

  it('unit: the effective predicate treats manual and scheduled forms as one decision', () => {
    const base = {enabled: false, start: '22:00', end: '07:00', timezone: 'UTC'}
    expect(effectiveQuietHoursEnd(NOW, base)).toBeNull()
    expect(effectiveQuietHoursEnd(NOW, {...base, manualActive: true, manualUntil: null})?.toISOString()).toBe('2026-12-03T09:00:00.000Z')
    expect(effectiveQuietHoursEnd(NOW, {...base, manualActive: true, manualUntil: new Date('2026-12-03T10:30:00Z')})?.toISOString()).toBe('2026-12-03T10:30:00.000Z')
    expect(effectiveQuietHoursEnd(NOW, {...base, manualActive: true, manualUntil: new Date('2026-12-03T07:00:00Z')})).toBeNull()
    expect(manualQuietHoursResume(NOW, {manualActive: false, manualUntil: null})).toBeNull()
    // Scheduled behaviour is unchanged when no manual form is set.
    const scheduled = {enabled: true, start: '00:00', end: '23:59', timezone: 'UTC'}
    expect(effectiveQuietHoursEnd(NOW, scheduled)?.toISOString()).toBe(quietHoursEnd(NOW, scheduled)?.toISOString())
  })

  it('defers a push while a timed manual activation runs, then sends after its end', async () => {
    const until = new Date('2026-12-03T10:30:00Z')
    await setManual(true, until)
    const id = randomUUID()
    await insertDelivery(id)
    const sender = new FakeSender()
    const deferred = await runPushPass(db, sender, {now: () => NOW})
    expect(deferred).toMatchObject({deferred: 1, sent: 0})
    expect(sender.sent).toHaveLength(0)
    const row = await db.selectFrom('push_deliveries').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    expect(row.status).toBe('queued')
    expect(row.attempts).toBe(0)
    expect(row.next_attempt_at.toISOString()).toBe('2026-12-03T10:30:00.000Z')

    const after = new FakeSender()
    const sent = await runPushPass(db, after, {now: () => new Date('2026-12-03T10:31:00Z')})
    expect(sent).toMatchObject({sent: 1})
    expect(after.sent).toHaveLength(1)
  })

  it('defers a push while an indefinite manual activation runs (re-check, no send)', async () => {
    await setManual(true, null)
    const id = randomUUID()
    await insertDelivery(id)
    const sender = new FakeSender()
    const result = await runPushPass(db, sender, {now: () => NOW})
    expect(result).toMatchObject({deferred: 1, sent: 0})
    expect(sender.sent).toHaveLength(0)
    const row = await db.selectFrom('push_deliveries').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    expect(row.status).toBe('queued')
    expect(row.next_attempt_at.toISOString()).toBe('2026-12-03T09:00:00.000Z')
    await db.deleteFrom('push_deliveries').where('id', '=', id).execute()
  })

  it('holds the digest while manual activation runs and sends once it is cleared', async () => {
    await setManual(true, new Date('2026-12-03T09:00:00Z'))
    const held = await runDigestPass(db, {now: NOW, webUrl: 'https://modula.digital'})
    expect(held.held).toBe(1)
    expect(await paperJobs()).toBe(0)

    await setManual(false, null)
    const sent = await runDigestPass(db, {now: new Date('2026-12-03T08:05:00Z'), webUrl: 'https://modula.digital'})
    expect(sent.held).toBe(0)
    expect(await paperJobs()).toBe(1)
  })
})
