import {randomUUID} from 'node:crypto'
import {rm} from 'node:fs/promises'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

/**
 * Native audit P0 (2026-12-10): story visibility lives on the group, and
 * create used to reuse the owner's latest live group while rewriting its
 * visibility — a Close Friends item became visible to everyone when the
 * next story was posted public. Draft publish had the same failure in
 * miniature: a null top-level visibility fell through to the followers
 * default and the document caption was dropped. These tests pin the
 * fail-closed behaviour: one live group per audience, a group's
 * visibility never rewritten, and draft publish preserving the saved
 * audience and caption or rejecting.
 */
describeIfDb('Story group visibility and draft publish audience', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-story-visibility-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4099'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4099'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = mediaRoot
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  it('a later story never widens or narrows earlier items: each audience keeps its own live group', async () => {
    const owner = await createVerifiedUser(`vo${runSuffix}`.slice(0, 20), 'Visibility Owner')
    const friend = await createVerifiedUser(`vf${runSuffix}`.slice(0, 20), 'Visibility Friend')
    const follower = await createVerifiedUser(`vw${runSuffix}`.slice(0, 20), 'Visibility Follower')
    expect((await authed(friend.accessToken, 'POST', `/v1/profiles/${owner.profileId}/follow`)).statusCode).toBe(200)
    expect((await authed(follower.accessToken, 'POST', `/v1/profiles/${owner.profileId}/follow`)).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'POST', '/v1/me/close-friends', {actorId: friend.actorId})).statusCode).toBe(201)

    const close = await postStory(owner.accessToken, 'close', 'close one')
    const open = await postStory(owner.accessToken, 'public', 'public one')
    // The public story must not land in (or rewrite) the close group.
    expect(open.groupId).not.toBe(close.groupId)
    expect(open.visibility).toBe('public')
    expect(open.items.map((item: any) => item.caption)).toEqual(['public one'])

    // A follower who is not a Close Friend still cannot reach the close
    // group, its rail entry, or its media after the public post.
    expect((await authed(follower.accessToken, 'GET', `/v1/stories/${close.groupId}`)).statusCode).toBe(404)
    const followerRail = await authed(follower.accessToken, 'GET', '/v1/stories/rail')
    expect(followerRail.json().data.items.some((entry: any) => entry.groupId === close.groupId)).toBe(false)
    expect(followerRail.json().data.items.some((entry: any) => entry.groupId === open.groupId)).toBe(true)
    const closeMedia = new URL(close.items[0].mediaUrl)
    expect((await app.inject({method: 'GET', url: closeMedia.pathname,
      headers: {authorization: `Bearer ${follower.accessToken}`}})).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: `/v1/stories/${close.groupId}`})).statusCode).toBe(404)

    const friendView = await authed(friend.accessToken, 'GET', `/v1/stories/${close.groupId}`)
    expect(friendView.statusCode, friendView.body).toBe(200)
    expect(friendView.json().data.visibility).toBe('close')
    expect(friendView.json().data.items.map((item: any) => item.caption)).toEqual(['close one'])

    // A followers story gets a third group and narrows nothing: the
    // public group stays anonymously readable.
    const followers = await postStory(owner.accessToken, 'followers', 'followers one')
    expect(new Set([close.groupId, open.groupId, followers.groupId]).size).toBe(3)
    const anonPublic = await app.inject({method: 'GET', url: `/v1/stories/${open.groupId}`})
    expect(anonPublic.statusCode).toBe(200)
    expect(anonPublic.json().data.items.map((item: any) => item.caption)).toEqual(['public one'])
    expect((await app.inject({method: 'GET', url: `/v1/stories/${followers.groupId}`})).statusCode).toBe(404)

    // Same audience reuses its live group.
    const closeAgain = await postStory(owner.accessToken, 'close', 'close two')
    expect(closeAgain.groupId).toBe(close.groupId)
    expect(closeAgain.items.map((item: any) => item.caption)).toEqual(['close one', 'close two'])
    const publicAgain = await postStory(owner.accessToken, 'public', 'public two')
    expect(publicAgain.groupId).toBe(open.groupId)

    const groups = await db.selectFrom('greenfield_story_groups').selectAll()
      .where('owner_actor_id', '=', owner.actorId).where('deleted_at', 'is', null).execute()
    expect(groups.map(group => group.visibility).sort()).toEqual(['close', 'followers', 'public'])
  })

  it('concurrent creates open one live group per audience, never a shared one', async () => {
    const owner = await createVerifiedUser(`vc${runSuffix}`.slice(0, 20), 'Visibility Concurrent')
    const results = await Promise.all([
      postStory(owner.accessToken, 'close', 'race close a'),
      postStory(owner.accessToken, 'public', 'race public a'),
      postStory(owner.accessToken, 'close', 'race close b'),
      postStory(owner.accessToken, 'public', 'race public b'),
    ])
    expect(new Set(results.map(result => result.groupId)).size).toBe(2)
    const groups = await db.selectFrom('greenfield_story_groups').selectAll()
      .where('owner_actor_id', '=', owner.actorId).where('deleted_at', 'is', null).execute()
    expect(groups.map(group => group.visibility).sort()).toEqual(['close', 'public'])
    for (const group of groups) {
      const items = await db.selectFrom('greenfield_story_items').selectAll()
        .where('group_id', '=', group.group_id).execute()
      expect(items).toHaveLength(2)
      expect(items.every(item => item.caption?.includes(group.visibility))).toBe(true)
    }
  })

  it('draft publish preserves the document audience and caption instead of defaulting to followers', async () => {
    const owner = await createVerifiedUser(`vd${runSuffix}`.slice(0, 20), 'Draft Visibility Owner')
    const follower = await createVerifiedUser(`ve${runSuffix}`.slice(0, 20), 'Draft Visibility Follower')
    expect((await authed(follower.accessToken, 'POST', `/v1/profiles/${owner.profileId}/follow`)).statusCode).toBe(200)
    // A live followers group already exists: the close draft must not be
    // merged into it either.
    const followers = await postStory(owner.accessToken, 'followers', 'already followers')

    // The shape the native editor saved: caption and visibility inside
    // the overlay document, no top-level visibility.
    const draftId = await createStoryDraft(owner, {
      overlay: {schemaVersion: 1, document: {caption: 'for close friends only', visibility: 'close'}},
    })
    const published = await authed(owner.accessToken, 'POST', `/v1/me/story-drafts/${draftId}/publish`, {expectedVersion: 1})
    expect(published.statusCode, published.body).toBe(201)
    expect(published.json().data.groupId).not.toBe(followers.groupId)

    const view = await authed(owner.accessToken, 'GET', `/v1/stories/${published.json().data.groupId}`)
    expect(view.statusCode, view.body).toBe(200)
    expect(view.json().data.visibility).toBe('close')
    expect(view.json().data.items.map((item: any) => item.caption)).toEqual(['for close friends only'])
    expect((await authed(follower.accessToken, 'GET', `/v1/stories/${published.json().data.groupId}`)).statusCode).toBe(404)
  })

  it('draft publish rejects a missing or invalid audience and a non-text caption, writing nothing', async () => {
    const owner = await createVerifiedUser(`vr${runSuffix}`.slice(0, 20), 'Draft Reject Owner')

    const missing = await createStoryDraft(owner, {
      overlay: {schemaVersion: 1, document: {caption: 'no audience chosen'}},
    })
    const missingPublish = await authed(owner.accessToken, 'POST', `/v1/me/story-drafts/${missing}/publish`, {expectedVersion: 1})
    expect(missingPublish.statusCode, missingPublish.body).toBe(400)
    expect(missingPublish.json().error.code).toBe('VALIDATION_FAILED')

    const invalid = await createStoryDraft(owner, {
      overlay: {schemaVersion: 1, document: {caption: 'bad audience', visibility: 'everyone'}},
    })
    expect((await authed(owner.accessToken, 'POST', `/v1/me/story-drafts/${invalid}/publish`, {expectedVersion: 1})).statusCode).toBe(400)

    const badCaption = await createStoryDraft(owner, {
      overlay: {schemaVersion: 1, document: {caption: 42, visibility: 'close'}},
    })
    expect((await authed(owner.accessToken, 'POST', `/v1/me/story-drafts/${badCaption}/publish`, {expectedVersion: 1})).statusCode).toBe(400)

    // Nothing was published and every draft is still editing, so the
    // editor can fix the audience and publish for real.
    expect(await db.selectFrom('greenfield_story_items').selectAll()
      .where('owner_actor_id', '=', owner.actorId).execute()).toHaveLength(0)
    for (const draftId of [missing, invalid, badCaption]) {
      const draft = await authed(owner.accessToken, 'GET', `/v1/me/story-drafts/${draftId}`)
      expect(draft.json().data.draft).toMatchObject({state: 'editing', version: 1, publishedStoryId: null})
    }
  })

  it('the top-level draft visibility is authoritative over a stale document value', async () => {
    const owner = await createVerifiedUser(`vt${runSuffix}`.slice(0, 20), 'Draft Top Level Owner')
    const draftId = await createStoryDraft(owner, {
      overlay: {schemaVersion: 1, document: {caption: 'narrowed before publish', visibility: 'public'}},
      visibility: 'close',
    })
    const published = await authed(owner.accessToken, 'POST', `/v1/me/story-drafts/${draftId}/publish`, {expectedVersion: 1})
    expect(published.statusCode, published.body).toBe(201)
    const view = await authed(owner.accessToken, 'GET', `/v1/stories/${published.json().data.groupId}`)
    expect(view.json().data.visibility).toBe('close')
    expect(view.json().data.items.map((item: any) => item.caption)).toEqual(['narrowed before publish'])
    expect((await app.inject({method: 'GET', url: `/v1/stories/${published.json().data.groupId}`})).statusCode).toBe(404)
  })

  async function postStory(accessToken: string, visibility: string, caption: string) {
    const created = await authed(accessToken, 'POST', '/v1/stories', {
      mediaKind: 'image', contentType: 'image/png', base64: PIXEL, caption, visibility, width: 1, height: 1,
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data
  }

  async function createStoryDraft(owner: {accessToken: string; accountId: string}, fields: Record<string, unknown>) {
    const attachmentId = randomUUID()
    const now = new Date()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: owner.accountId, kind: 'image', mime_type: 'image/png',
      original_filename: `fixture-${attachmentId}.bin`, byte_size: '68', checksum: null,
      storage_key: `fixtures/${attachmentId}`, storage_provider: 'local', status: 'ready',
      width: 1, height: 1, duration_seconds: null, page_count: null,
      thumbnail_key: null, preview_key: null, attached_at: null,
      created_at: now, updated_at: now,
    }).execute()
    const created = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId, mediaKind: 'image'}, ...fields,
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.draft.id as string
  }

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId as string
    const profile = await db.selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
