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

// Articles A-S6 co-authoring (migration 204): the owner invites a
// co-author by handle, the invitee accepts or declines, accepted
// co-authors edit the article through the existing PATCH article path,
// and the byline carries accepted co-authors only. Publishing, audience
// and deletion stay owner-only.
describeIfDb('Articles A-S6 co-authoring', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-article-coauthors-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4050'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4050'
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

  async function createArticle(user: User, title = 'Co-Authored Piece', audience = 'public'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text: '',
      feed: 'forYou',
      audience,
      idempotencyKey: `coauthor-${suffix}-${randomUUID()}`,
      article: {
        title,
        body: [{type: 'paragraph', spans: [{text: 'The opening paragraph of the piece.'}]}],
      },
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  const invite = (owner: User, postId: string, handle: string) =>
    authed(owner, 'POST', `/v1/posts/${postId}/article/co-authors`, {handle})

  it('applies migration 204 and creates greenfield_article_co_authors', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('221')
    const table = await db.selectFrom('greenfield_article_co_authors').select(({fn}) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    expect(Number(table.count)).toBeGreaterThanOrEqual(0)
  })

  it('runs the full invite, accept and edit flow with the byline following acceptance', async () => {
    const owner = await createVerifiedUser(`co-owner-${suffix}`, 'Owner One')
    const coAuthor = await createVerifiedUser(`co-writer-${suffix}`, 'Writer Two')
    const outsider = await createVerifiedUser(`co-outside-${suffix}`, 'Outside Three')
    const postId = await createArticle(owner)

    // A non-owner cannot invite.
    const notOwner = await invite(coAuthor, postId, outsider.handle)
    expect(notOwner.statusCode, notOwner.body).toBe(403)

    // The owner invites by handle; the row starts invited.
    const invited = await invite(owner, postId, coAuthor.handle)
    expect(invited.statusCode, invited.body).toBe(201)
    expect(invited.json().data).toMatchObject({
      actorId: coAuthor.actorId,
      handle: coAuthor.handle,
      displayName: 'Writer Two',
      status: 'invited',
      invitedByActorId: owner.actorId,
      respondedAt: null,
    })

    // A duplicate invite while one is pending is a conflict.
    const duplicate = await invite(owner, postId, coAuthor.handle)
    expect(duplicate.statusCode, duplicate.body).toBe(409)

    // The invitee discovers the pending invitation.
    const inbox = await authed(coAuthor, 'GET', '/v1/me/article-co-author-invitations')
    expect(inbox.statusCode, inbox.body).toBe(200)
    const mine = inbox.json().data.find((entry: {postId: string}) => entry.postId === postId)
    expect(mine).toMatchObject({articleTitle: 'Co-Authored Piece', owner: {actorId: owner.actorId, handle: owner.handle}})

    // Invited is not accepted: no edit rights and no byline entry yet.
    const earlyEdit = await authed(coAuthor, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, title: 'Too Soon'})
    expect(earlyEdit.statusCode, earlyEdit.body).toBe(403)
    const beforeAccept = await authed(owner, 'GET', `/v1/posts/${postId}/article`)
    expect(beforeAccept.json().data.coAuthors).toEqual([])

    // Accept, then the co-author edits with optimistic locking.
    const accepted = await authed(coAuthor, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json().data.status).toBe('accepted')
    expect(accepted.json().data.respondedAt).toBeTruthy()

    const edited = await authed(coAuthor, 'PATCH', `/v1/posts/${postId}/article`, {
      expectedVersion: 1,
      body: [{type: 'paragraph', spans: [{text: 'Rewritten by the co-author, with feeling.'}]}],
    })
    expect(edited.statusCode, edited.body).toBe(200)
    expect(edited.json().data.version).toBe(2)
    expect(edited.json().data.renderedHtml).toBe('<p>Rewritten by the co-author, with feeling.</p>')

    // Version locking still applies to co-author edits.
    const stale = await authed(coAuthor, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, title: 'Stale'})
    expect(stale.statusCode, stale.body).toBe(409)

    // The byline now names the accepted co-author on the article DTO,
    // the post summary and the feed card — and only the accepted one.
    const article = await authed(outsider, 'GET', `/v1/posts/${postId}/article`)
    expect(article.json().data.coAuthors).toEqual([
      {actorId: coAuthor.actorId, handle: coAuthor.handle, displayName: 'Writer Two'},
    ])
    const post = await authed(outsider, 'GET', `/v1/posts/${postId}`)
    expect(post.json().data.article.coAuthors).toEqual([
      {actorId: coAuthor.actorId, handle: coAuthor.handle, displayName: 'Writer Two'},
    ])
    const feed = await anon('GET', '/v1/feeds/for-you/items?limit=50')
    const item = feed.json().data.items.find((entry: {id: string}) => entry.id === postId)
    const payload = item.payload ?? item
    expect(payload.article.coAuthors.map((entry: {actorId: string}) => entry.actorId)).toEqual([coAuthor.actorId])

    // A non-author non-co-author is still forbidden from editing.
    const outsiderEdit = await authed(outsider, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 2, title: 'Nope'})
    expect(outsiderEdit.statusCode, outsiderEdit.body).toBe(403)
  })

  it('keeps publishing powers owner-only for an accepted co-author', async () => {
    const owner = await createVerifiedUser(`co-pub-owner-${suffix}`, 'Publish Owner')
    const coAuthor = await createVerifiedUser(`co-pub-writer-${suffix}`, 'Publish Writer')
    const postId = await createArticle(owner, 'Owner Powers')
    await invite(owner, postId, coAuthor.handle)
    const accepted = await authed(coAuthor, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)
    expect(accepted.statusCode, accepted.body).toBe(200)

    // Delete stays owner-only.
    const deleteAttempt = await authed(coAuthor, 'DELETE', `/v1/posts/${postId}`)
    expect(deleteAttempt.statusCode, deleteAttempt.body).toBe(403)

    // Reply-permission (audience-adjacent post control) stays owner-only.
    const post = await authed(owner, 'GET', `/v1/posts/${postId}`)
    const permissionAttempt = await authed(coAuthor, 'PATCH', `/v1/posts/${postId}/reply-permission`, {
      expectedVersion: post.json().data.version,
      replyPermission: 'none',
    })
    expect(permissionAttempt.statusCode, permissionAttempt.body).toBe(403)

    // The plain post edit path stays closed to the co-author too.
    const plainEdit = await authed(coAuthor, 'PATCH', `/v1/posts/${postId}`, {
      expectedVersion: post.json().data.version,
      text: 'takeover',
    })
    expect(plainEdit.statusCode, plainEdit.body).toBe(403)

    // And the post is untouched: still there, still the owner's.
    const after = await authed(owner, 'GET', `/v1/posts/${postId}`)
    expect(after.statusCode).toBe(200)
    expect(after.json().data.author.actorId).toBe(owner.actorId)
  })

  it('decline blocks edits, stays out of the byline, and a re-invite revives the row', async () => {
    const owner = await createVerifiedUser(`co-dec-owner-${suffix}`, 'Decline Owner')
    const invitee = await createVerifiedUser(`co-dec-guest-${suffix}`, 'Decline Guest')
    const postId = await createArticle(owner, 'Declined Piece')
    await invite(owner, postId, invitee.handle)

    const declined = await authed(invitee, 'POST', `/v1/posts/${postId}/article/co-authors/decline`)
    expect(declined.statusCode, declined.body).toBe(200)
    expect(declined.json().data.status).toBe('declined')

    const edit = await authed(invitee, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, title: 'No'})
    expect(edit.statusCode, edit.body).toBe(403)
    const article = await authed(owner, 'GET', `/v1/posts/${postId}/article`)
    expect(article.json().data.coAuthors).toEqual([])

    // Accepting after a decline is refused until the owner re-invites.
    const lateAccept = await authed(invitee, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)
    expect(lateAccept.statusCode, lateAccept.body).toBe(409)

    const reinvited = await invite(owner, postId, invitee.handle)
    expect(reinvited.statusCode, reinvited.body).toBe(201)
    expect(reinvited.json().data.status).toBe('invited')
    expect(reinvited.json().data.respondedAt).toBeNull()
    const accepted = await authed(invitee, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)
    expect(accepted.statusCode, accepted.body).toBe(200)
    const editAfter = await authed(invitee, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, title: 'Now Allowed'})
    expect(editAfter.statusCode, editAfter.body).toBe(200)
  })

  it('owner removal and self-removal end edit rights immediately', async () => {
    const owner = await createVerifiedUser(`co-rem-owner-${suffix}`, 'Remove Owner')
    const first = await createVerifiedUser(`co-rem-first-${suffix}`, 'Remove First')
    const second = await createVerifiedUser(`co-rem-second-${suffix}`, 'Remove Second')
    const postId = await createArticle(owner, 'Removal Piece')
    await invite(owner, postId, first.handle)
    await invite(owner, postId, second.handle)
    await authed(first, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)
    await authed(second, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)

    // A co-author cannot remove somebody else.
    const notAllowed = await authed(first, 'DELETE', `/v1/posts/${postId}/article/co-authors/${second.actorId}`)
    expect(notAllowed.statusCode, notAllowed.body).toBe(403)

    // The owner removes the first co-author: rights and byline end at once.
    const removed = await authed(owner, 'DELETE', `/v1/posts/${postId}/article/co-authors/${first.actorId}`)
    expect(removed.statusCode, removed.body).toBe(200)
    const firstEdit = await authed(first, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, title: 'Gone'})
    expect(firstEdit.statusCode, firstEdit.body).toBe(403)
    const article = await authed(owner, 'GET', `/v1/posts/${postId}/article`)
    expect(article.json().data.coAuthors.map((entry: {actorId: string}) => entry.actorId)).toEqual([second.actorId])

    // The second co-author removes themselves.
    const selfRemoved = await authed(second, 'DELETE', `/v1/posts/${postId}/article/co-authors/${second.actorId}`)
    expect(selfRemoved.statusCode, selfRemoved.body).toBe(200)
    const secondEdit = await authed(second, 'PATCH', `/v1/posts/${postId}/article`, {expectedVersion: 1, title: 'Gone Too'})
    expect(secondEdit.statusCode, secondEdit.body).toBe(403)
    const afterAll = await authed(owner, 'GET', `/v1/posts/${postId}/article`)
    expect(afterAll.json().data.coAuthors).toEqual([])

    // Removing someone who is not a co-author is a 404.
    const missing = await authed(owner, 'DELETE', `/v1/posts/${postId}/article/co-authors/${first.actorId}`)
    expect(missing.statusCode, missing.body).toBe(404)
  })

  it('checks post visibility before returning a private article byline', async () => {
    const owner = await createVerifiedUser(`co-hide-owner-${suffix}`, 'Private Author')
    const outsider = await createVerifiedUser(`co-hide-reader-${suffix}`, 'Private Viewer')
    const id = await createArticle(owner, 'Private article', 'private')
    const url = `/v1/posts/${id}/article/co-authors`
    expect((await authed(owner, 'GET', url)).statusCode).toBe(200)
    expect((await anon('GET', url)).statusCode).toBe(404)
    expect((await authed(outsider, 'GET', url)).statusCode).toBe(404)
  })

  it('shows the full list to participants and the accepted byline to everyone else', async () => {
    const owner = await createVerifiedUser(`co-list-owner-${suffix}`, 'List Owner')
    const acceptedUser = await createVerifiedUser(`co-list-acc-${suffix}`, 'List Accepted')
    const pendingUser = await createVerifiedUser(`co-list-pen-${suffix}`, 'List Pending')
    const declinedUser = await createVerifiedUser(`co-list-dec-${suffix}`, 'List Declined')
    const outsider = await createVerifiedUser(`co-list-out-${suffix}`, 'List Outsider')
    const postId = await createArticle(owner, 'List Piece')
    await invite(owner, postId, acceptedUser.handle)
    await invite(owner, postId, pendingUser.handle)
    await invite(owner, postId, declinedUser.handle)
    await authed(acceptedUser, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)
    await authed(declinedUser, 'POST', `/v1/posts/${postId}/article/co-authors/decline`)

    const ownerList = await authed(owner, 'GET', `/v1/posts/${postId}/article/co-authors`)
    expect(ownerList.statusCode, ownerList.body).toBe(200)
    const byStatus = new Map(ownerList.json().data.map((entry: {actorId: string; status: string}) => [entry.actorId, entry.status]))
    expect(byStatus.get(acceptedUser.actorId)).toBe('accepted')
    expect(byStatus.get(pendingUser.actorId)).toBe('invited')
    expect(byStatus.get(declinedUser.actorId)).toBe('declined')

    const outsiderList = await authed(outsider, 'GET', `/v1/posts/${postId}/article/co-authors`)
    expect(outsiderList.statusCode, outsiderList.body).toBe(200)
    expect(outsiderList.json().data.map((entry: {actorId: string}) => entry.actorId)).toEqual([acceptedUser.actorId])
  })

  it('validates invites: unknown handle, the owner themselves, and non-article posts', async () => {
    const owner = await createVerifiedUser(`co-val-owner-${suffix}`, 'Validate Owner')
    const postId = await createArticle(owner, 'Validation Piece')

    const unknown = await invite(owner, postId, `missing-${suffix}`)
    expect(unknown.statusCode, unknown.body).toBe(404)
    const self = await invite(owner, postId, owner.handle)
    expect(self.statusCode, self.body).toBe(400)
    const empty = await authed(owner, 'POST', `/v1/posts/${postId}/article/co-authors`, {})
    expect(empty.statusCode, empty.body).toBe(400)

    const plain = await authed(owner, 'POST', '/v1/posts', {
      text: 'Just a post', feed: 'forYou', idempotencyKey: `coauthor-plain-${suffix}-${randomUUID()}`,
    })
    expect(plain.statusCode, plain.body).toBe(201)
    const onPlain = await invite(owner, plain.json().data.id, owner.handle)
    expect(onPlain.statusCode, onPlain.body).toBe(400)

    const noInvite = await authed(owner, 'POST', `/v1/posts/${postId}/article/co-authors/accept`)
    expect(noInvite.statusCode, noInvite.body).toBe(404)
  })

  it('caps an article at 10 co-authors across invited and accepted', async () => {
    const owner = await createVerifiedUser(`co-cap-owner-${suffix}`, 'Cap Owner')
    const postId = await createArticle(owner, 'Crowded Piece')
    for (let i = 0; i < 9; i += 1) {
      // Registration is rate-limited per window; this test registers a
      // dozen accounts inside one case, so clear the limiter as it goes.
      await db.deleteFrom('greenfield_auth_rate_limits').execute()
      const guest = await createVerifiedUser(`co-cap-${i}-${suffix}`, `Cap Guest ${i}`)
      const res = await invite(owner, postId, guest.handle)
      expect(res.statusCode, res.body).toBe(201)
    }
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const eleventh = await createVerifiedUser(`co-cap-extra-${suffix}`, 'Cap Extra')
    const tenth = await createVerifiedUser(`co-cap-last-${suffix}`, 'Cap Last')
    const responses = await Promise.all([invite(owner, postId, tenth.handle), invite(owner, postId, eleventh.handle)])
    expect(responses.map(res => res.statusCode).sort()).toEqual([201, 409])
    const over = await invite(owner, postId, responses[0].statusCode === 201 ? eleventh.handle : tenth.handle)
    expect(over.statusCode, over.body).toBe(409)
  })
})
