import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {parseCommentSort} from '../src/domains/comments/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

describe('find 403 reply sort parsing', () => {
  it('accepts only the three explicit sorts, and absence', () => {
    expect(parseCommentSort(undefined)).toBeUndefined()
    expect(parseCommentSort('recent')).toBe('recent')
    expect(parseCommentSort('liked')).toBe('liked')
    expect(parseCommentSort('oldest')).toBe('oldest')
    // Relevant stays gated in the client, never faked here; case, empty,
    // repeated (array) and unknown values are all the same plain refusal.
    for (const raw of ['relevant', 'RECENT', 'newest', '', 'recent,liked', ['recent', 'liked'], null, 1]) {
      expect(() => parseCommentSort(raw)).toThrowError(expect.objectContaining({code: 'VALIDATION_FAILED'}))
    }
  })
})

/**
 * Find 403: GET /v1/posts/:postId/comments?sort=recent|liked|oldest.
 * Pinned first in every order, liked counts 'like' reactions only and at
 * most once per actor with newest as the tiebreak, every explicit sort ends
 * at comment_id, no sort parameter keeps the legacy order, policy and
 * block filtering run before sorting, and thread replies stay chronological.
 * Comments and reactions are seeded with controlled ids and timestamps so
 * ties are exact, not timing accidents.
 */
describeIf('find 403 reply sort', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}
  let author: User, u1: User, u2: User, u3: User, u4: User, blocked: User
  let postId: string
  // One prefix per run keeps the primary keys fresh while preserving the
  // lexical order the id tiebreak is asserted against.
  const p = `f403-${Date.now().toString(36)}`
  const id = {
    a: `${p}-a`, // t+1h, 2 likes
    b: `${p}-b`, // t+2h, 2 likes
    pinned: `${p}-z-pinned`, // t+2.5h, 0 likes, pinned
    c: `${p}-c`, // t+3h, 1 like + love/laugh/fire
    d: `${p}-d`, // t+4h, 0 likes (same instant as e)
    e: `${p}-e`, // t+4h, 0 likes
    f: `${p}-f`, // t+5h, 0 likes
    g: `${p}-g-blocked`, // t+6h, 4 likes, author blocked by the viewer
  }
  const t = (hours: number) => new Date(Date.parse('2026-12-01T00:00:00.000Z') + hours * 3_600_000)

  const call = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`}, payload: payload as any})
  const listedIds = async (user: User, query = '', post = postId) => {
    const res = await call(user, 'GET', `/v1/posts/${post}/comments${query}`)
    expect(res.statusCode, res.body).toBe(200)
    return res.json().data.items.map((item: any) => item.comment_id) as string[]
  }
  const insertComment = (
    commentId: string,
    post: string,
    authorActorId: string,
    createdAt: Date,
    extra: {parent?: string; root?: string; depth?: number; pinnedAt?: Date} = {},
  ) =>
    db.insertInto('greenfield_comments').values({
      comment_id: commentId,
      post_id: post,
      author_actor_id: authorActorId,
      parent_comment_id: extra.parent ?? null,
      root_comment_id: extra.root ?? null,
      text: commentId,
      depth: extra.depth ?? 0,
      reply_count: 0,
      version: 1,
      created_at: createdAt,
      updated_at: createdAt,
      deleted_at: null,
      deletion_kind: null,
      media: JSON.stringify([]),
      pinned_at: extra.pinnedAt ?? null,
      quoted_comment_id: null,
    } as any).execute()
  const react = (commentId: string, user: User, type: string) =>
    db.insertInto('greenfield_comment_reactions').values({
      reaction_id: `${commentId}-${user.actorId}`,
      actor_id: user.actorId,
      comment_id: commentId,
      reaction_type: type,
      created_at: t(7),
      updated_at: t(7),
    } as any).execute()

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4073'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4073'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    const s = Date.now().toString(36)
    author = await createVerifiedUser(`r403a${s}`.slice(0, 20), 'Author')
    u1 = await createVerifiedUser(`r4031${s}`.slice(0, 20), 'One')
    u2 = await createVerifiedUser(`r4032${s}`.slice(0, 20), 'Two')
    u3 = await createVerifiedUser(`r4033${s}`.slice(0, 20), 'Three')
    u4 = await createVerifiedUser(`r4034${s}`.slice(0, 20), 'Four')
    blocked = await createVerifiedUser(`r403b${s}`.slice(0, 20), 'Blocked')

    const post = await call(author, 'POST', '/v1/posts', {text: 'sort my replies'})
    expect(post.statusCode, post.body).toBe(201)
    postId = post.json().data.id
    expect((await call(author, 'POST', `/v1/profiles/${blocked.profileId}/block`)).statusCode).toBe(200)

    // Inserted out of order (e before its same-instant twin d) so only the
    // ORDER BY can produce the asserted sequences.
    await insertComment(id.e, postId, u1.actorId, t(4))
    await insertComment(id.g, postId, blocked.actorId, t(6))
    await insertComment(id.c, postId, u1.actorId, t(3))
    await insertComment(id.pinned, postId, u2.actorId, t(2.5), {pinnedAt: t(6)})
    await insertComment(id.f, postId, u1.actorId, t(5))
    await insertComment(id.d, postId, u1.actorId, t(4))
    await insertComment(id.b, postId, u1.actorId, t(2))
    await insertComment(id.a, postId, u1.actorId, t(1))
    // Thread replies under a, also inserted out of order.
    await insertComment(`${p}-r3`, postId, u2.actorId, t(1.5), {parent: id.a, root: id.a, depth: 1})
    await insertComment(`${p}-r1`, postId, u2.actorId, t(1.1), {parent: id.a, root: id.a, depth: 1})
    await insertComment(`${p}-r2`, postId, u2.actorId, t(1.3), {parent: id.a, root: id.a, depth: 1})

    await react(id.a, u1, 'like')
    await react(id.a, u2, 'like')
    await react(id.b, u1, 'like')
    await react(id.b, u3, 'like')
    await react(id.c, u1, 'like')
    await react(id.c, u2, 'love')
    await react(id.c, u3, 'laugh')
    await react(id.c, u4, 'fire')
    for (const user of [u1, u2, u3, u4]) await react(id.g, user, 'like')
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('recent: pinned first, then newest, same instant ends at id', async () => {
    expect(await listedIds(author, '?sort=recent')).toEqual([id.pinned, id.f, id.d, id.e, id.c, id.b, id.a])
  })

  it('oldest: pinned first, then oldest, same instant ends at id', async () => {
    expect(await listedIds(author, '?sort=oldest')).toEqual([id.pinned, id.a, id.b, id.c, id.d, id.e, id.f])
  })

  it('liked: pinned first, likes only, newest breaks a like tie, then id', async () => {
    // b and a have 2 likes each, so the newer b leads. c has 4 reactions
    // but only 1 like, so love/laugh/fire never lift it above a. The
    // zero-like rest is newest first, with d/e ending at id. The pinned
    // comment has no likes at all and still leads.
    expect(await listedIds(author, '?sort=liked')).toEqual([id.pinned, id.b, id.a, id.c, id.f, id.d, id.e])
  })

  it('a like counts at most once per actor, however often it is sent', async () => {
    for (let i = 0; i < 2; i++) {
      expect((await call(u1, 'PUT', `/v1/comments/${id.a}/reaction`, {type: 'like'})).statusCode).toBe(200)
    }
    const res = await call(author, 'GET', `/v1/posts/${postId}/comments?sort=liked`)
    const items = res.json().data.items
    expect(items.find((item: any) => item.comment_id === id.a).reactions).toEqual([{type: 'like', count: 2}])
    expect(items.map((item: any) => item.comment_id)).toEqual([id.pinned, id.b, id.a, id.c, id.f, id.d, id.e])
  })

  it('no sort parameter keeps the legacy order exactly', async () => {
    const ids = await listedIds(author)
    // Pinned first, created_at ascending. The legacy order has no id
    // tiebreak, so the same-instant pair is asserted as a pair, not a
    // sequence this change would have had to invent.
    expect(ids.slice(0, 4)).toEqual([id.pinned, id.a, id.b, id.c])
    expect([...ids.slice(4, 6)].sort()).toEqual([id.d, id.e])
    expect(ids[6]).toBe(id.f)
    expect(ids).toHaveLength(7)
  })

  it('block filtering runs before sorting: the most-liked, newest comment never surfaces for the blocker', async () => {
    for (const query of ['', '?sort=recent', '?sort=liked', '?sort=oldest']) {
      expect(await listedIds(author, query)).not.toContain(id.g)
    }
    // Viewer-specific filtering, not deletion: another viewer still sees
    // it, ranked by its 4 likes right behind the pinned comment.
    expect(await listedIds(u1, '?sort=liked')).toEqual([id.pinned, id.g, id.b, id.a, id.c, id.f, id.d, id.e])
  })

  it('invalid sorts are a plain 400, relevant included', async () => {
    for (const query of ['?sort=relevant', '?sort=RECENT', '?sort=newest', '?sort=', '?sort=recent,liked', '?sort=recent&sort=liked']) {
      const res = await call(author, 'GET', `/v1/posts/${postId}/comments${query}`)
      expect(res.statusCode, query).toBe(400)
      expect(res.json().error.code).toBe('VALIDATION_FAILED')
    }
  })

  it('audience policy runs before sorting and before sort validation', async () => {
    const priv = await call(author, 'POST', '/v1/posts', {text: 'private thread', audience: 'private'})
    expect(priv.statusCode, priv.body).toBe(201)
    const privateId = priv.json().data.id
    await insertComment(`${p}-private`, privateId, author.actorId, t(1))
    expect((await call(u1, 'GET', `/v1/posts/${privateId}/comments?sort=liked`)).statusCode).toBe(403)
    // Refused by policy, not answered with a sort error about a post the
    // viewer cannot read.
    expect((await call(u1, 'GET', `/v1/posts/${privateId}/comments?sort=relevant`)).statusCode).toBe(403)
    expect(await listedIds(author, '?sort=liked', privateId)).toEqual([`${p}-private`])
  })

  it('thread replies stay chronological and never enter the top-level sort', async () => {
    for (const query of ['', '?sort=liked', '?sort=recent']) {
      const res = await call(author, 'GET', `/v1/comments/${id.a}/replies${query}`)
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json().data.items.map((item: any) => item.comment_id)).toEqual([`${p}-r1`, `${p}-r2`, `${p}-r3`])
    }
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    // Six fixture users from one injected IP trip the registration limiter.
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
    expect((await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})).statusCode).toBe(200)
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
})
