// From Modula section (Newsroom phase 2): the digest pass carries the
// latest sent announcement's headline in the morning paper, and only
// then. Own database per describe (like the migration tests): the lookup
// is global, so a shared DB polluted by other suites' sent announcements
// could never prove the absent case.
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {latestSentAnnouncementHeadline, runDigestPass} from '../src/digests/digests.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeLive = testDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

/** Kysely jsonb value helper (same one-liner as the mail service and the API tests). */
const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

describeLive('From Modula section in the morning paper', () => {
  let adminPool: pg.Pool
  let db: ModulaWorkerDb
  let url: string
  const database = `modula_from_modula_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const memberAccountId = `from-modula-member-${suffix}`
  const memberHandle = `frommodula-${suffix}`
  const memberActorId = `actor-${memberAccountId}`
  const followerActorId = `actor-follower-${suffix}`

  async function seedMember(): Promise<void> {
    const now = new Date()
    await sql`INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at)
      VALUES (${memberAccountId}, ${memberHandle}, 'active', ${now}, ${now})`.execute(db)
    await sql`INSERT INTO actors (id, account_id, kind, created_at, updated_at, deleted_at, version)
      VALUES (${memberActorId}, ${memberAccountId}, 'person', ${now}, ${now}, ${null}, 1),
             (${followerActorId}, ${memberAccountId}, 'person', ${now}, ${now}, ${null}, 1)`.execute(db)
    await sql`INSERT INTO greenfield_auth_identities (identity_id, account_id, kind, identifier, verified_at, metadata, created_at, updated_at)
      VALUES (${`identity-${memberAccountId}`}, ${memberAccountId}, 'email', ${`${memberHandle}@example.com`}, ${now}, ${jsonb({})}, ${now}, ${now})`.execute(db)
    await sql`INSERT INTO greenfield_account_app_preferences (account_id, preferences, version)
      VALUES (${memberAccountId}, ${jsonb({'digests.morning': true})}, 1)`.execute(db)
    // One unread notification keeps the summary non-quiet, so the pass
    // actually queues a paper for the member. Its timestamp is pinned
    // inside both passes' windows (Dec 2 08:00 and Dec 3 08:00, each
    // looking back one day): a real-now timestamp would fall out of the
    // second pass's window.
    const notifAt = new Date('2026-12-02T12:00:00Z')
    await sql`INSERT INTO notifications (id, recipient_actor_id, actor_id, type, body, created_at, updated_at)
      VALUES (${`notif-${suffix}`}, ${memberActorId}, ${followerActorId}, 'follow', 'followed you', ${notifAt}, ${notifAt})`.execute(db)
  }

  async function seedEdition(editionId: string, kind: string, status: string, headline: string, sentAt: Date | null): Promise<void> {
    await sql`INSERT INTO greenfield_newsroom_editions (edition_id, kind, status, author_account_id, headline, subject, blocks, audience, sent_at)
      VALUES (${editionId}, ${kind}, ${status}, ${memberAccountId}, ${headline}, ${headline}, ${jsonb([])}, 'everyone', ${sentAt})`.execute(db)
  }

  async function latestPaperJob(): Promise<{html_body: string; text_body: string}> {
    const rows = await sql<{html_body: string; text_body: string}>`
      SELECT html_body, text_body FROM greenfield_mail_jobs
      WHERE recipient_account_id = ${memberAccountId} AND template_id = 'digest-morning'
      ORDER BY created_at DESC LIMIT 1`.execute(db)
    expect(rows.rows).toHaveLength(1)
    return rows.rows[0]!
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(testDatabaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()
    await migrateUp(url)
    db = createDb(url)
    await seedMember()
  }, 120_000)

  afterAll(async () => {
    if (db) await db.destroy()
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
  }, 120_000)

  it('queues a morning paper without a From Modula section when nothing was ever sent', async () => {
    expect(await latestSentAnnouncementHeadline(db)).toBeNull()
    const result = await runDigestPass(db, {now: new Date('2026-12-02T08:00:00Z'), webUrl: 'https://modula.digital'})
    expect(result.queued).toBe(1)
    const job = await latestPaperJob()
    expect(job.html_body).not.toContain('From Modula')
    expect(job.text_body).not.toContain('From Modula')
  }, 120_000)

  it('returns the latest sent announcement, ignoring drafts, release notes and undated rows', async () => {
    await seedEdition(`ed-draft-${suffix}`, 'announcement', 'draft', 'Draft news', new Date('2026-12-03T08:00:00Z'))
    await seedEdition(`ed-old-${suffix}`, 'announcement', 'sent', 'Older news from Modula', new Date('2026-12-01T08:00:00Z'))
    await seedEdition(`ed-new-${suffix}`, 'announcement', 'sent', 'Modula 2.0 is here', new Date('2026-12-02T08:00:00Z'))
    // A sent release note is module news, not platform news — it never wins,
    // even when it is the newest sent edition.
    await seedEdition(`ed-note-${suffix}`, 'module-release-note', 'sent', 'Vault Notes 2.1.0 is out', new Date('2026-12-03T08:00:00Z'))
    // A sent row with no sent_at must not shadow a dated one.
    await seedEdition(`ed-undated-${suffix}`, 'announcement', 'sent', 'Undated news', null)
    expect(await latestSentAnnouncementHeadline(db)).toBe('Modula 2.0 is here')
  }, 120_000)

  it('queues a morning paper carrying the latest announcement once one is sent', async () => {
    const result = await runDigestPass(db, {now: new Date('2026-12-03T08:00:00Z'), webUrl: 'https://modula.digital'})
    expect(result.queued).toBe(1)
    const job = await latestPaperJob()
    expect(job.html_body).toContain('From Modula')
    expect(job.html_body).toContain('Modula 2.0 is here')
    expect(job.text_body).toContain('From Modula\n• Modula 2.0 is here')
  }, 120_000)
})
