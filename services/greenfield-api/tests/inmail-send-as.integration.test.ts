import {createHash, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

// In-Mail Phase 4 PR 4 (DESIGN.md §3/§5): send-as from the user's own
// mailbox. The worker never runs here — these tests prove the API side:
// external compose queues the send job in the same transaction as the
// message, a crafted From is ignored, a missing credential fails fast
// with 409 + a rotate-repair job, and the v1 caps are enforced.

describeIfDb('In-Mail send-as (API)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4033'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4033'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MESSAGING_SCHEDULER_INTERVAL_MS = '0'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-inmail-send-as-${process.pid}`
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

  /** Activates the user's mail identity (provisioning may have left it pending/queued). */
  async function seedIdentity(user: User, withCredential: boolean): Promise<string> {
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
      mailIdentityId = `inmail-send-${randomUUID()}`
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
    if (withCredential) {
      await db
        .insertInto('greenfield_mailbox_credentials')
        .values({
          credential_id: `mailbox-cred-${randomUUID().replaceAll('-', '')}`,
          mail_identity_id: mailIdentityId,
          account_id: user.accountId,
          credential_kind: 'imap_smtp_password',
          secret_hash: createHash('sha256').update('test-password').digest('hex'),
          encrypted_secret: Buffer.from('test-ciphertext-not-a-real-secret'),
          encryption_key_version: '1',
          created_at: now,
          rotated_at: null,
          revoked_at: null,
        })
        .execute()
    }
    return mailIdentityId
  }

  async function seedSentJobs(accountId: string, count: number): Promise<void> {
    const now = new Date()
    for (let i = 0; i < count; i += 1) {
      await db
        .insertInto('greenfield_mail_jobs')
        .values({
          mail_job_id: `mail-${randomUUID()}`,
          template_id: 'inmail-send',
          recipient_account_id: null,
          recipient_address: 'friend@example.com',
          recipient_hash: createHash('sha256').update('friend@example.com').digest('hex'),
          recipient_domain: 'example.com',
          recipient_safe: 'fr***@example.com',
          locale: 'en',
          variables: jsonb({}),
          subject: 'seeded',
          text_body: 'seeded',
          html_body: '',
          status: 'sent',
          attempt_count: 1,
          maximum_attempts: 4,
          provider_message_id: `<seed-${i}@modula.digital>`,
          failure_category: null,
          failure_message: null,
          correlation_id: null,
          sender_account_id: accountId,
          sender_mail_identity_id: null,
          inmail_conversation_id: null,
          inmail_message_id: null,
          available_at: now,
          queued_at: now,
          sending_at: now,
          sent_at: now,
          failed_at: null,
          dead_lettered_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute()
    }
  }

  async function rotateJobsFor(mailIdentityId: string): Promise<number> {
    const rows = await db
      .selectFrom('background_jobs')
      .select('id')
      .where('job_type', '=', 'mail.identity.rotate-credential')
      .where(sql`payload->>'mailIdentityId'`, '=', mailIdentityId)
      .execute()
    return rows.length
  }

  async function sendJobsFor(accountId: string): Promise<number> {
    const rows = await db
      .selectFrom('greenfield_mail_jobs')
      .select('mail_job_id')
      .where('sender_account_id', '=', accountId)
      .where('template_id', '=', 'inmail-send')
      .execute()
    return rows.length
  }

  let pool: Record<string, User> | null = null
  async function users() {
    if (!pool) {
      const alpha = await createVerifiedUser(`imsa${runSuffix}`.slice(0, 20), 'InMail Send Alpha')
      const beta = await createVerifiedUser(`imsb${runSuffix}`.slice(0, 20), 'InMail Send Beta')
      const delta = await createVerifiedUser(`imsd${runSuffix}`.slice(0, 20), 'InMail Send Delta')
      pool = {alpha, beta, delta}
      await seedIdentity(alpha, true)
      await seedIdentity(beta, true)
      await seedIdentity(delta, true)
    }
    return pool
  }

  it('external compose queues a send-as job in the same transaction as the message', async () => {
    const {alpha} = await users()
    const before = await sendJobsFor(alpha.accountId)
    const res = await authed(alpha, 'POST', '/v1/in-mail', {
      to: 'friend@example.com',
      cc: ['other@example.org'],
      subject: 'Hello outside',
      body: 'Hi from In-Mail',
    })
    expect(res.statusCode).toBe(201)
    const thread = res.json().data.thread as {id: string; folder: string}
    expect(thread.folder).toBe('sent')
    expect(await sendJobsFor(alpha.accountId)).toBe(before + 1)

    const fetched = await authed(alpha, 'GET', `/v1/in-mail/${thread.id}`)
    expect(fetched.statusCode).toBe(200)
    const messages = fetched.json().data.messages as Array<{sendStatus?: string; sendError?: string | null}>
    expect(messages).toHaveLength(1)
    expect(messages[0]?.sendStatus).toBe('queued')
    expect(messages[0]?.sendError).toBeNull()

    const message = await db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('conversation_id', '=', thread.id)
      .executeTakeFirstOrThrow()
    expect(message.send_status).toBe('queued')
    expect(message.sender_actor_id).toBe(alpha.actorId)
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('message_id', '=', message.message_id)
      .executeTakeFirstOrThrow()
    expect(sidecar).toMatchObject({
      direction: 'outbound',
      from_address: `${alpha.handle}@modula.digital`,
      rfc822_message_id: null,
    })
    expect(sidecar.to_addresses).toEqual(['friend@example.com'])
    expect(sidecar.cc_addresses).toEqual(['other@example.org'])
    const job = await db
      .selectFrom('greenfield_mail_jobs')
      .selectAll()
      .where('inmail_message_id', '=', message.message_id)
      .executeTakeFirstOrThrow()
    expect(job.template_id).toBe('inmail-send')
    expect(job.status).toBe('queued')
    expect(job.sender_account_id).toBe(alpha.accountId)
    expect(job.sender_mail_identity_id).not.toBeNull()
    const bg = await db
      .selectFrom('background_jobs')
      .selectAll()
      .where('job_type', '=', 'mail.deliver')
      .where(sql`payload->>'mailJobId'`, '=', job.mail_job_id)
      .executeTakeFirst()
    expect(bg).not.toBeUndefined()
    // Exactly one member (the owner) — external correspondents are never members.
    const members = await db
      .selectFrom('greenfield_conversation_members')
      .select('actor_id')
      .where('conversation_id', '=', thread.id)
      .execute()
    expect(members.map(row => row.actor_id)).toEqual([alpha.actorId])
  })

  it('a crafted From/sender is ignored — the identity address is forced', async () => {
    const {alpha} = await users()
    const res = await authed(alpha, 'POST', '/v1/in-mail', {
      to: 'friend@example.com',
      from: 'boss@evil.example',
      sender: 'victim@modula.digital',
      subject: 'Spoof attempt',
      body: 'Do not trust the From I sent',
    })
    expect(res.statusCode).toBe(201)
    const thread = res.json().data.thread as {id: string}
    const message = await db
      .selectFrom('greenfield_conversation_messages')
      .select('message_id')
      .where('conversation_id', '=', thread.id)
      .executeTakeFirstOrThrow()
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('message_id', '=', message.message_id)
      .executeTakeFirstOrThrow()
    expect(sidecar.from_address).toBe(`${alpha.handle}@modula.digital`)
    expect(sidecar.from_address).not.toBe('boss@evil.example')
    const job = await db
      .selectFrom('greenfield_mail_jobs')
      .selectAll()
      .where('inmail_message_id', '=', message.message_id)
      .executeTakeFirstOrThrow()
    expect(job.recipient_address).toBe('friend@example.com')
  })

  it('missing credential fails fast with 409 + a rotate job, and sends nothing', async () => {
    const {beta} = await users()
    // Beta has an active identity; revoke the credential path by removing
    // the credential row (the API only checks existence, never decrypts).
    const identity = await db
      .selectFrom('greenfield_mail_identities')
      .select('mail_identity_id')
      .where('account_id', '=', beta.accountId)
      .where('released_at', 'is', null)
      .executeTakeFirstOrThrow()
    await db.deleteFrom('greenfield_mailbox_credentials').where('mail_identity_id', '=', identity.mail_identity_id).execute()
    const beforeJobs = await sendJobsFor(beta.accountId)
    const res = await authed(beta, 'POST', '/v1/in-mail', {
      to: 'friend@example.com',
      subject: 'No credential',
      body: 'This must not send',
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('MAILBOX_CREDENTIAL_UNAVAILABLE')
    expect(res.json().error.message).not.toMatch(/password|secret|credential value/i)
    expect(await rotateJobsFor(identity.mail_identity_id)).toBeGreaterThanOrEqual(1)
    expect(await sendJobsFor(beta.accountId)).toBe(beforeJobs)
    const list = await authed(beta, 'GET', '/v1/in-mail')
    expect(list.statusCode).toBe(200)
    expect(list.json().data.items).toHaveLength(0)
    // Restore beta's credential so later tests are unaffected.
    await seedIdentity(beta, true)
  })

  it('caps: an 11th recipient and any BCC are rejected', async () => {
    const {alpha} = await users()
    const eleven = Array.from({length: 11}, (_, i) => `person${i}@example.com`)
    const tooMany = await authed(alpha, 'POST', '/v1/in-mail', {to: eleven, subject: 'Too many', body: 'x'})
    expect(tooMany.statusCode).toBe(400)
    const bcc = await authed(alpha, 'POST', '/v1/in-mail', {to: 'friend@example.com', bcc: ['hidden@example.com'], subject: 'BCC', body: 'x'})
    expect(bcc.statusCode).toBe(400)
    const bad = await authed(alpha, 'POST', '/v1/in-mail', {to: 'not-an-email@example', subject: 'Bad', body: 'x'})
    expect(bad.statusCode).toBe(400)
  })

  it('daily cap: the 101st send of the day is rejected', async () => {
    const {delta} = await users()
    await seedSentJobs(delta.accountId, 100)
    const res = await authed(delta, 'POST', '/v1/in-mail', {to: 'friend@example.com', subject: 'Over the cap', body: 'x'})
    expect(res.statusCode).toBe(400)
    expect(res.json().error.message).toMatch(/Daily send limit/)
  })

  it('per-user isolation: the job names the caller’s own identity, never another user’s', async () => {
    const {alpha, beta} = await users()
    const betaIdentity = await db
      .selectFrom('greenfield_mail_identities')
      .select('mail_identity_id')
      .where('account_id', '=', beta.accountId)
      .where('released_at', 'is', null)
      .executeTakeFirstOrThrow()
    const res = await authed(alpha, 'POST', '/v1/in-mail', {to: 'friend@example.com', subject: 'Isolation', body: 'mine'})
    expect(res.statusCode).toBe(201)
    const thread = res.json().data.thread as {id: string}
    const message = await db
      .selectFrom('greenfield_conversation_messages')
      .select('message_id')
      .where('conversation_id', '=', thread.id)
      .executeTakeFirstOrThrow()
    const job = await db
      .selectFrom('greenfield_mail_jobs')
      .selectAll()
      .where('inmail_message_id', '=', message.message_id)
      .executeTakeFirstOrThrow()
    expect(job.sender_account_id).toBe(alpha.accountId)
    expect(job.sender_mail_identity_id).not.toBe(betaIdentity.mail_identity_id)
  })

  it('reply to an external thread sends as a reply with threading headers', async () => {
    const {alpha} = await users()
    const composed = await authed(alpha, 'POST', '/v1/in-mail', {to: 'friend@example.com', subject: 'Threading', body: 'First'})
    expect(composed.statusCode).toBe(201)
    const thread = composed.json().data.thread as {id: string}
    const first = await db
      .selectFrom('greenfield_conversation_messages')
      .select('message_id')
      .where('conversation_id', '=', thread.id)
      .executeTakeFirstOrThrow()
    // Simulate the worker having sent the first message (Message-ID stored).
    await db
      .updateTable('greenfield_mail_messages')
      .set({rfc822_message_id: '<first@modula.digital>', thread_root_message_id: '<first@modula.digital>'})
      .where('message_id', '=', first.message_id)
      .execute()
    const reply = await authed(alpha, 'POST', `/v1/in-mail/${thread.id}/replies`, {body: 'Second'})
    expect(reply.statusCode).toBe(201)
    const replyMessage = reply.json().data.message as {id: string; sendStatus?: string}
    expect(replyMessage.sendStatus).toBe('queued')
    const sidecar = await db
      .selectFrom('greenfield_mail_messages')
      .selectAll()
      .where('message_id', '=', replyMessage.id)
      .executeTakeFirstOrThrow()
    expect(sidecar.in_reply_to).toBe('<first@modula.digital>')
    expect(sidecar.references_header).toContain('<first@modula.digital>')
    expect(sidecar.thread_root_message_id).toBe('<first@modula.digital>')
    expect(sidecar.to_addresses).toEqual(['friend@example.com'])
    const job = await db
      .selectFrom('greenfield_mail_jobs')
      .select('mail_job_id')
      .where('inmail_message_id', '=', replyMessage.id)
      .executeTakeFirst()
    expect(job).not.toBeUndefined()
  })

  it('internal compose + reply still work and create no mail job', async () => {
    const {alpha, beta} = await users()
    const before = await sendJobsFor(alpha.accountId)
    const composed = await authed(alpha, 'POST', '/v1/in-mail', {to: beta.handle, subject: 'Internal', body: 'Hello inside'})
    expect(composed.statusCode).toBe(201)
    const thread = composed.json().data.thread as {id: string}
    const reply = await authed(alpha, 'POST', `/v1/in-mail/${thread.id}/replies`, {body: 'Follow-up'})
    expect(reply.statusCode).toBe(201)
    expect(await sendJobsFor(alpha.accountId)).toBe(before)
  })

  it('a @-prefixed handle composes internally with no mail job (B1)', async () => {
    const {alpha, beta} = await users()
    const before = await sendJobsFor(alpha.accountId)
    const composed = await authed(alpha, 'POST', '/v1/in-mail', {to: `@${beta.handle}`, subject: 'At-handle', body: 'Hello inside'})
    expect(composed.statusCode).toBe(201)
    expect(await sendJobsFor(alpha.accountId)).toBe(before)
  })

  it('a bcc-only reply on an external thread is rejected with 400 (B2)', async () => {
    const {alpha} = await users()
    const composed = await authed(alpha, 'POST', '/v1/in-mail', {to: 'friend@example.com', subject: 'BCC reply', body: 'First'})
    expect(composed.statusCode).toBe(201)
    const thread = composed.json().data.thread as {id: string}
    const reply = await authed(alpha, 'POST', `/v1/in-mail/${thread.id}/replies`, {bcc: ['hidden@example.com'], body: 'Sneaky'})
    expect(reply.statusCode).toBe(400)
    expect(reply.json().error.message).toMatch(/BCC is not supported/)
  })

  it('empty to with only cc is rejected: at least one recipient is required', async () => {
    const {alpha} = await users()
    const res = await authed(alpha, 'POST', '/v1/in-mail', {to: [], cc: ['friend@example.com'], subject: 'No to', body: 'x'})
    expect(res.statusCode).toBe(400)
    expect(res.json().error.message).toMatch(/At least one recipient address is required/)
  })

  it('a reply on an internal thread with external recipients is rejected', async () => {
    const {alpha, beta} = await users()
    const composed = await authed(alpha, 'POST', '/v1/in-mail', {to: beta.handle, subject: 'Internal', body: 'Hello inside'})
    expect(composed.statusCode).toBe(201)
    const thread = composed.json().data.thread as {id: string}
    const reply = await authed(alpha, 'POST', `/v1/in-mail/${thread.id}/replies`, {to: 'friend@example.com', body: 'Outside?'})
    expect(reply.statusCode).toBe(400)
    expect(reply.json().error.message).toMatch(/External recipients need an external thread/)
  })
})
