import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {listMigrationFiles, migrateDown, migrateStatus, migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl && adminDatabaseUrl ? describe : describe.skip

// The 27 template ids admitted by migration 125, in the live CHECK order.
// Migration 126 adds 'newsroom-send' as the 28th; this list is the exact
// set the down migration restores.
const TEMPLATE_IDS_125 = [
  'verification',
  'verification-code',
  'verify-email',
  'welcome',
  'password-reset',
  'password-changed',
  'passwordless-login',
  'new-sign-in',
  'email-changed',
  'contact-email-changed',
  'passkey-added',
  'passkey-removed',
  'authenticator-enabled',
  'authenticator-disabled',
  'recovery-used',
  'recovery-code-used',
  'sessions-revoked',
  'mail-forwarding-changed',
  'forwarding-changed',
  'modula-mail-activated',
  'invite',
  'account-deletion',
  'account-deletion-requested',
  'support-case',
  'digest-weekly',
  'digest-morning',
  'inmail-send',
] as const

// Migration 126 (Newsroom phase 1, NEWSROOM-DESIGN.md §10): widens the
// greenfield_mail_jobs.template_id CHECK with 'newsroom-send' and creates
// greenfield_newsroom_editions + greenfield_newsroom_sends. This test proves
// the up migration applies, the widened CHECK admits 'newsroom-send' and
// every one of the 27 old ids, both tables carry the design's constraints,
// the fan-out claim cascades, and the down migration is fail-closed while a
// 'newsroom-send' job exists and restores the exact 125 CHECK once it is gone.
describeIfDb.sequential('Newsroom data model migration 126', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `modula_newsroom_data_model_${suffix}`
  const authorAccountId = `newsroom-126-author-${suffix}`
  const recipientAccountId = `newsroom-126-recipient-${suffix}`
  const editionId = `newsroom-126-edition-${suffix}`
  let adminPool: pg.Pool
  let url: string
  let migrationsThrough125: string
  let migrationsThrough126: string

  async function insertMailJob(client: pg.Client, mailJobId: string, templateId: string): Promise<void> {
    await client.query(
      `INSERT INTO greenfield_mail_jobs
         (mail_job_id, template_id, recipient_address, recipient_hash, recipient_domain, recipient_safe,
          subject, text_body, html_body, status)
       VALUES ($1, $2, 'someone@gmail.com', 'deadbeef', 'gmail.com', 's***@gmail.com',
               'hi', 'hello', '<p>hello</p>', 'queued')`,
      [mailJobId, templateId],
    )
  }

  async function insertEdition(
    client: pg.Client,
    id: string,
    extra: {kind?: string; status?: string; audience?: string; headline?: string; subject?: string; standfirst?: string | null; authorAccountId?: string} = {},
  ): Promise<void> {
    await client.query(
      `INSERT INTO greenfield_newsroom_editions
         (edition_id, kind, status, author_account_id, headline, subject, standfirst, blocks, audience)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [
        id,
        extra.kind ?? 'announcement',
        extra.status ?? 'draft',
        extra.authorAccountId ?? authorAccountId,
        extra.headline ?? 'Hello from Modula',
        extra.subject ?? 'Hello from Modula',
        extra.standfirst ?? null,
        '{"blocks":[]}',
        extra.audience ?? 'test-group',
      ],
    )
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(databaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()
    migrationsThrough125 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-125-'))
    migrationsThrough126 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-126-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 125) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough125, migration.name))
    }
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 126) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough126, migration.name))
    }
  }, 120_000)

  afterAll(async () => {
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
    if (migrationsThrough125) await fs.rm(migrationsThrough125, {recursive: true, force: true})
    if (migrationsThrough126) await fs.rm(migrationsThrough126, {recursive: true, force: true})
  }, 120_000)

  it('applies cleanly over the 125 schema and reports tip 126', async () => {
    expect((await migrateUp(url, migrationsThrough125)).at(-1)).toBe('125_mail_welcome_template')
    const before = new pg.Client({connectionString: url})
    await before.connect()
    const now = new Date()
    for (const [accountId, handle] of [
      [authorAccountId, `newsroom-126-author-${suffix}`],
      [recipientAccountId, `newsroom-126-recipient-${suffix}`],
    ] as const) {
      await before.query(
        `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, 'active', $3, $3)`,
        [accountId, handle, now],
      )
    }
    await before.end()

    expect(await migrateUp(url, migrationsThrough126)).toEqual(['126_newsroom_data_model'])
    const after = new pg.Client({connectionString: url})
    await after.connect()
    const version = await after.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('126')
    const tip = await after.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('126_newsroom_data_model')
    const status = await migrateStatus(url, migrationsThrough126)
    expect(status.pending).toEqual([])
    expect(status.unknown).toEqual([])
    await after.end()
  }, 180_000)

  it('CHECK admits newsroom-send and all 27 old ids; tables carry the design constraints', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()

    // Every id in the widened CHECK inserts; an unknown id still does not.
    for (const templateId of [...TEMPLATE_IDS_125, 'newsroom-send']) {
      await insertMailJob(client, `newsroom-126-job-${templateId}-${suffix}`, templateId)
    }
    await expect(
      insertMailJob(client, `newsroom-126-job-bogus-${suffix}`, 'bogus-template'),
    ).rejects.toThrow(/greenfield_mail_jobs_template_id_check/i)
    const jobs = await client.query(
      `SELECT template_id FROM greenfield_mail_jobs WHERE mail_job_id LIKE $1 ORDER BY template_id`,
      [`newsroom-126-job-%-${suffix}`],
    )
    expect(jobs.rows.map(row => row.template_id).sort()).toEqual([...TEMPLATE_IDS_125, 'newsroom-send'].sort())

    // A valid edition inserts with the design's shape.
    await insertEdition(client, editionId)
    const edition = await client.query(
      `SELECT edition_id, kind, status, author_account_id, module_id, headline, subject, standfirst, blocks, audience, scheduled_for, test_sent_at, sent_at
       FROM greenfield_newsroom_editions WHERE edition_id = $1`,
      [editionId],
    )
    expect(edition.rows).toHaveLength(1)
    expect(edition.rows[0]).toMatchObject({
      kind: 'announcement',
      status: 'draft',
      author_account_id: authorAccountId,
      module_id: null,
      headline: 'Hello from Modula',
      subject: 'Hello from Modula',
      standfirst: null,
      audience: 'test-group',
      scheduled_for: null,
      test_sent_at: null,
      sent_at: null,
    })
    expect(edition.rows[0]?.blocks).toEqual({blocks: []})

    // The edition CHECKs reject out-of-range values and lengths.
    await expect(
      insertEdition(client, `newsroom-126-bad-kind-${suffix}`, {kind: 'newsletter'}),
    ).rejects.toThrow(/greenfield_newsroom_editions_kind_check/i)
    await expect(
      insertEdition(client, `newsroom-126-bad-status-${suffix}`, {status: 'published'}),
    ).rejects.toThrow(/greenfield_newsroom_editions_status_check/i)
    await expect(
      insertEdition(client, `newsroom-126-bad-audience-${suffix}`, {audience: 'segment'}),
    ).rejects.toThrow(/greenfield_newsroom_editions_audience_check/i)
    await expect(
      insertEdition(client, `newsroom-126-long-headline-${suffix}`, {headline: 'x'.repeat(91)}),
    ).rejects.toThrow(/greenfield_newsroom_editions_headline_check/i)
    await expect(
      insertEdition(client, `newsroom-126-long-subject-${suffix}`, {subject: 'x'.repeat(181)}),
    ).rejects.toThrow(/greenfield_newsroom_editions_subject_check/i)
    await expect(
      insertEdition(client, `newsroom-126-long-standfirst-${suffix}`, {standfirst: 'x'.repeat(281)}),
    ).rejects.toThrow(/greenfield_newsroom_editions_standfirst_check/i)
    await expect(
      insertEdition(client, `newsroom-126-bad-author-${suffix}`, {authorAccountId: `newsroom-126-no-such-account-${suffix}`}),
    ).rejects.toThrow(/greenfield_newsroom_editions_author_account_id_fkey/i)

    // A valid send claim inserts with status defaulting to 'claimed'.
    await client.query(
      `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id, mail_job_id)
       VALUES ($1, $2, $3)`,
      [editionId, recipientAccountId, `newsroom-126-job-newsroom-send-${suffix}`],
    )
    const send = await client.query(
      `SELECT edition_id, recipient_account_id, mail_job_id, inmail_conversation_id, status
       FROM greenfield_newsroom_sends WHERE edition_id = $1 AND recipient_account_id = $2`,
      [editionId, recipientAccountId],
    )
    expect(send.rows).toHaveLength(1)
    expect(send.rows[0]).toMatchObject({
      mail_job_id: `newsroom-126-job-newsroom-send-${suffix}`,
      inmail_conversation_id: null,
      status: 'claimed',
    })

    // The (edition, recipient) primary key rejects a second claim.
    await expect(
      client.query(
        `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id) VALUES ($1, $2)`,
        [editionId, recipientAccountId],
      ),
    ).rejects.toThrow(/duplicate key/i)
    // The send CHECKs and foreign keys reject bad references and states.
    await expect(
      client.query(
        `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id) VALUES ($1, $2)`,
        [`newsroom-126-no-such-edition-${suffix}`, recipientAccountId],
      ),
    ).rejects.toThrow(/greenfield_newsroom_sends_edition_id_fkey/i)
    await expect(
      client.query(
        `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id) VALUES ($1, $2)`,
        [editionId, `newsroom-126-no-such-recipient-${suffix}`],
      ),
    ).rejects.toThrow(/greenfield_newsroom_sends_recipient_account_id_fkey/i)
    const otherAccountId = `newsroom-126-other-${suffix}`
    await client.query(
      `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, 'active', NOW(), NOW())`,
      [otherAccountId, `newsroom-126-other-${suffix}`],
    )
    await expect(
      client.query(
        `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id, mail_job_id) VALUES ($1, $2, $3)`,
        [editionId, otherAccountId, `newsroom-126-no-such-job-${suffix}`],
      ),
    ).rejects.toThrow(/greenfield_newsroom_sends_mail_job_id_fkey/i)
    await expect(
      client.query(
        `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id, inmail_conversation_id) VALUES ($1, $2, $3)`,
        [editionId, otherAccountId, `newsroom-126-no-such-conversation-${suffix}`],
      ),
    ).rejects.toThrow(/greenfield_newsroom_sends_inmail_conversation_id_fkey/i)
    await expect(
      client.query(
        `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id, status) VALUES ($1, $2, 'delivered')`,
        [editionId, otherAccountId],
      ),
    ).rejects.toThrow(/greenfield_newsroom_sends_status_check/i)

    // ON DELETE CASCADE: deleting the edition removes its claims, and
    // deleting a recipient account removes that recipient's claims.
    const cascadeEditionId = `newsroom-126-cascade-edition-${suffix}`
    await insertEdition(client, cascadeEditionId)
    await client.query(
      `INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id) VALUES ($1, $2)`,
      [cascadeEditionId, recipientAccountId],
    )
    await client.query(`INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id) VALUES ($1, $2)`, [
      editionId,
      otherAccountId,
    ])
    await client.query(`DELETE FROM greenfield_newsroom_editions WHERE edition_id = $1`, [cascadeEditionId])
    const afterEditionDelete = await client.query(
      `SELECT count(*)::int AS count FROM greenfield_newsroom_sends WHERE edition_id = $1`,
      [cascadeEditionId],
    )
    expect(afterEditionDelete.rows[0]?.count).toBe(0)
    await client.query(`DELETE FROM greenfield_accounts WHERE account_id = $1`, [otherAccountId])
    const afterAccountDelete = await client.query(
      `SELECT count(*)::int AS count FROM greenfield_newsroom_sends WHERE recipient_account_id = $1`,
      [otherAccountId],
    )
    expect(afterAccountDelete.rows[0]?.count).toBe(0)
    // The surviving claim is untouched by both cascades.
    const surviving = await client.query(
      `SELECT count(*)::int AS count FROM greenfield_newsroom_sends WHERE edition_id = $1 AND recipient_account_id = $2`,
      [editionId, recipientAccountId],
    )
    expect(surviving.rows[0]?.count).toBe(1)
    await client.end()
  })

  it('down is fail-closed while a newsroom-send job exists, then restores the 125 CHECK', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()

    // The narrowed CHECK cannot be re-added while a 'newsroom-send' job
    // exists: the downgrade fails instead of orphaning queued Newsroom mail.
    await expect(migrateDown(url)).rejects.toThrow(/greenfield_mail_jobs_template_id_check/i)
    const refusedTip = await client.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(refusedTip.rows[0]?.id).toBe('126_newsroom_data_model')

    // With the claims and the 'newsroom-send' jobs gone, the down migration
    // drops both tables and restores the exact 125 CHECK.
    await client.query(`DELETE FROM greenfield_newsroom_sends`)
    await client.query(`DELETE FROM greenfield_mail_jobs WHERE template_id = 'newsroom-send'`)
    expect(await migrateDown(url)).toBe('126_newsroom_data_model')
    const editionsTable = await client.query(`SELECT to_regclass('public.greenfield_newsroom_editions') AS name`)
    const sendsTable = await client.query(`SELECT to_regclass('public.greenfield_newsroom_sends') AS name`)
    expect(editionsTable.rows[0]?.name).toBeNull()
    expect(sendsTable.rows[0]?.name).toBeNull()
    const version = await client.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('125')
    const tip = await client.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('125_mail_welcome_template')
    const status = await migrateStatus(url, migrationsThrough126)
    expect(status.pending).toEqual(['126_newsroom_data_model'])
    expect(status.unknown).toEqual([])

    // The restored CHECK rejects 'newsroom-send' and still admits the old ids.
    await expect(
      insertMailJob(client, `newsroom-126-down-bogus-${suffix}`, 'newsroom-send'),
    ).rejects.toThrow(/greenfield_mail_jobs_template_id_check/i)
    await insertMailJob(client, `newsroom-126-down-verify-${suffix}`, 'verification')
    await insertMailJob(client, `newsroom-126-down-welcome-${suffix}`, 'welcome')
    await insertMailJob(client, `newsroom-126-down-inmail-${suffix}`, 'inmail-send')

    // The cycle is repeatable: re-applying 126 brings the tip back.
    expect(await migrateUp(url, migrationsThrough126)).toEqual(['126_newsroom_data_model'])
    const finalVersion = await client.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(finalVersion.rows[0]?.value).toBe('126')
    const finalTip = await client.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(finalTip.rows[0]?.id).toBe('126_newsroom_data_model')
    await client.end()
  }, 120_000)
})

// Migration 127 (Newsroom phase 2, NEWSROOM-DESIGN.md §7 phase 2): adds the
// admin-review columns to greenfield_newsroom_editions (review_status +
// review_note + reviewed_by_account_id + reviewed_at). This test proves the
// up migration applies over the 126 schema, the columns default to
// approved, the CHECK admits only pending/approved/rejected, the reviewer
// FK holds, and the down migration drops the columns and restores 126.
describeIfDb.sequential('Newsroom data model migration 127', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `modula_newsroom_data_model_127_${suffix}`
  const authorAccountId = `newsroom-127-author-${suffix}`
  const editionId = `newsroom-127-edition-${suffix}`
  let adminPool: pg.Pool
  let url: string
  let migrationsThrough126: string
  let migrationsThrough127: string

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(databaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()
    migrationsThrough126 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-127-126-'))
    migrationsThrough127 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-127-127-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 126) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough126, migration.name))
    }
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 127) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough127, migration.name))
    }
  }, 120_000)

  afterAll(async () => {
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
    if (migrationsThrough126) await fs.rm(migrationsThrough126, {recursive: true, force: true})
    if (migrationsThrough127) await fs.rm(migrationsThrough127, {recursive: true, force: true})
  }, 120_000)

  it('applies cleanly over the 126 schema and reports tip 127', async () => {
    expect((await migrateUp(url, migrationsThrough126)).at(-1)).toBe('126_newsroom_data_model')
    const before = new pg.Client({connectionString: url})
    await before.connect()
    await before.query(
      `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, 'active', NOW(), NOW())`,
      [authorAccountId, `newsroom-127-author-${suffix}`],
    )
    await before.end()

    expect(await migrateUp(url, migrationsThrough127)).toEqual(['127_newsroom_phase2_review'])
    const after = new pg.Client({connectionString: url})
    await after.connect()
    const version = await after.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('127')
    const tip = await after.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('127_newsroom_phase2_review')
    const status = await migrateStatus(url, migrationsThrough127)
    expect(status.pending).toEqual([])
    expect(status.unknown).toEqual([])
    await after.end()
  }, 180_000)

  it('review columns default to approved, CHECK admits only the three states, reviewer FK holds', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()
    // A row inserted without review columns is approved by default (admin
    // editions never enter review).
    await client.query(
      `INSERT INTO greenfield_newsroom_editions
         (edition_id, kind, status, author_account_id, headline, subject, standfirst, blocks, audience)
       VALUES ($1, 'announcement', 'draft', $2, 'Hello from Modula', 'Hello from Modula', NULL, '{"blocks":[]}'::jsonb, 'test-group')`,
      [editionId, authorAccountId],
    )
    const edition = await client.query(
      `SELECT review_status, review_note, reviewed_by_account_id, reviewed_at FROM greenfield_newsroom_editions WHERE edition_id = $1`,
      [editionId],
    )
    expect(edition.rows[0]).toMatchObject({review_status: 'approved', review_note: null, reviewed_by_account_id: null, reviewed_at: null})
    // A pending release note inserts with its review state.
    await client.query(
      `INSERT INTO greenfield_newsroom_editions
         (edition_id, kind, status, author_account_id, module_id, headline, subject, standfirst, blocks, audience, review_status)
       VALUES ($1, 'module-release-note', 'draft', $2, 'digital.modula.vault-notes', 'Vault Notes 2.1.0', 'Vault Notes 2.1.0', NULL, '{"blocks":[]}'::jsonb, 'module-installers', 'pending')`,
      [`newsroom-127-pending-${suffix}`, authorAccountId],
    )
    // The CHECK rejects anything but pending/approved/rejected.
    await expect(
      client.query(
        `INSERT INTO greenfield_newsroom_editions
           (edition_id, kind, status, author_account_id, headline, subject, standfirst, blocks, audience, review_status)
         VALUES ($1, 'announcement', 'draft', $2, 'x', 'x', NULL, '{"blocks":[]}'::jsonb, 'test-group', 'submitted')`,
        [`newsroom-127-bad-${suffix}`, authorAccountId],
      ),
    ).rejects.toThrow(/greenfield_newsroom_editions_review_status_check/i)
    // The reviewer FK rejects an unknown account.
    await expect(
      client.query(`UPDATE greenfield_newsroom_editions SET reviewed_by_account_id = $2 WHERE edition_id = $1`, [
        editionId,
        `newsroom-127-no-such-reviewer-${suffix}`,
      ]),
    ).rejects.toThrow(/greenfield_newsroom_editions_reviewed_by_account_id_fkey/i)
    await client.end()
  })

  it('down drops the review columns and restores 126, and re-applying brings 127 back', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()
    expect(await migrateDown(url)).toBe('127_newsroom_phase2_review')
    const columns = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'greenfield_newsroom_editions' AND column_name LIKE 'review%'`,
    )
    expect(columns.rows).toHaveLength(0)
    const version = await client.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('126')
    const tip = await client.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('126_newsroom_data_model')
    expect(await migrateUp(url, migrationsThrough127)).toEqual(['127_newsroom_phase2_review'])
    const finalVersion = await client.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(finalVersion.rows[0]?.value).toBe('127')
    await client.end()
  }, 120_000)
})

// Migration 128 (Newsroom phase 2): runtime role grants for the Newsroom
// tables — the API owns both tables, the worker only reads editions (the
// digest pass's "From Modula" lookup). Migration 126 created the tables
// without grants, so the least-privilege roles could not use them. This
// test proves the up migration applies, the grants land, the worker can
// SELECT editions but cannot write them, and the down migration revokes
// the grants and restores 127.
describeIfDb.sequential('Newsroom data model migration 128', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `modula_newsroom_data_model_128_${suffix}`
  const workerDatabaseUrl = process.env.MODULA_TEST_WORKER_DATABASE_URL
  let adminPool: pg.Pool
  let url: string
  let workerUrl: string | null
  let migrationsThrough127: string
  let migrationsThrough128: string

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    // init-roles.sh grants CONNECT on the shared test database only; a
    // fresh database needs it for the worker-role grant check below.
    await adminPool.query(`GRANT CONNECT ON DATABASE "${database}" TO modula_worker`)
    const target = new URL(databaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()
    workerUrl = workerDatabaseUrl ? (() => { const w = new URL(workerDatabaseUrl); w.pathname = `/${database}`; return w.toString() })() : null
    migrationsThrough127 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-128-127-'))
    migrationsThrough128 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-128-128-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 127) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough127, migration.name))
    }
    // Builder Programme step 5 added migration 129: this suite proves 128
    // in isolation, so the second apply and the status check run against
    // the through-128 dir, not the full chain (which now ends at 129).
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 128) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough128, migration.name))
    }
  }, 120_000)

  afterAll(async () => {
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
    if (migrationsThrough127) await fs.rm(migrationsThrough127, {recursive: true, force: true})
    if (migrationsThrough128) await fs.rm(migrationsThrough128, {recursive: true, force: true})
  }, 120_000)

  it('applies cleanly over the 127 schema and reports tip 128', async () => {
    expect((await migrateUp(url, migrationsThrough127)).at(-1)).toBe('127_newsroom_phase2_review')
    expect(await migrateUp(url, migrationsThrough128)).toEqual(['128_newsroom_runtime_role_grants'])
    const after = new pg.Client({connectionString: url})
    await after.connect()
    const version = await after.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('128')
    const tip = await after.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('128_newsroom_runtime_role_grants')
    const status = await migrateStatus(url, migrationsThrough128)
    expect(status.pending).toEqual([])
    expect(status.unknown).toEqual([])
    await after.end()
  }, 180_000)

  it('grants the worker SELECT on editions but no writes', async () => {
    if (!workerUrl) {
      console.log('skipping worker grant check: MODULA_TEST_WORKER_DATABASE_URL is not set')
      return
    }
    const worker = new pg.Client({connectionString: workerUrl})
    await worker.connect()
    const rows = await worker.query(`SELECT count(*)::int AS count FROM greenfield_newsroom_editions`)
    expect(rows.rows[0]?.count).toBe(0)
    await expect(
      worker.query(
        `INSERT INTO greenfield_newsroom_editions
           (edition_id, kind, status, author_account_id, headline, subject, blocks, audience)
         VALUES ('x', 'announcement', 'draft', 'nobody', 'x', 'x', '[]'::jsonb, 'test-group')`,
      ),
    ).rejects.toThrow(/permission denied/i)
    await worker.end()
  })

  it('down revokes the grants and restores 127, and re-applying brings 128 back', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()
    expect(await migrateDown(url)).toBe('128_newsroom_runtime_role_grants')
    const version = await client.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('127')
    const tip = await client.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('127_newsroom_phase2_review')
    if (workerUrl) {
      const worker = new pg.Client({connectionString: workerUrl})
      await worker.connect()
      await expect(worker.query(`SELECT count(*) FROM greenfield_newsroom_editions`)).rejects.toThrow(/permission denied/i)
      await worker.end()
    }
    expect(await migrateUp(url, migrationsThrough128)).toEqual(['128_newsroom_runtime_role_grants'])
    const finalVersion = await client.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(finalVersion.rows[0]?.value).toBe('128')
    if (workerUrl) {
      const worker = new pg.Client({connectionString: workerUrl})
      await worker.connect()
      const rows = await worker.query(`SELECT count(*)::int AS count FROM greenfield_newsroom_editions`)
      expect(rows.rows[0]?.count).toBe(0)
      await worker.end()
    }
    await client.end()
  }, 120_000)
})
