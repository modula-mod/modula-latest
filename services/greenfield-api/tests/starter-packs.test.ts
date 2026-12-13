import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Starter Packs P11 (migration 155): pack create/resolve/list/update/
// delete and the one-tap follow-all (members + custom feeds).
describeIfDb('Starter Packs P11', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-starter-packs-'))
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

  async function createFeed(user: User): Promise<string> {
    const res = await authed(user, 'POST', '/v1/feeds', {
      title: `Pack feed ${suffix}`,
      definition: {rules: [{type: 'keywords', terms: ['modula']}]},
    })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data.id as string
  }

  async function createPack(user: User, body: unknown) {
    const res = await authed(user, 'POST', '/v1/starter-packs', body)
    return {status: res.statusCode, data: res.json().data, json: res.json(), raw: res.body}
  }

  async function setPrivate(user: User): Promise<void> {
    await db.updateTable('profiles').set({visibility: 'private'}).where('actor_id', '=', user.actorId).execute()
  }

  async function block(blocker: User, blocked: User): Promise<void> {
    const now = new Date()
    await db
      .insertInto('blocks')
      .values({
        id: randomUUID(),
        blocker_actor_id: blocker.actorId,
        blocked_actor_id: blocked.actorId,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        version: 1,
      })
      .execute()
  }

  it('applies migration 155 and creates the starter-pack tables', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('186')
    for (const table of ['greenfield_starter_packs', 'greenfield_starter_pack_members', 'greenfield_starter_pack_feeds', 'greenfield_starter_pack_follows']) {
      const count = await db.selectFrom(table as never).select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
      expect(Number(count.count)).toBeGreaterThanOrEqual(0)
    }
  })

  it('POST /v1/starter-packs creates a pack with members and feeds', async () => {
    const owner = await createVerifiedUser(`sp-owner-${suffix}`, 'Pack Owner')
    const member = await createVerifiedUser(`sp-member-${suffix}`, 'Pack Member')
    const feedId = await createFeed(owner)
    const created = await createPack(owner, {
      title: '  Modula starters  ',
      description: 'People to follow first',
      members: [member.actorId, member.actorId],
      feeds: [feedId],
    })
    expect(created.status, created.raw).toBe(201)
    expect(created.data).toMatchObject({
      title: 'Modula starters',
      description: 'People to follow first',
      ownerAccountId: owner.accountId,
      ownerHandle: `@sp-owner-${suffix}`,
      memberCount: 1,
      feedCount: 1,
      followerCount: 0,
      followed: false,
    })
    expect(created.data.shareUrl).toBe(`http://127.0.0.1:4051/v1/starter-packs/${created.data.id}`)
    expect(created.data.members).toHaveLength(1)
    expect(created.data.members[0]).toMatchObject({
      actorId: member.actorId,
      available: true,
      followed: false,
      pending: false,
    })
    expect(created.data.members[0].profile.handle).toBe(`sp-member-${suffix}`)
    expect(created.data.feeds).toHaveLength(1)
    expect(created.data.feeds[0].id).toBe(feedId)
    expect(typeof created.data.createdAt).toBe('string')
  })

  it('POST /v1/starter-packs rejects invalid packs', async () => {
    const owner = await createVerifiedUser(`sp-valid-${suffix}`, 'Pack Valid')
    const member = await createVerifiedUser(`sp-valid-m-${suffix}`, 'Pack Valid Member')
    const feedId = await createFeed(owner)
    const manyMembers = Array.from({length: 151}, (_, index) => `actor${index}`)
    const manyFeeds = [feedId, feedId, feedId, feedId]
    const bad: Array<[string, unknown, number, string]> = [
      ['too many members', {title: 'x', members: manyMembers}, 400, 'VALIDATION_FAILED'],
      ['too many feeds', {title: 'x', members: [member.actorId], feeds: manyFeeds}, 400, 'VALIDATION_FAILED'],
      ['unknown feed', {title: 'x', members: [member.actorId], feeds: ['does-not-exist']}, 404, 'NOT_FOUND'],
      ['built-in feed is not a custom feed', {title: 'x', members: [member.actorId], feeds: ['for-you']}, 404, 'NOT_FOUND'],
      ['empty members', {title: 'x', members: []}, 400, 'VALIDATION_FAILED'],
      ['missing members', {title: 'x'}, 400, 'VALIDATION_FAILED'],
      ['bad actor id', {title: 'x', members: ['not an id!']}, 400, 'VALIDATION_FAILED'],
      ['empty title', {title: '   ', members: [member.actorId]}, 400, 'VALIDATION_FAILED'],
      ['unknown top-level field', {title: 'x', members: [member.actorId], surprise: true}, 400, 'VALIDATION_FAILED'],
    ]
    for (const [name, body, status, code] of bad) {
      const res = await createPack(owner, body)
      expect(res.status, `${name}: ${res.raw}`).toBe(status)
      expect(res.json.error.code).toBe(code)
    }
    const anonRes = await anon('POST', '/v1/starter-packs')
    expect([400, 401]).toContain(anonRes.statusCode)
  })

  it('GET /v1/starter-packs/:packId is the public shared-link target', async () => {
    const owner = await createVerifiedUser(`sp-detail-${suffix}`, 'Pack Detail')
    const member = await createVerifiedUser(`sp-detail-m-${suffix}`, 'Pack Detail Member')
    const created = await createPack(owner, {title: 'Detail pack', members: [member.actorId]})
    expect(created.status).toBe(201)
    const anonRes = await anon('GET', `/v1/starter-packs/${created.data.id}`)
    expect(anonRes.statusCode).toBe(200)
    expect(anonRes.json().data).toMatchObject({id: created.data.id, title: 'Detail pack', followed: false, followerCount: 0})
    expect(anonRes.json().data.members[0].profile.handle).toBe(`sp-detail-m-${suffix}`)
    const missing = await anon('GET', '/v1/starter-packs/does-not-exist')
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('NOT_FOUND')
  })

  it('GET /v1/starter-packs lists only my packs', async () => {
    const owner = await createVerifiedUser(`sp-list-${suffix}`, 'Pack List')
    const other = await createVerifiedUser(`sp-list-o-${suffix}`, 'Pack List Other')
    const member = await createVerifiedUser(`sp-list-m-${suffix}`, 'Pack List Member')
    const created = await createPack(owner, {title: 'My pack', members: [member.actorId]})
    expect(created.status).toBe(201)
    const mine = await authed(owner, 'GET', '/v1/starter-packs')
    expect(mine.statusCode).toBe(200)
    expect(mine.json().data.map((pack: {id: string}) => pack.id)).toContain(created.data.id)
    const theirs = await authed(other, 'GET', '/v1/starter-packs')
    expect(theirs.statusCode).toBe(200)
    expect(theirs.json().data.map((pack: {id: string}) => pack.id)).not.toContain(created.data.id)
    const anonRes = await anon('GET', '/v1/starter-packs')
    expect(anonRes.statusCode).toBe(401)
  })

  it('PATCH updates and DELETE removes; non-owner is forbidden', async () => {
    const owner = await createVerifiedUser(`sp-edit-${suffix}`, 'Pack Edit')
    const other = await createVerifiedUser(`sp-edit-o-${suffix}`, 'Pack Edit Other')
    const memberA = await createVerifiedUser(`sp-edit-a-${suffix}`, 'Pack Edit A')
    const memberB = await createVerifiedUser(`sp-edit-b-${suffix}`, 'Pack Edit B')
    const created = await createPack(owner, {title: 'Before', members: [memberA.actorId]})
    expect(created.status).toBe(201)
    const packId = created.data.id as string
    const forbiddenPatch = await authed(other, 'PATCH', `/v1/starter-packs/${packId}`, {title: 'Hijack'})
    expect(forbiddenPatch.statusCode).toBe(403)
    const forbiddenDelete = await authed(other, 'DELETE', `/v1/starter-packs/${packId}`)
    expect(forbiddenDelete.statusCode).toBe(403)
    const emptyPatch = await authed(owner, 'PATCH', `/v1/starter-packs/${packId}`, {})
    expect(emptyPatch.statusCode).toBe(400)
    const updated = await authed(owner, 'PATCH', `/v1/starter-packs/${packId}`, {
      title: 'After',
      members: [memberA.actorId, memberB.actorId],
    })
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data).toMatchObject({title: 'After', memberCount: 2})
    const deleted = await authed(owner, 'DELETE', `/v1/starter-packs/${packId}`)
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().data).toMatchObject({packId, deleted: true})
    const gone = await anon('GET', `/v1/starter-packs/${packId}`)
    expect(gone.statusCode).toBe(404)
    const deletedAgain = await authed(owner, 'DELETE', `/v1/starter-packs/${packId}`)
    expect(deletedAgain.statusCode).toBe(404)
  })

  it('POST /v1/starter-packs/:packId/follow follows everyone and the feeds in one tap', async () => {
    const owner = await createVerifiedUser(`sp-follow-${suffix}`, 'Pack Follow')
    const pub = await createVerifiedUser(`sp-follow-pub-${suffix}`, 'Pack Follow Public')
    const priv = await createVerifiedUser(`sp-follow-priv-${suffix}`, 'Pack Follow Private')
    const blocked = await createVerifiedUser(`sp-follow-blk-${suffix}`, 'Pack Follow Blocked')
    const viewer = await createVerifiedUser(`sp-follow-view-${suffix}`, 'Pack Follow Viewer')
    await setPrivate(priv)
    await block(viewer, blocked)
    const feedId = await createFeed(owner)
    const ghostActorId = `ghost${suffix}`
    const created = await createPack(owner, {
      title: 'Follow pack',
      members: [pub.actorId, priv.actorId, viewer.actorId, ghostActorId, blocked.actorId],
      feeds: [feedId],
    })
    expect(created.status).toBe(201)
    const packId = created.data.id as string

    const first = await authed(viewer, 'POST', `/v1/starter-packs/${packId}/follow`)
    expect(first.statusCode, first.body).toBe(200)
    const result = first.json().data
    expect(result).toMatchObject({packId, followed: true, followerCount: 1})
    const byActor = new Map(result.members.map((entry: {actorId: string; status: string}) => [entry.actorId, entry.status]))
    expect(byActor.get(pub.actorId)).toBe('followed')
    expect(byActor.get(priv.actorId)).toBe('pending')
    expect(byActor.get(viewer.actorId)).toBe('skipped-self')
    expect(byActor.get(ghostActorId)).toBe('skipped-not-found')
    expect(byActor.get(blocked.actorId)).toBe('skipped-blocked')
    expect(result.feeds).toEqual([{feedId, title: expect.any(String), status: 'followed'}])
    expect(result.summary).toMatchObject({
      followed: 1,
      pending: 1,
      alreadyFollowing: 0,
      skipped: 3,
      feedsFollowed: 1,
      feedsAlreadyFollowing: 0,
    })

    // The follows landed as ordinary follows: the public member shows
    // followed in the preview, the private member has a follow request,
    // and the feed shows followed.
    const preview = await authed(viewer, 'GET', `/v1/starter-packs/${packId}`)
    expect(preview.statusCode).toBe(200)
    expect(preview.json().data).toMatchObject({followed: true, followerCount: 1})
    const previewByActor = new Map(
      preview.json().data.members.map((entry: {actorId: string; followed: boolean; pending: boolean}) => [entry.actorId, entry]),
    )
    expect((previewByActor.get(pub.actorId) as {followed: boolean}).followed).toBe(true)
    expect((previewByActor.get(priv.actorId) as {pending: boolean}).pending).toBe(true)
    const request = await db
      .selectFrom('follow_requests')
      .select('status')
      .where('requester_actor_id', '=', viewer.actorId)
      .where('target_actor_id', '=', priv.actorId)
      .executeTakeFirst()
    expect(request?.status).toBe('PENDING')
    const feedDetail = await authed(viewer, 'GET', `/v1/feeds/${feedId}`)
    expect(feedDetail.json().data.followed).toBe(true)

    // A second apply is idempotent: already-following, no double count.
    const second = await authed(viewer, 'POST', `/v1/starter-packs/${packId}/follow`)
    expect(second.statusCode).toBe(200)
    expect(second.json().data.followerCount).toBe(1)
    const secondByActor = new Map(second.json().data.members.map((entry: {actorId: string; status: string}) => [entry.actorId, entry.status]))
    expect(secondByActor.get(pub.actorId)).toBe('already-following')
    expect(secondByActor.get(priv.actorId)).toBe('pending')
    expect(second.json().data.feeds).toEqual([{feedId, title: expect.any(String), status: 'already-following'}])
    expect(second.json().data.summary).toMatchObject({followed: 0, pending: 1, alreadyFollowing: 1, skipped: 3})

    // Deleting the pack does not undo the follows it created.
    const deleted = await authed(owner, 'DELETE', `/v1/starter-packs/${packId}`)
    expect(deleted.statusCode).toBe(200)
    const feedStill = await authed(viewer, 'GET', `/v1/feeds/${feedId}`)
    expect(feedStill.json().data.followed).toBe(true)
  })

  it('POST /v1/starter-packs/:packId/follow requires auth and a real pack', async () => {
    const owner = await createVerifiedUser(`sp-follow-404-${suffix}`, 'Pack Follow 404')
    const member = await createVerifiedUser(`sp-follow-404-m-${suffix}`, 'Pack Follow 404 Member')
    const created = await createPack(owner, {title: 'Follow 404', members: [member.actorId]})
    expect(created.status).toBe(201)
    const anonRes = await anon('POST', `/v1/starter-packs/${created.data.id}/follow`)
    expect(anonRes.statusCode).toBe(401)
    const missing = await authed(owner, 'POST', '/v1/starter-packs/does-not-exist/follow')
    expect(missing.statusCode).toBe(404)
  })

  it('per-account starter-pack cap is 20', async () => {
    const owner = await createVerifiedUser(`sp-cap-${suffix}`, 'Pack Cap')
    const member = await createVerifiedUser(`sp-cap-m-${suffix}`, 'Pack Cap Member')
    for (let index = 0; index < 20; index += 1) {
      const created = await createPack(owner, {title: `Pack ${index}`, members: [member.actorId]})
      expect(created.status, created.raw).toBe(201)
    }
    const over = await createPack(owner, {title: 'Pack 20', members: [member.actorId]})
    expect(over.status).toBe(400)
    expect(over.json.error.code).toBe('VALIDATION_FAILED')
  })
})
