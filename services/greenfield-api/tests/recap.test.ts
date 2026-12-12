import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {followerMilestones, longestDayStreak, recapYearWindow} from '../src/domains/recap/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Year in Review / Recap (P20, migration 159): the /v1/me/recap routes,
// recap generation from existing data (top posts, Moliboo moments,
// most-played games, year in numbers), snapshot finality for past years,
// regenerate, and the share-token flow.
describeIfDb('Year in Review P20 recap', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const currentYear = new Date().getUTCFullYear()
  const pastYear = currentYear - 1

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-recap-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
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

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  // The registration challenge budget is 5 attempts per 10 minutes per IP
  // (all app.inject requests share one IP hash) — same table the feeds
  // tests clear in beforeEach. Clear it per user so a test that needs
  // many users (ten followers for the milestone card) never trips it.
  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode).toBe(200)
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

  const anon = (method: string, url: string) => app.inject({method: method as never, url})

  async function createPost(user: User, text: string): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: 'forYou',
      idempotencyKey: `recap-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  /** Direct insert: a post with an explicit created_at (past-year seeding). */
  async function insertPost(user: User, text: string, createdAt: Date, likeCount = 0): Promise<string> {
    const id = randomUUID()
    await db.insertInto('posts').values({
      id, author_actor_id: user.actorId, kind: 'text', text, feed: 'forYou',
      audience: 'public', reply_permission: 'everyone', like_count: likeCount,
      reply_count: 0, repost_count: 0, reaction_count: 0, quote_count: 0,
      created_at: createdAt, updated_at: createdAt, version: 1,
    }).execute()
    return id
  }

  function cardOf(data: any, kind: string): any {
    return (data.cards as any[]).find(card => card.kind === kind) ?? null
  }

  it('applies migration 159 and creates the recap table', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('182')
    const count = await db.selectFrom('greenfield_year_recaps').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(count.count)).toBeGreaterThanOrEqual(0)
  })

  it('rejects bad years and unauthenticated reads', async () => {
    const anonRead = await anon('GET', `/v1/me/recap/${currentYear}`)
    expect(anonRead.statusCode).toBe(401)
    const owner = await createVerifiedUser(`recap-owner-${suffix}`, 'Recap Owner')
    for (const bad of ['1999', String(currentYear + 1), 'abcd', '26']) {
      const res = await authed(owner, 'GET', `/v1/me/recap/${bad}`)
      expect(res.statusCode, res.body).toBe(400)
      expect(res.json().error.code).toBe('VALIDATION_FAILED')
    }
    const list = await authed(owner, 'GET', '/v1/me/recap')
    expect(list.statusCode).toBe(200)
    const years = list.json().data as {year: number; hasRecap: boolean}[]
    expect(years.map(y => y.year)).toContain(currentYear)
    expect(years.find(y => y.year === currentYear)?.hasRecap).toBe(false)
  })

  it('builds a recap from existing data: numbers, posts, fans, Moliboo, games, views', async () => {
    const owner = await createVerifiedUser(`recap-main-${suffix}`, 'Recap Main')
    const fan = await createVerifiedUser(`recap-fan-${suffix}`, 'Recap Fan')
    const viewer = await createVerifiedUser(`recap-view-${suffix}`, 'Recap Viewer')

    // Ten posts; the first carries two hashtags and the most likes.
    const postIds: string[] = []
    for (let i = 0; i < 10; i += 1) {
      postIds.push(await createPost(owner, i === 0 ? `Year highlight #recap #modula number ${i}` : `Recap post number ${i} #recap`))
    }
    await db.updateTable('posts').set({like_count: 12}).where('id', '=', postIds[0]!).execute()
    await db.updateTable('posts').set({like_count: 4}).where('id', '=', postIds[1]!).execute()

    // The fan reacts to all ten posts (top fan, badge threshold 10) and
    // comments on the first; the owner writes one comment back.
    for (const postId of postIds) {
      const reaction = await authed(fan, 'PUT', `/v1/posts/${postId}/reaction`, {type: 'love'})
      expect(reaction.statusCode, reaction.body).toBe(200)
    }
    await db.insertInto('greenfield_comments').values({
      comment_id: randomUUID(), post_id: postIds[0]!, author_actor_id: fan.actorId,
      parent_comment_id: null, root_comment_id: null, text: 'Loved this one', depth: 0,
      reply_count: 0, version: 1, created_at: new Date(), updated_at: new Date(), deleted_at: null, deletion_kind: null,
    }).execute()
    await db.insertInto('greenfield_comments').values({
      comment_id: randomUUID(), post_id: postIds[0]!, author_actor_id: owner.actorId,
      parent_comment_id: null, root_comment_id: null, text: 'Thank you', depth: 0,
      reply_count: 0, version: 1, created_at: new Date(), updated_at: new Date(), deleted_at: null, deletion_kind: null,
    }).execute()

    // Ten followers (the milestone at 10 followers is crossed).
    for (let i = 0; i < 10; i += 1) {
      const follower = await createVerifiedUser(`recap-fol-${suffix}-${i}`, `Recap Follower ${i}`)
      await db.insertInto('follows').values({
        id: randomUUID(), follower_actor_id: follower.actorId, followed_actor_id: owner.actorId,
        created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
      }).execute()
    }

    // Post views: two viewers on the first post, one on the second.
    const today = new Date().toISOString().slice(0, 10)
    for (const [postId, viewerActorId] of [[postIds[0]!, fan.actorId], [postIds[0]!, viewer.actorId], [postIds[1]!, fan.actorId]] as const) {
      await db.insertInto('greenfield_creator_post_views').values({
        view_id: randomUUID(), post_id: postId, viewer_actor_id: viewerActorId, viewed_date: today, created_at: new Date(),
      }).execute()
    }

    // A reel, a story group, a Moliboo born this year with three care days
    // in a row (feed) plus two care events, and a played game.
    await db.insertInto('reels').values({
      id: randomUUID(), author_actor_id: owner.actorId, caption: 'Recap reel', source: 'test',
      colour: '#000000', like_count: 5, reply_count: 1, created_at: new Date(), updated_at: new Date(), version: 1,
    }).execute()
    await db.insertInto('greenfield_story_groups').values({
      group_id: randomUUID(), owner_actor_id: owner.actorId, visibility: 'public',
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000), created_at: new Date(), updated_at: new Date(), deleted_at: null,
    }).execute()
    // Registration already births a Genesis instance for the account
    // (one per account, UNIQUE account_id) — reuse it: name it Pip and
    // use it for the care actions. Its born_at is already this year.
    const genesis = await db
      .selectFrom('greenfield_moliboo_genesis_instances')
      .select(['instance_id', 'born_at'])
      .where('account_id', '=', owner.accountId)
      .executeTakeFirstOrThrow()
    await db.updateTable('greenfield_moliboo_genesis_instances').set({name: 'Pip'}).where('instance_id', '=', genesis.instance_id).execute()
    const instanceId = genesis.instance_id
    for (let back = 0; back < 3; back += 1) {
      const day = new Date(Date.now() - back * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
      await db.insertInto('greenfield_moliboo_care_actions').values({
        account_id: owner.accountId, moliboo_instance_id: instanceId, action: 'feed',
        performed_at: day, created_at: new Date(),
      }).execute()
    }
    for (const eventType of ['care', 'care']) {
      await db.insertInto('greenfield_moliboo_events').values({
        event_id: randomUUID(), account_id: owner.accountId, event_type: eventType,
        character_id: null, detail: '{}', idempotency_key: randomUUID(), occurred_at: new Date(),
      }).execute()
    }
    await db.insertInto('greenfield_publishers').values({
      publisher_id: `recap-pub-${suffix}`, display_name: 'Recap Publisher', website: null,
      status: 'verified', trust_level: 'firstParty', created_at: new Date(), updated_at: new Date(),
      verified_at: new Date(), suspended_at: null, revoked_at: null,
    }).execute()
    await db.insertInto('greenfield_game_catalogue_entries').values({
      game_id: `recap.test-game-${suffix}`, publisher_id: `recap-pub-${suffix}`,
      origin_type: 'modula-developed', genre: 'Arcade', runtime_category: 'phaser',
      created_at: new Date(), updated_at: new Date(),
    }).execute()
    for (let i = 0; i < 2; i += 1) {
      await db.insertInto('greenfield_gubic_play_sessions').values({
        session_id: randomUUID(), account_id: owner.accountId, game_id: `recap.test-game-${suffix}`,
        release_version: null, lobby_id: null, client_platform: 'ios', status: 'ended',
        started_at: new Date(), last_heartbeat_at: new Date(), ended_at: new Date(), duration_seconds: 300,
      }).execute()
    }

    const res = await authed(owner, 'GET', `/v1/me/recap/${currentYear}`)
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.year).toBe(currentYear)
    expect(data.complete).toBe(false)
    expect(data.cardCount).toBeLessThanOrEqual(13)
    expect(data.shareToken).toBeNull()

    const numbers = cardOf(data, 'yearInNumbers')
    expect(numbers).not.toBeNull()
    expect(numbers.posts).toBe(10)
    expect(numbers.reactionsReceived).toBe(10)
    expect(numbers.commentsReceived).toBe(1)
    expect(numbers.commentsWritten).toBe(1)
    expect(numbers.reactionsGiven).toBe(0)
    expect(numbers.followersGained).toBe(10)
    expect(numbers.postViews).toBe(3)
    expect(numbers.postReach).toBe(2)
    expect(numbers.storiesPosted).toBe(1)
    expect(numbers.reelsPosted).toBe(1)
    expect(numbers.gamesPlayed).toBe(2)
    expect(numbers.molibooCareDays).toBe(3)

    const topPosts = cardOf(data, 'topPosts')
    expect(topPosts.posts[0].postId).toBe(postIds[0])
    expect(topPosts.posts[0].likeCount).toBe(12)

    const topReaction = cardOf(data, 'topReaction')
    expect(topReaction.mostReceived).toEqual({reactionType: 'love', count: 10})

    const fans = cardOf(data, 'biggestFans')
    expect(fans.fans[0].handle).toBe(fan.handle)
    expect(fans.fans[0].total).toBe(11)
    expect(fans.topFanBadge).toBe(true)

    const firsts = cardOf(data, 'firsts')
    expect(firsts.firstPost.postId).toBe(postIds[0])
    expect(firsts.molibooBornAt).not.toBeNull()

    const rhythm = cardOf(data, 'monthlyRhythm')
    expect(rhythm.months.reduce((sum: number, m: {posts: number}) => sum + m.posts, 0)).toBe(10)

    const hashtags = cardOf(data, 'topHashtags')
    expect(hashtags.hashtags[0]).toEqual({tag: 'recap', count: 10})
    expect(hashtags.hashtags[1]).toEqual({tag: 'modula', count: 1})

    const milestones = cardOf(data, 'milestones')
    expect(milestones.milestones.map((m: {followers: number}) => m.followers)).toContain(10)

    const moliboo = cardOf(data, 'topMolibooMoments')
    expect(moliboo.molibooName).toBe('Pip')
    expect(moliboo.bornThisYear).toBe(true)
    expect(moliboo.careByAction).toEqual([{action: 'feed', days: 3, total: 3}])
    expect(moliboo.longestCareStreakDays).toBe(3)
    expect(moliboo.topEventTypes).toEqual([{eventType: 'care', count: 2}])

    const played = cardOf(data, 'mostPlayed')
    expect(played.games[0].gameId).toBe(`recap.test-game-${suffix}`)
    expect(played.games[0].sessions).toBe(2)
    expect(played.games[0].totalPlaySeconds).toBe(600)

    const reel = cardOf(data, 'topReel')
    expect(reel.caption).toBe('Recap reel')
    expect(reel.likeCount).toBe(5)

    const viewed = cardOf(data, 'mostViewed')
    expect(viewed.totalViews).toBe(3)
    expect(viewed.reach).toBe(2)
    expect(viewed.viewTrackingSince).toBe(today)
    expect(viewed.topPost.postId).toBe(postIds[0])
    expect(viewed.topPost.views).toBe(2)

    const streaks = cardOf(data, 'streaks')
    expect(streaks.longestCareStreakDays).toBe(3)

    // A second user's recap is their own: no cross-account leakage.
    const other = await authed(fan, 'GET', `/v1/me/recap/${currentYear}`)
    expect(other.statusCode).toBe(200)
    expect(cardOf(other.json().data, 'yearInNumbers').posts).toBe(0)

    // Cached snapshot: a new post does not move the numbers until regenerate.
    await createPost(owner, 'One more post after the snapshot')
    const cached = await authed(owner, 'GET', `/v1/me/recap/${currentYear}`)
    expect(cardOf(cached.json().data, 'yearInNumbers').posts).toBe(10)
    const regenerated = await authed(owner, 'POST', `/v1/me/recap/${currentYear}/regenerate`)
    expect(regenerated.statusCode, regenerated.body).toBe(200)
    expect(cardOf(regenerated.json().data, 'yearInNumbers').posts).toBe(11)
  })

  it('treats a past-year snapshot as final', async () => {
    const owner = await createVerifiedUser(`recap-past-${suffix}`, 'Recap Past')
    await insertPost(owner, 'Past year post one', new Date(Date.UTC(pastYear, 5, 15, 12, 0, 0)))
    const first = await authed(owner, 'GET', `/v1/me/recap/${pastYear}`)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data.complete).toBe(true)
    expect(cardOf(first.json().data, 'yearInNumbers').posts).toBe(1)
    await insertPost(owner, 'Past year post two, too late', new Date(Date.UTC(pastYear, 7, 2, 12, 0, 0)))
    const second = await authed(owner, 'GET', `/v1/me/recap/${pastYear}`)
    expect(cardOf(second.json().data, 'yearInNumbers').posts).toBe(1)
    // Regenerate is the explicit escape hatch for data corrections.
    const regenerated = await authed(owner, 'POST', `/v1/me/recap/${pastYear}/regenerate`)
    expect(cardOf(regenerated.json().data, 'yearInNumbers').posts).toBe(2)
  })

  it('shares by token, rotates it, and revokes it', async () => {
    const owner = await createVerifiedUser(`recap-share-${suffix}`, 'Recap Share')
    await createPost(owner, 'A shareable year #recap')
    const share = await authed(owner, 'POST', `/v1/me/recap/${currentYear}/share`)
    expect(share.statusCode, share.body).toBe(201)
    const token = share.json().data.shareToken as string
    expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)

    const pub = await anon('GET', `/v1/recap/share/${token}`)
    expect(pub.statusCode, pub.body).toBe(200)
    expect(pub.json().data.year).toBe(currentYear)
    // The public read never echoes the token back.
    expect(pub.json().data.shareToken).toBeNull()

    const rotated = await authed(owner, 'POST', `/v1/me/recap/${currentYear}/share`)
    expect(rotated.statusCode).toBe(201)
    const newToken = rotated.json().data.shareToken as string
    expect(newToken).not.toBe(token)
    expect((await anon('GET', `/v1/recap/share/${token}`)).statusCode).toBe(404)
    expect((await anon('GET', `/v1/recap/share/${newToken}`)).statusCode).toBe(200)

    const revoked = await authed(owner, 'DELETE', `/v1/me/recap/${currentYear}/share`)
    expect(revoked.statusCode, revoked.body).toBe(200)
    expect(revoked.json().data.shareToken).toBeNull()
    expect((await anon('GET', `/v1/recap/share/${newToken}`)).statusCode).toBe(404)
    expect((await anon('GET', '/v1/recap/share/00000000-0000-0000-0000-000000000000')).statusCode).toBe(404)
  })

  it('validates year windows and streaks without a database', () => {
    const now = new Date(Date.UTC(2026, 11, 4, 12, 0, 0))
    expect(recapYearWindow(2026, now).complete).toBe(false)
    expect(recapYearWindow(2025, now).complete).toBe(true)
    expect(recapYearWindow(2025, now).start.toISOString()).toBe('2025-01-01T00:00:00.000Z')
    expect(recapYearWindow(2025, now).end.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(() => recapYearWindow(2027, now)).toThrow('year must be between 2000 and 2026')
    expect(() => recapYearWindow(1999, now)).toThrow('year must be between 2000 and 2026')
    expect(longestDayStreak(['2026-01-01', '2026-01-02', '2026-01-04', '2026-01-05', '2026-01-06'])).toBe(3)
    expect(longestDayStreak([])).toBe(0)
    const follows = [
      {follower_actor_id: 'a', followed_actor_id: 'me', created_at: new Date(Date.UTC(2025, 11, 1)), deleted_at: null},
      ...Array.from({length: 10}, (_, i) => ({
        follower_actor_id: `f${i}`, followed_actor_id: 'me',
        created_at: new Date(Date.UTC(2026, 0, i + 1)), deleted_at: null as Date | null,
      })),
    ]
    const milestones = followerMilestones(follows, ['me'], new Date(Date.UTC(2026, 0, 1)), new Date(Date.UTC(2027, 0, 1)))
    expect(milestones.map(m => m.followers)).toEqual([10])
  })
})
