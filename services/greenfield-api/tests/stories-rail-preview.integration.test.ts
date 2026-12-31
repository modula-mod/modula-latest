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
 * Stories rail preview (2026-12-17): the rail carried only an avatar, so an
 * expanded native card had no real story media to show. These tests pin the
 * additive `preview` field — the first live, ready, unseen item (the latest
 * for the owner or once everything is seen), its generated derivatives when
 * they exist, and null rather than a stand-in when there is nothing real or
 * the viewer muted the owner. A group the viewer may not see (audience,
 * Close Friends, block, expiry) must still have no entry at all, and a
 * preview URL on its own must grant nothing.
 */
describeIfDb('Stories rail preview', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-story-rail-preview-${process.pid}`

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

  it('previews the first unseen ready item, then the latest once seen, with video poster derivatives', async () => {
    const owner = await createVerifiedUser(`po${runSuffix}`.slice(0, 20), 'Preview Owner')
    const viewer = await createVerifiedUser(`pv${runSuffix}`.slice(0, 20), 'Preview Viewer')

    const first = await postStory(owner.accessToken, 'public', 'one')
    const second = await postStory(owner.accessToken, 'public', 'two')
    expect(second.groupId).toBe(first.groupId)
    const [one, two] = second.items

    // The viewer has no story: the add-story entry previews nothing.
    let rail = await railFor(viewer.accessToken)
    expect(rail.find((entry: any) => entry.groupId === `add:${viewer.actorId}`)?.preview).toBeNull()

    let entry = rail.find((candidate: any) => candidate.groupId === first.groupId)
    expect(entry.preview).toMatchObject({
      itemId: one.itemId, mediaKind: 'image', mediaUrl: one.mediaUrl, viewed: false,
    })
    // Inline media has no generated derivative, and none is advertised.
    expect(entry.preview.thumbnailUrl).toBeUndefined()
    expect(entry.preview.previewUrl).toBeUndefined()
    expect(Date.parse(entry.preview.expiresAt)).toBeLessThanOrEqual(Date.parse(entry.expiresAt))
    expect(Date.parse(entry.preview.expiresAt)).toBeGreaterThan(Date.now())

    // The owner sees their latest item, not their first.
    entry = (await railFor(owner.accessToken)).find((candidate: any) => candidate.groupId === first.groupId)
    expect(entry.preview.itemId).toBe(two.itemId)

    expect((await authed(viewer.accessToken, 'POST', `/v1/stories/items/${one.itemId}/viewed`)).statusCode).toBe(200)
    entry = (await railFor(viewer.accessToken)).find((candidate: any) => candidate.groupId === first.groupId)
    expect(entry.preview).toMatchObject({itemId: two.itemId, viewed: false})

    expect((await authed(viewer.accessToken, 'POST', `/v1/stories/items/${two.itemId}/viewed`)).statusCode).toBe(200)
    entry = (await railFor(viewer.accessToken)).find((candidate: any) => candidate.groupId === first.groupId)
    expect(entry.preview).toMatchObject({itemId: two.itemId, viewed: true})

    // A video attachment with a generated poster previews through its
    // derivatives, not only through the original.
    const attachmentId = randomUUID()
    const now = new Date()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: owner.accountId, kind: 'video', mime_type: 'video/mp4',
      original_filename: `fixture-${attachmentId}.mp4`, byte_size: '68', checksum: null,
      storage_key: `fixtures/${attachmentId}`, storage_provider: 'local', status: 'ready',
      width: 720, height: 1280, duration_seconds: 15, page_count: null,
      thumbnail_key: `${attachmentId}.thumb.jpg`, preview_key: `${attachmentId}.preview.jpg`, attached_at: null,
      created_at: now, updated_at: now,
    }).execute()
    const created = await authed(owner.accessToken, 'POST', '/v1/stories', {
      mediaKind: 'video', attachmentId, caption: 'clip', visibility: 'public', durationMs: 15_000,
    })
    expect(created.statusCode, created.body).toBe(201)
    const clip = created.json().data.items.at(-1)

    rail = await railFor(viewer.accessToken)
    entry = rail.find((candidate: any) => candidate.groupId === first.groupId)
    expect(entry.preview).toMatchObject({
      itemId: clip.itemId,
      mediaKind: 'video',
      viewed: false,
      mediaUrl: `http://127.0.0.1:4099/v1/attachments/${attachmentId}/content`,
      thumbnailUrl: `http://127.0.0.1:4099/v1/attachments/${attachmentId}/thumbnail`,
      previewUrl: `http://127.0.0.1:4099/v1/attachments/${attachmentId}/preview`,
    })
  })

  it('never previews a group the viewer may not see, a muted owner, an expired item, or an uploading item', async () => {
    const owner = await createVerifiedUser(`qo${runSuffix}`.slice(0, 20), 'Preview Privacy Owner')
    const friend = await createVerifiedUser(`qf${runSuffix}`.slice(0, 20), 'Preview Close Friend')
    const follower = await createVerifiedUser(`qw${runSuffix}`.slice(0, 20), 'Preview Follower')
    const blocked = await createVerifiedUser(`qb${runSuffix}`.slice(0, 20), 'Preview Blocked')
    const muter = await createVerifiedUser(`qm${runSuffix}`.slice(0, 20), 'Preview Muter')
    expect((await authed(friend.accessToken, 'POST', `/v1/profiles/${owner.profileId}/follow`)).statusCode).toBe(200)
    expect((await authed(follower.accessToken, 'POST', `/v1/profiles/${owner.profileId}/follow`)).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'POST', '/v1/me/close-friends', {actorId: friend.actorId})).statusCode).toBe(201)
    const now = new Date()
    await db.insertInto('blocks').values({
      id: `preview-block-${runSuffix}`, blocker_actor_id: owner.actorId, blocked_actor_id: blocked.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    await db.insertInto('mutes').values({
      id: `preview-mute-${runSuffix}`, muter_actor_id: muter.actorId, muted_actor_id: owner.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()

    const close = await postStory(owner.accessToken, 'close', 'close one')
    const open = await postStory(owner.accessToken, 'public', 'public one')
    const openAgain = await postStory(owner.accessToken, 'public', 'public two')
    const [publicOne, publicTwo] = openAgain.items

    // Close Friends only: a follower and an anonymous viewer get no entry,
    // the friend gets the real preview.
    const followerRail = await railFor(follower.accessToken)
    expect(followerRail.some((entry: any) => entry.groupId === close.groupId)).toBe(false)
    const anon = await app.inject({method: 'GET', url: '/v1/stories/rail'})
    expect(anon.statusCode).toBe(200)
    expect(anon.json().data.items.some((entry: any) => entry.groupId === close.groupId)).toBe(false)
    expect(anon.json().data.items.find((entry: any) => entry.groupId === open.groupId)?.preview?.itemId)
      .toBe(publicOne.itemId)
    const friendEntry = (await railFor(friend.accessToken))
      .find((entry: any) => entry.groupId === close.groupId)
    expect(friendEntry.preview.itemId).toBe(close.items[0].itemId)

    // Knowing the preview URL grants nothing: the media route re-checks the
    // audience for this viewer.
    expect((await app.inject({method: 'GET', url: new URL(friendEntry.preview.mediaUrl).pathname,
      headers: {authorization: `Bearer ${follower.accessToken}`}})).statusCode).toBe(403)

    // A block removes every group, public included.
    const blockedRail = await railFor(blocked.accessToken)
    expect(blockedRail.some((entry: any) => entry.ownerActorId === owner.actorId)).toBe(false)

    // A mute keeps the entry it always had, with no media on the card.
    const mutedEntry = (await railFor(muter.accessToken))
      .find((entry: any) => entry.groupId === open.groupId)
    expect(mutedEntry).toBeTruthy()
    expect(mutedEntry.preview).toBeNull()

    // An item past its own 24 hours is never previewed, even unseen.
    await db.updateTable('greenfield_story_items')
      .set({created_at: new Date(Date.now() - 25 * 60 * 60 * 1000)})
      .where('item_id', '=', publicOne.itemId).execute()
    let entry = (await railFor(follower.accessToken)).find((candidate: any) => candidate.groupId === open.groupId)
    expect(entry.preview.itemId).toBe(publicTwo.itemId)

    // Nothing ready left: no stand-in preview.
    await db.updateTable('greenfield_story_items').set({status: 'uploading'})
      .where('item_id', '=', publicTwo.itemId).execute()
    entry = (await railFor(follower.accessToken)).find((candidate: any) => candidate.groupId === open.groupId)
    expect(entry.preview).toBeNull()
  })

  async function railFor(accessToken: string) {
    const rail = await authed(accessToken, 'GET', '/v1/stories/rail')
    expect(rail.statusCode, rail.body).toBe(200)
    return rail.json().data.items as any[]
  }

  async function postStory(accessToken: string, visibility: string, caption: string) {
    const created = await authed(accessToken, 'POST', '/v1/stories', {
      mediaKind: 'image', contentType: 'image/png', base64: PIXEL, caption, visibility, width: 1, height: 1,
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data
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
