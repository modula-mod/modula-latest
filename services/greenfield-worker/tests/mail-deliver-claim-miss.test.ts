import {createHash, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import type {WorkerConfig} from '../src/config.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {PermanentJobError, TransientJobError} from '../src/jobs/errors.js'
import {handleMailDeliver} from '../src/mail/handler.js'

// Regression test for the 2026-12-01 stranded-mail incident: a mail.deliver
// dispatch whose claim misses (the mail job is already `sending` under
// another attempt) used to return silently, so the framework marked the
// dispatch SUCCEEDED and the mail job was never delivered. The handler must
// throw a transient error instead, so the dispatch retries (and eventually
// dead-letters visibly) — while already-delivered / terminal jobs stay a
// silent no-op. Live Postgres, no SMTP: the claim happens before any send.

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe.sequential : describe.skip

const NOW = new Date('2026-12-01T12:00:00.000Z')

type MailJobStatus = 'queued' | 'sending' | 'sent' | 'retrying' | 'failed' | 'dead-letter'

describeLive('mail.deliver claim-miss (live Postgres, no SMTP)', () => {
  let db: ModulaWorkerDb
  let config: WorkerConfig
  const mailJobIds: string[] = []

  async function seedJob(status: MailJobStatus): Promise<string> {
    const mailJobId = `mail-${randomUUID()}`
    const recipient = 'friend@example.com'
    await db
      .insertInto('greenfield_mail_jobs')
      .values({
        mail_job_id: mailJobId,
        template_id: 'welcome',
        recipient_account_id: null,
        recipient_address: recipient,
        recipient_hash: createHash('sha256').update(recipient).digest('hex'),
        recipient_domain: 'example.com',
        recipient_safe: 'fr***@example.com',
        locale: 'en',
        variables: sql`${JSON.stringify({})}::jsonb`,
        subject: 'Hello',
        text_body: 'Hi there',
        html_body: '',
        status,
        attempt_count: 1,
        maximum_attempts: 4,
        provider_message_id: null,
        failure_category: null,
        failure_message: null,
        correlation_id: null,
        sender_account_id: null,
        sender_mail_identity_id: null,
        inmail_conversation_id: null,
        inmail_message_id: null,
        available_at: NOW,
        queued_at: NOW,
        sending_at: status === 'sending' ? NOW : null,
        sent_at: status === 'sent' ? NOW : null,
        failed_at: null,
        dead_lettered_at: status === 'dead-letter' ? NOW : null,
        created_at: NOW,
        updated_at: NOW,
      })
      .execute()
    mailJobIds.push(mailJobId)
    return mailJobId
  }

  async function jobRow(mailJobId: string) {
    return db
      .selectFrom('greenfield_mail_jobs')
      .selectAll()
      .where('mail_job_id', '=', mailJobId)
      .executeTakeFirstOrThrow()
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    config = {mediaRoot: '/tmp'} as WorkerConfig
  })

  afterAll(async () => {
    if (db) {
      await db.deleteFrom('greenfield_mail_jobs').where('mail_job_id', 'in', mailJobIds).execute().catch(() => undefined)
      await db.destroy()
    }
  })

  it('a claim-miss on a sending job throws transient instead of silently succeeding', async () => {
    const mailJobId = await seedJob('sending')
    let caught: unknown
    try {
      await handleMailDeliver(db, config, {mailJobId})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TransientJobError)
    expect((caught as TransientJobError).code).toBe('MAIL_DELIVERY_ALREADY_IN_PROGRESS')
    const job = await jobRow(mailJobId)
    expect(job.status).toBe('sending')
    expect(job.attempt_count).toBe(1)
  })

  it('a claim-miss on a sent job is a silent no-op', async () => {
    const mailJobId = await seedJob('sent')
    await handleMailDeliver(db, config, {mailJobId})
    const job = await jobRow(mailJobId)
    expect(job.status).toBe('sent')
    expect(job.attempt_count).toBe(1)
  })

  it('a claim-miss on a dead-letter job is a silent no-op', async () => {
    const mailJobId = await seedJob('dead-letter')
    await handleMailDeliver(db, config, {mailJobId})
    const job = await jobRow(mailJobId)
    expect(job.status).toBe('dead-letter')
    expect(job.attempt_count).toBe(1)
  })

  it('a missing mail job still fails permanent (existing behaviour)', async () => {
    await expect(handleMailDeliver(db, config, {mailJobId: `mail-${randomUUID()}`})).rejects.toBeInstanceOf(PermanentJobError)
  })
})
