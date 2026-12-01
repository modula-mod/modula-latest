import {createHash, randomUUID} from 'node:crypto'
import {createServer as createNetServer, type AddressInfo, type Server, type Socket} from 'node:net'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import type {WorkerConfig} from '../src/config.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {handleMailDeliver} from '../src/mail/handler.js'

// Handler-level tests for the personalised-sender wiring (PR #271): the
// handler claims the job's template_id and must pass it through to
// sendTransactionalMail, so digest jobs authenticate as the personalised
// sender on inmail.modula.digital. The resolveMailSender unit tests alone
// cannot catch a dropped pass-through — this suite proves the claim ->
// transport wiring end to end against a fake SMTP server. Live Postgres
// only; skipped without MODULA_TEST_DATABASE_URL, like the other worker
// live suites. No real mail is ever sent.

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe.sequential : describe.skip

const NOW = new Date('2026-12-01T12:00:00.000Z')

/**
 * Minimal SMTP server on localhost: EHLO, AUTH LOGIN, MAIL FROM, RCPT TO,
 * DATA, QUIT. Records the AUTH credentials and envelope so the tests can
 * assert which sender the handler authenticated as.
 */
class FakeSmtp {
  port = 0
  authAttempts = 0
  authUser: string | null = null
  authPass: string | null = null
  mailFrom: string | null = null
  rcpts: string[] = []
  data: string | null = null
  private server: Server | null = null

  async start(): Promise<void> {
    this.server = createNetServer(socket => this.handle(socket))
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve))
    this.port = (this.server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => {
      if (!this.server) return resolve()
      this.server.close(() => resolve())
    })
  }

  reset(): void {
    this.authAttempts = 0
    this.authUser = null
    this.authPass = null
    this.mailFrom = null
    this.rcpts = []
    this.data = null
  }

  private handle(socket: Socket): void {
    socket.write('220 localhost ESMTP fake\r\n')
    let buffer = ''
    let inData = false
    let dataLines: string[] = []
    let authStage = 0
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      let idx: number
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        if (inData) {
          if (line === '.') {
            inData = false
            this.data = dataLines.join('\r\n')
            dataLines = []
            socket.write('250 OK\r\n')
          } else {
            dataLines.push(line)
          }
          continue
        }
        const upper = line.toUpperCase()
        if (authStage === 1) {
          this.authUser = Buffer.from(line, 'base64').toString('utf8')
          authStage = 2
          socket.write('334 UGFzc3dvcmQ6\r\n')
        } else if (authStage === 2) {
          this.authPass = Buffer.from(line, 'base64').toString('utf8')
          authStage = 0
          socket.write('235 2.7.0 Authentication successful\r\n')
        } else if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-localhost\r\n250 AUTH LOGIN\r\n')
        } else if (upper.startsWith('AUTH LOGIN')) {
          this.authAttempts += 1
          authStage = 1
          socket.write('334 VXNlcm5hbWU6\r\n')
        } else if (upper.startsWith('MAIL FROM:')) {
          this.mailFrom = line.slice('MAIL FROM:'.length).trim()
          socket.write('250 OK\r\n')
        } else if (upper.startsWith('RCPT TO:')) {
          this.rcpts.push(line.slice('RCPT TO:'.length).trim())
          socket.write('250 OK\r\n')
        } else if (upper === 'DATA') {
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
          inData = true
        } else if (upper === 'RSET' || upper === 'QUIT' || upper === 'NOOP') {
          if (upper === 'QUIT') {
            socket.write('221 Bye\r\n')
            socket.end()
          } else {
            socket.write('250 OK\r\n')
          }
        } else {
          socket.write('250 OK\r\n')
        }
      }
    })
  }
}

describeLive('mail.deliver passes the claimed template_id to the transport (live Postgres, fake SMTP)', () => {
  let db: ModulaWorkerDb
  let mediaRoot: string
  let config: WorkerConfig
  let stub: FakeSmtp
  const seededJobIds: string[] = []

  async function seedJob(templateId: string): Promise<string> {
    const mailJobId = `mail-${randomUUID()}`
    const recipient = 'user@example.com'
    await db
      .insertInto('greenfield_mail_jobs')
      .values({
        mail_job_id: mailJobId,
        template_id: templateId,
        recipient_account_id: null,
        recipient_address: recipient,
        recipient_hash: createHash('sha256').update(recipient).digest('hex'),
        recipient_domain: 'example.com',
        recipient_safe: 'us***@example.com',
        locale: 'en',
        variables: sql`${JSON.stringify({})}::jsonb`,
        subject: 'Your morning digest',
        text_body: 'Good morning - here is your digest.',
        html_body: '<p>Good morning - here is your digest.</p>',
        status: 'queued',
        attempt_count: 0,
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
        sending_at: null,
        sent_at: null,
        failed_at: null,
        dead_lettered_at: null,
        created_at: NOW,
        updated_at: NOW,
      })
      .execute()
    seededJobIds.push(mailJobId)
    return mailJobId
  }

  async function jobRow(mailJobId: string) {
    return db.selectFrom('greenfield_mail_jobs').selectAll().where('mail_job_id', '=', mailJobId).executeTakeFirstOrThrow()
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    mediaRoot = await mkdtemp(join(tmpdir(), 'modula-mail-handler-template-'))
    stub = new FakeSmtp()
    await stub.start()
    config = {
      mediaRoot,
      mailTransport: 'smtp',
      mailFrom: 'no-reply@modula.digital',
      mailFromPersonalised: 'Modula <no-reply@inmail.modula.digital>',
      smtpHost: '127.0.0.1',
      smtpPort: stub.port,
      smtpUser: 'no-reply@modula.digital',
      smtpUserPersonalised: 'no-reply@inmail.modula.digital',
      smtpPassword: 'main-password',
      smtpPasswordPersonalised: 'personalised-password',
      smtpSecure: false,
      smtpRequireTls: false,
      smtpTlsRejectUnauthorized: false,
    } as WorkerConfig
  })

  afterAll(async () => {
    if (db) {
      await db.deleteFrom('greenfield_mail_jobs').where('mail_job_id', 'in', seededJobIds).execute().catch(() => undefined)
      await db.destroy()
    }
    if (stub) await stub.stop()
    if (mediaRoot) await rm(mediaRoot, {recursive: true, force: true})
  })

  it('a digest-morning job authenticates as the personalised sender', async () => {
    stub.reset()
    const mailJobId = await seedJob('digest-morning')
    await handleMailDeliver(db, config, {mailJobId})
    expect(stub.authAttempts).toBe(1)
    expect(stub.authUser).toBe('no-reply@inmail.modula.digital')
    expect(stub.authPass).toBe('personalised-password')
    expect(stub.mailFrom).toBe('<no-reply@inmail.modula.digital>')
    expect(stub.rcpts).toEqual(['<user@example.com>'])
    expect(stub.data).toContain('Good morning - here is your digest.')
    const job = await jobRow(mailJobId)
    expect(job.status).toBe('sent')
    expect(job.provider_message_id).not.toBeNull()
  })

  it('a digest-weekly job authenticates as the personalised sender', async () => {
    stub.reset()
    const mailJobId = await seedJob('digest-weekly')
    await handleMailDeliver(db, config, {mailJobId})
    expect(stub.authAttempts).toBe(1)
    expect(stub.authUser).toBe('no-reply@inmail.modula.digital')
    expect(stub.authPass).toBe('personalised-password')
    const job = await jobRow(mailJobId)
    expect(job.status).toBe('sent')
  })

  it('a transactional job stays on the main sender', async () => {
    stub.reset()
    const mailJobId = await seedJob('verification-code')
    await handleMailDeliver(db, config, {mailJobId})
    expect(stub.authAttempts).toBe(1)
    expect(stub.authUser).toBe('no-reply@modula.digital')
    expect(stub.authPass).toBe('main-password')
    expect(stub.mailFrom).toBe('<no-reply@modula.digital>')
    const job = await jobRow(mailJobId)
    expect(job.status).toBe('sent')
  })
})
