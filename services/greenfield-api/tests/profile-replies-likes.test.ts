import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

describeIfDb('Profile Replies and public Likes (SERVER-REQUIREMENTS §5)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let registrationIp = 1

  beforeAll(async () => {
    configureTestEnv()
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('advertises replies and lists them newest first with a parent preview', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`prla${suffix}`.slice(0, 20), `profile-replies-author-${suffix}@example.com`, 'Replies Author')
    const replier = await createVerifiedUser(`prlr${suffix}`.slice(0, 20), `profile-replies-replier-${suffix}@example.com`, 'Replies Replier')
    const post = await createPost(author, `Replies thread ${suffix}`, 'public')
    const comment = await authed(replier.accessToken, 'POST', `/v1/posts/${post}/comments`, {text: `First reply ${suffix}`})
    expect(comment.statusCode, comment.body).toBe(201)
    const commentId = comment.json().data.comment_id as string
    const nested = await authed(author.accessToken, 'POST', `/v1/comments/${commentId}/replies`, {text: `Nested reply ${suffix}`})
    expect(nested.statusCode, nested.body).toBe(201)
    const secondPost = await createPost(author, `Second replies thread ${suffix}`, 'public')
    const second = await authed(replier.accessToken, 'POST', `/v1/posts/${secondPost}/comments`, {text: `Second reply ${suffix}`})
    expect(second.statusCode, second.body).toBe(201)
    const third = await authed(replier.accessToken, 'POST', `/v1/posts/${post}/comments`, {text: `Third reply ${suffix}`})
    expect(third.statusCode, third.body).toBe(201)

    const profile = await authed(author.accessToken, 'GET', `/v1/profiles/${replier.handle}`)
    expect(profile.statusCode, profile.body).toBe(200)
    expect(profile.json().data.replies).toEqual({enabled: true, count: 3})

    const page = await authed(author.accessToken, 'GET', `/v1/profiles/${replier.handle}/replies?limit=2`)
    expect(page.statusCode, page.body).toBe(200)
    const data = page.json().data
    expect(data.items).toHaveLength(2)
    expect(data.hasMore).toBe(true)
    expect(data.nextCursor).toBeTruthy()
    // Newest first: the latest comment on the first post, then the comment on the second post.
    expect(data.items[0].text).toBe(`Third reply ${suffix}`)
    expect(data.items[0].parentPostId).toBe(post)
    expect(data.items[0].rootPostId).toBe(post)
    expect(data.items[0].parentPreview).toMatchObject({id: post, author: {handle: author.handle}})
    expect(data.items[0].author.handle).toBe(replier.handle)
    expect(data.items[0].kind).toBe('text')
    expect(data.items[1].text).toBe(`Second reply ${suffix}`)
    expect(data.items[1].parentPostId).toBe(secondPost)
    expect(data.items[1].parentPreview.text).toContain(`Second replies thread ${suffix}`)

    const rest = await authed(author.accessToken, 'GET', `/v1/profiles/${replier.handle}/replies?limit=2&cursor=${encodeURIComponent(data.nextCursor)}`)
    expect(rest.statusCode, rest.body).toBe(200)
    expect(rest.json().data.items).toHaveLength(1)
    expect(rest.json().data.items[0].text).toBe(`First reply ${suffix}`)
    expect(rest.json().data.items[0].parentPostId).toBe(post)
    expect(rest.json().data.hasMore).toBe(false)
    // The author's own nested reply is on the replier's shelf only when listing the author.
    const authorReplies = await authed(replier.accessToken, 'GET', `/v1/profiles/${author.handle}/replies`)
    expect(authorReplies.statusCode, authorReplies.body).toBe(200)
    expect(authorReplies.json().data.items).toHaveLength(1)
    expect(authorReplies.json().data.items[0].text).toBe(`Nested reply ${suffix}`)
    expect(authorReplies.json().data.items[0].parentPostId).toBe(post)

    const badCursor = await authed(author.accessToken, 'GET', `/v1/profiles/${replier.handle}/replies?cursor=not-a-cursor`)
    expect(badCursor.statusCode).toBe(400)
    expect(badCursor.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('skips replies on posts the viewer cannot see and 404s for blocked viewers', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`prsa${suffix}`.slice(0, 20), `profile-replies-skip-author-${suffix}@example.com`, 'Skip Author')
    const replier = await createVerifiedUser(`prsr${suffix}`.slice(0, 20), `profile-replies-skip-replier-${suffix}@example.com`, 'Skip Replier')
    const outsider = await createVerifiedUser(`prso${suffix}`.slice(0, 20), `profile-replies-skip-outsider-${suffix}@example.com`, 'Skip Outsider')
    // Replier follows the author so they can reply on a followers-only post.
    expect((await authed(replier.accessToken, 'POST', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)
    const openPost = await createPost(author, `Open skip thread ${suffix}`, 'public')
    const closedPost = await createPost(author, `Closed skip thread ${suffix}`, 'followers')
    expect((await authed(replier.accessToken, 'POST', `/v1/posts/${openPost}/comments`, {text: `Open reply ${suffix}`})).statusCode).toBe(201)
    expect((await authed(replier.accessToken, 'POST', `/v1/posts/${closedPost}/comments`, {text: `Closed reply ${suffix}`})).statusCode).toBe(201)

    const outsiderList = await authed(outsider.accessToken, 'GET', `/v1/profiles/${replier.handle}/replies`)
    expect(outsiderList.statusCode, outsiderList.body).toBe(200)
    expect(outsiderList.json().data.items.map((item: any) => item.text)).toEqual([`Open reply ${suffix}`])
    const authorList = await authed(author.accessToken, 'GET', `/v1/profiles/${replier.handle}/replies`)
    expect(authorList.json().data.items).toHaveLength(2)

    // Muting the parent author hides that thread from the replies list.
    expect((await authed(outsider.accessToken, 'POST', `/v1/profiles/${author.profileId}/mute`)).statusCode).toBe(200)
    const mutedList = await authed(outsider.accessToken, 'GET', `/v1/profiles/${replier.handle}/replies`)
    expect(mutedList.json().data.items).toHaveLength(0)

    // Blocking the profile owner hides the whole shelf.
    expect((await authed(author.accessToken, 'POST', `/v1/profiles/${replier.profileId}/block`)).statusCode).toBe(200)
    const blockedList = await authed(replier.accessToken, 'GET', `/v1/profiles/${author.handle}/replies`)
    expect(blockedList.statusCode).toBe(404)
    expect(blockedList.json().error.code).toBe('NOT_FOUND')
  })

  it('keeps likes private by default and publishes them after opt-in', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`plka${suffix}`.slice(0, 20), `profile-likes-author-${suffix}@example.com`, 'Likes Author')
    const liker = await createVerifiedUser(`plkl${suffix}`.slice(0, 20), `profile-likes-liker-${suffix}@example.com`, 'Likes Liker')
    const viewer = await createVerifiedUser(`plkv${suffix}`.slice(0, 20), `profile-likes-viewer-${suffix}@example.com`, 'Likes Viewer')
    const firstPost = await createPost(author, `First liked post ${suffix}`, 'public')
    const secondPost = await createPost(author, `Second liked post ${suffix}`, 'public')
    expect((await authed(liker.accessToken, 'POST', `/v1/posts/${firstPost}/like`)).statusCode).toBe(200)
    expect((await authed(liker.accessToken, 'POST', `/v1/posts/${secondPost}/like`)).statusCode).toBe(200)

    // Default: private. Others get the same 404 as an unknown handle; the
    // owner still sees their own list and no count is announced.
    const privateList = await authed(viewer.accessToken, 'GET', `/v1/profiles/${liker.handle}/likes`)
    expect(privateList.statusCode).toBe(404)
    expect(privateList.json().error.code).toBe('NOT_FOUND')
    const privateProfile = await authed(viewer.accessToken, 'GET', `/v1/profiles/${liker.handle}`)
    expect(privateProfile.json().data).not.toHaveProperty('likes')
    const ownProfile = await authed(liker.accessToken, 'GET', `/v1/profiles/${liker.handle}`)
    expect(ownProfile.json().data.likes).toEqual({enabled: true, public: false})
    expect(ownProfile.json().data.likes).not.toHaveProperty('count')
    const ownList = await authed(liker.accessToken, 'GET', `/v1/profiles/${liker.handle}/likes`)
    expect(ownList.statusCode, ownList.body).toBe(200)
    expect(ownList.json().data.items).toHaveLength(2)

    const unauthenticated = await app.inject({method: 'GET', url: '/v1/accounts/me/privacy'})
    expect(unauthenticated.statusCode).toBe(401)

    const badBody = await authed(liker.accessToken, 'PATCH', '/v1/accounts/me/privacy', {publicLikes: 'yes'})
    expect(badBody.statusCode).toBe(400)
    expect(badBody.json().error.code).toBe('VALIDATION_FAILED')

    const optIn = await authed(liker.accessToken, 'PATCH', '/v1/accounts/me/privacy', {publicLikes: true})
    expect(optIn.statusCode, optIn.body).toBe(200)
    expect(optIn.json().data).toEqual({publicLikes: true})
    const privacy = await authed(liker.accessToken, 'GET', '/v1/accounts/me/privacy')
    expect(privacy.json().data).toEqual({publicLikes: true})

    const publicList = await authed(viewer.accessToken, 'GET', `/v1/profiles/${liker.handle}/likes`)
    expect(publicList.statusCode, publicList.body).toBe(200)
    const items = publicList.json().data.items
    expect(items).toHaveLength(2)
    // Newest first by the time they were liked, with likedAt on each card.
    expect(items[0].id).toBe(secondPost)
    expect(items[1].id).toBe(firstPost)
    expect(typeof items[0].likedAt).toBe('string')
    expect(Date.parse(items[0].likedAt)).toBeGreaterThanOrEqual(Date.parse(items[1].likedAt))
    expect(items[0].text).toContain(`Second liked post ${suffix}`)
    const publicProfile = await authed(viewer.accessToken, 'GET', `/v1/profiles/${liker.handle}`)
    expect(publicProfile.json().data.likes).toEqual({enabled: true, public: true, count: 2})

    // The profile-fields route writes the same flag.
    const optOut = await authed(liker.accessToken, 'PATCH', '/v1/profiles/me', {publicLikes: false})
    expect(optOut.statusCode, optOut.body).toBe(200)
    expect(optOut.json().data.likes).toEqual({enabled: true, public: false})
    const privateAgain = await authed(viewer.accessToken, 'GET', `/v1/profiles/${liker.handle}/likes`)
    expect(privateAgain.statusCode).toBe(404)
  })

  it('skips liked posts the viewer cannot see', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`plsa${suffix}`.slice(0, 20), `profile-likes-skip-author-${suffix}@example.com`, 'Skip Likes Author')
    const liker = await createVerifiedUser(`plsl${suffix}`.slice(0, 20), `profile-likes-skip-liker-${suffix}@example.com`, 'Skip Likes Liker')
    const outsider = await createVerifiedUser(`plso${suffix}`.slice(0, 20), `profile-likes-skip-outsider-${suffix}@example.com`, 'Skip Likes Outsider')
    expect((await authed(liker.accessToken, 'POST', `/v1/profiles/${author.profileId}/follow`)).statusCode).toBe(200)
    const openPost = await createPost(author, `Open liked post ${suffix}`, 'public')
    const closedPost = await createPost(author, `Closed liked post ${suffix}`, 'followers')
    expect((await authed(liker.accessToken, 'POST', `/v1/posts/${openPost}/like`)).statusCode).toBe(200)
    expect((await authed(liker.accessToken, 'POST', `/v1/posts/${closedPost}/like`)).statusCode).toBe(200)
    expect((await authed(liker.accessToken, 'PATCH', '/v1/accounts/me/privacy', {publicLikes: true})).statusCode).toBe(200)

    const outsiderList = await authed(outsider.accessToken, 'GET', `/v1/profiles/${liker.handle}/likes`)
    expect(outsiderList.statusCode, outsiderList.body).toBe(200)
    expect(outsiderList.json().data.items.map((item: any) => item.id)).toEqual([openPost])
    const authorList = await authed(author.accessToken, 'GET', `/v1/profiles/${liker.handle}/likes`)
    expect(authorList.json().data.items).toHaveLength(2)

    // Deleting a liked post removes it from the listing.
    expect((await authed(author.accessToken, 'DELETE', `/v1/posts/${openPost}`)).statusCode).toBe(200)
    const afterDelete = await authed(author.accessToken, 'GET', `/v1/profiles/${liker.handle}/likes`)
    expect(afterDelete.json().data.items.map((item: any) => item.id)).toEqual([closedPost])
  })

  async function createPost(author: TestUser, text: string, audience: 'public' | 'followers'): Promise<string> {
    const created = await authed(author.accessToken, 'POST', '/v1/posts', {
      text,
      audience,
      feed: 'following',
      idempotencyKey: `profile-rl-${randomUUID()}`,
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id as string
  }

  async function createVerifiedUser(handle: string, email: string, displayName: string): Promise<TestUser> {
    const password = `ProfileRL-${handle}-password`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      // The verification challenge has a DB-backed per-IP limit shared by the
      // entire integration suite; give each independent account its own IP.
      remoteAddress: `198.18.0.${registrationIp++}`,
      payload: {email, password, handle, displayName, acceptedTerms: true},
    })
    expect(register.statusCode).toBe(201)
    const verificationToken = register.json().data.verificationToken
    expect(verificationToken).toBeTruthy()
    const verified = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {token: verificationToken},
    })
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      payload: {email, password},
    })
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({
      method: 'GET',
      url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`},
    })
    expect(me.statusCode).toBe(200)
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.id as actor_id', 'profiles.id as profile_id'])
      .where('actors.account_id', '=', me.json().data.accountId)
      .executeTakeFirstOrThrow()
    return {
      accountId: me.json().data.accountId as string,
      actorId: profile.actor_id,
      profileId: profile.profile_id,
      handle,
      accessToken: accessToken as string,
    }
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any,
      url,
      headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }
})

function configureTestEnv() {
  process.env.NODE_ENV = 'test'
  process.env.MODULA_ENVIRONMENT = 'development'
  process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
  process.env.MODULA_API_HOST = '127.0.0.1'
  process.env.MODULA_API_PORT = '4026'
  process.env.MODULA_PUBLIC_API_URL = process.env.MODULA_PUBLIC_API_URL ?? 'http://127.0.0.1:4022'
  process.env.MODULA_ALLOWED_ORIGINS =
    process.env.MODULA_ALLOWED_ORIGINS ?? 'http://127.0.0.1:4174,http://localhost:4174'
  process.env.MODULA_DATABASE_URL = databaseUrl!
  process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
  process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
  process.env.MODULA_REGISTRATION_MODE = 'open'
  delete process.env.MODULA_REGISTRATION_INVITE_CODES
  process.env.MODULA_INVITE_ONLY = 'false'
  process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
}
