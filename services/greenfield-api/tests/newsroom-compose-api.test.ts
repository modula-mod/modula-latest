import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {normalizeEmail} from '../src/mail/service.js'
import {DeveloperService} from '../src/developers/service.js'
import {MessagingService} from '../src/domains/messaging/service.js'
import {NewsroomService, inQuietHours} from '../src/domains/newsroom/service.js'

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
    service = new NewsroomService(db, messaging, {publicWebUrl: 'https://modula.digital', developers: new DeveloperService(db, loadConfig())})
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

  /**
   * Three undeliverable-by-construction audience members, so the batch
   * test proves the per-row invariant on a clean DB too (not just against
   * whatever earlier suites left in the shared DB): one with a verified
   * email but no profile, one whose primary_handle is stale (its live
   * profile handle differs — the fan-out must still deliver via the live
   * handle), and one whose only verified email is not a valid address.
   */
  async function seedUndeliverableAccounts(): Promise<{noProfile: string; staleHandle: string; badEmail: string}> {
    const now = new Date()
    const noProfile = `newsroom-noprofile-${runSuffix}`
    await db.insertInto('greenfield_accounts').values({account_id: noProfile, primary_handle: `noprofile-${runSuffix}`, status: 'active', created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_auth_identities').values({identity_id: `identity-${noProfile}`, account_id: noProfile, kind: 'email', identifier: `noprofile-${runSuffix}@example.com`, verified_at: now, metadata: {}, created_at: now, updated_at: now}).execute()

    const staleHandle = `newsroom-stale-${runSuffix}`
    await db.insertInto('greenfield_accounts').values({account_id: staleHandle, primary_handle: `stale-${runSuffix}`, status: 'active', created_at: now, updated_at: now}).execute()
    await db.insertInto('actors').values({id: `actor-${staleHandle}`, account_id: staleHandle, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('profiles').values({id: `profile-${staleHandle}`, actor_id: `actor-${staleHandle}`, handle: `real-${runSuffix}`, display_name: 'Stale Handle', kind: 'person', focus_status_id: 'live', focus_status_label: 'Live', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', joined_at: now}).execute()

    const badEmail = `newsroom-bademail-${runSuffix}`
    await db.insertInto('greenfield_accounts').values({account_id: badEmail, primary_handle: `bademail-${runSuffix}`, status: 'active', created_at: now, updated_at: now}).execute()
    await db.insertInto('actors').values({id: `actor-${badEmail}`, account_id: badEmail, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('profiles').values({id: `profile-${badEmail}`, actor_id: `actor-${badEmail}`, handle: `bademail-${runSuffix}`, display_name: 'Bad Email', kind: 'person', focus_status_id: 'live', focus_status_label: 'Live', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', joined_at: now}).execute()
    await db.insertInto('greenfield_auth_identities').values({identity_id: `identity-${badEmail}`, account_id: badEmail, kind: 'email', identifier: `not-an-email-${runSuffix}`, verified_at: now, metadata: {}, created_at: now, updated_at: now}).execute()

    return {noProfile, staleHandle, badEmail}
  }

  async function seedDigestPref(accountId: string, morning = true): Promise<void> {
    await db
      .insertInto('greenfield_account_app_preferences')
      .values({account_id: accountId, preferences: jsonb({['digests.morning']: morning}), version: 1})
      .onConflict(oc => oc.column('account_id').doUpdateSet({preferences: jsonb({['digests.morning']: morning})}))
      .execute()
  }

  /** Seed a whole prefs object (replaces the row — never call seedDigestPref after this for the same account). */
  async function seedPrefs(accountId: string, prefs: Record<string, boolean | string>): Promise<void> {
    await db
      .insertInto('greenfield_account_app_preferences')
      .values({account_id: accountId, preferences: jsonb(prefs), version: 1})
      .onConflict(oc => oc.column('account_id').doUpdateSet({preferences: jsonb(prefs)}))
      .execute()
  }

  async function seedQuietHours(actorId: string, start: string, end: string): Promise<void> {
    // Canonical store (migration 162): the fan-out reads the window from
    // push_notification_preferences, never notification_preferences.
    await db
      .insertInto('push_notification_preferences')
      .values({actor_id: actorId, quiet_hours_enabled: true, quiet_hours_start: start, quiet_hours_end: end, timezone: 'UTC'} as any)
      .onConflict(oc => oc.column('actor_id').doUpdateSet({quiet_hours_enabled: true, quiet_hours_start: start, quiet_hours_end: end, timezone: 'UTC'}))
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

  /**
   * Active accounts whose quiet hours are on at `now` — the service's
   * own predicate over the same per-account lookup the fan-out uses.
   * The batch audience is `everyone`, so this is the held count the
   * loop must plateau on.
   */
  async function heldRecipientCount(now: Date): Promise<number> {
    const rows = await sql<{quiet_hours: unknown}>`
      SELECT (SELECT jsonb_build_object('enabled', pp.quiet_hours_enabled, 'start', pp.quiet_hours_start, 'end', pp.quiet_hours_end, 'timezone', pp.timezone) FROM push_notification_preferences pp JOIN actors ac ON ac.id = pp.actor_id WHERE ac.account_id = a.account_id LIMIT 1) AS quiet_hours
      FROM greenfield_accounts a WHERE a.status = 'active'
    `.execute(db)
    return rows.rows.filter(row => inQuietHours(row.quiet_hours, now)).length
  }

  /**
   * A time after `from` at which no active account is in quiet hours:
   * the release point for held recipients. Steps forward in whole hours
   * using the same predicate the fan-out uses, so it can never disagree
   * with the service about who is held. A fixed offset (+3h) fails when
   * the run lands inside a long overnight window another suite left in
   * the shared DB: phase7e leaves 22:00-07:00 Europe/London, so a run
   * at 22:14 has now + 3h still inside the window, the held recipient
   * is never released, and the edition never completes (CI 46756340196:
   * batch + opt-out tests, 27/29). Quiet-hours windows are under 24h,
   * so a release time exists within a day; fail loudly if none is found.
   */
  async function releaseTime(from: Date): Promise<Date> {
    for (let hours = 1; hours <= 25; hours += 1) {
      const candidate = new Date(from.getTime() + hours * 60 * 60_000)
      if ((await heldRecipientCount(candidate)) === 0) return candidate
    }
    throw new Error('no quiet-hours release time within 25h')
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

  it('refuses an edition whose plain text exceeds INMAIL_BODY_MAX at create time', async () => {
    // Two paragraphs of 15,000 chars each: every block fits the route
    // schema (maxLength 20000) while the plain-text twin totals 30,000+,
    // over the 20,000 In-Mail limit — so the service gate, not the
    // schema, refuses it.
    const overLimit = await authed(admin, 'POST', '/v1/admin/newsroom/editions', {
      ...announcementPayload('test-group'),
      blocks: [
        {type: 'headline', text: 'Modula ships the morning paper'},
        {type: 'story', text: 'x'.repeat(15_000)},
        {type: 'story', text: 'y'.repeat(15_000)},
      ],
    })
    expect(overLimit.statusCode).toBe(400)
    expect(overLimit.json().error.code).toBe('VALIDATION_FAILED')
    expect(overLimit.json().error.message).toContain('over the 20000 In-Mail limit')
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

  it('refuses to schedule without a prior test-send', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    const future = new Date(Date.now() + 60 * 60_000).toISOString()
    const scheduled = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/schedule`, {scheduledFor: future})
    expect(scheduled.statusCode).toBe(400)
    expect(scheduled.json().error.code).toBe('VALIDATION_FAILED')
    expect(await editionRow(editionId)).toMatchObject({status: 'draft', test_sent_at: null})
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
    await sendAsAdmin(editionId)
    // Leftover quiet-hours digest readers from earlier runs against the
    // shared DB stay held until their windows end; release them before
    // asserting completion, so the test is re-runnable. On a fresh DB
    // the send already completed and these are no-ops. The release time
    // is computed, not a fixed offset (see releaseTime).
    const later = await releaseTime(new Date())
    await service.runFanOutPass(editionId, {now: later})
    await service.runDueSendsOnce({now: later})
    const row = await editionRow(editionId)
    expect(row.status).toBe('sent')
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
    // Seeded first, so they are inside the audience count below.
    const undeliverable = await seedUndeliverableAccounts()
    const editionId = await createDraftAsAdmin(announcementPayload('everyone'))
    await testSendAsAdmin(editionId)
    await db.updateTable('greenfield_newsroom_editions').set({status: 'sending'}).where('edition_id', '=', editionId).execute()
    // The everyone audience is active accounts minus the announcements
    // opt-out (D8) — the same predicate the fan-out uses, counted live
    // because other suites seed opted-out accounts in the shared DB.
    const audience = await db
      .selectFrom('greenfield_accounts as a')
      .leftJoin('greenfield_account_app_preferences as p', 'p.account_id', 'a.account_id')
      .select(sql<number>`count(*)`.as('count'))
      .where('a.status', '=', 'active')
      .where(sql`(p.preferences->>'announcements') IS DISTINCT FROM 'false'`)
      .executeTakeFirstOrThrow()
    const total = Number(audience.count)
    expect(total).toBeGreaterThan(2)
    // The shared CI DB holds hundreds of accounts left by earlier suites,
    // so the pass cap must scale with the audience: limit-2 passes need
    // ceil(total / 2) passes to finish.
    const maxPasses = Math.ceil(total / 2) + 5
    let claimed = 0
    let passes = 0
    let remaining = total
    // One fixed `now` for the whole loop, so the held set is stable.
    const now = new Date()
    while (remaining > 0 && passes < maxPasses) {
      const result = await service.runFanOutPass(editionId, {limit: 2, now})
      passes += 1
      expect(result.claimed).toBeLessThanOrEqual(2)
      claimed += result.claimed
      remaining = result.remaining
      // A pass that claims nothing made no progress: only held
      // recipients are left unclaimed, so stop burning passes here.
      if (result.claimed === 0) break
    }
    // Only held recipients remain: quiet hours hold, they never stall
    // the pass, and the loop plateaus exactly on them.
    expect(remaining).toBe(await heldRecipientCount(now))
    // Release the held recipients and finish. Computed, not a fixed
    // offset: +3h still lands inside a long overnight window left by
    // another suite (see releaseTime).
    const later = await releaseTime(now)
    let guard = 0
    while (remaining > 0 && guard < maxPasses) {
      const result = await service.runFanOutPass(editionId, {limit: 2, now: later})
      guard += 1
      claimed += result.claimed
      remaining = result.remaining
    }
    expect(remaining).toBe(0)
    expect(claimed).toBe(total)
    expect(passes).toBeGreaterThan(1)
    const sends = await sendsRows(editionId)
    expect(sends).toHaveLength(total)
    // Per-recipient invariant. The shared CI DB holds accounts seeded by
    // earlier suites, some of which are undeliverable (no profile, a stale
    // primary handle, an invalid verified-email identifier, or a block
    // against the platform actor), so the legs are asserted per row, not
    // as global counts: every row is terminal; every deliverable
    // recipient got both legs; every failed row is provably undeliverable.
    const detail = await db
      .selectFrom('greenfield_newsroom_sends as s')
      .select([
        's.recipient_account_id as account_id',
        's.status as status',
        's.mail_job_id as mail_job_id',
        's.inmail_conversation_id as inmail_conversation_id',
        sql<string | null>`(SELECT p.handle FROM profiles p JOIN actors ac ON ac.id = p.actor_id WHERE ac.account_id = s.recipient_account_id AND p.deleted_at IS NULL AND ac.deleted_at IS NULL ORDER BY p.created_at LIMIT 1)`.as('profile_handle'),
        sql<string | null>`(SELECT i.identifier FROM greenfield_auth_identities i WHERE i.account_id = s.recipient_account_id AND i.kind = 'email' AND i.verified_at IS NOT NULL ORDER BY i.created_at LIMIT 1)`.as('email'),
        // Either direction: the recipient blocked the platform actor,
        // or the platform actor blocked the recipient.
        sql<boolean>`(EXISTS (SELECT 1 FROM blocks b JOIN actors ac ON ac.id = b.blocker_actor_id WHERE ac.account_id = s.recipient_account_id AND b.blocked_actor_id = ${platformActorId} AND b.deleted_at IS NULL) OR EXISTS (SELECT 1 FROM blocks b JOIN actors ac ON ac.id = b.blocked_actor_id WHERE ac.account_id = s.recipient_account_id AND b.blocker_actor_id = ${platformActorId} AND b.deleted_at IS NULL))`.as('blocked'),
      ])
      .where('s.edition_id', '=', editionId)
      .execute()
    expect(detail).toHaveLength(total)
    for (const row of detail) {
      expect(['queued', 'failed']).toContain(row.status)
      const validEmail = row.email ? normalizeEmail(row.email) : null
      if (row.status === 'queued') {
        expect(row.inmail_conversation_id).not.toBeNull()
        if (validEmail) expect(row.mail_job_id).not.toBeNull()
        else expect(row.mail_job_id).toBeNull()
      } else {
        // Failed only where delivery is impossible: no resolvable profile
        // handle, the only verified email is not a valid address, or a
        // block runs between the recipient and the platform actor.
        expect(row.profile_handle === null || (row.email !== null && validEmail === null) || row.blocked).toBe(true)
      }
    }
    // The seeded shapes land exactly as designed: the stale-handle
    // account is delivered via its live profile handle; the no-profile
    // account fails with neither leg; the bad-email account fails after
    // the thread leg (thread exists, mail job does not).
    const staleRow = detail.find(row => row.account_id === undeliverable.staleHandle)
    expect(staleRow?.status).toBe('queued')
    expect(staleRow?.inmail_conversation_id).not.toBeNull()
    expect(detail.find(row => row.account_id === undeliverable.noProfile)?.status).toBe('failed')
    const badEmailRow = detail.find(row => row.account_id === undeliverable.badEmail)
    expect(badEmailRow?.status).toBe('failed')
    expect(badEmailRow?.inmail_conversation_id).not.toBeNull()
    expect(badEmailRow?.mail_job_id).toBeNull()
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
    // The quiet reader is held — not skipped — and stays unclaimed,
    // while the other readers are claimed. Counts are lower bounds:
    // earlier runs against the shared DB may have left their own quiet
    // readers held too.
    const held = await service.runFanOutPass(editionId, {now})
    expect(held.held).toBeGreaterThanOrEqual(1)
    expect(held.remaining).toBeGreaterThanOrEqual(1)
    const heldSends = await sendsRows(editionId)
    expect(heldSends.find(row => row.recipient_account_id === quiet.accountId)).toBeUndefined()
    const later = new Date(now.getTime() + 3 * 60 * 60_000)
    const released = await service.runFanOutPass(editionId, {now: later})
    expect(released.remaining).toBe(0)
    const releasedSends = await sendsRows(editionId)
    const quietRow = releasedSends.find(row => row.recipient_account_id === quiet.accountId)!
    expect(quietRow.status).toBe('queued')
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
      .values({edition_id: editionId, recipient_account_id: one.accountId, mail_job_id: null, inmail_conversation_id: existing.thread.id, status: 'claimed', created_at: new Date()})
      .execute()
    // Crash before either leg for `two`.
    await db
      .insertInto('greenfield_newsroom_sends')
      .values({edition_id: editionId, recipient_account_id: two.accountId, mail_job_id: null, inmail_conversation_id: null, status: 'claimed', created_at: new Date()})
      .execute()
    const recipientThreads = () => db.selectFrom('greenfield_conversation_members as member')
      .innerJoin('greenfield_conversations as conversation', 'conversation.conversation_id', 'member.conversation_id')
      .select(['member.actor_id', 'member.conversation_id'])
      .where('member.actor_id', 'in', [one.actorId, two.actorId])
      .where('conversation.kind', '=', 'inmail')
      .where('conversation.created_by_actor_id', '=', platformActorId).execute()
    const threadsBefore = await recipientThreads()
    // Limit 4: the pass claims 2 fresh recipients (oldest accounts first)
    // and resumes the 2 pre-seeded claimed rows in the same pass.
    const result = await service.runFanOutPass(editionId, {limit: 4})
    expect(result.claimed).toBe(2)
    expect(result.resumed).toBe(2)
    const sends = await sendsRows(editionId)
    const oneRow = sends.find(row => row.recipient_account_id === one.accountId)!
    const twoRow = sends.find(row => row.recipient_account_id === two.accountId)!
    expect(oneRow.status).toBe('queued')
    expect(oneRow.inmail_conversation_id).toBe(existing.thread.id)
    expect(oneRow.mail_job_id).toMatch(/^mail-/)
    expect(twoRow.status).toBe('queued')
    expect(twoRow.inmail_conversation_id).not.toBe(existing.thread.id)
    expect(twoRow.mail_job_id).toMatch(/^mail-/)
    // The resumed recipients are the invariant here. Fresh claims may lack
    // verified email in the shared CI database and therefore create no thread.
    const threadsAfter = await recipientThreads()
    const idsFor = (rows: typeof threadsBefore, actorId: string) => rows.filter(row => row.actor_id === actorId)
      .map(row => row.conversation_id).sort()
    expect(idsFor(threadsAfter, one.actorId)).toEqual(idsFor(threadsBefore, one.actorId))
    expect(idsFor(threadsAfter, two.actorId)).toEqual([...idsFor(threadsBefore, two.actorId), twoRow.inmail_conversation_id!].sort())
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
    // Scheduling now requires a prior test-send (§7/§13 gate).
    await testSendAsAdmin(editionId)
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

  it('due sweep leaves an untested scheduled edition unsent', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    // Bypass the schedule endpoint (it now refuses untested editions) so
    // the sweep gate is tested on its own: an untested edition that is
    // somehow scheduled must never be fanned out by the sweep.
    const dueAt = new Date(Date.now() + 60 * 60_000)
    await db
      .updateTable('greenfield_newsroom_editions')
      .set({status: 'scheduled', scheduled_for: dueAt})
      .where('edition_id', '=', editionId)
      .execute()
    const hooks = (app as any).newsroomHooks as {runDueSendsOnce: (opts?: {now?: Date}) => Promise<{started: number; completed: number; editionIds: string[]}>}
    const due = await hooks.runDueSendsOnce({now: new Date(dueAt.getTime() + 1000)})
    expect(due.editionIds).not.toContain(editionId)
    const row = await editionRow(editionId)
    expect(row.status).toBe('scheduled')
    expect(row.test_sent_at).toBeNull()
    expect(await sendsRows(editionId)).toHaveLength(0)
    expect(await mailJobsFor(editionId)).toHaveLength(0)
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
    // decides the outcome here. Failed is a lower bound: earlier runs
    // against the shared DB left their own blocked readers behind.
    const result = await service.runFanOutPass(editionId, {now: new Date(Date.now() + 3 * 60 * 60_000)})
    expect(result.failed).toBeGreaterThanOrEqual(1)
    expect(result.remaining).toBe(0)
    const sends = await sendsRows(editionId)
    const row = sends.find(item => item.recipient_account_id === blocked.accountId)!
    expect(row.status).toBe('failed')
    expect(row.mail_job_id).toBeNull()
    expect(row.inmail_conversation_id).toBeNull()
  })

  // ---- phase 2: module release notes -------------------------------------

  const RELEASE_NOTE_BLOCKS = [
    {type: 'headline', text: 'Vault Notes 2.1.0 is out'},
    {type: 'story', text: 'Faster sync and a fresh look for your notes.'},
    {type: 'button', label: 'Open Modula', url: 'https://modula.digital/'},
  ]

  function releaseNotePayload(moduleId: string) {
    return {moduleId, headline: 'Vault Notes 2.1.0 is out', subject: 'Vault Notes 2.1.0', blocks: RELEASE_NOTE_BLOCKS}
  }

  let seedCounter = 0

  /**
   * A module the author publishes, with one live installer, one
   * never-installed account, and one removed (uninstalled) account. The
   * ownership shape mirrors the publisher console's own tables: a release
   * row (canonical module id, publisher id) + a publisher-owner row for
   * the author; installs are greenfield_extension_installations rows
   * joined to the release by extension_version_id.
   */
  async function seedModule(author: User): Promise<{moduleId: string; installer: User; nonInstaller: User; removed: User}> {
    seedCounter += 1
    const tag = `${runSuffix}-${seedCounter}`
    const now = new Date()
    const moduleId = `digital.modula.newsroom-test-${tag}`.toLowerCase()
    const publisherId = `newsroom-pub-${tag}`
    const versionId = `newsroom-mv-${tag}`
    const extensionId = `newsroom-extid-${tag}`
    const extensionVersionId = `newsroom-ext-${tag}`
    await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Newsroom Test Publisher', status: 'verified', trust_level: 'verifiedPublisher'}).execute()
    await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: moduleId, publisher_account_id: null, status: 'published'}).execute()
    await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version: '1.0.0', manifest: jsonb({moduleId, version: '1.0.0'}), status: 'published'}).execute()
    await db.insertInto('greenfield_module_versions').values({module_version_id: versionId, extension_version_id: extensionVersionId, module_id: moduleId, version: '1.0.0', publisher_id: publisherId, manifest: jsonb({}), status: 'published'}).execute()
    await db.insertInto('greenfield_module_releases').values({release_id: `newsroom-rel-${tag}`, module_version_id: versionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version: '1.0.0', publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/test', source_commit: 'a'.repeat(40), manifest_path: 'modula.json', manifest_sha256: 'b'.repeat(64), compatibility: jsonb({}), license_status: 'declared', trust_level: 'untrustedManifest', product_kind: 'module', extension_product: jsonb({}), created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_publisher_owners').values({publisher_owner_id: `newsroom-po-${tag}`, publisher_id: publisherId, owner_type: 'ACCOUNT', account_id: author.accountId, organisation_id: null, created_at: now}).execute()
    const installer = await createVerifiedUser(`newsroominst${tag}`.slice(0, 30), 'Module Installer')
    const nonInstaller = await createVerifiedUser(`newsroomnon${tag}`.slice(0, 30), 'Never Installed')
    const removed = await createVerifiedUser(`newsroomrem${tag}`.slice(0, 30), 'Removed Installer')
    await db.insertInto('greenfield_extension_installations').values({installation_id: `newsroom-inst-${tag}`, extension_version_id: extensionVersionId, account_id: installer.accountId, status: 'installed', config: jsonb({}), locked_version: null, created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_extension_installations').values({installation_id: `newsroom-rem-${tag}`, extension_version_id: extensionVersionId, account_id: removed.accountId, status: 'removed', config: jsonb({}), locked_version: null, created_at: now, updated_at: now}).execute()
    return {moduleId, installer, nonInstaller, removed}
  }

  /**
   * Builder Programme step 5: the same module shape as seedModule, but
   * the publisher is owned by an organisation with an ACTIVE DESIGNER
   * and an ACTIVE VIEWER member, so the release-note draft admission
   * can be tested.
   */
  async function seedOrgModule(owner: User, designer: User, viewer: User): Promise<{moduleId: string}> {
    seedCounter += 1
    const tag = `${runSuffix}o${seedCounter}`
    const now = new Date()
    const moduleId = `digital.modula.newsroom-test-${tag}`.toLowerCase()
    const publisherId = `newsroom-pub-${tag}`
    const versionId = `newsroom-mv-${tag}`
    const extensionId = `newsroom-extid-${tag}`
    const extensionVersionId = `newsroom-ext-${tag}`
    const organisationId = `newsroom-org-${tag}`
    await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Newsroom Test Publisher', status: 'verified', trust_level: 'verifiedPublisher'}).execute()
    await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: moduleId, publisher_account_id: null, status: 'published'}).execute()
    await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version: '1.0.0', manifest: jsonb({moduleId, version: '1.0.0'}), status: 'published'}).execute()
    await db.insertInto('greenfield_module_versions').values({module_version_id: versionId, extension_version_id: extensionVersionId, module_id: moduleId, version: '1.0.0', publisher_id: publisherId, manifest: jsonb({}), status: 'published'}).execute()
    await db.insertInto('greenfield_module_releases').values({release_id: `newsroom-rel-${tag}`, module_version_id: versionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: moduleId, version: '1.0.0', publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/test', source_commit: 'a'.repeat(40), manifest_path: 'modula.json', manifest_sha256: 'b'.repeat(64), compatibility: jsonb({}), license_status: 'declared', trust_level: 'untrustedManifest', product_kind: 'module', extension_product: jsonb({}), created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_developer_organisations').values({organisation_id: organisationId, slug: `newsroom-org-${tag}`, display_name: 'Newsroom Test Org', status: 'ACTIVE', created_by_account_id: owner.accountId, created_at: now, updated_at: now}).execute()
    await db.insertInto('greenfield_developer_organisation_memberships').values([
      {membership_id: `newsroom-mem-o-${tag}`, organisation_id: organisationId, account_id: owner.accountId, role: 'OWNER', state: 'ACTIVE', invited_by_account_id: owner.accountId, created_at: now, updated_at: now},
      {membership_id: `newsroom-mem-d-${tag}`, organisation_id: organisationId, account_id: designer.accountId, role: 'DESIGNER', state: 'ACTIVE', invited_by_account_id: owner.accountId, created_at: now, updated_at: now},
      {membership_id: `newsroom-mem-v-${tag}`, organisation_id: organisationId, account_id: viewer.accountId, role: 'VIEWER', state: 'ACTIVE', invited_by_account_id: owner.accountId, created_at: now, updated_at: now},
    ]).execute()
    await db.insertInto('greenfield_publisher_owners').values({publisher_owner_id: `newsroom-po-${tag}`, publisher_id: publisherId, owner_type: 'ORGANISATION', account_id: null, organisation_id: organisationId, created_at: now}).execute()
    return {moduleId}
  }

  it('author composes a release note for their own module; it starts pending review', async () => {
    const author = await createVerifiedUser(`newsroomauthor${runSuffix}`.slice(0, 30), 'Module Author')
    const {moduleId} = await seedModule(author)
    const created = await authed(author, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    expect(created.statusCode).toBe(201)
    const data = created.json().data
    expect(data.kind).toBe('module-release-note')
    expect(data.audience).toBe('module-installers')
    expect(data.moduleId).toBe(moduleId)
    expect(data.authorAccountId).toBe(author.accountId)
    expect(data.review.status).toBe('pending')
    expect(data.review.reviewedBy).toBeNull()
    // The admin console lists it as pending; the author lists only their own.
    const listed = await authed(admin, 'GET', '/v1/admin/newsroom/editions')
    expect(listed.statusCode).toBe(200)
    const items = listed.json().data as unknown[]
    expect(items.some((row: any) => row.editionId === data.editionId && row.review.status === 'pending')).toBe(true)
    const mine = await authed(author, 'GET', '/v1/newsroom/release-notes')
    expect(mine.statusCode).toBe(200)
    expect((mine.json().data as unknown[]).some((row: any) => row.editionId === data.editionId)).toBe(true)
  })

  it('author cannot compose for a module they do not publish, or one that does not exist', async () => {
    const author = await createVerifiedUser(`newsroomauthor2${runSuffix}`.slice(0, 30), 'Module Author Two')
    const {moduleId} = await seedModule(author)
    const stranger = await createVerifiedUser(`newsroomstrang${runSuffix}`.slice(0, 30), 'Stranger')
    // Another module's users: the stranger publishes nothing.
    const notYours = await authed(stranger, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    expect(notYours.statusCode).toBe(403)
    expect(notYours.json().error.code).toBe('FORBIDDEN')
    // A module that does not exist at all.
    const missing = await authed(author, 'POST', '/v1/newsroom/release-notes', releaseNotePayload('digital.modula.no-such-module'))
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('NOT_FOUND')
  })

  it('an organisation DESIGNER can draft a release note; a VIEWER cannot', async () => {
    const owner = await createVerifiedUser(`newsroomowner${runSuffix}`.slice(0, 30), 'Module Owner')
    const designer = await createVerifiedUser(`newsroomdes${runSuffix}`.slice(0, 30), 'Module Designer')
    const viewer = await createVerifiedUser(`newsroomview${runSuffix}`.slice(0, 30), 'Module Viewer')
    const {moduleId} = await seedOrgModule(owner, designer, viewer)
    const drafted = await authed(designer, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    expect(drafted.statusCode).toBe(201)
    expect(drafted.json().data.kind).toBe('module-release-note')
    expect(drafted.json().data.authorAccountId).toBe(designer.accountId)
    expect(drafted.json().data.review.status).toBe('pending')
    // The designer drafted it, so the designer can still list their own draft.
    const mine = await authed(designer, 'GET', '/v1/newsroom/release-notes')
    expect((mine.json().data as unknown[]).some((row: any) => row.authorAccountId === designer.accountId)).toBe(true)
    const refused = await authed(viewer, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    expect(refused.statusCode).toBe(403)
    expect(refused.json().error.code).toBe('FORBIDDEN')
  })

  it('admin console refuses release notes; forced kind and audience on the author route are ignored', async () => {
    const author = await createVerifiedUser(`newsroomauthor3${runSuffix}`.slice(0, 30), 'Module Author Three')
    const {moduleId} = await seedModule(author)
    const viaAdmin = await authed(admin, 'POST', '/v1/admin/newsroom/editions', {kind: 'module-release-note', headline: 'x', subject: 'y', blocks: RELEASE_NOTE_BLOCKS, audience: 'module-installers'})
    expect(viaAdmin.statusCode).toBe(400)
    // kind/audience are not author input: Fastify strips unknown body
    // props and the service forces them, so a forced announcement to
    // everyone still lands as a release note to installers.
    const forced = await authed(author, 'POST', '/v1/newsroom/release-notes', {...releaseNotePayload(moduleId), kind: 'announcement', audience: 'everyone'})
    expect(forced.statusCode).toBe(201)
    expect(forced.json().data.kind).toBe('module-release-note')
    expect(forced.json().data.audience).toBe('module-installers')
  })

  it('send and schedule are refused while a release note is pending review', async () => {
    const author = await createVerifiedUser(`newsroomauthor4${runSuffix}`.slice(0, 30), 'Module Author Four')
    const {moduleId} = await seedModule(author)
    const created = await authed(author, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    const editionId = created.json().data.editionId as string
    // The test-send gate still works while pending (it only mails Andrei).
    const testSent = await authed(author, 'POST', `/v1/newsroom/release-notes/${editionId}/test-send`)
    expect(testSent.statusCode).toBe(200)
    const send = await authed(author, 'POST', `/v1/newsroom/release-notes/${editionId}/send`)
    expect(send.statusCode).toBe(400)
    const schedule = await authed(author, 'POST', `/v1/newsroom/release-notes/${editionId}/schedule`, {scheduledFor: new Date(Date.now() + 60 * 60_000).toISOString()})
    expect(schedule.statusCode).toBe(400)
    const row = await editionRow(editionId)
    expect(row.status).toBe('draft')
    expect(await sendsRows(editionId)).toHaveLength(0)
  })

  it('admin review gates the send: reject needs a reason, an edit resubmits, approval delivers to installers only', async () => {
    const author = await createVerifiedUser(`newsroomauthor5${runSuffix}`.slice(0, 30), 'Module Author Five')
    const {moduleId, installer, nonInstaller, removed} = await seedModule(author)
    const created = await authed(author, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    expect(created.statusCode).toBe(201)
    const editionId = created.json().data.editionId as string
    // Admin-composed editions are approved at creation, and only release
    // notes enter review: reviewing an announcement is refused.
    const announcementId = await createDraftAsAdmin(announcementPayload('test-group'))
    const announcement = await authed(admin, 'GET', `/v1/admin/newsroom/editions/${announcementId}`)
    expect(announcement.json().data.review.status).toBe('approved')
    const wrongKind = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${announcementId}/review`, {decision: 'approve'})
    expect(wrongKind.statusCode).toBe(400)
    // A rejection without a reason is refused (marketplace rule).
    const noReason = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/review`, {decision: 'reject'})
    expect(noReason.statusCode).toBe(400)
    const rejected = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/review`, {decision: 'reject', note: 'Needs a changelog link.'})
    expect(rejected.statusCode).toBe(200)
    expect(rejected.json().data.review).toMatchObject({status: 'rejected', note: 'Needs a changelog link.', reviewedBy: admin.accountId})
    // Rejected notes cannot send, even after a test-send.
    const testSent = await authed(author, 'POST', `/v1/newsroom/release-notes/${editionId}/test-send`)
    expect(testSent.statusCode).toBe(200)
    const sendRejected = await authed(author, 'POST', `/v1/newsroom/release-notes/${editionId}/send`)
    expect(sendRejected.statusCode).toBe(400)
    // Editing the rejected draft resubmits it for review.
    const edited = await authed(author, 'PATCH', `/v1/newsroom/release-notes/${editionId}`, {headline: 'Vault Notes 2.1.0 is out — with changelog'})
    expect(edited.statusCode).toBe(200)
    expect(edited.json().data.review.status).toBe('pending')
    // Approval records the reviewer; a second review is refused.
    const approved = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/review`, {decision: 'approve', note: 'Looks good.'})
    expect(approved.statusCode).toBe(200)
    expect(approved.json().data.review).toMatchObject({status: 'approved', note: 'Looks good.'})
    const reReview = await authed(admin, 'POST', `/v1/admin/newsroom/editions/${editionId}/review`, {decision: 'approve'})
    expect(reReview.statusCode).toBe(409)
    // Approved: the send fans out to installers only.
    const sent = await authed(author, 'POST', `/v1/newsroom/release-notes/${editionId}/send`)
    expect(sent.statusCode).toBe(200)
    expect(sent.json().data.status).toBe('sent')
    const sends = await sendsRows(editionId)
    expect(sends).toHaveLength(1)
    const installerSend = sends[0]!
    expect(installerSend.recipient_account_id).toBe(installer.accountId)
    expect(installerSend.status).toBe('queued')
    expect(installerSend.mail_job_id).toMatch(/^mail-/)
    expect(installerSend.inmail_conversation_id).toBeTruthy()
    // Neither the never-installed account nor the removed installer got a leg.
    expect(sends.find(row => row.recipient_account_id === nonInstaller.accountId)).toBeUndefined()
    expect(sends.find(row => row.recipient_account_id === removed.accountId)).toBeUndefined()
    const jobs = await mailJobsFor(editionId)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]!.recipient_account_id).toBe(installer.accountId)
    // The thread lands in updates, like an announcement.
    const thread = await authed(installer, 'GET', `/v1/in-mail/${installerSend.inmail_conversation_id}?fullBody=true`)
    expect(thread.statusCode).toBe(200)
    expect(thread.json().data.thread.category).toBe('updates')
    expect(thread.json().data.thread.broadcast).toBe(true)
    expect(thread.json().data.messages[0].body).toContain('Vault Notes 2.1.0 is out')
  })

  it('another author cannot read or edit a release note they did not write', async () => {
    const author = await createVerifiedUser(`newsroomauthor6${runSuffix}`.slice(0, 30), 'Module Author Six')
    const {moduleId} = await seedModule(author)
    const created = await authed(author, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    const editionId = created.json().data.editionId as string
    const stranger = await createVerifiedUser(`newsroomstrang6${runSuffix}`.slice(0, 30), 'Stranger Six')
    const read = await authed(stranger, 'GET', `/v1/newsroom/release-notes/${editionId}`)
    expect(read.statusCode).toBe(404)
    const edit = await authed(stranger, 'PATCH', `/v1/newsroom/release-notes/${editionId}`, {headline: 'Hijacked'})
    expect(edit.statusCode).toBe(400)
    const preview = await authed(stranger, 'GET', `/v1/newsroom/release-notes/${editionId}/preview`)
    expect(preview.statusCode).toBe(404)
    const own = await authed(author, 'GET', `/v1/newsroom/release-notes/${editionId}`)
    expect(own.statusCode).toBe(200)
  })

  it('announcements opt-out excludes opted-out recipients from both legs', async () => {
    const optedOut = await createVerifiedUser(`newsroomoptout${runSuffix}`.slice(0, 30), 'Opted Out')
    const optedIn = await createVerifiedUser(`newsroomoptin${runSuffix}`.slice(0, 30), 'Opted In')
    const noPref = await createVerifiedUser(`newsroomnopref${runSuffix}`.slice(0, 30), 'No Pref')
    await seedPrefs(optedOut.accountId, {announcements: false})
    await seedPrefs(optedIn.accountId, {announcements: true})
    const editionId = await createDraftAsAdmin(announcementPayload('everyone'))
    await testSendAsAdmin(editionId)
    await sendAsAdmin(editionId)
    // Release held recipients (quiet hours left by other suites) so the
    // edition completes; the three subjects have no quiet hours. The
    // release time is computed, not a fixed offset (see releaseTime).
    const later = await releaseTime(new Date())
    await service.runFanOutPass(editionId, {now: later})
    await service.runDueSendsOnce({now: later})
    expect((await editionRow(editionId)).status).toBe('sent')
    const sends = await sendsRows(editionId)
    const byAccount = new Map(sends.map(send => [send.recipient_account_id, send]))
    expect(byAccount.get(optedIn.accountId)?.status).toBe('queued')
    expect(byAccount.get(noPref.accountId)?.status).toBe('queued')
    expect(byAccount.has(optedOut.accountId)).toBe(false)
    // Both legs for the included: a mail job and an In-Mail thread.
    expect(byAccount.get(optedIn.accountId)?.mail_job_id).toMatch(/^mail-/)
    expect(byAccount.get(optedIn.accountId)?.inmail_conversation_id).toBeTruthy()
    expect(byAccount.get(noPref.accountId)?.mail_job_id).toMatch(/^mail-/)
    expect(byAccount.get(noPref.accountId)?.inmail_conversation_id).toBeTruthy()
    const jobs = await mailJobsFor(editionId)
    const jobAccounts = new Set(jobs.map(job => job.recipient_account_id))
    expect(jobAccounts.has(optedIn.accountId)).toBe(true)
    expect(jobAccounts.has(noPref.accountId)).toBe(true)
    expect(jobAccounts.has(optedOut.accountId)).toBe(false)
  })

  it('test-group sends ignore the announcements opt-out', async () => {
    // The author testing their own edition is never excluded by their own pref.
    await seedPrefs(admin.accountId, {announcements: false})
    const editionId = await createDraftAsAdmin(announcementPayload('test-group'))
    await testSendAsAdmin(editionId)
    await sendAsAdmin(editionId)
    const sends = await sendsRows(editionId)
    expect(sends).toHaveLength(1)
    expect(sends[0]!.recipient_account_id).toBe(admin.accountId)
    expect(sends[0]!.status).toBe('queued')
    // Restore the admin to having no prefs row at all.
    await db.deleteFrom('greenfield_account_app_preferences').where('account_id', '=', admin.accountId).execute()
  })

  it('announcements pref is settable and visible in settings', async () => {
    const user = await createVerifiedUser(`newsroompref${runSuffix}`.slice(0, 30), 'Pref User')
    const before = await authed(user, 'GET', '/v1/accounts/me/app-preferences')
    expect(before.statusCode).toBe(200)
    expect(before.json().data.preferences.announcements).toBe(true)
    expect(before.json().data.digests.announcementsEnabled).toBe(true)
    const patched = await authed(user, 'PATCH', '/v1/accounts/me/app-preferences', {preferences: {announcements: false}})
    expect(patched.statusCode).toBe(200)
    expect(patched.json().data.preferences.announcements).toBe(false)
    expect(patched.json().data.digests.announcementsEnabled).toBe(false)
    const invalid = await authed(user, 'PATCH', '/v1/accounts/me/app-preferences', {preferences: {announcements: 'yes'}})
    expect(invalid.statusCode).toBe(400)
    const unknown = await authed(user, 'PATCH', '/v1/accounts/me/app-preferences', {preferences: {announcements2: true}})
    expect(unknown.statusCode).toBe(400)
  })

  it('announcement preview and queued mail carry the D8 opt-out line; release notes carry none', async () => {
    const editionId = await createDraftAsAdmin(announcementPayload('everyone'))
    const preview = await authed(admin, 'GET', `/v1/admin/newsroom/editions/${editionId}/preview`)
    expect(preview.statusCode).toBe(200)
    // Host-agnostic: the route service renders with the dev web URL,
    // the test service with https://modula.digital — the line is the same.
    expect(preview.json().data.textBody).toContain('You get announcements from Modula. Turn it off in Settings → Notifications → Announcements (')
    expect(preview.json().data.htmlBody).toContain('You get announcements from Modula.')
    expect(preview.json().data.htmlBody).toContain('Settings → Notifications → Announcements')
    await testSendAsAdmin(editionId)
    await sendAsAdmin(editionId)
    // Release held recipients first, so the send genuinely completes
    // before asserting on its queued mail (see releaseTime).
    const later = await releaseTime(new Date())
    await service.runFanOutPass(editionId, {now: later})
    await service.runDueSendsOnce({now: later})
    const jobs = await mailJobsFor(editionId)
    expect(jobs.length).toBeGreaterThan(0)
    const job = jobs.find(row => row.recipient_account_id === admin.accountId)
    expect(job).toBeDefined()
    expect(job!.text_body).toContain('You get announcements from Modula. Turn it off in Settings → Notifications → Announcements (')
    // A release note carries no opt-out line at all.
    const author = await createVerifiedUser(`newsroomoptnote${runSuffix}`.slice(0, 30), 'Module Author Opt')
    const {moduleId} = await seedModule(author)
    const created = await authed(author, 'POST', '/v1/newsroom/release-notes', releaseNotePayload(moduleId))
    const noteId = created.json().data.editionId as string
    const notePreview = await authed(author, 'GET', `/v1/newsroom/release-notes/${noteId}/preview`)
    expect(notePreview.statusCode).toBe(200)
    expect(notePreview.json().data.textBody).not.toContain('announcements from Modula')
    expect(notePreview.json().data.textBody).not.toContain('Turn it off in Settings')
  })
})

