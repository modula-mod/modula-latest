import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

/**
 * Find 150a: posts.reply_permission enforced on every comment API path.
 * Matrix over everyone/followers/mentioned/none x author/follower/
 * non-follower/mentioned/blocked, nested replies, unfollow, the
 * missing-mentions case (normal post create stores no mention rows),
 * DTO exposure and author tightening.
 */
describeIf('find 150a reply permission', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}
  let author: User, follower: User, stranger: User, mentioned: User, blocked: User

  const call = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`}, payload: payload as any})
  const callAs = (user: User, actorId: string, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`, 'x-acting-actor': actorId}, payload: payload as any})
  const post = async (text: string, replyPermission?: string) => {
    const res = await call(author, 'POST', '/v1/posts', {text, ...(replyPermission ? {replyPermission} : {})})
    expect(res.statusCode).toBe(201)
    return res.json().data
  }
  const comment = (user: User, postId: string, text = 'hello') =>
    call(user, 'POST', `/v1/posts/${postId}/comments`, {text})
  const reason = (res: any) => res.json().error?.details?.reason

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4067'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4067'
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
    author = await createVerifiedUser(`r150a${s}`.slice(0, 20), 'Author')
    follower = await createVerifiedUser(`r150f${s}`.slice(0, 20), 'Follower')
    stranger = await createVerifiedUser(`r150s${s}`.slice(0, 20), 'Stranger')
    mentioned = await createVerifiedUser(`r150m${s}`.slice(0, 20), 'Mentioned')
    blocked = await createVerifiedUser(`r150b${s}`.slice(0, 20), 'Blocked')
    expect((await call(follower, 'POST', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)
    expect((await call(blocked, 'POST', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('followers: DTO exposed, non-follower refused on comment and nested reply, unfollow removes the right', async () => {
    const p = await post('followers only', 'followers')
    expect(p.replyPermission).toBe('followers')
    const got = await call(stranger, 'GET', `/v1/posts/${p.id}`)
    expect(got.statusCode).toBe(200)
    expect(got.json().data.replyPermission).toBe('followers')

    const refused = await comment(stranger, p.id)
    expect(refused.statusCode).toBe(403)
    expect(reason(refused)).toBe('reply-permission-followers')

    const ok = await comment(follower, p.id, 'follower here')
    expect(ok.statusCode).toBe(201)
    expect((await comment(author, p.id, 'author here')).statusCode).toBe(201)

    // Direct API nested reply is the same gate, not a way around it.
    const nested = await call(stranger, 'POST', `/v1/comments/${ok.json().data.comment_id}/replies`, {text: 'sneak'})
    expect(nested.statusCode).toBe(403)
    expect(reason(nested)).toBe('reply-permission-followers')
    expect((await call(follower, 'POST', `/v1/comments/${ok.json().data.comment_id}/replies`, {text: 'nested ok'})).statusCode).toBe(201)

    expect((await call(follower, 'DELETE', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)
    expect((await comment(follower, p.id)).statusCode).toBe(403)
    expect((await call(follower, 'POST', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)
    expect((await comment(follower, p.id)).statusCode).toBe(201)
  })

  it('mentioned: normal post with no stored mention rows still admits the mentioned actor, and an edit that removes the mention removes the right', async () => {
    const p = await post(`hi @${mentioned.handle} only you`, 'mentioned')
    expect(p.replyPermission).toBe('mentioned')
    // The missing-mentions case this gate must not rely on.
    const rows = await db.selectFrom('greenfield_mentions').select('mention_id')
      .where('source_type', '=', 'post').where('source_id', '=', p.id).execute()
    expect(rows).toHaveLength(0)

    expect((await comment(mentioned, p.id)).statusCode).toBe(201)
    const refused = await comment(stranger, p.id)
    expect(refused.statusCode).toBe(403)
    expect(reason(refused)).toBe('reply-permission-mentioned')
    // Following the author is not being mentioned.
    expect((await comment(follower, p.id)).statusCode).toBe(403)
    expect((await comment(author, p.id)).statusCode).toBe(201)

    const edit = await call(author, 'PATCH', `/v1/posts/${p.id}`, {text: 'mention removed', expectedVersion: p.version})
    expect(edit.statusCode).toBe(200)
    expect((await comment(mentioned, p.id)).statusCode).toBe(403)
  })

  it('mentioned is the acting identity, not its account: secondary/page both directions, page role holder, nested refusal', async () => {
    const suffix = Date.now().toString(36)
    const createIdentity = async (kind: string, handle: string) => {
      const res = await call(mentioned, 'POST', '/v1/me/identities', {kind, handle, displayName: `Identity ${handle}`})
      expect(res.statusCode, res.body).toBe(201)
      return res.json().data as {actorId: string; handle: string}
    }
    const team = await createIdentity('team', `r150-team-${suffix}`)
    const page = await createIdentity('organisation', `r150-page-${suffix}`)
    expect((await call(mentioned, 'POST', `/v1/me/identities/${page.actorId}/page`, {category: 'company'})).statusCode).toBe(201)
    // Stranger is an Editor of the page from another account.
    expect((await call(mentioned, 'POST', `/v1/pages/${page.actorId}/roles`, {personHandle: stranger.handle, role: 'editor'})).statusCode).toBe(201)
    const commentAs = (user: User, actorId: string, postId: string, text = 'hello') =>
      callAs(user, actorId, 'POST', `/v1/posts/${postId}/comments`, {text})

    // Secondary mentioned (mixed case): admitted acting as itself, and the
    // primary of the same account is refused — it was not mentioned.
    const teamPost = await post(`hi @${team.handle.toUpperCase()} only the team`, 'mentioned')
    const teamOk = await commentAs(mentioned, team.actorId, teamPost.id, 'team here')
    expect(teamOk.statusCode, teamOk.body).toBe(201)
    expect(teamOk.json().data.author_actor_id).toBe(team.actorId)
    const primaryRefused = await comment(mentioned, teamPost.id)
    expect(primaryRefused.statusCode).toBe(403)
    expect(reason(primaryRefused)).toBe('reply-permission-mentioned')

    // Page mentioned: admitted acting as the page, including by its Editor
    // from another account; the owner's primary is still refused.
    const pagePost = await post(`hi @${page.handle} only the page`, 'mentioned')
    expect((await commentAs(stranger, page.actorId, pagePost.id, 'editor as page')).statusCode).toBe(201)
    expect((await comment(mentioned, pagePost.id)).statusCode).toBe(403)

    // Primary-only mention: the primary is admitted, but neither the
    // secondary nor the page (owner or foreign Editor acting as it) is,
    // on the comment route or nested under an admitted comment.
    const primaryPost = await post(`hi @${mentioned.handle} only you personally`, 'mentioned')
    const primaryOk = await comment(mentioned, primaryPost.id, 'primary here')
    expect(primaryOk.statusCode).toBe(201)
    for (const res of [
      await commentAs(mentioned, team.actorId, primaryPost.id),
      await commentAs(mentioned, page.actorId, primaryPost.id),
      await commentAs(stranger, page.actorId, primaryPost.id),
    ]) {
      expect(res.statusCode).toBe(403)
      expect(reason(res)).toBe('reply-permission-mentioned')
    }
    const nested = await callAs(stranger, page.actorId, 'POST', `/v1/comments/${primaryOk.json().data.comment_id}/replies`, {text: 'sneak as page'})
    expect(nested.statusCode).toBe(403)
    expect(reason(nested)).toBe('reply-permission-mentioned')
    const nestedTeam = await callAs(mentioned, team.actorId, 'POST', `/v1/comments/${primaryOk.json().data.comment_id}/replies`, {text: 'sneak as team'})
    expect(nestedTeam.statusCode).toBe(403)
    expect(reason(nestedTeam)).toBe('reply-permission-mentioned')
  })

  it('none refuses everyone else but never the author; everyone admits a stranger; invalid permission is a 400', async () => {
    const p = await post('closed', 'none')
    const refused = await comment(follower, p.id)
    expect(refused.statusCode).toBe(403)
    expect(reason(refused)).toBe('reply-permission-none')
    expect((await comment(stranger, p.id)).statusCode).toBe(403)
    // The old gate blocked the author themself.
    expect((await comment(author, p.id, 'my own thread')).statusCode).toBe(201)

    const open = await post('open post')
    expect(open.replyPermission).toBe('everyone')
    expect((await comment(stranger, open.id)).statusCode).toBe(201)

    expect((await call(author, 'POST', '/v1/posts', {text: 'x', replyPermission: 'friends'})).statusCode).toBe(400)
  })

  it('blocks take precedence over followers and mentioned', async () => {
    expect((await call(author, 'POST', `/v1/profiles/${blocked.profileId}/block`)).statusCode).toBe(200)
    const followersPost = await post('followers, but not blocked ones', 'followers')
    const mentionedPost = await post(`@${blocked.handle} named but blocked`, 'mentioned')
    for (const p of [followersPost, mentionedPost]) {
      const res = await comment(blocked, p.id)
      expect(res.statusCode).toBe(403)
      // Refused by policy before the reply-permission gate is reached.
      expect(reason(res)).toBeUndefined()
    }
  })

  it('tightening: author-only, version-checked, existing replies stay, loosening and lateral moves refused', async () => {
    const p = await post('starts open')
    expect((await comment(stranger, p.id, 'before tightening')).statusCode).toBe(201)
    const tighten = (user: User, replyPermission: string, expectedVersion: number) =>
      call(user, 'PATCH', `/v1/posts/${p.id}/reply-permission`, {replyPermission, expectedVersion})

    expect((await tighten(stranger, 'none', p.version)).statusCode).toBe(403)
    expect((await tighten(author, 'followers', p.version + 9)).statusCode).toBe(409)

    const tightened = await tighten(author, 'followers', p.version)
    expect(tightened.statusCode).toBe(200)
    expect(tightened.json().data.replyPermission).toBe('followers')
    const v2 = tightened.json().data.version
    expect(v2).toBe(p.version + 1)

    expect((await comment(stranger, p.id)).statusCode).toBe(403)
    expect((await comment(follower, p.id)).statusCode).toBe(201)
    const listed = await call(author, 'GET', `/v1/posts/${p.id}/comments`)
    expect(listed.json().data.items.some((item: any) => item.text === 'before tightening')).toBe(true)

    // Loosening and the lateral followers -> mentioned move are not tightening.
    expect((await tighten(author, 'everyone', v2)).statusCode).toBe(400)
    expect((await tighten(author, 'mentioned', v2)).statusCode).toBe(400)
    // Same value is a no-op, not an error or a version bump.
    const noop = await tighten(author, 'followers', v2)
    expect(noop.statusCode).toBe(200)
    expect(noop.json().data.version).toBe(v2)

    const closed = await tighten(author, 'none', v2)
    expect(closed.statusCode).toBe(200)
    expect((await comment(follower, p.id)).statusCode).toBe(403)
    expect((await comment(author, p.id)).statusCode).toBe(201)
    expect((await tighten(author, 'everyone', closed.json().data.version)).statusCode).toBe(400)

    const audit = await db.selectFrom('audit_events').select('event_type')
      .where('event_type', '=', 'post.reply_permission_tightened').where('resource_id', '=', p.id).execute()
    expect(audit.length).toBe(2)
  })

  async function createVerifiedUser(handle: string, displayName: string) {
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
