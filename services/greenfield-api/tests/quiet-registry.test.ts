import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {handleSocialNotification} from '../../greenfield-worker/src/notifications/social.js'
import {restedTagForText, scanWithoutRestedTopics} from '../src/domains/quiet/service.js'
import {GreenfieldAccountDataService} from '../src/account-data/service.js'
import {AccountExportService} from '../src/domains/account-export/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// X audit 401/404/407: topic rest, one pinnable registry, reposts-only quiet.
describeIfDb('Quiet rules and pin registry (401/404/407)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-quiet-registry-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4071'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4071'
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

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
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

  async function createPost(user: User, text: string, feedMode: 'following' | 'forYou' | 'modules'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: feedMode,
      idempotencyKey: `feeds-routes-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  /** Collect every item id from a cursor-paged items endpoint. */
  async function collectItemIds(user: User | null, url: string, limit: number): Promise<string[]> {
    const seen: string[] = []
    let cursor: string | null = null
    for (let pageNo = 0; pageNo < 30; pageNo += 1) {
      const query = `limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const res = user ? await authed(user, 'GET', `${url}?${query}`) : await anon('GET', `${url}?${query}`)
      expect(res.statusCode, res.body).toBe(200)
      const data = res.json().data
      for (const item of data.items) {
        const id = (item.payload?.id ?? item.id) as string
        if (!seen.includes(id)) seen.push(id)
      }
      if (!data.hasMore) break
      expect(data.nextCursor).not.toBeNull()
      cursor = data.nextCursor
    }
    return seen
  }


  it('pure: exact hashtag tokens only, and the scan fills a page past rested rows', async () => {
    expect(restedTagForText('big #Football day', new Set(['football']))).toBe('football')
    expect(restedTagForText('#footballers unite', new Set(['football']))).toBeNull()
    expect(restedTagForText('football without a tag', new Set(['football']))).toBeNull()
    const rows = Array.from({length: 12}, (_, i) => ({id: `p${i}`, text: i < 10 ? '#football' : 'plain'})) as never[]
    const scanned = await scanWithoutRestedTopics(
      async (limit, cursor) => {
        const start = cursor ? Number(cursor.slice(1)) + 1 : 0
        return rows.slice(start, start + limit + 1)
      },
      (post: {id: string}) => post.id,
      {limit: 1, cursor: null, rested: new Set(['football'])},
    )
    expect(scanned.map((p: {id: string}) => p.id)).toEqual(['p10', 'p11'])
  })

  it('401: a rest holds For You back for 24 hours, never Following, and wakes', async () => {
    const alpha = await createVerifiedUser(`qra${suffix}`.slice(0, 20), 'Quiet Alpha')
    const beta = await createVerifiedUser(`qrb${suffix}`.slice(0, 20), 'Quiet Beta')
    const tag = `rest${suffix}`
    const rested = await createPost(alpha, `Match day #${tag}`, 'forYou')
    const plain = await createPost(alpha, `Plain post ${suffix}`, 'forYou')
    expect((await authed(beta, 'POST', `/v1/profiles/${alpha.profileId}/follow`)).statusCode).toBe(200)

    const before = Date.now()
    const rest = await authed(beta, 'POST', `/v1/me/quiet/topics/${tag}/rest`, {})
    expect(rest.statusCode, rest.body).toBe(200)
    expect(rest.json().data.reason).toContain(`#${tag}`)
    const until = new Date(rest.json().data.restsUntil).getTime()
    expect(until - before).toBeGreaterThan(23.9 * 3_600_000)
    expect(until - before).toBeLessThan(24.1 * 3_600_000)
    expect(rest.json().data.neverAppliesTo.join(' ')).toContain('chronological')

    const home = await authed(beta, 'GET', '/v1/feed/home?mode=forYou&limit=50')
    expect(home.statusCode, home.body).toBe(200)
    const homeIds = home.json().data.items.map((p: {id: string}) => p.id)
    expect(homeIds).not.toContain(rested)
    expect(homeIds).toContain(plain)
    const feedIds = await collectItemIds(beta, '/v1/feeds/for-you/items', 1)
    expect(feedIds).not.toContain(rested)
    expect(feedIds).toContain(plain)
    const following = await collectItemIds(beta, '/v1/feeds/following/items', 2)
    expect(following).toContain(rested)
    const explicit = await authed(beta, 'GET', `/v1/hashtags/${tag}?limit=50`)
    expect(explicit.statusCode, explicit.body).toBe(200)
    expect(explicit.body).toContain(rested)

    const quiet = await authed(beta, 'GET', '/v1/me/quiet')
    expect(quiet.json().data.topicRests.map((r: {tag: string}) => r.tag)).toContain(tag)
    // Another account sees nothing of it.
    const other = await authed(alpha, 'GET', '/v1/me/quiet')
    expect(other.json().data.topicRests).toEqual([])
    // Expiry prunes on read.
    await db.updateTable('greenfield_topic_rests').set({rests_until: new Date(Date.now() - 1000)})
      .where('account_id', '=', beta.accountId).execute()
    expect((await authed(beta, 'GET', '/v1/me/quiet')).json().data.topicRests).toEqual([])
    // Rest-all, then wake one.
    const all = await authed(beta, 'POST', '/v1/me/quiet/topics/rest-all', {tags: [tag, `#${tag}`, 'cricket']})
    expect(all.statusCode, all.body).toBe(200)
    expect(all.json().data.items).toHaveLength(2)
    expect((await authed(beta, 'DELETE', `/v1/me/quiet/topics/${tag}/rest`)).json().data.removed).toBe(true)
    const woken = await authed(beta, 'GET', '/v1/feed/home?mode=forYou&limit=50')
    expect(woken.json().data.items.map((p: {id: string}) => p.id)).toContain(rested)
    expect((await anon('GET', '/v1/me/quiet')).statusCode).toBe(401)
    expect((await authed(beta, 'POST', '/v1/me/quiet/topics/rest-all', {tags: []})).statusCode).toBe(400)
  })

  it('407: reposts-only rule is reviewable, idempotent, never a mute', async () => {
    const alpha = await createVerifiedUser(`qqa${suffix}`.slice(0, 20), 'Quiet Reposts Alpha')
    const beta = await createVerifiedUser(`qqb${suffix}`.slice(0, 20), 'Quiet Reposts Beta')
    const first = await authed(beta, 'POST', `/v1/me/quiet/identities/${alpha.profileId}/reposts`, {})
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data.effect).toContain('never enter your feed')
    expect(first.json().data.effect).toContain('quotes are untouched')
    expect((await authed(beta, 'POST', `/v1/me/quiet/identities/${alpha.profileId}/reposts`, {})).statusCode).toBe(200)
    const quiet = await authed(beta, 'GET', '/v1/me/quiet')
    expect(quiet.json().data.authorRules).toHaveLength(1)
    expect(quiet.json().data.authorRules[0].handle).toBe(alpha.handle)
    const mutes = await db.selectFrom('mutes').selectAll().where('muter_actor_id', '=', beta.actorId).execute()
    expect(mutes).toEqual([])
    // Worker enforcement, where the kind is exact: a repost notification
    // is suppressed, a quote from the same identity still arrives.
    const resourceId = randomUUID()
    await handleSocialNotification(db as never, 'repost', {recipientActorId: beta.actorId, actorId: alpha.actorId, resourceType: 'post', resourceId})
    let notes = await db.selectFrom('notifications').selectAll()
      .where('recipient_actor_id', '=', beta.actorId).where('resource_id', '=', resourceId).execute()
    expect(notes).toEqual([])
    await handleSocialNotification(db as never, 'quote', {recipientActorId: beta.actorId, actorId: alpha.actorId, resourceType: 'post', resourceId})
    notes = await db.selectFrom('notifications').selectAll()
      .where('recipient_actor_id', '=', beta.actorId).where('resource_id', '=', resourceId).execute()
    expect(notes).toHaveLength(1)
    expect(notes[0]!.body).toContain('quoted')
    expect((await authed(beta, 'POST', `/v1/me/quiet/identities/${beta.profileId}/reposts`, {})).statusCode).toBe(400)
    expect((await authed(beta, 'POST', '/v1/me/quiet/identities/nope/reposts', {})).statusCode).toBe(404)
    expect((await authed(beta, 'DELETE', `/v1/me/quiet/identities/${alpha.profileId}/reposts`)).json().data.removed).toBe(true)
    expect((await authed(beta, 'GET', '/v1/me/quiet')).json().data.authorRules).toEqual([])
  })

  it('404: one registry, one order, permissions and stale pins told plainly', async () => {
    const owner = await createVerifiedUser(`qpo${suffix}`.slice(0, 20), 'Pins Owner')
    const stranger = await createVerifiedUser(`qps${suffix}`.slice(0, 20), 'Pins Stranger')
    const now = new Date()
    const communityId = `qr-community-${suffix}`
    await db.insertInto('greenfield_communities').values({
      community_id: communityId, slug: communityId, owner_actor_id: owner.actorId,
      name: 'Quiet Club', description: '', category: 'general', visibility: 'private',
      discoverable: false, featured: false, membership_policy: 'approval', posting_policy: 'members',
      icon_attachment_id: null, cover_attachment_id: null,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
    await db.insertInto('greenfield_community_memberships').values({
      community_id: communityId, actor_id: owner.actorId, role: 'owner', status: 'active',
      notify_mentions: true, weekly_digest: false, event_reminders: false,
      joined_at: now, created_at: now, updated_at: now, version: 1,
    } as never).execute()
    const channel = await authed(owner, 'POST', '/v1/channels', {title: 'Quiet News'})
    expect(channel.statusCode, channel.body).toBeLessThan(300)
    const channelId = channel.json().data.id ?? channel.json().data.channelId
    expect(typeof channelId).toBe('string')

    const registry = await authed(owner, 'GET', '/v1/me/pin-registry')
    expect(registry.statusCode, registry.body).toBe(200)
    const kinds = registry.json().data.sections.map((s: {kind: string}) => s.kind)
    expect(kinds).toEqual(['feed', 'topic', 'community', 'channel'])
    expect(registry.body).toContain('Quiet Club')
    expect(registry.body).toContain('STEM')
    // A private community a stranger does not belong to never surfaces.
    expect((await authed(stranger, 'GET', '/v1/me/pin-registry')).body).not.toContain('Quiet Club')
    expect((await authed(stranger, 'POST', `/v1/me/pin-registry/community/${communityId}`, {})).statusCode).toBe(404)

    for (const path of ['/v1/me/pin-registry/feed/for-you', '/v1/me/pin-registry/topic/stem',
      `/v1/me/pin-registry/community/${communityId}`, `/v1/me/pin-registry/channel/${channelId}`]) {
      const res = await authed(owner, 'POST', path, {})
      expect(res.statusCode, `${path} ${res.body}`).toBe(200)
      expect(res.json().data.pinned).toBe(true)
    }
    // Idempotent, and the feed pin is the same row My Feeds reads.
    expect((await authed(owner, 'POST', '/v1/me/pin-registry/topic/stem', {})).statusCode).toBe(200)
    const feeds = await authed(owner, 'GET', '/v1/feeds')
    expect(feeds.json().data.find((f: {id: string}) => f.id === 'for-you').pinned).toBe(true)
    let pinned = (await authed(owner, 'GET', '/v1/me/pin-registry')).json().data.pinned
    expect(pinned.map((p: {key: string}) => p.key)).toEqual(
      ['for-you', 'topic:stem', `community:${communityId}`, `channel:${channelId}`])
    const reversed = [...pinned.map((p: {key: string}) => p.key)].reverse()
    const reordered = await authed(owner, 'PUT', '/v1/me/pin-registry/order', {keys: reversed})
    expect(reordered.statusCode, reordered.body).toBe(200)
    expect(reordered.json().data.pinned.map((p: {key: string}) => p.key)).toEqual(reversed)
    expect((await authed(owner, 'PUT', '/v1/me/pin-registry/order', {keys: ['for-you']})).statusCode).toBe(400)
    expect((await authed(owner, 'POST', '/v1/me/pin-registry/wombat/x', {})).statusCode).toBe(400)

    // Stale is shown, not dropped, and removable.
    await db.updateTable('greenfield_broadcast_channels').set({deleted_at: new Date()})
      .where('channel_id', '=', channelId).execute()
    pinned = (await authed(owner, 'GET', '/v1/me/pin-registry')).json().data.pinned
    const stale = pinned.find((p: {key: string}) => p.key === `channel:${channelId}`)
    expect(stale.stale).toBe(true)
    expect((await authed(owner, 'DELETE', `/v1/me/pin-registry/channel/${channelId}`)).json().data.unpinned).toBe(true)
  })

  it('export and deletion cover both quiet tables, both sides, nobody else', async () => {
    const viewer = await createVerifiedUser(`qdv${suffix}`.slice(0, 20), 'Quiet Data Viewer')
    const author = await createVerifiedUser(`qda${suffix}`.slice(0, 20), 'Quiet Data Author')
    const third = await createVerifiedUser(`qdt${suffix}`.slice(0, 20), 'Quiet Data Third')
    const tag = `data${suffix}`
    expect((await authed(viewer, 'POST', `/v1/me/quiet/topics/${tag}/rest`, {})).statusCode).toBe(200)
    expect((await authed(third, 'POST', `/v1/me/quiet/topics/${tag}/rest`, {})).statusCode).toBe(200)
    // The viewer's own rule, a rule about the viewer, and an unrelated one.
    expect((await authed(viewer, 'POST', `/v1/me/quiet/identities/${author.profileId}/reposts`, {})).statusCode).toBe(200)
    expect((await authed(third, 'POST', `/v1/me/quiet/identities/${viewer.profileId}/reposts`, {})).statusCode).toBe(200)
    expect((await authed(author, 'POST', `/v1/me/quiet/identities/${third.profileId}/reposts`, {})).statusCode).toBe(200)

    // On-demand export: own rest and own rule only. The rule the third
    // account made about the viewer is that account's private choice.
    const exported = await new AccountExportService(db).getAccountExport(viewer.accountId)
    expect(exported.topicRests).toHaveLength(1)
    expect(exported.topicRests[0]).toMatchObject({tag})
    expect(exported.topicRests[0]!.restsUntil).not.toBeNull()
    expect(exported.authorContentQuiet).toEqual([
      expect.objectContaining({
        viewerActorId: viewer.actorId, authorActorId: author.actorId,
        authorHandle: author.handle, contentType: 'reposts',
      }),
    ])
    expect(exported.counts.topicRests).toBe(1)
    expect(exported.counts.authorContentQuiet).toBe(1)

    // The Greenfield core artifact carries the same two sections.
    const service = new GreenfieldAccountDataService(db)
    const exportRequest = await service.requestExport(viewer.accountId, `quiet-export-${suffix}`)
    await service.advance(viewer.accountId, exportRequest.data_request_id)
    const {artifacts} = await service.artifacts(viewer.accountId, exportRequest.data_request_id)
    const payload = artifacts.find(artifact => artifact.domainKey === 'greenfield.core')!.payload as any
    expect(payload.topicRests).toHaveLength(1)
    expect(payload.topicRests[0]).toMatchObject({tag})
    expect(payload.authorContentQuiet).toEqual([
      expect.objectContaining({
        viewer_actor_id: viewer.actorId, author_actor_id: author.actorId, content_type: 'reposts',
      }),
    ])

    // Deletion soft-deletes the account and actors, so the cascades never
    // fire: both tables must be erased by deleteCore itself, quiet rules
    // on the viewer side and the author side alike.
    const deletion = await service.requestDeletion(
      viewer.accountId, `quiet-delete-${suffix}`, {at: new Date(), strength: 'strong'}, true,
    )
    await db.updateTable('greenfield_account_data_requests').set({not_before: new Date(0)})
      .where('data_request_id', '=', deletion.data_request_id).execute()
    const completed = await service.advance(viewer.accountId, deletion.data_request_id)
    expect(completed.request.state).toBe('COMPLETED')

    expect(await db.selectFrom('greenfield_topic_rests').selectAll()
      .where('account_id', '=', viewer.accountId).execute()).toEqual([])
    expect(await db.selectFrom('greenfield_author_content_quiet').selectAll()
      .where(eb => eb.or([
        eb('viewer_actor_id', '=', viewer.actorId),
        eb('author_actor_id', '=', viewer.actorId),
      ])).execute()).toEqual([])
    // Nobody else loses anything: the third account's rest and the
    // unrelated rule both survive.
    expect(await db.selectFrom('greenfield_topic_rests').selectAll()
      .where('account_id', '=', third.accountId).execute()).toHaveLength(1)
    expect(await db.selectFrom('greenfield_author_content_quiet').selectAll()
      .where('viewer_actor_id', '=', author.actorId)
      .where('author_actor_id', '=', third.actorId).execute()).toHaveLength(1)
  })
})
