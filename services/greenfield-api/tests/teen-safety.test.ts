import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {enqueuePush} from '../src/domains/push/service.js'
import {isTeenInQuietHours} from '../src/domains/teen-safety/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// P17 Teen Accounts + Family Centre (migration 153): age-gated defaults
// (under-18 private by default, stricter messaging, screen-time and
// quiet-hours limits), parental links with activity summaries that never
// expose DM content, and reporting on behalf.
describeIfDb('P17 Teen Accounts + Family Centre', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-teen-safety-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4051'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4051'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  /** Date of birth exactly `years` ago today (YYYY-MM-DD). */
  function dobYearsAgo(years: number): string {
    const now = new Date()
    const dob = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate()))
    return dob.toISOString().slice(0, 10)
  }

  async function createVerifiedUser(handle: string, displayName: string, dateOfBirth?: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite', ...(dateOfBirth ? {dateOfBirth} : {})},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })

  async function profileVisibility(actorId: string): Promise<string> {
    const row = await db.selectFrom('profiles').select('visibility').where('actor_id', '=', actorId).executeTakeFirstOrThrow()
    return row.visibility
  }

  async function linkParentToTeen(parent: User, teen: User) {
    const created = await authed(parent, 'POST', '/v1/family-centre/links', {teenHandle: teen.handle})
    expect(created.statusCode, created.body).toBe(201)
    const link = created.json().data
    expect(link.status).toBe('pending')
    const accepted = await authed(teen, 'POST', `/v1/family-centre/links/${link.id}/accept`)
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json().data.status).toBe('active')
    return accepted.json().data
  }

  it('advertises the policy (config defaults) through the capabilities endpoint', async () => {
    const user = await createVerifiedUser(`p17-cap-${suffix}`, 'Cap User')
    const response = await authed(user, 'GET', '/v1/safety/capabilities')
    expect(response.statusCode, response.body).toBe(200)
    const caps = response.json().data
    expect(caps.enabled).toBe(true)
    expect(caps.teenAge).toBe(18)
    expect(caps.youngTeenAge).toBe(16)
    expect(caps.defaultDailyScreenTimeMinutes).toBe(60)
    expect(caps.quietHours).toEqual({start: 22, end: 7})
    expect(caps.maxParentsPerTeen).toBe(2)
    expect(caps.parentCanSee).toEqual(expect.arrayContaining(['time spent', 'follows', 'reports']))
    expect(caps.parentCannotSee).toEqual(expect.arrayContaining(['DM content']))
  })

  it('derives the age group at registration (13 young-teen, 17 teen, 18 adult, unset unknown)', async () => {
    const youngTeen = await createVerifiedUser(`p17-young-${suffix}`, 'Young Teen', dobYearsAgo(13))
    const teen = await createVerifiedUser(`p17-teen-${suffix}`, 'Teen', dobYearsAgo(17))
    const adult = await createVerifiedUser(`p17-adult-${suffix}`, 'Adult', dobYearsAgo(25))
    const unknown = await createVerifiedUser(`p17-unknown-${suffix}`, 'Unknown')
    expect((await authed(youngTeen, 'GET', '/v1/accounts/me/age')).json().data).toMatchObject({ageGroup: 'young-teen', dateOfBirthSet: true, dateOfBirth: dobYearsAgo(13)})
    expect((await authed(teen, 'GET', '/v1/accounts/me/age')).json().data.ageGroup).toBe('teen')
    expect((await authed(adult, 'GET', '/v1/accounts/me/age')).json().data.ageGroup).toBe('adult')
    expect((await authed(unknown, 'GET', '/v1/accounts/me/age')).json().data).toMatchObject({ageGroup: 'unknown', dateOfBirthSet: false})
  })

  it('sets the date of birth once, with birthday-today boundaries and invalid dates rejected', async () => {
    // Birthday today counts: exactly 18 is an adult, exactly 16 is a teen.
    const justAdult = await createVerifiedUser(`p17-18-${suffix}`, 'Just Adult')
    expect((await authed(justAdult, 'POST', '/v1/accounts/me/date-of-birth', {dateOfBirth: dobYearsAgo(18)})).json().data.ageGroup).toBe('adult')
    const justTeen = await createVerifiedUser(`p17-16-${suffix}`, 'Just Teen')
    expect((await authed(justTeen, 'POST', '/v1/accounts/me/date-of-birth', {dateOfBirth: dobYearsAgo(16)})).json().data.ageGroup).toBe('teen')

    // Set-once: a second set is a conflict, even for the owner.
    const again = await authed(justTeen, 'POST', '/v1/accounts/me/date-of-birth', {dateOfBirth: dobYearsAgo(20)})
    expect(again.statusCode, again.body).toBe(409)
    // Invalid dates are rejected.
    const invalid = await createVerifiedUser(`p17-inv-${suffix}`, 'Invalid Dob')
    for (const bad of ['2030-01-01', 'not-a-date', '1900-01-01', '2020-02-30']) {
      const response = await authed(invalid, 'POST', '/v1/accounts/me/date-of-birth', {dateOfBirth: bad})
      expect(response.statusCode, `${bad}: ${response.body}`).toBe(400)
    }
  })

  it('registers under-18 accounts private by default and blocks them going public', async () => {
    const youngTeen = await createVerifiedUser(`p17-priv-${suffix}`, 'Private Teen', dobYearsAgo(14))
    const adult = await createVerifiedUser(`p17-pub-${suffix}`, 'Public Adult', dobYearsAgo(30))
    expect(await profileVisibility(youngTeen.actorId)).toBe('followers')
    expect(await profileVisibility(adult.actorId)).toBe('public')
    const blocked = await authed(youngTeen, 'PATCH', '/v1/profiles/me', {visibility: 'public'})
    expect(blocked.statusCode, blocked.body).toBe(403)
    expect(await profileVisibility(youngTeen.actorId)).toBe('followers')
    const allowed = await authed(adult, 'PATCH', '/v1/profiles/me', {visibility: 'followers'})
    expect(allowed.statusCode, allowed.body).toBe(200)
  })

  it('links a parent to a teen, and the parent summary has time/follows/reports but no DM content', async () => {
    const parent = await createVerifiedUser(`p17-dad-${suffix}`, 'Dad', dobYearsAgo(40))
    const teen = await createVerifiedUser(`p17-kid-${suffix}`, 'Kid', dobYearsAgo(15))
    const stranger = await createVerifiedUser(`p17-str-${suffix}`, 'Stranger', dobYearsAgo(35))
    const link = await linkParentToTeen(parent, teen)
    expect(link.parentAgeVerified).toBe(true)

    // Duplicate live link is a conflict.
    const duplicate = await authed(parent, 'POST', '/v1/family-centre/links', {teenHandle: teen.handle})
    expect(duplicate.statusCode).toBe(409)

    // The teen followed someone; the parent summary shows the follow.
    const friend = await createVerifiedUser(`p17-fr-${suffix}`, 'Friend', dobYearsAgo(28))
    const followed = await authed(teen, 'POST', `/v1/profiles/${friend.profileId}/follow`)
    expect(followed.statusCode, followed.body).toBe(200)

    // One heartbeat = at least one active minute today.
    const heartbeat = await authed(teen, 'POST', '/v1/presence/heartbeat')
    expect(heartbeat.statusCode, heartbeat.body).toBe(200)

    const summary = await authed(parent, 'GET', `/v1/family-centre/children/${teen.actorId}/summary`)
    expect(summary.statusCode, summary.body).toBe(200)
    const data = summary.json().data
    expect(data.ageGroup).toBe('young-teen')
    expect(data.screenTime.todayMinutes).toBeGreaterThanOrEqual(1)
    expect(data.screenTime.dailyLimitMinutes).toBe(60)
    expect(data.follows.followingCount).toBe(1)
    expect(data.follows.recentFollows[0].handle).toBe(friend.handle)
    expect(data.reports.filedByTeen.count).toBe(0)
    expect(data.settings.messagingMode).toBe('parents-only')
    const serialized = JSON.stringify(data)
    expect(serialized).not.toMatch(/conversation|message|dmContent/i)

    // A non-parent gets nothing.
    const denied = await authed(stranger, 'GET', `/v1/family-centre/children/${teen.actorId}/summary`)
    expect(denied.statusCode, denied.body).toBe(403)

    // The parent sees their linked children.
    const children = await authed(parent, 'GET', '/v1/family-centre/children')
    expect(children.statusCode).toBe(200)
    expect(children.json().data.items).toHaveLength(1)
    expect(children.json().data.items[0].teen.handle).toBe(teen.handle)
  })

  it('lets a parent set limits; the teen can only tighten, never loosen', async () => {
    const parent = await createVerifiedUser(`p17-mum-${suffix}`, 'Mum', dobYearsAgo(38))
    const teen = await createVerifiedUser(`p17-lim-${suffix}`, 'Limited', dobYearsAgo(17))
    await linkParentToTeen(parent, teen)
    const set = await authed(parent, 'PATCH', `/v1/family-centre/children/${teen.actorId}/limits`, {
      dailyScreenTimeMinutes: 30,
      quietHoursStart: 21,
      quietHoursEnd: 7,
    })
    expect(set.statusCode, set.body).toBe(200)
    expect(set.json().data.dailyScreenTimeMinutes).toBe(30)
    expect(set.json().data.limitsSetByParent).toBe(true)
    // Loosening is forbidden for the teen…
    const loosen = await authed(teen, 'PATCH', '/v1/safety/me/settings', {dailyScreenTimeMinutes: 120})
    expect(loosen.statusCode, loosen.body).toBe(403)
    const loosenQuiet = await authed(teen, 'PATCH', '/v1/safety/me/settings', {quietHoursStart: 23})
    expect(loosenQuiet.statusCode, loosenQuiet.body).toBe(403)
    // …tightening is allowed.
    const tighten = await authed(teen, 'PATCH', '/v1/safety/me/settings', {dailyScreenTimeMinutes: 15})
    expect(tighten.statusCode, tighten.body).toBe(200)
    expect(tighten.json().data.dailyScreenTimeMinutes).toBe(15)
  })

  it('allows a public profile for 16-17 only with a parent permission, and revokes it back to private', async () => {
    const parent = await createVerifiedUser(`p17-pp-${suffix}`, 'Public Parent', dobYearsAgo(42))
    const teen = await createVerifiedUser(`p17-pp-t-${suffix}`, 'Public Teen', dobYearsAgo(17))
    const youngTeen = await createVerifiedUser(`p17-pp-y-${suffix}`, 'Public Young', dobYearsAgo(14))
    await linkParentToTeen(parent, teen)
    await linkParentToTeen(parent, youngTeen)
    // Under-16s can never be public, even with a parent permission.
    const youngGrant = await authed(parent, 'POST', `/v1/family-centre/children/${youngTeen.actorId}/allow-public-profile`, {allowed: true})
    expect(youngGrant.statusCode, youngGrant.body).toBe(400)
    const grant = await authed(parent, 'POST', `/v1/family-centre/children/${teen.actorId}/allow-public-profile`, {allowed: true})
    expect(grant.statusCode, grant.body).toBe(200)
    expect(grant.json().data.allowPublicProfile).toBe(true)
    const goPublic = await authed(teen, 'PATCH', '/v1/profiles/me', {visibility: 'public'})
    expect(goPublic.statusCode, goPublic.body).toBe(200)
    expect(await profileVisibility(teen.actorId)).toBe('public')
    // Revoking the permission flips the profile back to followers-only.
    const revokeGrant = await authed(parent, 'POST', `/v1/family-centre/children/${teen.actorId}/allow-public-profile`, {allowed: false})
    expect(revokeGrant.statusCode, revokeGrant.body).toBe(200)
    expect(await profileVisibility(teen.actorId)).toBe('followers')
    const blockedAgain = await authed(teen, 'PATCH', '/v1/profiles/me', {visibility: 'public'})
    expect(blockedAgain.statusCode, blockedAgain.body).toBe(403)
  })

  it('enforces teen messaging rules: strangers blocked, linked parents and followed accounts allowed', async () => {
    const parent = await createVerifiedUser(`p17-dm-p-${suffix}`, 'DM Parent', dobYearsAgo(41))
    const youngTeen = await createVerifiedUser(`p17-dm-y-${suffix}`, 'DM Young', dobYearsAgo(13))
    const teen = await createVerifiedUser(`p17-dm-t-${suffix}`, 'DM Teen', dobYearsAgo(17))
    const stranger = await createVerifiedUser(`p17-dm-s-${suffix}`, 'DM Stranger', dobYearsAgo(29))
    const friend = await createVerifiedUser(`p17-dm-f-${suffix}`, 'DM Friend', dobYearsAgo(26))
    await linkParentToTeen(parent, youngTeen)
    await linkParentToTeen(parent, teen)

    // Young teen (parents-only): stranger blocked, followed non-parent blocked, parent allowed.
    expect((await authed(stranger, 'POST', '/v1/conversations', {handle: youngTeen.handle})).statusCode).toBe(403)
    const followedYoung = await authed(youngTeen, 'POST', `/v1/profiles/${friend.profileId}/follow`)
    expect(followedYoung.statusCode, followedYoung.body).toBe(200)
    expect((await authed(friend, 'POST', '/v1/conversations', {handle: youngTeen.handle})).statusCode).toBe(403)
    const parentDm = await authed(parent, 'POST', '/v1/conversations', {handle: youngTeen.handle})
    expect(parentDm.statusCode, parentDm.body).toBe(201)

    // Teen (followed-only): stranger blocked, followed account allowed, parent allowed.
    expect((await authed(stranger, 'POST', '/v1/conversations', {handle: teen.handle})).statusCode).toBe(403)
    const followedTeen = await authed(teen, 'POST', `/v1/profiles/${friend.profileId}/follow`)
    expect(followedTeen.statusCode, followedTeen.body).toBe(200)
    const friendDm = await authed(friend, 'POST', '/v1/conversations', {handle: teen.handle})
    expect(friendDm.statusCode, friendDm.body).toBe(201)
    const parentDmTeen = await authed(parent, 'POST', '/v1/conversations', {handle: teen.handle})
    expect(parentDmTeen.statusCode, parentDmTeen.body).toBe(201)

    // A parent-set messaging mode of 'off' blocks everyone, parents included.
    const off = await authed(parent, 'PATCH', `/v1/family-centre/children/${teen.actorId}/limits`, {messagingMode: 'off'})
    expect(off.statusCode, off.body).toBe(200)
    expect((await authed(parent, 'POST', '/v1/conversations', {handle: teen.handle})).statusCode).toBe(403)
  })

  it('supports reporting on behalf and surfaces reports in the parent summary', async () => {
    const parent = await createVerifiedUser(`p17-rp-p-${suffix}`, 'Report Parent', dobYearsAgo(39))
    const teen = await createVerifiedUser(`p17-rp-t-${suffix}`, 'Report Teen', dobYearsAgo(15))
    const stranger = await createVerifiedUser(`p17-rp-s-${suffix}`, 'Report Stranger', dobYearsAgo(33))
    const poster = await createVerifiedUser(`p17-rp-po-${suffix}`, 'Poster', dobYearsAgo(27))
    await linkParentToTeen(parent, teen)

    // The teen files their own report on a post.
    const post = await authed(poster, 'POST', '/v1/posts', {
      text: 'Reportable post', audience: 'public', feed: 'forYou', idempotencyKey: `p17-rp-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    const postId = post.json().data.id
    const ownReport = await authed(teen, 'POST', '/v1/reports', {targetType: 'post', targetId: postId, category: 'spam'})
    expect(ownReport.statusCode, ownReport.body).toBe(201)

    // A report against the teen's profile.
    const against = await authed(poster, 'POST', '/v1/reports', {targetType: 'profile', targetId: teen.profileId, category: 'harassment'})
    expect(against.statusCode, against.body).toBe(201)

    // The parent reports on behalf of the teen; the response carries the attribution.
    const onBehalf = await authed(parent, 'POST', '/v1/reports', {
      targetType: 'post', targetId: postId, category: 'harassment', onBehalfOfActorId: teen.actorId,
    })
    expect(onBehalf.statusCode, onBehalf.body).toBe(201)
    expect(onBehalf.json().data.onBehalfOfActorId).toBe(teen.actorId)

    // A non-parent cannot report on behalf.
    const forbidden = await authed(stranger, 'POST', '/v1/reports', {
      targetType: 'post', targetId: postId, category: 'spam', onBehalfOfActorId: teen.actorId,
    })
    expect(forbidden.statusCode, forbidden.body).toBe(403)

    const summary = await authed(parent, 'GET', `/v1/family-centre/children/${teen.actorId}/summary`)
    expect(summary.statusCode, summary.body).toBe(200)
    const reports = summary.json().data.reports
    expect(reports.filedByTeen.count).toBe(1)
    expect(reports.filedAgainstTeen.count).toBe(1)
    expect(reports.filedOnBehalf.count).toBe(1)
    // Report entries carry category/status only — never the details text.
    expect(reports.filedByTeen.recent[0]).not.toHaveProperty('details')
  })

  it('blocks a known minor from linking as a parent, and enforces the parent cap', async () => {
    const minorParent = await createVerifiedUser(`p17-mp-${suffix}`, 'Minor Parent', dobYearsAgo(17))
    const teen = await createVerifiedUser(`p17-mp-t-${suffix}`, 'Minor Teen', dobYearsAgo(13))
    const blocked = await authed(minorParent, 'POST', '/v1/family-centre/links', {teenHandle: teen.handle})
    expect(blocked.statusCode, blocked.body).toBe(403)

    const parent1 = await createVerifiedUser(`p17-cap1-${suffix}`, 'Cap One', dobYearsAgo(40))
    const parent2 = await createVerifiedUser(`p17-cap2-${suffix}`, 'Cap Two', dobYearsAgo(41))
    const parent3 = await createVerifiedUser(`p17-cap3-${suffix}`, 'Cap Three', dobYearsAgo(42))
    await linkParentToTeen(parent1, teen)
    await linkParentToTeen(parent2, teen)
    const overCap = await authed(parent3, 'POST', '/v1/family-centre/links', {teenHandle: teen.handle})
    expect(overCap.statusCode, overCap.body).toBe(409)
  })

  it('lets the teen decline a link and revoke an active one (revocation ends the summary)', async () => {
    const parent = await createVerifiedUser(`p17-rv-p-${suffix}`, 'Revoke Parent', dobYearsAgo(44))
    const teen = await createVerifiedUser(`p17-rv-t-${suffix}`, 'Revoke Teen', dobYearsAgo(15))
    const other = await createVerifiedUser(`p17-rv-o-${suffix}`, 'Other Parent', dobYearsAgo(45))
    const link = await linkParentToTeen(parent, teen)

    const pending = await authed(other, 'POST', '/v1/family-centre/links', {teenHandle: teen.handle})
    expect(pending.statusCode, pending.body).toBe(201)
    const declined = await authed(teen, 'POST', `/v1/family-centre/links/${pending.json().data.id}/decline`)
    expect(declined.statusCode, declined.body).toBe(200)
    expect(declined.json().data.status).toBe('declined')

    const revoked = await authed(teen, 'POST', `/v1/family-centre/links/${link.id}/revoke`)
    expect(revoked.statusCode, revoked.body).toBe(200)
    expect(revoked.json().data.status).toBe('revoked')
    const summary = await authed(parent, 'GET', `/v1/family-centre/children/${teen.actorId}/summary`)
    expect(summary.statusCode, summary.body).toBe(403)
    // A revoked link cannot be accepted afterwards.
    const reAccept = await authed(teen, 'POST', `/v1/family-centre/links/${link.id}/accept`)
    expect(reAccept.statusCode, reAccept.body).toBe(409)
  })

  it('creates concurrent direct conversations to a teen without deadlocking the pool', async () => {
    // Regression: the DM guard used to query through the pool from inside
    // the advisory-locked conversation transaction, which deadlocked the
    // pool (max 10) under concurrent creation. The guard must run on the
    // transaction. Six concurrent creations from a linked parent (allowed)
    // and six from a stranger (blocked) must all settle promptly.
    const parent = await createVerifiedUser(`p17-race-p-${suffix}`, 'Race Parent', dobYearsAgo(41))
    const teen = await createVerifiedUser(`p17-race-t-${suffix}`, 'Race Teen', dobYearsAgo(13))
    const stranger = await createVerifiedUser(`p17-race-s-${suffix}`, 'Race Stranger', dobYearsAgo(29))
    await linkParentToTeen(parent, teen)
    const allowed = await Promise.all(
      Array.from({length: 6}, () => authed(parent, 'POST', '/v1/conversations', {handle: teen.handle})),
    )
    expect(allowed.map(response => response.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 201])
    const ids = new Set(allowed.map(response => response.json().data.conversation.id))
    expect(ids.size).toBe(1)
    const blocked = await Promise.all(
      Array.from({length: 6}, () => authed(stranger, 'POST', '/v1/conversations', {handle: teen.handle})),
    )
    expect(blocked.map(response => response.statusCode)).toEqual([403, 403, 403, 403, 403, 403])
  })

  it('suppresses pushes to a teen inside quiet hours (and only then)', async () => {
    const parent = await createVerifiedUser(`p17-qh-p-${suffix}`, 'Quiet Parent', dobYearsAgo(43))
    const teen = await createVerifiedUser(`p17-qh-t-${suffix}`, 'Quiet Teen', dobYearsAgo(15))
    await linkParentToTeen(parent, teen)
    // The teen needs a registered device for a push to enqueue at all.
    await db
      .insertInto('push_device_tokens')
      .values({
        id: randomUUID(),
        account_id: teen.accountId,
        actor_id: teen.actorId,
        token: (randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')).slice(0, 64),
        platform: 'ios',
        environment: 'production',
        bundle_id: 'digital.modula.app.native',
        created_at: new Date(),
        updated_at: new Date(),
        last_seen_at: new Date(),
        disabled_at: null,
      })
      .execute()
    const push = () => enqueuePush(db, {
      recipientActorId: teen.actorId,
      category: 'messages',
      actorId: parent.actorId,
      body: 'Hello from your parent',
    })

    // Default quiet hours (22:00-07:00 UTC) do not cover midday: push goes through.
    const hour = new Date().getUTCHours()
    const coveringStart = hour
    const coveringEnd = (hour + 2) % 24
    const setQuiet = await authed(parent, 'PATCH', `/v1/family-centre/children/${teen.actorId}/limits`, {
      quietHoursStart: coveringStart,
      quietHoursEnd: coveringEnd,
    })
    expect(setQuiet.statusCode, setQuiet.body).toBe(200)
    expect(await push()).toBe(false)
    // Admin-style sends bypass quiet hours.
    expect(await enqueuePush(db, {
      recipientActorId: teen.actorId,
      category: 'system',
      actorId: parent.actorId,
      body: 'Operator announcement',
      bypassQuietHours: true,
    })).toBe(true)
    // Outside the window the push goes through again.
    const clearQuiet = await authed(parent, 'PATCH', `/v1/family-centre/children/${teen.actorId}/limits`, {
      quietHoursStart: (hour + 4) % 24,
      quietHoursEnd: (hour + 6) % 24,
    })
    expect(clearQuiet.statusCode, clearQuiet.body).toBe(200)
    expect(await push()).toBe(true)
  })

  it('never persists a settings row for an adult on read, and never suppresses adult night pushes', async () => {
    const adult = await createVerifiedUser(`p17-qh-a-${suffix}`, 'Quiet Adult', dobYearsAgo(30))
    // A read of the adult's settings must not persist a row (the leak:
    // the pre-fix read inserted one with quiet hours enabled 22:00-07:00).
    const settings = await authed(adult, 'GET', '/v1/safety/me/settings')
    expect(settings.statusCode, settings.body).toBe(200)
    expect(settings.json().data.ageGroup).toBe('adult')
    expect(settings.json().data.quietHoursEnabled).toBe(false)
    expect(settings.json().data.quietHoursActiveNow).toBe(false)
    const rowAfterRead = await db
      .selectFrom('greenfield_teen_safety_settings')
      .select('actor_id')
      .where('actor_id', '=', adult.actorId)
      .executeTakeFirst()
    expect(rowAfterRead).toBeUndefined()
    // Even a stale leaked row (quiet hours enabled, covering the night)
    // must not suppress an adult's night pushes.
    const night = new Date('2026-06-15T23:30:00.000Z')
    await db
      .insertInto('greenfield_teen_safety_settings')
      .values({
        actor_id: adult.actorId,
        daily_screen_time_minutes: null,
        quiet_hours_enabled: true,
        quiet_hours_start: 22,
        quiet_hours_end: 7,
        quiet_hours_time_zone: null,
        messaging_mode: 'followed-only',
        sensitive_content_limited: true,
        downloads_enabled: false,
        allow_public_profile: false,
        allow_public_profile_granted_by_actor_id: null,
        allow_public_profile_granted_at: null,
        limits_set_by_parent: false,
        created_at: night,
        updated_at: night,
        version: 1,
      })
      .execute()
    expect(await isTeenInQuietHours(db, adult.actorId, night)).toBe(false)
    await db.deleteFrom('greenfield_teen_safety_settings').where('actor_id', '=', adult.actorId).execute()
    // And a fresh adult read still leaves no row behind.
    expect((await authed(adult, 'GET', '/v1/safety/me/settings')).statusCode).toBe(200)
    expect(
      await db
        .selectFrom('greenfield_teen_safety_settings')
        .select('actor_id')
        .where('actor_id', '=', adult.actorId)
        .executeTakeFirst(),
    ).toBeUndefined()
  })
})
