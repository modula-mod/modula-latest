import {createHash, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {MessagingFeaturesService} from '../src/domains/messaging/features4.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// In-Mail Phase 4 PR 5 (DESIGN.md §4.1/§4.4): the read surface. Thread and
// message DTOs carry `externalSender` (inbound mail only — internal and
// outbound send-as messages have a profile sender), `sendStatus`/`sendError`
// (send-as only), and `hasFullBody`; GET /v1/in-mail/:id returns the excerpt
// plus the attachment list, with `?fullBody=true` returning the complete
// plain text; folders/categories behave for external threads exactly as for
// internal ones. v1 renders plain text only — no HTML anywhere.
const TRUNCATION_MARKER = '[message truncated — full text available]'

/** The poller's excerpt rule (worker inbound-parse.ts buildExcerpt). */
function excerptFor(full: string): string {
  if (full.length <= 20_000) return full
  const room = 20_000 - TRUNCATION_MARKER.length - 1
  return `${full.slice(0, room).trimEnd()}\n${TRUNCATION_MARKER}`
}

describeIfDb('In-Mail read surface (API)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let uidCounter = 1000

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4034'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4034'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MESSAGING_INMAIL_FOLDERS_ENABLED = 'true'
    process.env.MODULA_MESSAGING_MARK_UNREAD_ENABLED = 'true'
    process.env.MODULA_MESSAGING_SCHEDULER_INTERVAL_MS = '0'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-inmail-read-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
    runSuffix = Date.now().toString(36)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  type User = {accountId: string; actorId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const verified = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken},
    })
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({
      method: 'GET',
      url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`},
    })
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, handle, accessToken}
  }

  async function authed(user: User, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }

  /** Activates the user's mail identity with a credential row (as PR 1 leaves it). */
  async function seedIdentity(user: User): Promise<string> {
    const address = `${user.handle}@modula.digital`
    const now = new Date()
    const existing = await db
      .selectFrom('greenfield_mail_identities')
      .select('mail_identity_id')
      .where('account_id', '=', user.accountId)
      .where('released_at', 'is', null)
      .executeTakeFirst()
    let mailIdentityId: string
    if (existing) {
      mailIdentityId = existing.mail_identity_id
      await db
        .updateTable('greenfield_mail_identities')
        .set({address, state: 'active', provider: 'hestia', provider_reference: `hestia:test:${user.handle}`, provisioned_at: now, activated_at: now, updated_at: now})
        .where('mail_identity_id', '=', mailIdentityId)
        .execute()
    } else {
      mailIdentityId = `inmail-read-${randomUUID()}`
      await db
        .insertInto('greenfield_mail_identities')
        .values({
          mail_identity_id: mailIdentityId,
          account_id: user.accountId,
          contact_identity_id: null,
          local_part: user.handle,
          domain: 'modula.digital',
          address,
          state: 'active',
          provider: 'hestia',
          provider_reference: `hestia:test:${user.handle}`,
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
          provisioned_at: now,
          activated_at: now,
          suspended_at: null,
          resumed_at: null,
          released_at: null,
          failed_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute()
    }
    await db
      .insertInto('greenfield_mailbox_credentials')
      .values({
        credential_id: `mailbox-cred-${randomUUID().replaceAll('-', '')}`,
        mail_identity_id: mailIdentityId,
        account_id: user.accountId,
        credential_kind: 'imap_smtp_password',
        secret_hash: createHash('sha256').update('test-password').digest('hex'),
        encrypted_secret: Buffer.from('test-ciphertext').toString('base64'),
        encryption_key_version: '1',
        created_at: now,
        rotated_at: null,
        revoked_at: null,
      })
      .execute()
    return mailIdentityId
  }

  /**
   * Seeds an inbound thread exactly as the poller (PR 3) writes it: one
   * member (the owner), a NULL-sender message row, and a mail sidecar.
   */
  async function seedInbound(
    user: User,
    mailIdentityId: string,
    opts: {from: string; displayName: string | null; subject: string; fullBody: string; folder?: string; withAttachment?: boolean},
  ): Promise<{threadId: string; messageId: string}> {
    const threadId = randomUUID()
    const messageId = randomUUID()
    const now = new Date()
    const folder = opts.folder ?? 'inbox'
    await db
      .insertInto('greenfield_conversations')
      .values({conversation_id: threadId, kind: 'inmail', subject: opts.subject, title: null, description: null, direct_key: null, created_by_actor_id: user.actorId, created_at: now, updated_at: now, last_message_at: now})
      .execute()
    await db
      .insertInto('greenfield_conversation_members')
      .values({conversation_id: threadId, actor_id: user.actorId, state: 'active', last_read_at: null, joined_at: now, updated_at: now, inmail_folder: folder})
      .execute()
    await db
      .insertInto('greenfield_conversation_messages')
      .values({
        message_id: messageId,
        conversation_id: threadId,
        sender_actor_id: null,
        sender_mail_address: opts.from,
        send_status: null,
        send_error: null,
        subject: opts.subject,
        body: excerptFor(opts.fullBody),
        created_at: now,
        reply_to_message_id: null,
        message_kind: 'text',
        client_message_id: null,
      })
      .execute()
    await db
      .insertInto('greenfield_mail_messages')
      .values({
        message_id: messageId,
        mail_identity_id: mailIdentityId,
        direction: 'inbound',
        rfc822_message_id: `<seed-${messageId}@example.com>`,
        in_reply_to: null,
        references_header: null,
        thread_root_message_id: `<seed-${messageId}@example.com>`,
        from_address: opts.from,
        from_display_name: opts.displayName,
        to_addresses: [`${user.handle}@modula.digital`],
        cc_addresses: [],
        subject_raw: opts.subject,
        text_body_full: opts.fullBody,
        html_body_sanitized: null,
        has_attachments: Boolean(opts.withAttachment),
        imap_uidvalidity: 12345,
        imap_uid: uidCounter++,
        imap_folder: 'INBOX',
        received_at: now,
      })
      .execute()
    if (opts.withAttachment) {
      const attachmentId = `att-${randomUUID()}`
      await db
        .insertInto('attachments')
        .values({
          attachment_id: attachmentId,
          owner_account_id: user.accountId,
          kind: 'image',
          mime_type: 'image/png',
          original_filename: 'photo.png',
          byte_size: '1234',
          checksum: 'deadbeef',
          storage_key: `test/${attachmentId}`,
          storage_provider: 'filesystem',
          status: 'ready',
          width: 800,
          height: 600,
          duration_seconds: null,
          page_count: null,
          thumbnail_key: null,
          preview_key: null,
          metadata: '{}',
          attached_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute()
      await db
        .insertInto('greenfield_message_attachments')
        .values({message_id: messageId, attachment_id: attachmentId, position: 0, duration_ms: null, waveform: null, created_at: now})
        .execute()
    }
    return {threadId, messageId}
  }

  /**
   * Seeds an own send-as follow-up on a seeded thread, as
   * replyExternalInMail writes it: an own-actor message row (later than
   * the inbound one) plus the outbound sidecar, and the conversation's
   * last_message_at moved forward.
   */
  async function seedOwnSend(
    user: User,
    mailIdentityId: string,
    threadId: string,
    opts: {to: string; subject: string; body: string},
  ): Promise<{messageId: string}> {
    const messageId = randomUUID()
    const at = new Date(Date.now() + 5000)
    await db
      .insertInto('greenfield_conversation_messages')
      .values({
        message_id: messageId,
        conversation_id: threadId,
        sender_actor_id: user.actorId,
        sender_mail_address: null,
        send_status: 'queued',
        send_error: null,
        subject: opts.subject,
        body: opts.body,
        created_at: at,
        reply_to_message_id: null,
        message_kind: 'text',
        client_message_id: null,
      })
      .execute()
    await db
      .insertInto('greenfield_mail_messages')
      .values({
        message_id: messageId,
        mail_identity_id: mailIdentityId,
        direction: 'outbound',
        rfc822_message_id: null,
        in_reply_to: null,
        references_header: null,
        thread_root_message_id: null,
        from_address: `${user.handle}@modula.digital`,
        from_display_name: 'InMail Read Alpha',
        to_addresses: [opts.to],
        cc_addresses: [],
        subject_raw: opts.subject,
        text_body_full: opts.body,
        html_body_sanitized: null,
        has_attachments: false,
        imap_uidvalidity: null,
        imap_uid: null,
        imap_folder: 'INBOX',
        received_at: null,
      })
      .execute()
    await db
      .updateTable('greenfield_conversations')
      .set({last_message_at: at, updated_at: at})
      .where('conversation_id', '=', threadId)
      .execute()
    return {messageId}
  }

  let pool: Record<string, User> | null = null
  let identityId = ''
  async function users() {
    if (!pool) {
      const alpha = await createVerifiedUser(`imra${runSuffix}`.slice(0, 20), 'InMail Read Alpha')
      const beta = await createVerifiedUser(`imrb${runSuffix}`.slice(0, 20), 'InMail Read Beta')
      pool = {alpha, beta}
      identityId = await seedIdentity(alpha)
    }
    return pool
  }

  it('inbound message carries externalSender, a null sender id, and no send status', async () => {
    const {alpha} = await users()
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'alice@example.com',
      displayName: 'Alice Example',
      subject: 'Hello from outside',
      fullBody: 'Hello from outside, short and sweet.',
    })
    // Unread before the read…
    const inbox = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data
    const listed = inbox.items.find((t: {id: string}) => t.id === threadId)
    expect(listed).toMatchObject({folder: 'inbox', category: 'primary', unread: true})
    expect(listed.externalSender).toEqual({address: 'alice@example.com', displayName: 'Alice Example'})
    expect(listed.sendStatus).toBeUndefined()
    expect(listed.hasFullBody).toBe(false)

    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.statusCode).toBe(200)
    const data = fetched.json().data
    expect(data.thread).toMatchObject({folder: 'inbox', category: 'primary'})
    expect(data.thread.externalSender).toEqual({address: 'alice@example.com', displayName: 'Alice Example'})
    expect(data.thread.sendStatus).toBeUndefined()
    expect(data.thread.hasFullBody).toBe(false)
    expect(data.messages).toHaveLength(1)
    const message = data.messages[0]
    expect(message.externalSender).toEqual({address: 'alice@example.com', displayName: 'Alice Example'})
    expect(message.sender.id).toBeNull()
    expect(message.sender.displayName).toBe('Alice Example')
    expect(message.body).toBe('Hello from outside, short and sweet.')
    expect(message.sendStatus).toBeUndefined()
    expect(message.sendError).toBeUndefined()
    expect(message.hasFullBody).toBe(false)
    expect(message.fullBody).toBeUndefined()
    expect(message.attachments).toEqual([])
    // …and read after it.
    const inboxAfter = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data
    expect(inboxAfter.items.find((t: {id: string}) => t.id === threadId).unread).toBe(false)
  })

  it('internal message has a null externalSender and a profile sender', async () => {
    const {alpha, beta} = await users()
    const sent = await authed(alpha, 'POST', '/v1/in-mail', {to: beta.handle, subject: 'Internal hello', body: 'Hi beta'})
    expect(sent.statusCode).toBe(201)
    const threadId = sent.json().data.thread.id as string
    const fetched = await authed(beta, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.statusCode).toBe(200)
    const data = fetched.json().data
    expect(data.thread.externalSender).toBeNull()
    expect(data.thread.hasFullBody).toBe(false)
    const message = data.messages[0]
    expect(message.externalSender).toBeNull()
    expect(message.sender.id).toBe(alpha.actorId)
    expect(message.sender.displayName).toBe('InMail Read Alpha')
    expect(message.sendStatus).toBeUndefined()
    expect(message.hasFullBody).toBe(false)
  })

  it('send-as message carries sendStatus/sendError and a profile sender', async () => {
    const {alpha} = await users()
    const res = await authed(alpha, 'POST', '/v1/in-mail', {
      to: 'friend@example.com',
      subject: 'Hello outside',
      body: 'Hi from In-Mail',
    })
    expect(res.statusCode).toBe(201)
    const threadId = res.json().data.thread.id as string
    expect(res.json().data.thread).toMatchObject({folder: 'sent'})
    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.statusCode).toBe(200)
    const data = fetched.json().data
    expect(data.thread).toMatchObject({folder: 'sent', sendStatus: 'queued', sendError: null})
    expect(data.thread.externalSender).toBeNull()
    expect(data.thread.hasFullBody).toBe(false)
    const message = data.messages[0]
    expect(message.sendStatus).toBe('queued')
    expect(message.sendError).toBeNull()
    expect(message.externalSender).toBeNull()
    expect(message.sender.id).toBe(alpha.actorId)
    expect(message.hasFullBody).toBe(false)
    // A failed send surfaces the same way (worker-side flip, no SMTP here).
    const row = await db
      .selectFrom('greenfield_conversation_messages')
      .select('message_id')
      .where('conversation_id', '=', threadId)
      .executeTakeFirstOrThrow()
    await db
      .updateTable('greenfield_conversation_messages')
      .set({send_status: 'failed', send_error: 'Recipient rejected'})
      .where('message_id', '=', row.message_id)
      .execute()
    const failed = (await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)).json().data
    expect(failed.messages[0]).toMatchObject({sendStatus: 'failed', sendError: 'Recipient rejected'})
    expect(failed.thread).toMatchObject({sendStatus: 'failed', sendError: 'Recipient rejected'})
  })

  it('truncated inbound message reports hasFullBody and fullBody returns the complete text', async () => {
    const {alpha} = await users()
    const fullBody = 'x'.repeat(21_000)
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'long@example.com',
      displayName: null,
      subject: 'A very long letter',
      fullBody,
    })
    // No display name: the sender slot falls back to the address.
    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.statusCode).toBe(200)
    const data = fetched.json().data
    expect(data.thread.hasFullBody).toBe(true)
    expect(data.thread.externalSender).toEqual({address: 'long@example.com', displayName: null})
    const message = data.messages[0]
    expect(message.hasFullBody).toBe(true)
    expect(message.body.length).toBeLessThanOrEqual(20_000)
    expect(message.body.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(message.fullBody).toBeUndefined()
    expect(message.sender.displayName).toBe('long@example.com')
    // Plain text only: the sidecar never carries sanitised HTML.
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .select('html_body_sanitized')
      .where('message_id', '=', message.id)
      .executeTakeFirstOrThrow()
    expect(sidecar.html_body_sanitized).toBeNull()
    // The full body is opt-in, and the excerpt stays the excerpt.
    const full = await authed(alpha, 'GET', `/v1/in-mail/${threadId}?fullBody=true`)
    expect(full.statusCode).toBe(200)
    const fullMessage = full.json().data.messages[0]
    expect(fullMessage.body).toBe(message.body)
    expect(fullMessage.fullBody).toBe(fullBody)
    expect(fullMessage.fullBody.length).toBe(21_000)
  })

  it('folders and categories behave for external threads exactly as for internal ones', async () => {
    const {alpha} = await users()
    const inboxThread = await seedInbound(alpha, identityId, {
      from: 'news@example.com',
      displayName: 'Newsletter',
      subject: 'Inbox external',
      fullBody: 'Inbox mail.',
    })
    const spamThread = await seedInbound(alpha, identityId, {
      from: 'spam@example.com',
      displayName: 'Spammy',
      subject: 'Spam external',
      fullBody: 'Spam mail.',
      folder: 'spam',
    })
    const sent = await authed(alpha, 'POST', '/v1/in-mail', {to: 'friend@example.com', subject: 'Sent external', body: 'Sent mail.'})
    expect(sent.statusCode).toBe(201)
    const sentId = sent.json().data.thread.id as string

    const ids = async (url: string) => (await authed(alpha, 'GET', url)).json().data.items.map((t: {id: string}) => t.id) as string[]
    expect(await ids('/v1/in-mail?folder=inbox')).toContain(inboxThread.threadId)
    expect(await ids('/v1/in-mail?folder=inbox')).not.toContain(spamThread.threadId)
    expect(await ids('/v1/in-mail?folder=inbox&category=primary')).toContain(inboxThread.threadId)
    expect(await ids('/v1/in-mail?folder=spam')).toContain(spamThread.threadId)
    expect(await ids('/v1/in-mail?folder=spam')).not.toContain(inboxThread.threadId)
    expect(await ids('/v1/in-mail?folder=sent')).toContain(sentId)
    expect(await ids('/v1/in-mail?folder=sent')).not.toContain(inboxThread.threadId)
    // All Mail holds inbox + sent, never spam.
    const all = await ids('/v1/in-mail?folder=all')
    expect(all).toContain(inboxThread.threadId)
    expect(all).toContain(sentId)
    expect(all).not.toContain(spamThread.threadId)

    // Trash, archive, Important, and a custom folder, on the external thread.
    const trashed = await authed(alpha, 'POST', `/v1/in-mail/${inboxThread.threadId}/move`, {folder: 'trash'})
    expect(trashed.statusCode).toBe(200)
    expect(trashed.json().data.trashedAt).not.toBeNull()
    expect(await ids('/v1/in-mail?folder=trash')).toContain(inboxThread.threadId)
    expect(await ids('/v1/in-mail?folder=inbox')).not.toContain(inboxThread.threadId)
    const restored = await authed(alpha, 'POST', `/v1/in-mail/${inboxThread.threadId}/move`, {folder: 'inbox'})
    expect(restored.json().data.trashedAt).toBeNull()
    const flagged = await authed(alpha, 'POST', `/v1/in-mail/${inboxThread.threadId}/important`, {important: true})
    expect(flagged.statusCode).toBe(200)
    expect(await ids('/v1/in-mail?important=true')).toContain(inboxThread.threadId)
    const archived = await authed(alpha, 'POST', `/v1/in-mail/${inboxThread.threadId}/move`, {folder: 'archive'})
    expect(archived.json().data).toMatchObject({folder: 'archive'})
    expect(await ids('/v1/in-mail?folder=archive')).toContain(inboxThread.threadId)
    expect(await ids('/v1/in-mail?important=true')).toContain(inboxThread.threadId)
    await authed(alpha, 'POST', `/v1/in-mail/${inboxThread.threadId}/move`, {folder: 'inbox'})
    const folder = (await authed(alpha, 'POST', '/v1/in-mail/folders', {name: 'Read Later', colour: '#336699'})).json().data.folder
    const moved = await authed(alpha, 'POST', `/v1/in-mail/${inboxThread.threadId}/move`, {folder: folder.id})
    expect(moved.statusCode).toBe(200)
    expect(await ids(`/v1/in-mail?folder=${folder.id}`)).toContain(inboxThread.threadId)
    expect(await ids('/v1/in-mail?folder=inbox')).not.toContain(inboxThread.threadId)
  })

  it('GET /v1/in-mail/:id returns the attachment list for an inbound message', async () => {
    const {alpha} = await users()
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'photos@example.com',
      displayName: 'Photo Sender',
      subject: 'A photo for you',
      fullBody: 'See attached.',
      withAttachment: true,
    })
    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.statusCode).toBe(200)
    const message = fetched.json().data.messages[0]
    expect(message.attachments).toHaveLength(1)
    expect(message.attachments[0]).toMatchObject({kind: 'image', mimeType: 'image/png', byteSize: 1234})
    expect(message.attachments[0].url).toContain('/v1/attachments/')
    expect(message.hasFullBody).toBe(false)
  })

  it('B1: last message own-send on an external thread keeps the external sender (Testing again)', async () => {
    const {alpha} = await users()
    // The live "Testing again" thread shape: inbound from
    // msjoy.andre@gmail.com, then the owner's own sends on top.
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'msjoy.andre@gmail.com',
      displayName: null,
      subject: 'Testing again',
      fullBody: 'Hi',
    })
    const listedBefore = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedBefore.externalSender).toEqual({address: 'msjoy.andre@gmail.com', displayName: null})
    expect(listedBefore.participants).toEqual([])
    expect(listedBefore.hasAttachments).toBe(false)

    await seedOwnSend(alpha, identityId, threadId, {
      to: 'msjoy.andre@gmail.com',
      subject: 'Re: Testing again',
      body: 'Hi again',
    })
    // List: the external sender survives the own-send; the preview is the
    // own-send body; the thread still has no participants.
    const listed = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listed.externalSender).toEqual({address: 'msjoy.andre@gmail.com', displayName: null})
    expect(listed.participants).toEqual([])
    expect(listed.preview).toBe('Hi again')
    expect(listed.sendStatus).toBe('queued')
    expect(listed.hasAttachments).toBe(false)
    // Thread DTO: same sender, no "Participants unavailable" fallback data.
    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.thread.externalSender).toEqual({address: 'msjoy.andre@gmail.com', displayName: null})
    expect(fetched.json().data.thread.participants).toEqual([])
    expect(fetched.json().data.thread.hasAttachments).toBe(false)
    // The message-level DTOs are unchanged: the inbound message still
    // carries the sender, the own-send still carries the profile sender.
    const messages = fetched.json().data.messages as Array<{externalSender: unknown; sender: {id: string | null}}>
    expect(messages).toHaveLength(2)
    expect(messages[0]?.externalSender).toEqual({address: 'msjoy.andre@gmail.com', displayName: null})
    expect(messages[0]?.sender.id).toBeNull()
    expect(messages[1]?.externalSender).toBeNull()
    expect(messages[1]?.sender.id).toBe(alpha.actorId)
  })

  it('B1: hasAttachments is thread-level — an attachment on an older message still shows', async () => {
    const {alpha} = await users()
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'alice@example.com',
      displayName: 'Alice Example',
      subject: 'With attachment',
      fullBody: 'See attached.',
      withAttachment: true,
    })
    await seedOwnSend(alpha, identityId, threadId, {
      to: 'alice@example.com',
      subject: 'Re: With attachment',
      body: 'Got it, thanks',
    })
    const listed = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    // The latest message has no attachment; the thread still does.
    expect(listed.externalSender).toEqual({address: 'alice@example.com', displayName: 'Alice Example'})
    expect(listed.hasAttachments).toBe(true)
    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.json().data.thread.externalSender).toEqual({address: 'alice@example.com', displayName: 'Alice Example'})
    expect(fetched.json().data.thread.hasAttachments).toBe(true)
  })

  it('B1: internal thread stays null with its participants and no attachments', async () => {
    const {alpha, beta} = await users()
    const sent = await authed(alpha, 'POST', '/v1/in-mail', {to: beta.handle, subject: 'Internal B1', body: 'Hi beta'})
    expect(sent.statusCode).toBe(201)
    const threadId = sent.json().data.thread.id as string
    const listed = (await authed(alpha, 'GET', '/v1/in-mail?folder=sent')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listed.externalSender).toBeNull()
    expect(listed.participants).toHaveLength(1)
    expect(listed.participants[0].displayName).toBe('InMail Read Beta')
    expect(listed.hasAttachments).toBe(false)
    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.json().data.thread.externalSender).toBeNull()
    expect(fetched.json().data.thread.participants).toHaveLength(1)
    expect(fetched.json().data.thread.hasAttachments).toBe(false)
  })

  it('previews() renders the external sender, not Member', async () => {
    const {alpha, beta} = await users()
    const {messageId: externalId} = await seedInbound(alpha, identityId, {
      from: 'pinned@example.com',
      displayName: 'Pinned Sender',
      subject: 'Pinned external',
      fullBody: 'Pin me.',
    })
    // A real internal message for the control case.
    const sent = await authed(alpha, 'POST', '/v1/in-mail', {to: beta.handle, subject: 'Control', body: 'Control body'})
    const internalId = (await db
      .selectFrom('greenfield_conversation_messages')
      .select('message_id')
      .where('conversation_id', '=', sent.json().data.thread.id)
      .executeTakeFirstOrThrow()).message_id
    const features = new MessagingFeaturesService(db)
    const previews = await (
      features as unknown as {
        previews: (
          viewer: string,
          rows: {message_id: string; conversation_id: string; body: string; message_kind: string; created_at: Date; sender_actor_id: string | null; sender_mail_address?: string | null}[],
        ) => Promise<Map<string, {sender: {id: string | null; displayName: string}; externalSender?: {address: string; displayName: string | null} | null}>>
      }
    ).previews(alpha.actorId, [
      {message_id: externalId, conversation_id: 'inmail', body: 'Pin me.', message_kind: 'text', created_at: new Date(), sender_actor_id: null, sender_mail_address: 'pinned@example.com'},
      {message_id: internalId, conversation_id: 'inmail', body: 'Control body', message_kind: 'text', created_at: new Date(), sender_actor_id: alpha.actorId},
    ])
    const external = previews.get(externalId)!
    expect(external.sender.id).toBeNull()
    expect(external.sender.displayName).toBe('Pinned Sender')
    expect(external.externalSender).toEqual({address: 'pinned@example.com', displayName: 'Pinned Sender'})
    const internal = previews.get(internalId)!
    expect(internal.sender.id).toBe(alpha.actorId)
    expect(internal.sender.displayName).toBe('InMail Read Alpha')
    expect(internal.externalSender).toBeNull()
  })

  it('A12: POST /v1/in-mail/:id/read marks an In-Mail thread read', async () => {
    const {alpha, beta} = await users()
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'read@example.com',
      displayName: 'Read Me',
      subject: 'Please read me',
      fullBody: 'Unread mail.',
    })
    const listedBefore = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedBefore).toMatchObject({unread: true, markedUnread: false})
    // A stranger gets a 404, never a confirmation the thread exists.
    expect((await authed(beta, 'POST', `/v1/in-mail/${threadId}/read`)).statusCode).toBe(404)
    // A chat conversation id is not an In-Mail thread.
    const chat = await authed(alpha, 'POST', '/v1/conversations', {handle: beta.handle})
    expect(chat.statusCode).toBe(201)
    expect((await authed(alpha, 'POST', `/v1/in-mail/${chat.json().data.conversation.id}/read`)).statusCode).toBe(404)
    // The generic chat route stays chat-scoped: it still 404s for In-Mail.
    expect((await authed(alpha, 'POST', `/v1/conversations/${threadId}/read`)).statusCode).toBe(404)

    const marked = await authed(alpha, 'POST', `/v1/in-mail/${threadId}/read`)
    expect(marked.statusCode).toBe(200)
    expect(marked.json().data).toMatchObject({ok: true})
    const listedAfter = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedAfter).toMatchObject({unread: false, markedUnread: false})
  })

  it('A12: POST /v1/in-mail/:id/unread marks a thread unread; list, ?unread= filter and folder counts follow it', async () => {
    const {alpha, beta} = await users()
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'mark@example.com',
      displayName: 'Mark Me',
      subject: 'Please mark me',
      fullBody: 'Mark me unread.',
    })
    const inboxUnread = async () =>
      (await authed(alpha, 'GET', '/v1/in-mail/folders')).json().data.system.find((f: {id: string}) => f.id === 'inbox').unread as number
    const unreadBefore = await inboxUnread()
    // Read it first, so the only unread signal left is the manual mark.
    expect((await authed(alpha, 'POST', `/v1/in-mail/${threadId}/read`)).statusCode).toBe(200)
    const listedRead = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedRead).toMatchObject({unread: false, markedUnread: false})

    // A stranger gets a 404; a non-boolean body is a validation error.
    expect((await authed(beta, 'POST', `/v1/in-mail/${threadId}/unread`, {})).statusCode).toBe(404)
    expect((await authed(alpha, 'POST', `/v1/in-mail/${threadId}/unread`, {unread: 'yes'})).statusCode).toBe(400)

    const marked = await authed(alpha, 'POST', `/v1/in-mail/${threadId}/unread`, {})
    expect(marked.statusCode).toBe(200)
    expect(marked.json().data).toMatchObject({markedUnread: true})
    const listed = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listed).toMatchObject({unread: true, markedUnread: true})
    // The ?unread= filter and the folder badge count see the mark too.
    const unreadIds = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox&unread=true')).json().data.items.map(
      (t: {id: string}) => t.id,
    ) as string[]
    expect(unreadIds).toContain(threadId)
    expect(await inboxUnread()).toBe(unreadBefore)

    // {"unread": false} clears the marker, and so does POST /read.
    const cleared = await authed(alpha, 'POST', `/v1/in-mail/${threadId}/unread`, {unread: false})
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json().data).toMatchObject({markedUnread: false})
    const listedCleared = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedCleared).toMatchObject({unread: false, markedUnread: false})
    const unreadIdsAfter = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox&unread=true')).json().data.items.map(
      (t: {id: string}) => t.id,
    ) as string[]
    expect(unreadIdsAfter).not.toContain(threadId)
    expect(await inboxUnread()).toBe(unreadBefore - 1)
    await authed(alpha, 'POST', `/v1/in-mail/${threadId}/unread`, {})
    expect((await authed(alpha, 'POST', `/v1/in-mail/${threadId}/read`)).statusCode).toBe(200)
    const listedReread = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedReread).toMatchObject({unread: false, markedUnread: false})
  })

  it('A12: opening a thread (GET /v1/in-mail/:id) clears a manual unread mark', async () => {
    const {alpha} = await users()
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'open@example.com',
      displayName: 'Open Me',
      subject: 'Please open me',
      fullBody: 'Open me.',
    })
    await authed(alpha, 'POST', `/v1/in-mail/${threadId}/read`)
    await authed(alpha, 'POST', `/v1/in-mail/${threadId}/unread`, {})
    const listedMarked = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedMarked).toMatchObject({unread: true, markedUnread: true})
    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${threadId}`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.thread).toMatchObject({unread: false, markedUnread: false})
    const listedAfter = (await authed(alpha, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.find(
      (t: {id: string}) => t.id === threadId,
    )
    expect(listedAfter).toMatchObject({unread: false, markedUnread: false})
  })

  it('searches external sender address and display name, and words past the excerpt', async () => {
    const {alpha} = await users()
    const token = `Q${runSuffix}`
    const {threadId} = await seedInbound(alpha, identityId, {
      from: 'searchable@example.com',
      displayName: 'Searchable Sender',
      subject: `External ${token}`,
      fullBody: `The quick brown fox. ${'filler '.repeat(6000)}Hidden tail ${token}.`,
    })
    // Address fragment and display-name fragment both find the thread.
    const byAddress = (await authed(alpha, 'GET', `/v1/in-mail?q=${encodeURIComponent('searchable@example')}`)).json().data
    expect(byAddress.items.map((t: any) => t.id)).toContain(threadId)
    const byName = (await authed(alpha, 'GET', `/v1/in-mail?q=${encodeURIComponent('Searchable Sender')}`)).json().data
    expect(byName.items.map((t: any) => t.id)).toContain(threadId)
    // The token sits past the 20k excerpt, so only the sidecar full text matches it.
    const byTail = (await authed(alpha, 'GET', `/v1/in-mail?q=${encodeURIComponent(`tail ${token}`)}`)).json().data
    expect(byTail.items.map((t: any) => t.id)).toContain(threadId)
    // A token from no thread matches nothing here.
    expect((await authed(alpha, 'GET', `/v1/in-mail?q=${encodeURIComponent(`nomatch ${token}`)}`)).json().data.items.map((t: any) => t.id)).not.toContain(threadId)
  })
})
