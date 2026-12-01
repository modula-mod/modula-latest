import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {MessagingService} from '../src/domains/messaging/service.js'
import {NewsroomService} from '../src/domains/newsroom/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

// Newsroom phase 1 PR 3 (NEWSROOM-DESIGN.md §4/§6/§7): compose API + fan-out.
// The worker never runs here — these tests prove the API side: admin-only
// compose, drafts/preview/test-send/schedule/cancel/send, the test-send
// gate, sent-edition immutability, claim-first fan-out (one mail job + one
// In-Mail thread per recipient, batches of 500, quiet-hours hold, crash
// resume without duplicates), folder/category per kind, and read-only
// broadcast threads. No mail is ever sent: jobs are only queued, and no
// worker consumes them.

const BLOCKS = [
  {type: 'headline', text: 'Modula ships the morning paper'},
  {type: 'standfirst', text: 'Your news, in the Modula design.'},
  {type: 'story', text: 'First paragraph of the story.'},
  {type: 'summary', rows: ['5 people liked your posts', '2 new followers']},
  {type: 'button', label: 'Open Modula', url: 'https://modula.digital/'},
]

const PAPER_BLOCKS = [
  {type: 'headline', text: 'Your morning paper'},
  {type: 'story', text: 'Here is what happened while you were away.'},
]

function announcementPayload(audience: string) {
  return {kind: 'announcement', headline: 'Modula ships the morning paper', subject: 'The morning paper', blocks: BLOCKS, audience}
}

function paperPayload() {
  return {kind: 'morning-paper', headline: 'Your morning paper', subject: 'Your morning paper', blocks: PAPER_BLOCKS, audience: 'digest-readers'}
}

describeIfDb('Newsroom compose API + fan-out', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let service: NewsroomService
  let messaging: MessagingService
  let runSuffix = ''
  let platformActorId = ''

  type User = {accountId: string; actorId: string; handle: string; accessToken: string}
  let admin: User

  beforeAll(async () => {
    runSuffix = Date.now().toString(36)
    const adminHandle = `newsroomadmin${runSuffix}`.slice(0, 30)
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
    process.env.MODULA_MESSAGING_SCHEDULER_INTERVAL_MS = '0'
    process.env.MODULA_NEWSROOM_SWEEP_INTERVAL_MS = '0'
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-newsroom-compose-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
    messaging = new MessagingService(db, {publicApiUrl: 'http://127.0.0.1:4034'})
    service = new NewsroomService(db, messaging, {publicWebUrl: 'https://modula.digital'})
    admin = await createVerifiedUser(adminHandle, 'Newsroom Admin')
    platformActorId = await seedPlatformActor()
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    // Registrations share one IP (app.inject) and the verification
    // challenge is rate-limited per IP: clear the window before each
    // registration, the same reset the in-mail suites do in beforeAll.
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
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

  /**
   * The platform actor (@modula.digital) is seeded directly: it is a real
   * account + actor + profile, not a fixture the registration flow can
   * create (its handle is the platform's). Mirrors migration 014's
   * backfill shape (actor-<account>, profile-<account>).
   */
  async function seedPlatformActor(): Promise<string> {
    // Idempotent: re-runs against a shared test DB reuse the actor seeded
    // by the first run (its handle is unique).
    const existing = await db.selectFrom('profiles').select('actor_id').where('handle', '=', 'modula.digital').executeTakeFirst()
    if (existing) return existing.actor_id
    const accountId = `newsroom-platform-${runSuffix}`
    const actorId = `actor-${accountId}`
    const now = new Date()
    await db
      .insertInto('greenfield_accounts')
      .values({account_id: accountId, primary_handle: 'modula.digital', status: 'active', created_at: now, updated_at: now})
      .execute()
    await db
      .insertInto('actors')
      .values({id: actorId, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1})
      .execute()
    await db
      .insertInto('profiles')
      .values({
        id: `profile-${accountId}`,
        actor_id: actorId,
        handle: 'modula.digital',
        display_name: 'Modula',
        kind: 'person',
        focus_status_id: 'live',
        focus_status_label: 'Live',
        focus_status_message: '',
        focus_status_updated_at: now,
        visibility: 'public',
        joined_at: now,
      })
      .execute()
    return actorId
  }

  async function seedDigestPref(accountId: string, morning = true): Promise<void> {
    await db
      .insertInto('greenfield_account_app_preferences')
      .values({account_id: accountId, preferences: jsonb({['digests.morning']: morning}), version: 1})
      .onConflict(oc => oc.column('account_id').doUpdateSet({preferences: jsonb({['digests.morning']: morning})}))
      .execute()
  }

  async function seedQuietHours(actorId: string, start: string, end: string): Promise<void> {
    await db
      .insertInto('notification_preferences')
      .values({id: `np-${randomUUID()}`, actor_id: actorId, quiet_hours: jsonb({enabled: true, start, end, timezone: 'UTC'})})
      .onConflict(oc => oc.column('actor_id').doUpdateSet({quiet_hours: jsonb({enabled: true, start, end, timezone: 'UTC'})}))
      .execute()
  }

  function authed(user: User, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }

  async function createDraftAsAdmin(payload: unknown): Promise<string> {
    const created = await authed(admin, 'POST', '/v1/admin/newsroom/editions', payload)
    expect(created.statusCode).toBe(201)
    return created.json().data.editionId as string
  }

  async function testSendAsAdmin(editionId: string) {
    const sent = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/test-send`)
    expect(sent.statusCode).toBe(200)
    return sent.json().data
  }

  async function sendAsAdmin(editionId: string) {
    const sent = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/send`)
    expect(sent.statusCode).toBe(200)
    return sent.json().data
  }

  async function editionRow(editionId: string) {
    return db.selectFrom('greenfield_newsroom_editions').selectAll().where('edition_id', '=', editionId).executeTakeFirstOrThrow()
  }

  async function sendsRows(editionId: string) {
    return db.selectFrom('greenfield_newsroom_sends').selectAll().where('edition_id', '=', editionId).execute()
  }

  async function mailJobsFor(editionId: string) {
    return db.selectFrom('greenfield_mail_jobs').selectAll().where('correlation_id', '=', editionId).execute()
  }

  function hhmm(date: Date): string {
    return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`
  }

  /** Digest readers right now, by the same predicate the fan-out uses — the
   * count is dynamic because other suites (e.g. settings-v2) seed digest
   * prefs for their own accounts in a shared test DB. */
  async function digestReaderCount(): Promise<number> {
    const row = await db
      .selectFrom('greenfield_accounts as ga')
      .innerJoin('greenfield_account_app_preferences as p', 'p.account_id', 'ga.account_id')
      .select(sql<number>`count(*)`.as('count'))
      .where('ga.status', '=', 'active')
      .where(sql`((p.preferences->>'digests.weekly') = 'true' OR (p.preferences->>'digests.morning') = 'true')`)
      .executeTakeFirstOrThrow()
    return Number(row.count)
  }

  it('refuses unauthenticated and non-admin compose', async () => {
    const anon = await app.inject({method: 'POST', url: '/v1/admin/newsroom/editions', payload: announcementPayload('test-group')})
    expect(anon.statusCode).toBe(401)
    const user = await createVerifiedUser(`newsroomuser${runSuffix}`.slice(0, 30), 'Regular User')
    const denied = await authed(user, 'POST', '/v1/admin/newsroom/editions', announcementPayload('test-group'))
    expect(denied.statusCode).toBe(403)
    const deniedGet = await authed(user, 'GET', '/v1/admin/newsroom/editions')
    expect(deniedGet.statusCode).toBe(403)
  })

  it('admin creates a draft announcement and the author is recorded', async () => {
    const created = await authed(admin, 'POST', '/v1/admin/newsroom/editions', announcementPayload('test-group'))
    expect(created.statusCode).toBe(201)
    const data = created.json().data
    expect(data.status).toBe('draft')
    expect(data.authorAccountId).toBe(admin.accountId)
    expect(data.kind).toBe('announcement')
    expect(data.audience).toBe('test-group')
    expect(data.headline).toBe('Modula ships the morning paper')
    expect(data.blocks).toEqual(BLOCKS)
    expect(data.testSentAt).toBeNull()
    expect(data.sentAt).toBeNull()
    const row = await editionRow(data.editionId)
    expect(row.author_account_id).toBe(admin.accountId)
  })

  it('refuses invalid compose input', async () => {
    const mismatch = await authed(admin, 'POST', '/v1/admin/newsroom/editions', announcementPayload('digest-readers'))
    expect(mismatch.statusCode).toBe(400)
    const paperMismatch = await authed(admin, 'POST', '/v1/admin/newsroom/editions', {...paperPayload(), audience: 'everyone'})
    expect(paperMismatch.statusCode).toBe(400)
    const phase2 = await authed(admin, 'POST', '/v1/admin/newsroom/editions', {
      kind: 'module-release-note', headline: 'Release', subject: 'Release', blocks: PAPER_BLOCKS, audience: 'module-installers',
    })
    expect(phase2.statusCode).toBe(400)
    const noHeadline = await authed(admin, 'POST', '/v1/admin/newsroom/editions', {
      kind: 'announcement', headline: 'H', subject: 'S', blocks: [{type: 'story', text: 'No headline block.'}], audience: 'test-group',
    })
    expect(noHeadline.statusCode).toBe(400)
    const longHeadline = await authed(admin, 'POST', '/v1/admin/newsroom/editions', {
      ...announcementPayload('test-group'), headline: 'x'.repeat(91),
    })
    expect(longHeadline.statusCode).toBe(400)
    const missing = await authed(admin, 'GET', '/v1/admin/newsroom/editions/does-not-exist')
    expect(missing.statusCode).toBe(404)
  })

  it('previews light + dark from the real render', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    const preview = await authed(admin, 'GET', `/v1/admin/newsroom/editions/${editionId}/preview`)
    expect(preview.statusCode).toBe(200)
    const data = preview.json().data
    expect(data.subject).toBe('The morning paper')
    expect(data.textBody).toContain('Modula ships the morning paper')
    expect(data.textBody).toContain('• 5 people liked your posts')
    expect(data.htmlBody).toContain('pwa/modula-wordmark-bw.png')
    expect(data.htmlBody).toContain('Modula ships the morning paper')
    expect(data.htmlBody).toContain('border-radius:999px')
    expect(data.htmlBodyDark).toContain('/* Forced-dark preview')
    expect(data.htmlBodyDark).toContain('background:#0B1416')
    expect(data.htmlBodyDark).toContain('@media (prefers-color-scheme: dark)')
  })

  it('test-send queues one mail job and records test_sent_at, without fanning out', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    const data = await testSendAsAdmin(editionId)
    expect(data.to).toBe('msjoy.andre@gmail.com')
    expect(data.mailJobId).toMatch(/^mail-/)
    const jobs = await db
      .selectFrom('greenfield_mail_jobs')
      .selectAll()
      .where('mail_job_id', '=', data.mailJobId)
      .execute()
    expect(jobs).toHaveLength(1)
    expect(jobs[0]!.template_id).toBe('newsroom-send')
    expect(jobs[0]!.recipient_address).toBe('msjoy.andre@gmail.com')
    expect(jobs[0]!.correlation_id).toBe(`newsroom-test:${editionId}`)
    expect(jobs[0]!.status).toBe('queued')
    expect(jobs[0]!.subject).toBe('The morning paper')
    expect(jobs[0]!.text_body).toContain('Modula ships the morning paper')
    expect(jobs[0]!.html_body).toContain('pwa/modula-wordmark-bw.png')
    const background = await db
      .selectFrom('background_jobs')
      .selectAll()
      .where('id', '=', `job-${data.mailJobId}`)
      .execute()
    expect(background).toHaveLength(1)
    expect(background[0]!.job_type).toBe('mail.deliver')
    expect(background[0]!.status).toBe('QUEUED')
    const row = await editionRow(editionId)
    expect(row.test_sent_at).not.toBeNull()
    expect(row.status).toBe('draft')
    expect(await sendsRows(editionId)).toHaveLength(0)
  })

  it('refuses to send without a prior test-send', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    const sent = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/send`)
    expect(sent.statusCode).toBe(400)
    expect(sent.json().error.code).toBe('VALIDATION_FAILED')
    expect(await editionRow(editionId)).toMatchObject({status: 'draft'})
  })

  it('sends to the test group: one mail job + one In-Mail thread, announcement in updates', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    await testSendAsAdmin(editionId)
    const data = await sendAsAdmin(editionId)
    expect(data.status).toBe('sent')
    expect(data.sentAt).not.toBeNull()
    const sends = await sendsRows(editionId)
    expect(sends).toHaveLength(1)
    expect(sends[0]!.recipient_account_id).toBe(admin.accountId)
    expect(sends[0]!.status).toBe('queued')
    expect(sends[0]!.mail_job_id).toMatch(/^mail-/)
    expect(sends[0]!.inmail_conversation_id).toBeTruthy()
    const jobs = await mailJobsFor(editionId)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]!.template_id).toBe('newsroom-send')
    expect(jobs[0]!.recipient_account_id).toBe(admin.accountId)
    expect(jobs[0]!.correlation_id).toBe(editionId)
    const threadId = sends[0]!.inmail_conversation_id!
    const thread = await authed(admin, 'GET', `/v1/in-mail/${threadId}?fullBody=true`)
    expect(thread.statusCode).toBe(200)
    const threadData = thread.json().data.thread
    expect(threadData.subject).toBe('Modula ships the morning paper')
    expect(threadData.folder).toBe('inbox')
    expect(threadData.category).toBe('updates')
    expect(threadData.broadcast).toBe(true)
    expect(thread.json().data.messages[0].body).toContain('Modula ships the morning paper')
    // A sent edition is immutable: a correction is a new edition, never an edit.
    const edit = await authed(admin, 'PATCH', `/v1/admin/newsroom/editions/${editionId}`, {headline: 'Changed headline'})
    expect(edit.statusCode).toBe(409)
    const resend = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/send`)
    expect(resend.statusCode).toBe(409)
  })

  it('sends the paper to digest readers in primary, with the digest opt-out', async () => {
    const reader = await createVerifiedUser(`newsroomreader${runSuffix}`.slice(0, 30), 'Paper Reader')
    await seedDigestPref(reader.accountId)
    const editionId = await createDraftAsAdmin(paperPayload())
    await testSendAsAdmin(editionId)
    const data = await sendAsAdmin(editionId)
    expect(data.status).toBe('sent')
    const sends = await sendsRows(editionId)
    // Every digest reader gets a row (the count is dynamic — other suites
    // seed digest prefs too); the reader is one of them, the author none.
    expect(sends).toHaveLength(await digestReaderCount())
    const readerSend = sends.find(row => row.recipient_account_id === reader.accountId)!
    expect(readerSend).toBeDefined()
    expect(readerSend.status).toBe('queued')
    const threadId = readerSend.inmail_conversation_id!
    const thread = await authed(reader, 'GET', `/v1/in-mail/${threadId}?fullBody=true`)
    expect(thread.statusCode).toBe(200)
    expect(thread.json().data.thread.folder).toBe('inbox')
    expect(thread.json().data.thread.category).toBe('primary')
    expect(thread.json().data.thread.broadcast).toBe(true)
    expect(thread.json().data.messages[0].body).toContain('You get this because you turned on the morning summary.')
    // The author is not a digest reader: no thread, no job for the author.
    const authorSends = sends.filter(row => row.recipient_account_id === admin.accountId)
    expect(authorSends).toHaveLength(0)
  })

  it('re-running the fan-out inserts zero rows (claim-first)', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    await testSendAsAdmin(editionId)
    await db.updateTable('greenfield_newsroom_editions').set({status: 'sending'}).where('edition_id', '=', editionId).execute()
    const first = await service.runFanOutPass(editionId)
    expect(first.claimed).toBe(1)
    expect(first.queued).toBe(1)
    expect(first.remaining).toBe(0)
    const mailBefore = await mailJobsFor(editionId)
    const sendsBefore = await sendsRows(editionId)
    const threadsBefore = await db.selectFrom('greenfield_conversations').select('conversation_id').where('kind', '=', 'inmail').execute()
    const second = await service.runFanOutPass(editionId)
    expect(second.claimed).toBe(0)
    expect(second.resumed).toBe(0)
    expect(second.queued).toBe(0)
    expect(second.remaining).toBe(0)
    expect(await mailJobsFor(editionId)).toHaveLength(mailBefore.length)
    expect(await sendsRows(editionId)).toHaveLength(sendsBefore.length)
    expect((await db.selectFrom('greenfield_conversations').select('conversation_id').where('kind', '=', 'inmail').execute()).length).toBe(threadsBefore.length)
  })

  it('fans out in batches (limit respected) and completes everyone', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('everyone'))
    await testSendAsAdmin(editionId)
    await db.updateTable('greenfield_newsroom_editions').set({status: 'sending'}).where('edition_id', '=', editionId).execute()
    const active = await db
      .selectFrom('greenfield_accounts')
      .select(sql<number>`count(*)`.as('count'))
      .where('status', '=', 'active')
      .executeTakeFirstOrThrow()
    const total = Number(active.count)
    expect(total).toBeGreaterThan(2)
    // The shared CI DB holds hundreds of accounts left by earlier suites,
    // so the pass cap must scale with the audience: limit-2 passes need
    // ceil(total / 2) passes to finish.
    const maxPasses = Math.ceil(total / 2) + 5
    let claimed = 0
    let passes = 0
    let remaining = total
    while (remaining > 0 && passes < maxPasses) {
      const result = await service.runFanOutPass(editionId, {limit: 2})
      passes += 1
      expect(result.claimed).toBeLessThanOrEqual(2)
      claimed += result.claimed
      remaining = result.remaining
    }
    expect(remaining).toBe(0)
    expect(claimed).toBe(total)
    expect(passes).toBeGreaterThan(1)
    const sends = await sendsRows(editionId)
    expect(sends).toHaveLength(total)
    // Accounts without a verified email get thread-only delivery — in the
    // shared CI DB that is most accounts (earlier suites seed accounts
    // directly), not just the platform actor. Count them the same way the
    // fan-out resolves the email leg.
    const withEmail = await db
      .selectFrom('greenfield_accounts as ga')
      .select(sql<number>`count(*)`.as('count'))
      .where('ga.status', '=', 'active')
      .where(sql`EXISTS (SELECT 1 FROM greenfield_auth_identities i WHERE i.account_id = ga.account_id AND i.kind = 'email' AND i.verified_at IS NOT NULL)`)
      .executeTakeFirstOrThrow()
    const withEmailCount = Number(withEmail.count)
    expect(sends.filter(row => row.mail_job_id !== null)).toHaveLength(withEmailCount)
    expect(sends.filter(row => row.mail_job_id === null)).toHaveLength(total - withEmailCount)
    expect(sends.filter(row => row.inmail_conversation_id !== null)).toHaveLength(total)
    await service.runDueSendsOnce()
    const row = await editionRow(editionId)
    expect(row.status).toBe('sent')
  })

  it('holds quiet-hours recipients and releases them later', async () => {
    const quiet = await createVerifiedUser(`newsroomquiet${runSuffix}`.slice(0, 30), 'Quiet Reader')
    await seedDigestPref(quiet.accountId)
    const now = new Date()
    const start = new Date(now.getTime() - 60 * 60_000)
    const end = new Date(now.getTime() + 60 * 60_000)
    await seedQuietHours(quiet.actorId, hhmm(start), hhmm(end))
    const editionId = await createDraftAsAdmin(paperPayload())
    await testSendAsAdmin(editionId)
    await db.updateTable('greenfield_newsroom_editions').set({status: 'sending'}).where('edition_id', '=', editionId).execute()
    // The earlier paper reader (no quiet hours) is claimed; the quiet
    // reader is held — not skipped — and stays unclaimed.
    const readers = await digestReaderCount()
    const held = await service.runFanOutPass(editionId, {now})
    expect(held.held).toBe(1)
    expect(held.claimed).toBe(readers - 1)
    expect(held.remaining).toBe(1)
    expect(await sendsRows(editionId)).toHaveLength(readers - 1)
    const later = new Date(now.getTime() + 3 * 60 * 60_000)
    const released = await service.runFanOutPass(editionId, {now: later})
    expect(released.claimed).toBe(1)
    expect(released.queued).toBe(1)
    expect(released.remaining).toBe(0)
    expect(await sendsRows(editionId)).toHaveLength(readers)
  })

  it('resumes partial sends without duplicating either leg', async () => {
    const one = await createVerifiedUser(`newsroomone${runSuffix}`.slice(0, 30), 'Partial One')
    const two = await createVerifiedUser(`newsroomtwo${runSuffix}`.slice(0, 30), 'Partial Two')
    const editionId = await createDraftAsAdmin(announcementPayload('everyone'))
    await testSendAsAdmin(editionId)
    await db.updateTable('greenfield_newsroom_editions').set({status: 'sending'}).where('edition_id', '=', editionId).execute()
    // Crash after the thread was created for `one` (thread recorded, no mail job yet).
    const existing = await messaging.composeInMail(platformActorId, {to: one.handle, subject: 'Modula ships the morning paper', body: 'Modula ships the morning paper'}, {broadcastCategory: 'updates', allowSelfSend: true})
    await db
      .insertInto('greenfield_newsroom_sends')
      .values({edition_id: editionId, recipient_account_id: one.accountId, mail_job_id: null, inmail_conversation_id: existing.id, status: 'claimed', created_at: new Date()})
      .execute()
    // Crash before either leg for `two`.
    await db
      .insertInto('greenfield_newsroom_sends')
      .values({edition_id: editionId, recipient_account_id: two.accountId, mail_job_id: null, inmail_conversation_id: null, status: 'claimed', created_at: new Date()})
      .execute()
    const threadsBefore = await db.selectFrom('greenfield_conversations').select('conversation_id').where('kind', '=', 'inmail').execute()
    // Limit 4: the pass claims 2 fresh recipients (oldest accounts first)
    // and resumes the 2 pre-seeded claimed rows in the same pass.
    const result = await service.runFanOutPass(editionId, {limit: 4})
    expect(result.claimed).toBe(2)
    expect(result.resumed).toBe(2)
    const sends = await sendsRows(editionId)
    const oneRow = sends.find(row => row.recipient_account_id === one.accountId)!
    const twoRow = sends.find(row => row.recipient_account_id === two.accountId)!
    expect(oneRow.status).toBe('queued')
    expect(oneRow.inmail_conversation_id).toBe(existing.id)
    expect(oneRow.mail_job_id).toMatch(/^mail-/)
    expect(twoRow.status).toBe('queued')
    expect(twoRow.inmail_conversation_id).not.toBe(existing.id)
    expect(twoRow.mail_job_id).toMatch(/^mail-/)
    // Exactly three new threads: two for the fresh claims, one for `two`;
    // `one` kept its pre-crash thread.
    const threadsAfter = await db.selectFrom('greenfield_conversations').select('conversation_id').where('kind', '=', 'inmail').execute()
    expect(threadsAfter.length).toBe(threadsBefore.length + 3)
  })

  it('refuses replies on broadcast threads', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    await testSendAsAdmin(editionId)
    await sendAsAdmin(editionId)
    const [send] = await sendsRows(editionId)
    const threadId = send!.inmail_conversation_id!
    const reply = await authed(admin, 'POST', `/v1/in-mail/${threadId}/replies`, {body: 'Thanks for the news!'})
    expect(reply.statusCode).toBe(403)
    expect(reply.json().error.code).toBe('FORBIDDEN')
    const thread = await authed(admin, 'GET', `/v1/in-mail/${threadId}`)
    expect(thread.json().data.thread.broadcast).toBe(true)
  })

  it('schedules, cancels, and refuses to send a cancelled edition', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    const past = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/schedule`, {scheduledFor: new Date(Date.now() - 1000).toISOString()})
    expect(past.statusCode).toBe(400)
    const future = new Date(Date.now() + 60 * 60_000).toISOString()
    const scheduled = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/schedule`, {scheduledFor: future})
    expect(scheduled.statusCode).toBe(200)
    expect(scheduled.json().data.status).toBe('scheduled')
    expect(scheduled.json().data.scheduledFor).toBe(future)
    const cancelled = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/cancel`)
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json().data.status).toBe('cancelled')
    const send = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/send`)
    expect(send.statusCode).toBe(409)
    const reschedule = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/schedule`, {scheduledFor: future})
    expect(reschedule.statusCode).toBe(409)
  })

  it('due sweep sends a scheduled edition when its time comes', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    await testSendAsAdmin(editionId)
    const future = new Date(Date.now() + 60 * 60_000)
    const scheduled = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/schedule`, {scheduledFor: future.toISOString()})
    expect(scheduled.statusCode).toBe(200)
    const hooks = (app as any).newsroomHooks as {runDueSendsOnce: (opts?: {now?: Date}) => Promise<{started: number; completed: number; editionIds: string[]}>}
    const early = await hooks.runDueSendsOnce({now: new Date()})
    expect(early.editionIds).not.toContain(editionId)
    const due = await hooks.runDueSendsOnce({now: new Date(future.getTime() + 1000)})
    expect(due.editionIds).toContain(editionId)
    expect(due.completed).toBeGreaterThanOrEqual(1)
    const row = await editionRow(editionId)
    expect(row.status).toBe('sent')
    expect(await sendsRows(editionId)).toHaveLength(1)
  })

  it('marks a blocked recipient failed without failing the pass', async () => {
    const blocked = await createVerifiedUser(`newsroomblocked${runSuffix}`.slice(0, 30), 'Blocked Reader')
    await seedDigestPref(blocked.accountId)
    await db
      .insertInto('blocks')
      .values({id: `block-${randomUUID()}`, blocker_actor_id: blocked.actorId, blocked_actor_id: platformActorId, created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1})
      .execute()
    const editionId = await createDraftAsAdmin(paperPayload())
    await testSendAsAdmin(editionId)
    await db.updateTable('greenfield_newsroom_editions').set({status: 'sending'}).where('edition_id', '=', editionId).execute()
    // Run outside the earlier quiet reader's window so only the block
    // decides the outcome here.
    const result = await service.runFanOutPass(editionId, {now: new Date(Date.now() + 3 * 60 * 60_000)})
    expect(result.failed).toBe(1)
    expect(result.remaining).toBe(0)
    const sends = await sendsRows(editionId)
    const row = sends.find(item => item.recipient_account_id === blocked.accountId)!
    expect(row.status).toBe('failed')
    expect(row.mail_job_id).toBeNull()
    expect(row.inmail_conversation_id).toBeNull()
  })
})
