import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {access, mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import type {WorkerConfig} from '../src/config.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {PermanentJobError} from '../src/jobs/errors.js'
import {ImapAuthenticationError, type ImapFetchMessage, type InboundImapClient} from '../src/mail/imap-client.js'
import {encryptMailboxSecret} from '../src/mail/credential-crypto.js'
import {handleMailInboundPoll, runInboundMailSweep} from '../src/mail/inbound-poller.js'

// Live-Postgres tests for the inbound poller (DESIGN.md §2/§4.3/§4.4).
// The IMAP server is always a fake — no real mailbox is ever polled, no
// network is touched. Skipped without MODULA_TEST_DATABASE_URL, like the
// other worker live suites.

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe.sequential : describe.skip

const NOW = new Date('2026-12-01T12:00:00.000Z')
const TEST_KEY = randomBytes(32)
const TEST_PASSWORD = 'test-mailbox-password'
const UIDVALIDITY = 12345

/** A scripted IMAP server: canned messages, optional auth failure. */
class FakeImap implements InboundImapClient {
  uidvalidity = UIDVALIDITY
  authFails = false
  connectCalls = 0
  logoutCalls = 0
  fetchAfterCalls = 0
  seenPassword: string | null = null
  messages: ImapFetchMessage[] = []

  async connect(): Promise<void> {
    this.connectCalls += 1
    if (this.authFails) throw new ImapAuthenticationError('AUTHENTICATIONFAILED Invalid credentials')
  }

  async openInbox(): Promise<{uidvalidity: number; uidNext: number | null}> {
    const maxUid = this.messages.reduce((max, item) => Math.max(max, item.uid), 0)
    return {uidvalidity: this.uidvalidity, uidNext: maxUid + 1}
  }

  async fetchAfter(uid: number, limit: number): Promise<ImapFetchMessage[]> {
    this.fetchAfterCalls += 1
    return this.messages.filter(item => item.uid > uid).slice(0, limit)
  }

  async fetchRecent(limit: number): Promise<ImapFetchMessage[]> {
    return this.messages.slice(-limit)
  }

  async logout(): Promise<void> {
    this.logoutCalls += 1
  }
}

type MailInput = {
  messageId?: string
  inReplyTo?: string
  references?: string
  subject?: string
  from?: string
  to?: string
  date?: string
  body?: string
  spam?: boolean
  attachments?: {filename: string; mimeType: string; content: Buffer}[]
}

function rawMail(input: MailInput): Buffer {
  const headers = [
    `From: ${input.from ?? 'alice@example.com'}`,
    `To: ${input.to ?? 'bob@modula.digital'}`,
    `Subject: ${input.subject ?? 'Hello'}`,
    ...(input.messageId ? [`Message-ID: ${input.messageId}`] : []),
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
    `Date: ${input.date ?? 'Tue, 01 Dec 2026 10:00:00 +0000'}`,
    ...(input.spam ? ['X-Spam-Flag: YES'] : []),
    'MIME-Version: 1.0',
  ]
  if (!input.attachments?.length) {
    return Buffer.from([...headers, 'Content-Type: text/plain; charset=utf-8', '', input.body ?? 'Hello Bob', ''].join('\r\n'), 'utf8')
  }
  const boundary = 'INMAIL-TEST-BOUNDARY'
  const parts = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    input.body ?? 'see attached',
  ]
  for (const attachment of input.attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${attachment.mimeType}; name="${attachment.filename}"`,
      `Content-Disposition: attachment; filename="${attachment.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      attachment.content.toString('base64'),
    )
  }
  parts.push(`--${boundary}--`, '')
  return Buffer.from(parts.join('\r\n'), 'utf8')
}

describeLive('inbound IMAP poller (live Postgres, fake IMAP)', () => {
  let db: ModulaWorkerDb
  let mediaRoot: string
  let config: WorkerConfig
  let fake: FakeImap
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const accountId = randomUUID()
  const actorId = randomUUID()
  const accountId2 = randomUUID()
  const actorId2 = randomUUID()
  const accountId3 = randomUUID()
  const actorId3 = randomUUID()
  const mailIdentityId = `inmail-poll-${suffix}`
  const address = `poll${suffix}@modula.digital`
  const secondIdentityId = `inmail-poll2-${suffix}`
  const secondAddress = `poll2${suffix}@modula.digital`
  let seenPassword: string | null = null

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

  async function poll(mailIdentityIdValue: string) {
    return handleMailInboundPoll(
      db,
      config,
      {mailIdentityId: mailIdentityIdValue},
      {
        now: NOW,
        createImapClient: ({password}) => {
          seenPassword = password
          return fake
        },
      },
    )
  }

  async function sidecarCount(mailIdentityIdValue: string): Promise<number> {
    const rows = await db
      .selectFrom('greenfield_mail_messages')
      .select('message_id')
      .where('mail_identity_id', '=', mailIdentityIdValue)
      .execute()
    return rows.length
  }

  async function conversationCountFor(mailIdentityIdValue: string): Promise<number> {
    const rows = await db
      .selectFrom('greenfield_mail_messages as mm')
      .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'mm.message_id')
      .select('cm.conversation_id')
      .where('mm.mail_identity_id', '=', mailIdentityIdValue)
      .distinct()
      .execute()
    return rows.length
  }

  async function syncState(mailIdentityIdValue: string) {
    return db
      .selectFrom('greenfield_mail_sync_state')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityIdValue)
      .executeTakeFirst()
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

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    mediaRoot = await mkdtemp(join(tmpdir(), 'modula-inmail-poller-'))
    config = {
      mediaRoot,
      mailImapHost: 'mail.modula.digital',
      mailImapPort: 993,
      mailboxCredentialKeysByVersion: new Map([[1, TEST_KEY]]),
    } as WorkerConfig
    fake = new FakeImap()
    await seedAccount(accountId, actorId, `poll${suffix}`)
    await seedAccount(accountId2, actorId2, `poll2${suffix}`)
    await seedAccount(accountId3, actorId3, `poll3${suffix}`)
    await seedIdentity(mailIdentityId, address, true, accountId)
    await seedIdentity(secondIdentityId, secondAddress, false, accountId2)
  })

  afterAll(async () => {
    if (db) {
      // Scoped cleanup: only rows belonging to this suite's actors/accounts.
      // The test database is shared with other suites running in parallel.
      const actorIds = [actorId, actorId2, actorId3]
      const accountIds = [accountId, accountId2, accountId3]
      await sql`DELETE FROM greenfield_message_attachments WHERE message_id IN (SELECT message_id FROM greenfield_conversation_messages WHERE conversation_id IN (SELECT conversation_id FROM greenfield_conversation_members WHERE actor_id IN (${sql.join(actorIds.map(id => sql`${id}`))})))`.execute(db)
      await sql`DELETE FROM greenfield_mail_messages WHERE mail_identity_id IN (SELECT mail_identity_id FROM greenfield_mail_identities WHERE account_id IN (${sql.join(accountIds.map(id => sql`${id}`))}))`.execute(db)
      await sql`DELETE FROM greenfield_conversation_messages WHERE conversation_id IN (SELECT conversation_id FROM greenfield_conversation_members WHERE actor_id IN (${sql.join(actorIds.map(id => sql`${id}`))}))`.execute(db)
      await sql`DELETE FROM greenfield_conversation_members WHERE actor_id IN (${sql.join(actorIds.map(id => sql`${id}`))})`.execute(db)
      await sql`DELETE FROM greenfield_conversations WHERE conversation_id NOT IN (SELECT conversation_id FROM greenfield_conversation_members) AND created_by_actor_id IN (${sql.join(actorIds.map(id => sql`${id}`))})`.execute(db)
      await db.deleteFrom('attachments').where('owner_account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mail_sync_state').where('mail_identity_id', 'in', [mailIdentityId, secondIdentityId, `inmail-poll3-${suffix}`]).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mailbox_credentials').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mail_identities').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.deleteFrom('actors').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_accounts').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.destroy()
    }
    if (mediaRoot) await rm(mediaRoot, {recursive: true, force: true})
  })

  it('imports a first-poll message and a second poll inserts zero rows', async () => {
    fake.messages = [{uid: 1, source: rawMail({messageId: '<first@x>', subject: 'Welcome', body: 'Hello Bob'})}]
    const first = await poll(mailIdentityId)
    expect(first).toMatchObject({imported: 1, deduped: 0, skipped: 0, uidvalidityReset: false, lastUid: 1})
    expect(seenPassword).toBe(TEST_PASSWORD)
    expect(fake.logoutCalls).toBe(1)
    expect(await sidecarCount(mailIdentityId)).toBe(1)
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .executeTakeFirst()
    expect(sidecar).toMatchObject({
      direction: 'inbound',
      rfc822_message_id: '<first@x>',
      thread_root_message_id: '<first@x>',
      from_address: 'alice@example.com',
      imap_folder: 'INBOX',
      html_body_sanitized: null,
    })
    // pg returns BIGINT columns as strings at runtime.
    expect(Number(sidecar?.imap_uid)).toBe(1)
    expect(Number(sidecar?.imap_uidvalidity)).toBe(UIDVALIDITY)
    expect(sidecar?.text_body_full?.trim()).toBe('Hello Bob')
    const message = await db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('message_id', '=', sidecar!.message_id)
      .executeTakeFirst()
    expect(message?.sender_actor_id).toBeNull()
    expect(message?.sender_mail_address).toBe('alice@example.com')
    const conversation = await db
      .selectFrom('greenfield_conversations')
      .selectAll()
      .where('conversation_id', '=', message!.conversation_id)
      .executeTakeFirst()
    expect(conversation?.kind).toBe('inmail')
    expect(conversation?.subject).toBe('Welcome')
    const member = await db
      .selectFrom('greenfield_conversation_members')
      .selectAll()
      .where('conversation_id', '=', conversation!.conversation_id)
      .executeTakeFirst()
    expect(member?.actor_id).toBe(actorId)
    expect(member?.inmail_folder).toBe('inbox')
    expect(member?.inmail_category).toBeNull()
    const state = await syncState(mailIdentityId)
    expect(Number(state?.uidvalidity)).toBe(UIDVALIDITY)
    expect(Number(state?.last_uid)).toBe(1)
    expect(state).toMatchObject({consecutive_failures: 0, last_error_code: null})

    const second = await poll(mailIdentityId)
    expect(second).toMatchObject({imported: 0, deduped: 0, skipped: 0})
    expect(await sidecarCount(mailIdentityId)).toBe(1)
  })

  it('skips fetchAfter on a caught-up mailbox (no invalid 2:1 IMAP range)', async () => {
    const fourthIdentityId = `inmail-poll4-${suffix}`
    await seedIdentity(fourthIdentityId, `poll4${suffix}@modula.digital`, true, accountId3)
    fake.messages = [{uid: 1, source: rawMail({messageId: '<caught-up@x>', subject: 'One', body: 'first'})}]
    const first = await poll(fourthIdentityId)
    expect(first).toMatchObject({imported: 1, deduped: 0, skipped: 0, uidvalidityReset: false, lastUid: 1})
    // Caught up: stored last_uid 1, uidNext 2 — the (1+1):* window would be
    // the invalid sequence set 2:1, so the poller must not call fetchAfter.
    fake.fetchAfterCalls = 0
    const second = await poll(fourthIdentityId)
    expect(second).toMatchObject({imported: 0, deduped: 0, skipped: 0, lastUid: 1})
    expect(fake.fetchAfterCalls).toBe(0)
    expect(await sidecarCount(fourthIdentityId)).toBe(1)
    const state = await syncState(fourthIdentityId)
    expect(Number(state?.uidvalidity)).toBe(UIDVALIDITY)
    expect(Number(state?.last_uid)).toBe(1)
    expect(state).toMatchObject({consecutive_failures: 0, last_error_code: null})
  })

  it('fetches again when new mail arrives after a caught-up poll', async () => {
    const fourthIdentityId = `inmail-poll4-${suffix}`
    // uidNext advances past storedLastUid + 1: the fetch window is valid again.
    fake.messages = [
      {uid: 1, source: rawMail({messageId: '<caught-up@x>', subject: 'One', body: 'first'})},
      {uid: 2, source: rawMail({messageId: '<caught-up-2@x>', subject: 'Two', body: 'second'})},
    ]
    fake.fetchAfterCalls = 0
    const third = await poll(fourthIdentityId)
    expect(third).toMatchObject({imported: 1, deduped: 0, skipped: 0, lastUid: 2})
    expect(fake.fetchAfterCalls).toBe(1)
    expect(await sidecarCount(fourthIdentityId)).toBe(2)
    const state = await syncState(fourthIdentityId)
    expect(Number(state?.last_uid)).toBe(2)
    expect(state).toMatchObject({consecutive_failures: 0, last_error_code: null})
    await db.deleteFrom('greenfield_mail_messages').where('mail_identity_id', '=', fourthIdentityId).execute()
    await db.deleteFrom('greenfield_mail_sync_state').where('mail_identity_id', '=', fourthIdentityId).execute()
    await db.deleteFrom('greenfield_mailbox_credentials').where('mail_identity_id', '=', fourthIdentityId).execute()
    await db.deleteFrom('greenfield_mail_identities').where('mail_identity_id', '=', fourthIdentityId).execute()
  })

  it('threads a reply by References and falls back by subject + correspondent', async () => {
    fake.messages = [
      {uid: 2, source: rawMail({messageId: '<reply@x>', inReplyTo: '<first@x>', references: '<first@x>', subject: 'Re: Welcome', body: 'Replying'})},
      {uid: 3, source: rawMail({subject: 'Re: Welcome', body: 'No headers at all'})},
      {uid: 4, source: rawMail({subject: 'A different thread', body: 'Unrelated'})},
    ]
    const result = await poll(mailIdentityId)
    expect(result).toMatchObject({imported: 3, lastUid: 4})
    expect(await sidecarCount(mailIdentityId)).toBe(4)
    // UIDs 1–3 share one conversation; UID 4 starts a new one.
    expect(await conversationCountFor(mailIdentityId)).toBe(2)
    // The header-less "Re: Welcome" (UID 3) joins the Welcome thread; the
    // unrelated subject (UID 4) does not.
    const threads = await db
      .selectFrom('greenfield_mail_messages as mm')
      .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'mm.message_id')
      .select(['mm.imap_uid', 'cm.conversation_id'])
      .where('mm.mail_identity_id', '=', mailIdentityId)
      .orderBy('mm.imap_uid', 'asc')
      .execute()
    const byUid = new Map(threads.map(row => [Number(row.imap_uid), row.conversation_id]))
    expect(byUid.get(2)).toBe(byUid.get(1))
    expect(byUid.get(3)).toBe(byUid.get(1))
    expect(byUid.get(4)).not.toBe(byUid.get(1))
  })

  it('dedups a re-import by Message-ID after a UIDVALIDITY reset', async () => {
    fake.uidvalidity = 99999
    fake.messages = [
      {uid: 1, source: rawMail({messageId: '<first@x>', subject: 'Welcome', body: 'Hello Bob'})},
      {uid: 2, source: rawMail({messageId: '<reply@x>', subject: 'Re: Welcome', body: 'Replying'})},
    ]
    const result = await poll(mailIdentityId)
    expect(result).toMatchObject({imported: 0, deduped: 2, uidvalidityReset: true, lastUid: 2})
    expect(await sidecarCount(mailIdentityId)).toBe(4)
    const state = await syncState(mailIdentityId)
    expect(Number(state?.uidvalidity)).toBe(99999)
    expect(Number(state?.last_uid)).toBe(2)
    // The fake stays on the new epoch for the remaining tests; the stored
    // sync state follows it from the next poll on.
  })

  it('truncates the excerpt at 20k with a marker and keeps the full text', async () => {
    const longBody = 'x'.repeat(25_000)
    fake.messages = [{uid: 5, source: rawMail({messageId: '<long@x>', subject: 'Long', body: longBody})}]
    const result = await poll(mailIdentityId)
    expect(result).toMatchObject({imported: 1, lastUid: 5})
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .where('rfc822_message_id', '=', '<long@x>')
      .executeTakeFirst()
    const message = await db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('message_id', '=', sidecar!.message_id)
      .executeTakeFirst()
    expect(message!.body.length).toBeLessThanOrEqual(20_000)
    expect(message!.body).toContain('[message truncated — full text available]')
    expect(sidecar!.text_body_full!.trim().length).toBe(25_000)
  })

  it('caps attachments at 10, notes the rest, and stores bytes through the attachment platform', async () => {
    const attachments = Array.from({length: 12}, (_item, index) => ({
      filename: `file${index}.txt`,
      mimeType: 'text/plain',
      content: Buffer.from(`content ${index}`),
    }))
    fake.messages = [{uid: 6, source: rawMail({messageId: '<atts@x>', subject: 'Files', attachments})}]
    const result = await poll(mailIdentityId)
    expect(result).toMatchObject({imported: 1, lastUid: 6})
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .where('rfc822_message_id', '=', '<atts@x>')
      .executeTakeFirst()
    expect(sidecar?.has_attachments).toBe(true)
    const message = await db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('message_id', '=', sidecar!.message_id)
      .executeTakeFirst()
    expect(message!.body).toContain('[2 more attachments not imported]')
    const bindings = await db
      .selectFrom('greenfield_message_attachments')
      .selectAll()
      .where('message_id', '=', sidecar!.message_id)
      .orderBy('position', 'asc')
      .execute()
    expect(bindings).toHaveLength(10)
    expect(bindings.map(row => row.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    for (const binding of bindings) {
      const attachment = await db
        .selectFrom('attachments')
        .selectAll()
        .where('attachment_id', '=', binding.attachment_id)
        .executeTakeFirst()
      expect(attachment?.status).toBe('ready')
      expect(attachment?.storage_provider).toBe('filesystem')
      expect(attachment?.checksum).toBe(createHash('sha256').update(`content ${binding.position}`).digest('hex'))
      await expect(access(join(mediaRoot, 'attachments', attachment!.storage_key!))).resolves.toBeUndefined()
      expect(await readFile(join(mediaRoot, 'attachments', attachment!.storage_key!), 'utf8')).toBe(`content ${binding.position}`)
    }
  })

  it('imports an oversize message as headers + excerpt only', async () => {
    const big = Buffer.alloc(26 * 1024 * 1024, 'a')
    fake.messages = [
      {uid: 7, source: rawMail({messageId: '<big@x>', subject: 'Huge', attachments: [{filename: 'big.bin', mimeType: 'application/octet-stream', content: big}]})},
    ]
    const result = await poll(mailIdentityId)
    expect(result).toMatchObject({imported: 1, lastUid: 7})
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .where('rfc822_message_id', '=', '<big@x>')
      .executeTakeFirst()
    expect(sidecar?.has_attachments).toBe(true)
    const bindings = await db
      .selectFrom('greenfield_message_attachments')
      .selectAll()
      .where('message_id', '=', sidecar!.message_id)
      .execute()
    expect(bindings).toHaveLength(0)
    const message = await db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('message_id', '=', sidecar!.message_id)
      .executeTakeFirst()
    expect(message!.body).toContain('[message too large to import fully — attachments were not imported]')
  })

  it('routes spam-flagged mail to the spam folder', async () => {
    fake.messages = [{uid: 8, source: rawMail({messageId: '<spam@x>', subject: 'You won', spam: true, body: 'spammy'})}]
    const result = await poll(mailIdentityId)
    expect(result).toMatchObject({imported: 1, lastUid: 8})
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .where('rfc822_message_id', '=', '<spam@x>')
      .executeTakeFirst()
    const member = await db
      .selectFrom('greenfield_conversation_members')
      .selectAll()
      .where(
        'conversation_id',
        '=',
        (await db
          .selectFrom('greenfield_conversation_messages')
          .select('conversation_id')
          .where('message_id', '=', sidecar!.message_id)
          .executeTakeFirst())!.conversation_id,
      )
      .executeTakeFirst()
    expect(member?.inmail_folder).toBe('spam')
  })

  it('backs off after an auth failure and the sweeper honours the backoff', async () => {
    fake.authFails = true
    try {
      await poll(mailIdentityId)
      expect.unreachable('auth failure should throw')
    } catch (error) {
      expect(error).toBeInstanceOf(PermanentJobError)
      expect((error as PermanentJobError).code).toBe('MAIL_IMAP_AUTHENTICATION_FAILED')
    }
    const state = await syncState(mailIdentityId)
    expect(state?.consecutive_failures).toBe(1)
    expect(state?.last_error_code).toBe('MAIL_IMAP_AUTHENTICATION_FAILED')
    expect(state?.last_error_message).not.toContain(TEST_PASSWORD)
    fake.authFails = false

    // 60 s later the identity is still backed off (5 min after one failure);
    // 6 min later it is due again. The credential-less identity is skipped.
    const backedOff = await runInboundMailSweep(db, {now: new Date(NOW.getTime() + 60_000), random: () => 0.5})
    expect(backedOff.skippedNoCredential).toBe(1)
    expect(backedOff.queued).toBe(0)
    const due = await runInboundMailSweep(db, {now: new Date(NOW.getTime() + 6 * 60_000), random: () => 0.5})
    expect(due).toMatchObject({considered: 1, queued: 1, skippedNoCredential: 1})
    // A second sweep while the poll job is outstanding enqueues nothing.
    const again = await runInboundMailSweep(db, {now: new Date(NOW.getTime() + 6 * 60_000), random: () => 0.5})
    expect(again.queued).toBe(0)
    await db
      .deleteFrom('background_jobs')
      .where('job_type', '=', 'mail.inbound.poll')
      .where(sql<boolean>`payload->>'mailIdentityId' = ${mailIdentityId}`)
      .execute()
  })

  it('bounds a first poll to the most recent 100 messages and skips mail older than 30 days', async () => {
    // A fresh identity with no sync state: 120 messages waiting.
    await seedIdentity(`inmail-poll3-${suffix}`, `poll3${suffix}@modula.digital`, true, accountId3)
    const thirdIdentityId = `inmail-poll3-${suffix}`
    fake.messages = Array.from({length: 120}, (_item, index) => {
      const uid = index + 1
      // The newest message is 40 days old: inside the 100-window, outside 30 days.
      const date = uid === 120 ? 'Thu, 22 Oct 2026 10:00:00 +0000' : 'Tue, 01 Dec 2026 10:00:00 +0000'
      return {uid, source: rawMail({messageId: `<bulk-${uid}@x>`, subject: `Bulk ${uid}`, date, body: `message ${uid}`})}
    })
    const result = await poll(thirdIdentityId)
    expect(result).toMatchObject({imported: 99, skipped: 1, lastUid: 120})
    expect(await sidecarCount(thirdIdentityId)).toBe(99)
    const second = await poll(thirdIdentityId)
    expect(second).toMatchObject({imported: 0, deduped: 0, skipped: 0})
    expect(await sidecarCount(thirdIdentityId)).toBe(99)
    await db.deleteFrom('greenfield_mail_messages').where('mail_identity_id', '=', thirdIdentityId).execute()
    await db.deleteFrom('greenfield_mail_sync_state').where('mail_identity_id', '=', thirdIdentityId).execute()
    await db.deleteFrom('greenfield_mailbox_credentials').where('mail_identity_id', '=', thirdIdentityId).execute()
    await db.deleteFrom('greenfield_mail_identities').where('mail_identity_id', '=', thirdIdentityId).execute()
  })
})
