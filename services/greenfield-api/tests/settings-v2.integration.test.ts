import {randomUUID} from 'node:crypto'
import Fastify, {type FastifyInstance} from 'fastify'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {hashPassword} from '../src/lib/password.js'
import {GreenfieldSessionService} from '../src/sessions/service.js'
import {CredentialRegistryService} from '../src/auth/credentials/service.js'
import {SettingsV2Service} from '../src/settings-v2/service.js'
import {registerSettingsV2Routes} from '../src/settings-v2/routes.js'
import {runDigestPass} from '../../greenfield-worker/src/digests/digests.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const workerDatabaseUrl = process.env.MODULA_TEST_WORKER_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
const accountId = `settings-a-${suffix}`
const fanAccountId = `settings-b-${suffix}`
const actorId = `actor-a-${suffix}`
const fanActorId = `actor-b-${suffix}`
const sessionConfig = {sessionPepper: 'test-pepper', accessTokenTtlMinutes: 15, refreshTokenTtlDays: 30} as any

describeIfDb('settings backend v2 (database)', () => {
  let db: ModulaDb
  let sessions: GreenfieldSessionService
  let service: SettingsV2Service
  let app: FastifyInstance
  let workerDb: ModulaDb | undefined

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    workerDb = workerDatabaseUrl ? createDb(workerDatabaseUrl) : undefined
    sessions = new GreenfieldSessionService(db, sessionConfig)
    service = new SettingsV2Service(db, sessions)
    const now = new Date()
    await db.insertInto('greenfield_accounts').values([
      {account_id: accountId, primary_handle: `seta${suffix}`, status: 'active', created_at: now, updated_at: now},
      {account_id: fanAccountId, primary_handle: `setb${suffix}`, status: 'active', created_at: now, updated_at: now},
    ]).execute()
    await db.insertInto('greenfield_auth_identities').values({identity_id: `identity-${suffix}`, account_id: accountId, kind: 'email', identifier: `settings-${suffix}@example.test`, verified_at: now, metadata: {}, created_at: now, updated_at: now}).execute()
    await db.insertInto('actors').values([
      {id: actorId, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1},
      {id: fanActorId, account_id: fanAccountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1},
    ] as any).execute()
    await db.insertInto('profiles').values([
      {id: `profile-a-${suffix}`, actor_id: actorId, handle: `seta${suffix}`, display_name: 'Settings A', kind: 'person', bio: '', avatar_url: null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null, website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'private', module_count: 0, featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1},
      {id: `profile-b-${suffix}`, actor_id: fanActorId, handle: `setb${suffix}`, display_name: 'Settings B', kind: 'person', bio: '', avatar_url: null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null, website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'private', module_count: 0, featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1},
    ] as any).execute()
    await db.insertInto('follows').values({id: `follow-${suffix}`, follower_actor_id: fanActorId, followed_actor_id: actorId, created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
    await db.insertInto('greenfield_password_credentials').values([
      {account_id: accountId, password_hash: await hashPassword('correct horse battery'), params: JSON.stringify({}) as any, updated_at: now},
      {account_id: fanAccountId, password_hash: await hashPassword('another correct horse'), params: JSON.stringify({}) as any, updated_at: now},
    ]).execute()
    const credentials = new CredentialRegistryService(db)
    await credentials.createPasswordMethod({accountId, verifiedAt: now})
    await credentials.createPasswordMethod({accountId: fanAccountId, verifiedAt: now})
    app = Fastify({bodyLimit: 1_048_576})
    await registerSettingsV2Routes(app, db, {mutationsEnabled: true} as any, sessions, {profileConfig: {}, writeConfig: {}})
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await workerDb?.destroy()
    await db?.destroy()
  })

  it('stores validated preferences and reports digest status', async () => {
    const initial = await service.preferences(accountId)
    expect(initial.version).toBe(0)
    expect(initial.digests.deliveryEmail).toBe(`se***@example.test`)
    const updated = await service.updatePreferences(accountId, {preferences: {'digests.weekly': true, 'digests.morning': true, 'digests.timeZone': 'Europe/London', 'feed.defaultMode': 'modules'}})
    expect(updated.version).toBe(1)
    expect(updated.preferences['feed.defaultMode']).toBe('modules')
    expect(updated.digests.weeklyEnabled).toBe(true)
    const other = await service.updatePreferences(fanAccountId, {preferences: {'feed.defaultMode': 'for-you', 'digests.weekly': false}})
    expect(other.preferences['feed.defaultMode']).toBe('for-you')
    expect((await service.preferences(accountId)).preferences['feed.defaultMode']).toBe('modules')
    await expect(service.updatePreferences(accountId, {'feed.unknown': 1})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.updatePreferences(accountId, {preferences: {'feed.defaultMode': 'following'}, accountId: fanAccountId})).rejects.toMatchObject({code: 'VALIDATION_FAILED', field: 'accountId'})
  })

  it('holds the digest during quiet hours and claims nothing', async () => {
    const monday = new Date('2099-01-05T08:30:00Z') // Monday, 08:30 London
    await sql`INSERT INTO push_notification_preferences (actor_id, quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone, version)
      VALUES (${actorId}, true, '08:00', '09:00', 'Europe/London', 2)
      ON CONFLICT (actor_id) DO UPDATE SET quiet_hours_enabled = EXCLUDED.quiet_hours_enabled, quiet_hours_start = EXCLUDED.quiet_hours_start, quiet_hours_end = EXCLUDED.quiet_hours_end, timezone = EXCLUDED.timezone`.execute(db)
    try {
      const digestDb = workerDb ?? db
      const held = await runDigestPass(digestDb as any, {now: monday})
      expect(held.held).toBeGreaterThanOrEqual(1)
      // Held, not skipped: no delivery row is claimed while quiet hours hold,
      // so a later pass — once quiet hours end — can still send the period.
      const rows = await db.selectFrom('greenfield_digest_deliveries').selectAll().where('account_id', '=', accountId).execute()
      expect(rows).toEqual([])
      // A second pass while quiet hours still hold claims nothing either.
      await runDigestPass(digestDb as any, {now: monday})
      expect(await db.selectFrom('greenfield_digest_deliveries').selectAll().where('account_id', '=', accountId).execute()).toEqual([])
    } finally {
      await sql`UPDATE push_notification_preferences SET quiet_hours_enabled = false WHERE actor_id = ${actorId}`.execute(db)
    }
  })

  it('queues one digest per period and records it', async () => {
    const monday = new Date('2099-01-05T08:30:00Z') // Monday, 08:30 London
    await db.updateTable('follows').set({created_at: new Date('2099-01-04T12:00:00Z')}).where('id', '=', `follow-${suffix}`).execute()
    const digestDb = workerDb ?? db
    const first = await runDigestPass(digestDb as any, {now: monday})
    expect(first.queued).toBeGreaterThanOrEqual(2)
    await runDigestPass(digestDb as any, {now: monday})
    const rows = await db.selectFrom('greenfield_digest_deliveries').selectAll().where('account_id', '=', accountId).execute()
    expect(rows.map(row => row.digest_kind).sort()).toEqual(['morning', 'weekly'])
    expect(rows.every(row => row.outcome === 'queued' && row.mail_job_id)).toBe(true)
    const mail = await db.selectFrom('greenfield_mail_jobs').selectAll().where('mail_job_id', '=', rows[0]!.mail_job_id!).executeTakeFirstOrThrow()
    expect(['digest-weekly', 'digest-morning']).toContain(mail.template_id)
    expect(mail.text_body).toContain('1 new follower')
    expect(mail.recipient_safe).toBe('se***@example.test')
    // The pass queues the morning paper, not the plain digest: sections with
    // headlines in the HTML, and the paper title leading the text twin.
    const mails = await db.selectFrom('greenfield_mail_jobs').selectAll().where('mail_job_id', 'in', rows.map(row => row.mail_job_id!)).execute()
    expect(mails).toHaveLength(2)
    for (const queued of mails) {
      expect(queued.html_body).toContain('</h2>')
      expect(queued.html_body).toContain('New followers')
      expect(queued.text_body).toMatch(/Your (morning on|week on) Modula/)
    }
    expect((await service.preferences(accountId)).digests.recent.length).toBe(2)
  })

  it('registers all ten authenticated routes and rejects target-account injection', async () => {
    const routes = [
      ['GET', '/v1/accounts/me/app-preferences'],
      ['PATCH', '/v1/accounts/me/app-preferences'],
      ['GET', '/v1/accounts/me/mutes'],
      ['GET', '/v1/accounts/me/blocks'],
      ['GET', '/v1/creator/insights'],
      ['POST', '/v1/creator/impressions'],
      ['GET', '/v1/creator/payouts'],
      ['GET', '/v1/commerce/invoices'],
      ['POST', '/v1/auth/step-up/password'],
      ['GET', '/v1/account/deletion-requests/current'],
    ] as const
    for (const [method, url] of routes) {
      const response = await app.inject({method, url, payload: method === 'GET' ? undefined : {}})
      expect(response.statusCode, `${method} ${url}`).toBe(401)
    }

    const issuedA = await sessions.issue(accountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    const issuedB = await sessions.issue(fanAccountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    const authorizationA = {authorization: `Bearer ${issuedA.accessToken}`}
    const authorizationB = {authorization: `Bearer ${issuedB.accessToken}`}
    expect((await app.inject({method: 'PATCH', url: '/v1/accounts/me/app-preferences', headers: authorizationA, payload: {'feed.defaultMode': 'modules'}})).statusCode).toBe(200)
    expect((await app.inject({method: 'PATCH', url: '/v1/accounts/me/app-preferences', headers: authorizationB, payload: {'feed.defaultMode': 'for-you'}})).statusCode).toBe(200)
    const injected = await app.inject({method: 'GET', url: `/v1/accounts/me/app-preferences?accountId=${fanAccountId}`, headers: authorizationA})
    expect(injected.statusCode).toBe(200)
    expect(injected.json().data.preferences['feed.defaultMode']).toBe('modules')
    const rejected = await app.inject({method: 'PATCH', url: '/v1/accounts/me/app-preferences', headers: authorizationA, payload: {preferences: {'feed.defaultMode': 'following'}, accountId: fanAccountId}})
    expect(rejected.statusCode).toBe(400)
    expect(rejected.json().error).toMatchObject({code: 'VALIDATION_FAILED', fieldErrors: {accountId: expect.any(String)}})
    expect((await app.inject({method: 'GET', url: `/v1/accounts/${fanAccountId}/app-preferences`, headers: authorizationA})).statusCode).toBe(404)
    const stepUpInjection = await app.inject({method: 'POST', url: '/v1/auth/step-up/password', headers: authorizationA, payload: {password: 'correct horse battery', accountId: fanAccountId}})
    expect(stepUpInjection.statusCode).toBe(400)
    expect(stepUpInjection.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('computes insights and account-scopes relations, payouts and invoices', async () => {
    const insights = await service.insights(accountId, '7')
    expect(insights.series).toHaveLength(7)
    expect(insights.totals.followers).toBe(1)
    expect(insights.notTracked).toContain('impressions')
    await expect(service.insights(accountId, '5')).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const now = new Date()
    await db.insertInto('greenfield_creator_ledger_entries').values([
      {entry_id: `ledger-a-${suffix}`, account_id: accountId, entry_kind: 'earning', amount_minor: 125, currency: 'GBP', description: 'A only', source: 'settings-test', source_reference: `a-${suffix}`, occurred_at: now, created_at: now},
      {entry_id: `ledger-b-${suffix}`, account_id: fanAccountId, entry_kind: 'earning', amount_minor: 900, currency: 'USD', description: 'B only', source: 'settings-test', source_reference: `b-${suffix}`, occurred_at: now, created_at: now},
    ]).execute()
    await db.insertInto('greenfield_commerce_invoices').values([
      {invoice_id: `invoice-a-${suffix}`, account_id: accountId, invoice_number: `A-${suffix}`, state: 'open', description: 'A only', total_minor: 125, currency: 'GBP', provider: 'none', provider_reference: null, issued_at: now, paid_at: null, created_at: now},
      {invoice_id: `invoice-b-${suffix}`, account_id: fanAccountId, invoice_number: `B-${suffix}`, state: 'open', description: 'B only', total_minor: 900, currency: 'USD', provider: 'none', provider_reference: null, issued_at: now, paid_at: null, created_at: now},
    ]).execute()
    await db.insertInto('mutes').values({id: `mute-a-${suffix}`, muter_actor_id: actorId, muted_actor_id: fanActorId, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('blocks').values({id: `block-b-${suffix}`, blocker_actor_id: fanActorId, blocked_actor_id: actorId, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()

    const payoutsA = await service.payouts(accountId)
    const payoutsB = await service.payouts(fanAccountId)
    expect(payoutsA).toMatchObject({provider: null, payoutsEnabled: false, entries: [{entryId: `ledger-a-${suffix}`}]})
    expect(payoutsB).toMatchObject({provider: null, payoutsEnabled: false, entries: [{entryId: `ledger-b-${suffix}`}]})
    expect((await service.invoices(accountId)).items.map(item => item.invoiceId)).toEqual([`invoice-a-${suffix}`])
    expect((await service.invoices(fanAccountId)).items.map(item => item.invoiceId)).toEqual([`invoice-b-${suffix}`])
    expect((await service.mutes(accountId)).items.map(item => item.actorId)).toEqual([fanActorId])
    expect((await service.mutes(fanAccountId)).items).toEqual([])
    expect((await service.blocks(fanAccountId)).items.map(item => item.actorId)).toEqual([actorId])
    expect((await service.blocks(accountId)).items).toEqual([])
  })

  it('records creator impressions with per-viewer-per-day dedup and reports them in insights', async () => {
    const postId = `post-${suffix}`
    await db.insertInto('posts').values({
      id: postId,
      author_actor_id: actorId,
      kind: 'text',
      text: 'Creator view tracking post',
      feed: 'following',
      audience: 'public',
      reply_permission: 'everyone',
    }).execute()
    const issuedA = await sessions.issue(accountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    const issuedB = await sessions.issue(fanAccountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    const authA = {authorization: `Bearer ${issuedA.accessToken}`}
    const authB = {authorization: `Bearer ${issuedB.accessToken}`}
    const today = new Date().toISOString().slice(0, 10)

    // Fan views A's post and profile, twice each across two requests: dedup keeps one of each.
    const first = await app.inject({method: 'POST', url: '/v1/creator/impressions', headers: authB, payload: {events: [
      {kind: 'post', postId}, {kind: 'post', postId}, {kind: 'profile', profileId: `profile-a-${suffix}`},
    ]}})
    expect(first.statusCode).toBe(200)
    expect(first.json().data).toEqual({received: 3, recorded: 2, skipped: 0, duplicates: 1})
    const second = await app.inject({method: 'POST', url: '/v1/creator/impressions', headers: authB, payload: {events: [
      {kind: 'post', postId}, {kind: 'profile', profileId: `profile-a-${suffix}`},
    ]}})
    expect(second.statusCode).toBe(200)
    expect(second.json().data).toEqual({received: 2, recorded: 0, skipped: 0, duplicates: 2})

    // Own views and unknown targets are skipped, never recorded.
    const own = await app.inject({method: 'POST', url: '/v1/creator/impressions', headers: authA, payload: {events: [
      {kind: 'post', postId}, {kind: 'profile', profileId: `profile-a-${suffix}`}, {kind: 'post', postId: 'no-such-post'},
    ]}})
    expect(own.statusCode).toBe(200)
    expect(own.json().data).toEqual({received: 3, recorded: 0, skipped: 3, duplicates: 0})

    // Batch and payload validation, and authentication.
    const tooMany = await app.inject({method: 'POST', url: '/v1/creator/impressions', headers: authB, payload: {events: Array.from({length: 101}, (_, i) => ({kind: 'post', postId: `p${i}`}))}})
    expect(tooMany.statusCode).toBe(400)
    expect(tooMany.json().error.code).toBe('VALIDATION_FAILED')
    const unauthenticated = await app.inject({method: 'POST', url: '/v1/creator/impressions', payload: {events: [{kind: 'post', postId}]}})
    expect(unauthenticated.statusCode).toBe(401)

    // Insights: one post view + one profile view from one viewer today, so reach is 1, not 2.
    const insights = await service.insights(accountId, '7')
    expect(insights.series).toHaveLength(7)
    const point = insights.series.find(item => item.date === today)
    expect(point).toMatchObject({postViews: 1, profileViews: 1, reach: 1})
    expect(insights.totals).toMatchObject({postViews: 1, profileViews: 1, reach: 1})
    expect(insights.viewTrackingSince).toBe(today)
    expect(insights.notTracked).toEqual(['impressions'])
    expect(insights.topPosts.find(post => post.postId === postId)?.views).toBe(1)
    // The fan's own insights stay empty: views count for the author, not the viewer.
    const fanInsights = await service.insights(fanAccountId, '7')
    expect(fanInsights.totals).toMatchObject({postViews: 0, profileViews: 0, reach: 0})
    expect(fanInsights.viewTrackingSince).toBeNull()
  })

  it('steps up with the account password and rate limits guesses', async () => {
    const issued = await sessions.issue(accountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    const auth = {accountId, sessionId: issued.sessionId}
    await expect(service.passwordStepUp(auth, {password: 'correct horse battery', accountId: fanAccountId})).rejects.toMatchObject({code: 'VALIDATION_FAILED', field: 'accountId'})
    await expect(service.passwordStepUp(auth, {password: 'wrong'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const result = await service.passwordStepUp(auth, {password: 'correct horse battery'})
    expect(result.stepUp).toBe(true)
    const resolved = await sessions.resolveAccess(issued.accessToken)
    expect(resolved?.authenticationStrength).toBe('medium')
    expect(Date.now() - resolved!.recentAuthenticationAt!.getTime()).toBeLessThan(5_000)
    const issuedB = await sessions.issue(fanAccountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    await expect(service.passwordStepUp({accountId: fanAccountId, sessionId: issuedB.sessionId}, {password: 'another correct horse'})).resolves.toMatchObject({stepUp: true})
    for (let index = 0; index < 5; index += 1) await service.passwordStepUp(auth, {password: `nope-${index}`}).catch(() => undefined)
    await expect(service.passwordStepUp(auth, {password: 'correct horse battery'})).rejects.toMatchObject({code: 'RATE_LIMITED'})
    expect((await service.currentDeletion(accountId)).request).toBeNull()
  })

  it('tells the client when a rate-limited password step-up can be retried (Retry-After and details.retryAfterSeconds)', async () => {
    const issued = await sessions.issue(fanAccountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    const headers = {authorization: `Bearer ${issued.accessToken}`}
    const stepUp = (password: string) => app.inject({method: 'POST', url: '/v1/auth/step-up/password', headers, payload: {password}})
    for (let index = 0; index < 5; index += 1) expect((await stepUp(`nope-${index}`)).statusCode).toBe(400)
    const limited = await stepUp('another correct horse')
    expect(limited.statusCode).toBe(429)
    const retryAfter = Number(limited.headers['retry-after'])
    expect(Number.isInteger(retryAfter)).toBe(true)
    expect(retryAfter).toBeGreaterThan(14 * 60)
    expect(retryAfter).toBeLessThanOrEqual(15 * 60)
    expect(limited.json().error).toMatchObject({code: 'RATE_LIMITED', retryable: true, details: {retryAfterSeconds: retryAfter}})
    // Errors without a known reset time are unchanged: no Retry-After, no details.
    const invalid = await stepUp('')
    expect(invalid.statusCode).toBe(400)
    expect(invalid.headers['retry-after']).toBeUndefined()
    expect(invalid.json().error.details).toBeUndefined()
  })

  it('pages and searches mute and block lists without skipping tied rows', async () => {
    const now = new Date()
    // Three more muted people sharing one timestamp, plus one whose mute was
    // undone. The tie is the point: a cursor carrying only the timestamp
    // would skip or repeat whoever shares it.
    const people = [
      {key: 'c', handle: `pagec${suffix}`, displayName: 'Page % Person'},
      {key: 'd', handle: `paged${suffix}`, displayName: 'Page Other'},
      {key: 'e', handle: `zebra${suffix}`, displayName: 'Zebra'},
      {key: 'f', handle: `pagef${suffix}`, displayName: 'Page Gone'},
    ]
    await db.insertInto('greenfield_accounts').values(people.map(person => ({
      account_id: `settings-${person.key}-${suffix}`, primary_handle: person.handle, status: 'active', created_at: now, updated_at: now,
    }))).execute()
    await db.insertInto('actors').values(people.map(person => ({
      id: `actor-${person.key}-${suffix}`, account_id: `settings-${person.key}-${suffix}`, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1,
    })) as any).execute()
    await db.insertInto('profiles').values(people.map(person => ({
      id: `profile-${person.key}-${suffix}`, actor_id: `actor-${person.key}-${suffix}`, handle: person.handle, display_name: person.displayName, kind: 'person', bio: '', avatar_url: null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null, website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'private', module_count: 0, featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    }))).execute()
    const tied = new Date('2026-01-01T00:00:00.123Z')
    await db.insertInto('mutes').values(people.map((person, index) => ({
      id: `mute-page-${index + 1}-${suffix}`, muter_actor_id: actorId, muted_actor_id: `actor-${person.key}-${suffix}`,
      created_at: tied, updated_at: tied, deleted_at: person.key === 'f' ? now : null, version: 1,
    }))).execute()
    await db.insertInto('blocks').values(['c', 'd'].map((key, index) => ({
      id: `block-page-${index + 1}-${suffix}`, blocker_actor_id: actorId, blocked_actor_id: `actor-${key}-${suffix}`,
      created_at: tied, updated_at: tied, deleted_at: null, version: 1,
    }))).execute()

    // No query: the pre-pagination answer, plus the additive fields. The fan
    // muted earlier in this suite is newest; the tied rows follow by id.
    const all = await service.mutes(accountId)
    expect(all.items.map(item => item.actorId)).toEqual([fanActorId, `actor-e-${suffix}`, `actor-d-${suffix}`, `actor-c-${suffix}`])
    expect(all).toMatchObject({total: 4, hasMore: false, nextCursor: null})

    const first = await service.mutes(accountId, {limit: '2'})
    expect(first.items.map(item => item.actorId)).toEqual([fanActorId, `actor-e-${suffix}`])
    expect(first).toMatchObject({total: 4, hasMore: true})
    const second = await service.mutes(accountId, {limit: '2', cursor: first.nextCursor!})
    expect(second.items.map(item => item.actorId)).toEqual([`actor-d-${suffix}`, `actor-c-${suffix}`])
    expect(second).toMatchObject({total: 4, hasMore: false, nextCursor: null})
    // One at a time through the tie: nobody skipped, nobody twice.
    const walked: string[] = []
    let cursor: string | undefined
    do {
      const page = await service.mutes(accountId, {limit: '1', ...(cursor ? {cursor} : {})})
      walked.push(...page.items.map(item => item.actorId))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(walked).toEqual(all.items.map(item => item.actorId))

    // Search by display name, by @handle, and literally: % is text, and the
    // undone mute never comes back.
    expect((await service.mutes(accountId, {q: 'page'})).items.map(item => item.actorId)).toEqual([`actor-d-${suffix}`, `actor-c-${suffix}`])
    expect((await service.mutes(accountId, {q: `@zebra${suffix}`})).total).toBe(1)
    expect((await service.mutes(accountId, {q: '%'})).items.map(item => item.actorId)).toEqual([`actor-c-${suffix}`])
    expect((await service.mutes(accountId, {q: '_'})).total).toBe(0)
    // Search and paging compose, and total counts the search, not the page.
    const searched = await service.mutes(accountId, {q: 'page', limit: '1'})
    expect(searched).toMatchObject({total: 2, hasMore: true})
    expect((await service.mutes(accountId, {q: 'page', limit: '1', cursor: searched.nextCursor!})).items.map(item => item.actorId)).toEqual([`actor-c-${suffix}`])

    // Blocks page the same way, stay account-scoped, and refuse a mute cursor.
    const blockPage = await service.blocks(accountId, {limit: '1'})
    expect(blockPage).toMatchObject({total: 2, hasMore: true})
    expect((await service.blocks(accountId, {limit: '1', cursor: blockPage.nextCursor!})).items.map(item => item.actorId)).toEqual([`actor-c-${suffix}`])
    expect((await service.mutes(fanAccountId, {q: 'page'})).total).toBe(0)
    await expect(service.blocks(accountId, {cursor: first.nextCursor!})).rejects.toMatchObject({code: 'VALIDATION_FAILED', field: 'cursor'})

    for (const query of [{limit: '0'}, {limit: '501'}, {limit: '1.5'}, {limit: '-1'}, {limit: ['2']}, {cursor: 'not-a-cursor'}, {cursor: Buffer.from('{"v":1}').toString('base64url')}, {q: 'x'.repeat(81)}, {accountId: fanAccountId}]) {
      await expect(service.mutes(accountId, query)).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    }

    // Calendar-invalid forged cursors are a validation error, never a
    // failed timestamptz cast: Date.parse rolls 2026-02-30 into March
    // and accepts year 0000, but Postgres refuses both.
    const forgedCursor = (s: string) => Buffer.from(JSON.stringify({v: 1, k: 'mutes', s, i: 'x'})).toString('base64url')
    for (const s of ['2026-02-30T00:00:00.000000Z', '0000-01-01T00:00:00.123456Z']) {
      await expect(service.mutes(accountId, {cursor: forgedCursor(s)})).rejects.toMatchObject({code: 'VALIDATION_FAILED', field: 'cursor'})
    }

    const issued = await sessions.issue(accountId, {authenticationStrength: 'low', recentAuthenticationAt: new Date(0)} as any)
    const headers = {authorization: `Bearer ${issued.accessToken}`}
    const routed = await app.inject({method: 'GET', url: '/v1/accounts/me/mutes?limit=1&q=page', headers})
    expect(routed.statusCode).toBe(200)
    expect(routed.json().data).toMatchObject({total: 2, hasMore: true})
    expect(routed.json().data.items).toHaveLength(1)
    expect((await app.inject({method: 'GET', url: `/v1/accounts/me/blocks?accountId=${fanAccountId}`, headers})).statusCode).toBe(400)
    expect((await app.inject({method: 'GET', url: '/v1/accounts/me/mutes?limit=2&limit=3', headers})).statusCode).toBe(400)
  })
})
