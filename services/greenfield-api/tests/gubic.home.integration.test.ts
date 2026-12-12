import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {GubicHomeService} from '../src/gubic/home-service.js'

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

const GAME = 'digital.modula.games.orbit-tap'
const DELISTED = 'digital.modula.games.gone'
const PUBLISHER = 'pub-gubic-home-test'

describeIfDb('Gubic home (continue playing, opt-in friend activity)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let home: GubicHomeService
  const suffix = Date.now().toString(36)
  const databaseName = `modula_gubic_home_${process.pid}_${Date.now()}`
  let users: Record<string, {accountId: string; accessToken: string; actorId: string}> = {}
  const now = new Date()

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE "${databaseName}" OWNER modula_migrator`)
    await admin.end()
    const url = new URL(baseDatabaseUrl!)
    url.pathname = `/${databaseName}`
    Object.assign(process.env, {
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_TEST_INBAND_AUTH_TOKENS: '1', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4034',
      MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4034', MODULA_DATABASE_URL: url.toString(), MODULA_DATABASE_MIGRATOR_URL: url.toString(),
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite', MODULA_ATPROTO_ENABLED: 'false', MODULA_RATE_LIMIT_ENABLED: 'false',
      MODULA_MEDIA_ROOT: `/tmp/modula-gubic-home-${process.pid}`, MODULA_GUBIC_PLAY_ENABLED: 'true',
    })
    await migrateUp(url.toString())
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    for (const name of ['me', 'friend', 'oneway', 'blocked', 'quiet']) {
      users[name] = await createUser(`gh${name}${suffix}`.slice(0, 20))
    }
    await db.insertInto('greenfield_publishers').values({publisher_id: PUBLISHER, display_name: 'GUBIC Home Test', website: null, status: 'verified', trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null} as any).execute()
    for (const gameId of [GAME, DELISTED]) {
      await db.insertInto('greenfield_game_catalogue_entries').values({game_id: gameId, publisher_id: PUBLISHER, origin_type: 'independent-publisher', genre: 'Arcade', runtime_category: 'html5-javascript', availability: 'available', publication_status: 'draft'} as any).execute()
    }
    await db.insertInto('greenfield_gubic_achievements').values({game_id: GAME, achievement_key: 'first-star', title: 'First star', description: '', points: 10, hidden: false, retired: false} as any).execute()
    home = new GubicHomeService(db, loadConfig())
    // Registry publication is covered by registry suites; stub the published projection here.
    const game = {gameId: GAME, title: 'Orbit Tap', release: {version: '1.0.0'}} as any
    home.catalogue.listGames = async () => ({items: [game], nextCursor: null})

    // Friend graph: friend/blocked/quiet are mutual, oneway only follows me.
    for (const name of ['friend', 'blocked', 'quiet']) {
      await follow(users.me.actorId, users[name].actorId)
      await follow(users[name].actorId, users.me.actorId)
    }
    await follow(users.oneway.actorId, users.me.actorId)
    await db.insertInto('blocks').values({id: `block-${suffix}`, blocker_actor_id: users.me.actorId, blocked_actor_id: users.blocked.actorId} as any).execute()
    // quiet is Invisible: activity must not leak what that Focus hides.
    await db.insertInto('greenfield_actor_presence').values({actor_id: users.quiet.actorId, last_active_at: now, focus_masked: true, focus_idle_pinned: false}).execute()
  })

  afterAll(async () => {
    delete process.env.MODULA_GUBIC_PLAY_ENABLED
    await app?.close()
    await db?.destroy()
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [databaseName])
    await admin.query(`DROP DATABASE "${databaseName}"`)
    await admin.end()
  })

  async function follow(follower: string, followed: string) {
    await db.insertInto('follows').values({id: `f-${follower}-${followed}`.slice(0, 120), follower_actor_id: follower, followed_actor_id: followed} as any).execute()
  }

  async function played(accountId: string, gameId: string, at: Date, hidden = false) {
    await db.insertInto('greenfield_gubic_library_items').values({
      account_id: accountId, game_id: gameId, added_at: at, updated_at: at, hidden, favourite: false,
      last_played_at: at, play_count: 3, total_play_seconds: 600,
    }).execute()
  }

  it('is empty and private by default, and fails closed without authentication', async () => {
    expect(await home.home(users.me.accountId, now)).toMatchObject({
      continuePlaying: [], friendActivity: [],
      activitySharing: {shareRecentlyPlayed: false, shareAchievements: false},
    })
    expect((await app.inject({method: 'GET', url: '/v1/gubic/home'})).statusCode).toBe(401)
    expect((await app.inject({method: 'PUT', url: '/v1/gubic/me/activity-sharing', payload: {shareRecentlyPlayed: true}})).statusCode).toBe(401)
  })

  it('continues only real, still-published, unhidden play and marks fresh sessions', async () => {
    await played(users.me.accountId, GAME, new Date(now.getTime() - 60_000))
    await played(users.me.accountId, DELISTED, now)
    await db.insertInto('greenfield_gubic_play_sessions').values({
      session_id: `session-${suffix}`, account_id: users.me.accountId, game_id: GAME, release_version: '1.0.0',
      lobby_id: null, client_platform: 'ios', status: 'active',
      started_at: new Date(now.getTime() - 120_000), last_heartbeat_at: now,
    }).execute()
    const result = await home.home(users.me.accountId, now)
    expect(result.continuePlaying).toHaveLength(1)
    expect(result.continuePlaying[0]).toMatchObject({gameId: GAME, playCount: 3, totalPlaySeconds: 600, sessionActive: true})
    // A stale heartbeat is an abandoned process, not a game in progress.
    const later = await home.home(users.me.accountId, new Date(now.getTime() + 11 * 60_000))
    expect(later.continuePlaying[0].sessionActive).toBe(false)
  })

  it('shares friend activity only on opt-in, per kind, for mutual unblocked visible friends', async () => {
    for (const name of ['friend', 'oneway', 'blocked', 'quiet']) {
      await played(users[name].accountId, GAME, new Date(now.getTime() - 3_600_000))
      await db.insertInto('greenfield_gubic_achievement_unlocks').values({
        account_id: users[name].accountId, game_id: GAME, achievement_key: 'first-star',
        session_id: null, unlocked_at: new Date(now.getTime() - 1_800_000),
      }).execute()
    }
    // Nobody opted in yet: history is never shared retroactively by default.
    expect((await home.home(users.me.accountId, now)).friendActivity).toEqual([])

    for (const name of ['friend', 'oneway', 'blocked', 'quiet']) {
      await home.updateSharing(users[name].accountId, {shareRecentlyPlayed: true, shareAchievements: true})
    }
    const activity = (await home.home(users.me.accountId, now)).friendActivity
    // Only the mutual, unblocked, non-Invisible friend; newest first.
    expect(activity.map(item => item.kind)).toEqual(['achievement', 'recentlyPlayed'])
    expect(activity[0]).toMatchObject({gameId: GAME, achievement: {key: 'first-star', title: 'First star'}})
    expect(activity.every(item => item.identity.handle.startsWith('ghfriend'))).toBe(true)

    // Turning one kind off removes only that kind, immediately.
    await home.updateSharing(users.friend.accountId, {shareAchievements: false})
    expect((await home.home(users.me.accountId, now)).friendActivity.map(item => item.kind)).toEqual(['recentlyPlayed'])
    // Old activity falls out of the window.
    expect((await home.home(users.me.accountId, new Date(now.getTime() + 31 * 24 * 3_600_000))).friendActivity).toEqual([])
  })

  it('never shares a hidden or removed game, achievement included (review 6310584952)', async () => {
    await home.updateSharing(users.friend.accountId, {shareAchievements: true})
    expect((await home.home(users.me.accountId, now)).friendActivity.map(item => item.kind))
      .toEqual(['achievement', 'recentlyPlayed'])
    // Hidden after the unlock: both kinds disappear, not just the play.
    await db.updateTable('greenfield_gubic_library_items').set({hidden: true})
      .where('account_id', '=', users.friend.accountId).where('game_id', '=', GAME).execute()
    expect((await home.home(users.me.accountId, now)).friendActivity).toEqual([])
    await db.updateTable('greenfield_gubic_library_items').set({hidden: false})
      .where('account_id', '=', users.friend.accountId).where('game_id', '=', GAME).execute()
    expect((await home.home(users.me.accountId, now)).friendActivity).toHaveLength(2)
    // Removed from the library altogether: fail closed the same way.
    await db.deleteFrom('greenfield_gubic_library_items')
      .where('account_id', '=', users.friend.accountId).where('game_id', '=', GAME).execute()
    expect((await home.home(users.me.accountId, now)).friendActivity).toEqual([])
    await played(users.friend.accountId, GAME, new Date(now.getTime() - 3_600_000))
    // Own Continue Playing honours hidden too.
    await db.updateTable('greenfield_gubic_library_items').set({hidden: true})
      .where('account_id', '=', users.me.accountId).where('game_id', '=', GAME).execute()
    expect((await home.home(users.me.accountId, now)).continuePlaying).toEqual([])
    await db.updateTable('greenfield_gubic_library_items').set({hidden: false})
      .where('account_id', '=', users.me.accountId).where('game_id', '=', GAME).execute()
  })

  it('scopes the friend graph to the primary identity, never pooling actors (review 6310584952)', async () => {
    const secondary = async (accountId: string, label: string) => {
      const id = `actor-secondary-${label}-${suffix}`
      await db.insertInto('actors').values({id, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
      return id
    }
    const shareAll = async (accountId: string) => {
      await played(accountId, GAME, new Date(now.getTime() - 3_600_000))
      await db.insertInto('greenfield_gubic_achievement_unlocks').values({
        account_id: accountId, game_id: GAME, achievement_key: 'first-star',
        session_id: null, unlocked_at: new Date(now.getTime() - 1_800_000),
      }).execute()
      await home.updateSharing(accountId, {shareRecentlyPlayed: true, shareAchievements: true})
    }
    const mySecondary = await secondary(users.me.accountId, 'me')

    // Split mutuality: my secondary follows their primary, their
    // primary follows my primary, and my primary is mutual only with
    // their secondary. Pooled across actors this looked mutual twice;
    // primary to primary it never is.
    const split = await createUser(`ghsplit${suffix}`.slice(0, 20))
    const splitSecondary = await secondary(split.accountId, 'split')
    await follow(mySecondary, split.actorId)
    await follow(split.actorId, users.me.actorId)
    await follow(users.me.actorId, splitSecondary)
    await follow(splitSecondary, users.me.actorId)
    await shareAll(split.accountId)

    // Primary-mutual, but a secondary identity is Invisible: the
    // account-level activity is suppressed whole.
    const masked = await createUser(`ghmasked${suffix}`.slice(0, 20))
    const maskedSecondary = await secondary(masked.accountId, 'masked')
    await follow(users.me.actorId, masked.actorId)
    await follow(masked.actorId, users.me.actorId)
    await db.insertInto('greenfield_actor_presence').values({actor_id: maskedSecondary, last_active_at: now, focus_masked: true, focus_idle_pinned: false}).execute()
    await shareAll(masked.accountId)

    // Primary-mutual, but a block exists between secondary identities.
    const xblocked = await createUser(`ghxblock${suffix}`.slice(0, 20))
    const xblockedSecondary = await secondary(xblocked.accountId, 'xblock')
    await follow(users.me.actorId, xblocked.actorId)
    await follow(xblocked.actorId, users.me.actorId)
    await db.insertInto('blocks').values({id: `xblock-${suffix}`, blocker_actor_id: xblockedSecondary, blocked_actor_id: mySecondary} as any).execute()
    await shareAll(xblocked.accountId)

    const handles = (await home.home(users.me.accountId, now)).friendActivity.map(item => item.identity.handle)
    expect(handles.some(handle => handle.startsWith('ghsplit'))).toBe(false)
    expect(handles.some(handle => handle.startsWith('ghmasked'))).toBe(false)
    expect(handles.some(handle => handle.startsWith('ghxblock'))).toBe(false)
    // The plain primary-mutual friend is unaffected.
    expect(handles.every(handle => handle.startsWith('ghfriend'))).toBe(true)
    expect(handles).toHaveLength(2)
  })

  it('drops hidden achievements the viewer has not unlocked, key and title alike (find 141)', async () => {
    await db.insertInto('greenfield_gubic_achievements').values({game_id: GAME, achievement_key: 'secret-star', title: 'Secret star', description: '', points: 50, hidden: true, retired: false} as any).execute()
    await db.insertInto('greenfield_gubic_achievement_unlocks').values({
      account_id: users.friend.accountId, game_id: GAME, achievement_key: 'secret-star',
      session_id: null, unlocked_at: new Date(now.getTime() - 900_000),
    }).execute()
    // The friend opted in to sharing; the viewer never opted in to spoilers.
    const before = (await home.home(users.me.accountId, now)).friendActivity
    expect(JSON.stringify(before)).not.toContain('secret-star')
    expect(JSON.stringify(before)).not.toContain('Secret star')
    expect(before).toHaveLength(2)
    // Once the viewer has unlocked the same achievement, it may show.
    await db.insertInto('greenfield_gubic_achievement_unlocks').values({
      account_id: users.me.accountId, game_id: GAME, achievement_key: 'secret-star',
      session_id: null, unlocked_at: new Date(now.getTime() - 600_000),
    }).execute()
    const after = (await home.home(users.me.accountId, now)).friendActivity
    expect(after[0]).toMatchObject({kind: 'achievement', gameId: GAME, achievement: {key: 'secret-star', title: 'Secret star'}})
    expect(after).toHaveLength(3)
  })

  it('validates the sharing choice and serves it over the routes', async () => {
    await expect(home.updateSharing(users.me.accountId, {})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(home.updateSharing(users.me.accountId, {shareRecentlyPlayed: 'yes'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const put = await app.inject({
      method: 'PUT', url: '/v1/gubic/me/activity-sharing',
      headers: {authorization: `Bearer ${users.me.accessToken}`}, payload: {shareRecentlyPlayed: true},
    })
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().data).toEqual({shareRecentlyPlayed: true, shareAchievements: false})
    const get = await app.inject({method: 'GET', url: '/v1/gubic/home', headers: {authorization: `Bearer ${users.me.accessToken}`}})
    expect(get.statusCode, get.body).toBe(200)
    // The real catalogue in this database publishes nothing, so no rows
    // are invented; the sharing choice still round-trips.
    expect(get.json().data).toMatchObject({
      continuePlaying: [], friendActivity: [],
      activitySharing: {shareRecentlyPlayed: true, shareAchievements: false},
    })
  })

  async function createUser(handle: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.invalid`
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accountId = register.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).where('kind', '=', 'person').executeTakeFirstOrThrow()
    return {accountId, accessToken: session.json().data.accessToken as string, actorId: actor.id}
  }
})
