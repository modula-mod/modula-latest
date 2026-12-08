import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {createServer as createNetServer, type AddressInfo, type Server, type Socket} from 'node:net'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import nodemailer from 'nodemailer'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import type {WorkerConfig} from '../src/config.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {PermanentJobError, TransientJobError} from '../src/jobs/errors.js'
import {encryptMailboxSecret} from '../src/mail/credential-crypto.js'
import {handleMailDeliver, type MailDeliverDeps} from '../src/mail/handler.js'

// Live-Postgres tests for the send-as branch of mail.deliver (DESIGN.md
// §3/§5). SMTP is always a fake server on localhost — no real mail is ever
// sent, no real mailbox is ever touched. Skipped without
// MODULA_TEST_DATABASE_URL, like the other worker live suites.

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe.sequential : describe.skip

const NOW = new Date('2026-12-01T12:00:00.000Z')
const TEST_KEY = randomBytes(32)
const TEST_PASSWORD = `send-as-test-${randomUUID().slice(0, 8)}`

/**
 * A minimal SMTP server on localhost: EHLO, AUTH LOGIN, MAIL FROM, RCPT TO,
 * DATA, QUIT. It records exactly what the worker sent (envelope + DATA)
 * and can be told to fail AUTH, RCPT, or DATA, so the failure paths are
 * exercised against the real nodemailer transport, not a mock.
 */
class FakeSmtp {
  port = 0
  connections = 0
  authAttempts = 0
  authUser: string | null = null
  authPass: string | null = null
  mailFrom: string | null = null
  rcpts: string[] = []
  data: string | null = null
  authFails = false
  rcptFailsWith: number | null = null
  dataFailsWith: number | null = null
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
    this.authFails = false
    this.rcptFailsWith = null
    this.dataFailsWith = null
  }

  private handle(socket: Socket): void {
    this.connections += 1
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
            if (this.dataFailsWith) socket.write(`${this.dataFailsWith} 5.0.0 simulated DATA failure\r\n`)
            else socket.write('250 OK\r\n')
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
          if (this.authFails) socket.write('535 5.7.8 Authentication credentials invalid\r\n')
          else socket.write('235 2.7.0 Authentication successful\r\n')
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
          if (this.rcptFailsWith) socket.write(`${this.rcptFailsWith} 4.7.1 simulated RCPT failure\r\n`)
          else socket.write('250 OK\r\n')
        } else if (upper === 'DATA') {
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
          inData = true
        } else if (upper === 'RSET') {
          socket.write('250 OK\r\n')
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n')
          socket.end()
        } else if (upper === 'NOOP') {
          socket.write('250 OK\r\n')
        } else {
          socket.write('250 OK\r\n')
        }
      }
    })
  }
}

describeLive('send-as mail.deliver branch (live Postgres, fake SMTP)', () => {
  let db: ModulaWorkerDb
  let mediaRoot: string
  let config: WorkerConfig
  let stub: FakeSmtp
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const accountId = randomUUID()
  const actorId = randomUUID()
  const accountId2 = randomUUID()
  const actorId2 = randomUUID()
  const accountId3 = randomUUID()
  const actorId3 = randomUUID()
  const mailIdentityId = `inmail-send-${suffix}`
  const address = `send${suffix}@modula.digital`
  const bareIdentityId = `inmail-send-bare-${suffix}`
  const bareAddress = `sendbare${suffix}@modula.digital`

  async function seedIdentity(mailIdentityIdValue: string, addressValue: string, withCredential: boolean, ownerAccountId: string) {
    const localPart = addressValue.split('@')[0]!
    await db
      .insertInto('greenfield_mail_identities')
      .values({
        mail_identity_id: mailIdentityIdValue,
        account_id: ownerAccountId,
        contact_identity_id: null,
        local_part: localPart,
        domain: 'modula.digital',
        address: addressValue,
        state: 'active',
        provider: 'hestia',
        provider_reference: `hestia:test:${localPart}`,
        forwarding_enabled: false,
        forwarding_destination: null,
        forwarding_destination_hash: null,
        keep_local_copy: true,
        quota_bytes: 1_073_741_824,
        storage_used_bytes: 0,
        retry_count: 0,
        last_error_code: null,
        last_error_message: null,
        adopted_at: null,
        provisioned_at: NOW,
        activated_at: NOW,
        suspended_at: null,
        resumed_at: null,
        released_at: null,
        failed_at: null,
        created_at: NOW,
        updated_at: NOW,
      })
      .execute()
    if (!withCredential) return
    const encrypted = encryptMailboxSecret(new Map([[1, TEST_KEY]]), TEST_PASSWORD)
    await db
      .insertInto('greenfield_mailbox_credentials')
      .values({
        credential_id: `mailbox-cred-${randomUUID().replaceAll('-', '')}`,
        mail_identity_id: mailIdentityIdValue,
        account_id: ownerAccountId,
        credential_kind: 'imap_smtp_password',
        secret_hash: createHash('sha256').update(TEST_PASSWORD).digest('hex'),
        encrypted_secret: encrypted.ciphertext,
        encryption_key_version: String(encrypted.keyVersion),
        created_at: NOW,
        rotated_at: null,
        revoked_at: null,
      })
      .execute()
  }

  async function seedAccount(accountIdValue: string, actorIdValue: string, handle: string) {
    await db
      .insertInto('greenfield_accounts')
      .values({
        account_id: accountIdValue,
        primary_handle: handle,
        status: 'active',
        is_test_account: true,
        created_at: NOW,
        updated_at: NOW,
      } as never)
      .execute()
    await db
      .insertInto('actors')
      .values({id: actorIdValue, account_id: accountIdValue, kind: 'person', created_at: NOW, updated_at: NOW, deleted_at: null})
      .execute()
  }

  type SendSeed = {
    conversationId: string
    messageId: string
    mailJobId: string
  }

  async function seedSend(overrides: {
    identityId?: string
    ownerAccountId?: string
    ownerActorId?: string
    senderAccountId?: string
    fromAddress?: string
    fromDisplayName?: string
    rfc822?: string | null
    threadRoot?: string | null
    inReplyTo?: string | null
    references?: string | null
    to?: string[]
    cc?: string[]
    /** Queued send body (job text_body + sidecar full text). Defaults to 'Hi there'. */
    textBody?: string
    /** Job subject. Defaults to 'Hello'. */
    subject?: string
    /** Seed the message into an existing conversation (a reply). Defaults to a fresh conversation. */
    conversationId?: string
    /** Parent message id (reply_to_message_id). Defaults to null. */
    replyToMessageId?: string | null
  } = {}): Promise<SendSeed> {
    const conversationId = overrides.conversationId ?? randomUUID()
    const messageId = randomUUID()
    const mailJobId = `mail-${randomUUID()}`
    const to = overrides.to ?? ['friend@example.com']
    const cc = overrides.cc ?? []
    const ownerAccountId = overrides.ownerAccountId ?? accountId
    const ownerActorId = overrides.ownerActorId ?? actorId
    if (!overrides.conversationId) {
      await db
        .insertInto('greenfield_conversations')
        .values({conversation_id: conversationId, kind: 'inmail', subject: 'Hello', created_by_actor_id: ownerActorId, created_at: NOW, updated_at: NOW, last_message_at: NOW})
        .execute()
      await db
        .insertInto('greenfield_conversation_members')
        .values({conversation_id: conversationId, actor_id: ownerActorId, state: 'active', last_read_at: NOW, joined_at: NOW, updated_at: NOW, inmail_folder: 'sent'})
        .execute()
    }
    await db
      .insertInto('greenfield_conversation_messages')
      .values({
        message_id: messageId,
        conversation_id: conversationId,
        sender_actor_id: ownerActorId,
        sender_mail_address: null,
        subject: 'Hello',
        body: 'Hi there',
        send_status: 'queued',
        send_error: null,
        reply_to_message_id: overrides.replyToMessageId ?? null,
        created_at: NOW,
      })
      .execute()
    await db
      .insertInto('greenfield_mail_messages')
      .values({
        message_id: messageId,
        mail_identity_id: overrides.identityId ?? mailIdentityId,
        direction: 'outbound',
        rfc822_message_id: overrides.rfc822 ?? null,
        in_reply_to: overrides.inReplyTo ?? null,
        references_header: overrides.references ?? null,
        thread_root_message_id: overrides.threadRoot ?? null,
        from_address: overrides.fromAddress ?? address,
        from_display_name: overrides.fromDisplayName ?? 'Test User',
        to_addresses: to,
        cc_addresses: cc,
        subject_raw: overrides.subject ?? 'Hello',
        text_body_full: overrides.textBody ?? 'Hi there',
        html_body_sanitized: null,
        has_attachments: false,
        imap_uidvalidity: null,
        imap_uid: null,
        imap_folder: 'INBOX',
        received_at: null,
      })
      .execute()
    await db
      .insertInto('greenfield_mail_jobs')
      .values({
        mail_job_id: mailJobId,
        template_id: 'inmail-send',
        recipient_account_id: null,
        recipient_address: to[0]!,
        recipient_hash: createHash('sha256').update(to[0]!).digest('hex'),
        recipient_domain: 'example.com',
        recipient_safe: 'fr***@example.com',
        locale: 'en',
        variables: sql`${JSON.stringify({})}::jsonb`,
        subject: overrides.subject ?? 'Hello',
        text_body: overrides.textBody ?? 'Hi there',
        html_body: '',
        status: 'queued',
        attempt_count: 0,
        maximum_attempts: 4,
        provider_message_id: null,
        failure_category: null,
        failure_message: null,
        correlation_id: null,
        sender_account_id: overrides.senderAccountId ?? ownerAccountId,
        sender_mail_identity_id: overrides.identityId ?? mailIdentityId,
        inmail_conversation_id: conversationId,
        inmail_message_id: messageId,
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
    return {conversationId, messageId, mailJobId}
  }

  async function deliver(mailJobId: string, extraDeps: Omit<MailDeliverDeps, 'createSendAsTransport'> = {}) {
    return handleMailDeliver(db, config, {mailJobId}, {
      createSendAsTransport: ({user, pass}) =>
        nodemailer.createTransport({
          host: '127.0.0.1',
          port: stub.port,
          secure: false,
          requireTLS: false,
          tls: {rejectUnauthorized: false},
          auth: {user, pass},
        }),
      ...extraDeps,
    })
  }

  async function jobRow(mailJobId: string) {
    return db.selectFrom('greenfield_mail_jobs').selectAll().where('mail_job_id', '=', mailJobId).executeTakeFirstOrThrow()
  }

  async function messageRow(messageId: string) {
    return db.selectFrom('greenfield_conversation_messages').selectAll().where('message_id', '=', messageId).executeTakeFirstOrThrow()
  }

  async function sidecarRow(messageId: string) {
    return db.selectFrom('greenfield_mail_messages').selectAll().where('message_id', '=', messageId).executeTakeFirstOrThrow()
  }

  async function rotateJobsFor(identityId: string): Promise<number> {
    const rows = await db
      .selectFrom('background_jobs')
      .select('id')
      .where('job_type', '=', 'mail.identity.rotate-credential')
      .where(sql`payload->>'mailIdentityId'`, '=', identityId)
      .execute()
    return rows.length
  }

  function messageIdHeader(data: string): string | null {
    return data.match(/^Message-ID: (<[^>]+>)/m)?.[1] ?? null
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    mediaRoot = await mkdtemp(join(tmpdir(), 'modula-inmail-send-as-'))
    config = {
      mediaRoot,
      mailImapHost: 'mail.modula.digital',
      mailImapPort: 993,
      mailboxCredentialKeysByVersion: new Map([[1, TEST_KEY]]),
    } as WorkerConfig
    stub = new FakeSmtp()
    await stub.start()
    await seedAccount(accountId, actorId, `send${suffix}`)
    await seedAccount(accountId2, actorId2, `send2${suffix}`)
    await seedAccount(accountId3, actorId3, `send3${suffix}`)
    await seedIdentity(mailIdentityId, address, true, accountId)
    // One active identity per account (partial unique index): the
    // credential-less identity needs its own account.
    await seedIdentity(bareIdentityId, bareAddress, false, accountId3)
  })

  afterAll(async () => {
    if (db) {
      const actorIds = [actorId, actorId2, actorId3]
      const accountIds = [accountId, accountId2, accountId3]
      await sql`DELETE FROM greenfield_mail_messages WHERE mail_identity_id IN (SELECT mail_identity_id FROM greenfield_mail_identities WHERE account_id IN (${sql.join(accountIds.map(id => sql`${id}`))}))`.execute(db)
      await sql`DELETE FROM greenfield_conversation_messages WHERE conversation_id IN (SELECT conversation_id FROM greenfield_conversation_members WHERE actor_id IN (${sql.join(actorIds.map(id => sql`${id}`))}))`.execute(db)
      await sql`DELETE FROM greenfield_conversation_members WHERE actor_id IN (${sql.join(actorIds.map(id => sql`${id}`))})`.execute(db)
      await sql`DELETE FROM greenfield_conversations WHERE conversation_id NOT IN (SELECT conversation_id FROM greenfield_conversation_members) AND created_by_actor_id IN (${sql.join(actorIds.map(id => sql`${id}`))})`.execute(db)
      await db.deleteFrom('greenfield_mail_jobs').where('sender_account_id', 'in', accountIds).execute().catch(() => undefined)
      await sql`DELETE FROM background_jobs WHERE job_type = 'mail.identity.rotate-credential' AND payload->>'mailIdentityId' IN (${mailIdentityId}, ${bareIdentityId})`.execute(db).catch(() => undefined)
      await db.deleteFrom('greenfield_mailbox_credentials').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mail_identities').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.deleteFrom('actors').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_accounts').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.destroy()
    }
    if (stub) await stub.stop()
    if (mediaRoot) await rm(mediaRoot, {recursive: true, force: true})
  })

  it('sends as the user’s own mailbox, stores the Message-ID before sending, flips to sent', async () => {
    stub.reset()
    const seed = await seedSend({cc: ['other@example.org']})
    await deliver(seed.mailJobId)
    expect(stub.authAttempts).toBe(1)
    expect(stub.authUser).toBe(address)
    expect(stub.authPass).toBe(TEST_PASSWORD)
    expect(stub.mailFrom).toBe(`<${address}>`)
    expect(stub.rcpts).toEqual([`<friend@example.com>`, `<other@example.org>`])
    expect(stub.data).toContain('Hi there')
    expect(stub.data).toContain(`<${address}>`)
    expect(stub.data).toContain('Test User')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
    expect(job.provider_message_id).toMatch(/^<.+@modula\.digital>$/)
    expect(job.sent_at).not.toBeNull()
    // The Message-ID in the DATA matches the stored provider id.
    expect(messageIdHeader(stub.data!)).toBe(job.provider_message_id)
    const sidecar = await sidecarRow(seed.messageId)
    expect(sidecar.rfc822_message_id).toBe(job.provider_message_id)
    expect(sidecar.thread_root_message_id).toBe(job.provider_message_id)
    const message = await messageRow(seed.messageId)
    expect(message.send_status).toBe('sent')
    expect(message.send_error).toBeNull()
  })

  it('reuses the same Message-ID when a delivered job is re-queued (post-SMTP crash + reaper retry)', async () => {
    stub.reset()
    const seed = await seedSend({})
    await deliver(seed.mailJobId)
    const first = await jobRow(seed.mailJobId)
    expect(first.status).toBe('sent')
    const firstHeader = messageIdHeader(stub.data!)
    expect(firstHeader).toBe(first.provider_message_id)
    // The lease reaper re-queues a job stuck in `sending` after a crash; if
    // the crash happened after SMTP accepted the message, the retry delivers
    // a second copy — it must carry the identical Message-ID so the
    // recipient can dedupe it.
    await db.updateTable('greenfield_mail_jobs').set({status: 'retrying', updated_at: new Date()}).where('mail_job_id', '=', seed.mailJobId).execute()
    stub.reset()
    await deliver(seed.mailJobId)
    expect(messageIdHeader(stub.data!)).toBe(firstHeader)
    const second = await jobRow(seed.mailJobId)
    expect(second.provider_message_id).toBe(first.provider_message_id)
  })

  /**
   * Nodemailer sends the HTML alternative quoted-printable, so long lines
   * (the wordmark URL) arrive soft-broken with '=' at the line end.
   * Decode before asserting on the sent HTML.
   */
  function decodeQuotedPrintable(data: string): string {
    return data
      .replace(/=\r\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  }

  it('send-as mail carries the HTML alternative: wordmark, quote, quiet footer, text twin first', async () => {
    stub.reset()
    const textBody =
      'Hi there\n\nOn Tue, 1 Dec 2026 at 14:56, Friend <friend@example.com> wrote:\n> Hello back\n> \n> See you soon'
    const seed = await seedSend({textBody})
    await deliver(seed.mailJobId)
    const data = stub.data!
    expect(data).toContain('Content-Type: multipart/alternative')
    // Text first, then HTML — the plain-text twin is the deliverability anchor.
    expect(data.indexOf('Content-Type: text/plain')).toBeLessThan(data.indexOf('Content-Type: text/html'))
    // SMTP DATA is CRLF; normalise before comparing with the queued body.
    const decoded = decodeQuotedPrintable(data).replace(/\r\n/g, '\n')
    expect(decoded).toContain(textBody)
    expect(decoded).toContain('https://modula.digital/pwa/modula-wordmark-bw.png')
    expect(decoded).toContain('Test User')
    expect(decoded).toContain('class="gmail_quote"')
    expect(decoded).toContain('On Tue, 1 Dec 2026 at 14:56, Friend &lt;friend@example.com&gt; wrote:')
    expect(decoded).toContain('Sent from Modula In-Mail')
    expect(decoded).not.toContain('#369CAA')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
  })

  it('a render failure falls back to text-only and the send still succeeds', async () => {
    stub.reset()
    // An empty queued body cannot render (the render refuses empty text).
    const seed = await seedSend({textBody: ''})
    await deliver(seed.mailJobId)
    expect(stub.data).not.toContain('Content-Type: text/html')
    expect(stub.data).not.toContain('multipart/alternative')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
    const message = await messageRow(seed.messageId)
    expect(message.send_status).toBe('sent')
  })

  it('a message containing the word "tracking" still sends HTML (N4)', async () => {
    stub.reset()
    const seed = await seedSend({textBody: 'Hi there\n\nCan you check the tracking on my parcel? The tracking number is 123.'})
    await deliver(seed.mailJobId)
    const decoded = decodeQuotedPrintable(stub.data!).replace(/\r\n/g, '\n')
    expect(decoded).toContain('Content-Type: text/html')
    expect(decoded).toContain('tracking')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
  })

  it('a render failure warns on the log sink and still sends text-only', async () => {
    stub.reset()
    const warnings: Array<{fields: Record<string, unknown>; message: string}> = []
    const seed = await seedSend({textBody: ''})
    await deliver(seed.mailJobId, {
      log: {warn: (fields, message) => { warnings.push({fields, message}) }},
    })
    expect(stub.data).not.toContain('Content-Type: text/html')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.fields.operation).toBe('mail.deliver.inmail-render-fallback')
    expect(warnings[0]!.fields.mailJobId).toBe(seed.mailJobId)
    expect(warnings[0]!.message).toBe('In-Mail render failed; sending text-only')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
  })

  it('an empty subject still renders HTML, titled (No subject)', async () => {
    stub.reset()
    const seed = await seedSend({subject: ''})
    await deliver(seed.mailJobId)
    const decoded = decodeQuotedPrintable(stub.data!).replace(/\r\n/g, '\n')
    expect(decoded).toContain('Content-Type: text/html')
    expect(decoded).toContain('<title>(No subject)</title>')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
  })

  it('a reply carries In-Reply-To/References and keeps the thread root', async () => {
    stub.reset()
    const seed = await seedSend({
      rfc822: '<root@x>',
      threadRoot: '<root@x>',
      inReplyTo: '<root@x>',
      references: '<root@x>',
    })
    await deliver(seed.mailJobId)
    expect(stub.data).toContain('In-Reply-To: <root@x>')
    expect(stub.data).toContain('References: <root@x>')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
    expect(job.provider_message_id).not.toBe('<root@x>')
    const sidecar = await sidecarRow(seed.messageId)
    expect(sidecar.rfc822_message_id).toBe(job.provider_message_id)
    expect(sidecar.thread_root_message_id).toBe('<root@x>')
  })

  it('a crafted sidecar From cannot override the identity address', async () => {
    stub.reset()
    const seed = await seedSend({fromAddress: 'attacker@evil.example', fromDisplayName: 'Attacker'})
    await deliver(seed.mailJobId)
    expect(stub.mailFrom).toBe(`<${address}>`)
    expect(stub.data).toContain(`<${address}>`)
    expect(stub.data).not.toContain('attacker@evil.example')
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('sent')
  })

  it('missing credential: no SMTP attempt, permanent dead-letter, visible failed status + rotate job', async () => {
    stub.reset()
    const beforeConnections = stub.connections
    const seed = await seedSend({identityId: bareIdentityId, ownerAccountId: accountId3, ownerActorId: actorId3})
    await expect(deliver(seed.mailJobId)).rejects.toBeInstanceOf(PermanentJobError)
    expect(stub.connections).toBe(beforeConnections)
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('dead-letter')
    expect(job.failure_category).toBe('authentication')
    const message = await messageRow(seed.messageId)
    expect(message.send_status).toBe('failed')
    expect(message.send_error).toBe('Authentication failed — your mailbox needs reconnecting')
    expect(await rotateJobsFor(bareIdentityId)).toBeGreaterThanOrEqual(1)
  })

  it('auth failure: permanent, visible failed status + rotate job, no DATA sent', async () => {
    stub.reset()
    stub.authFails = true
    const seed = await seedSend()
    let caught: unknown
    try {
      await deliver(seed.mailJobId)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PermanentJobError)
    expect((caught as PermanentJobError).code).toBe('SMTP_AUTHENTICATION_FAILED')
    expect(stub.authAttempts).toBe(1)
    expect(stub.data).toBeNull()
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('dead-letter')
    expect(job.failure_category).toBe('authentication')
    const message = await messageRow(seed.messageId)
    expect(message.send_status).toBe('failed')
    expect(message.send_error).toBe('Authentication failed — your mailbox needs reconnecting')
    expect(await rotateJobsFor(mailIdentityId)).toBeGreaterThanOrEqual(1)
  })

  it('per-user isolation: a job naming another account’s identity never touches SMTP', async () => {
    stub.reset()
    const beforeConnections = stub.connections
    const beforeRotate = await rotateJobsFor(mailIdentityId)
    const seed = await seedSend({senderAccountId: accountId2})
    await expect(deliver(seed.mailJobId)).rejects.toBeInstanceOf(PermanentJobError)
    expect(stub.connections).toBe(beforeConnections)
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('dead-letter')
    const message = await messageRow(seed.messageId)
    expect(message.send_status).toBe('failed')
    // A forged job is not a credential problem: no repair rotation for it.
    expect(await rotateJobsFor(mailIdentityId)).toBe(beforeRotate)
  })

  it('transient failure: job retries and the message stays queued, not failed', async () => {
    stub.reset()
    stub.rcptFailsWith = 451
    const seed = await seedSend()
    await expect(deliver(seed.mailJobId)).rejects.toBeInstanceOf(TransientJobError)
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('retrying')
    expect(job.failure_category).toBe('temporary')
    const message = await messageRow(seed.messageId)
    expect(message.send_status).toBe('queued')
    expect(message.send_error).toBeNull()
  })

  it('the Message-ID is stored before sending even when the send fails', async () => {
    stub.reset()
    stub.dataFailsWith = 550
    const seed = await seedSend()
    await expect(deliver(seed.mailJobId)).rejects.toBeInstanceOf(PermanentJobError)
    const job = await jobRow(seed.mailJobId)
    expect(job.status).toBe('dead-letter')
    expect(job.failure_category).toBe('invalid-recipient')
    expect(job.provider_message_id).toMatch(/^<.+@modula\.digital>$/)
    const sidecar = await sidecarRow(seed.messageId)
    expect(sidecar.rfc822_message_id).toBe(job.provider_message_id)
    const message = await messageRow(seed.messageId)
    expect(message.send_status).toBe('failed')
    expect(message.send_error).toBe('A recipient address was rejected')
  })

  it('a reply queued before its parent was sent carries the parent Message-ID at send time', async () => {
    stub.reset()
    // Parent queued first with no Message-ID yet (its job has not run).
    const parent = await seedSend()
    // Reply queued while the parent is still in flight: frozen threading
    // is empty, exactly like the 15:37 duplicate's second "Hi".
    const reply = await seedSend({
      conversationId: parent.conversationId,
      replyToMessageId: parent.messageId,
      inReplyTo: null,
      references: null,
      threadRoot: null,
      subject: 'Re: Hello',
      textBody: 'Reply text',
    })
    // The parent's job runs first (queue order): its Message-ID exists
    // by the time the reply sends.
    await deliver(parent.mailJobId)
    const parentJob = await jobRow(parent.mailJobId)
    expect(parentJob.status).toBe('sent')
    const parentId = parentJob.provider_message_id as string
    expect(parentId).toMatch(/^<.+@modula\.digital>$/)
    stub.reset()
    await deliver(reply.mailJobId)
    expect(stub.data).toContain(`In-Reply-To: ${parentId}`)
    expect(stub.data).toContain(`References: ${parentId}`)
    expect(stub.data).toContain('Reply text')
    const replyJob = await jobRow(reply.mailJobId)
    expect(replyJob.status).toBe('sent')
    const sidecar = await sidecarRow(reply.messageId)
    expect(sidecar.in_reply_to).toBe(parentId)
    expect(sidecar.references_header).toContain(parentId)
    expect(sidecar.thread_root_message_id).toBe(parentId)
  })

  it('a reply whose parent is still unsent falls back to the queued threading', async () => {
    stub.reset()
    const parent = await seedSend()
    const reply = await seedSend({
      conversationId: parent.conversationId,
      replyToMessageId: parent.messageId,
      inReplyTo: null,
      references: null,
      threadRoot: null,
      subject: 'Re: Hello',
      textBody: 'Reply text',
    })
    // The parent never sends: the reply still goes out, without
    // In-Reply-To, and the stored sidecar keeps the queued (empty) values.
    await deliver(reply.mailJobId)
    expect(stub.data).toContain('Reply text')
    expect(stub.data).not.toContain('In-Reply-To:')
    const replyJob = await jobRow(reply.mailJobId)
    expect(replyJob.status).toBe('sent')
    const sidecar = await sidecarRow(reply.messageId)
    expect(sidecar.in_reply_to).toBeNull()
    expect(sidecar.rfc822_message_id).toBe(replyJob.provider_message_id)
    expect(sidecar.thread_root_message_id).toBe(replyJob.provider_message_id)
  })
})
