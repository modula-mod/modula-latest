import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {isEntityReferenceKind} from '../src/domains/entity-references/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Finds 680/681/696 server slice. The protected strings are disposable
// test data; asserting they never appear in a preview or drop-check body
// is the point, not just that named fields are absent.
const POST_TEXT = 'post body that a compact preview must not carry 5c2e'
const ONLINE_URL = 'https://meet.example.invalid/entity-ref-room-5c2e'
const LOCATION_NAME = '9 Hidden Street, Exact Place 5c2e'
const EVENT_DESCRIPTION = 'event description a compact preview must not carry 5c2e'

describe('entity reference validators', () => {
  it('accepts only the kinds with a real server home', () => {
    expect(isEntityReferenceKind('post')).toBe(true)
    expect(isEntityReferenceKind('community')).toBe(true)
    expect(isEntityReferenceKind('communityEvent')).toBe(true)
    expect(isEntityReferenceKind('identity')).toBe(false)
    expect(isEntityReferenceKind('module')).toBe(false)
    expect(isEntityReferenceKind(null)).toBe(false)
  })
})

describeIfDb('entity references (finds 680/681/696)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4081'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4081'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-entity-refs-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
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
    return {handle, accessToken: session.json().data.accessToken as string}
  }

  async function createPost(token: string, text: string, key: string, audience?: string) {
    const response = await authed(token, 'POST', '/v1/posts',
      {text, idempotencyKey: key, ...(audience ? {audience} : {})})
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data.id as string
  }

  async function createCommunity(token: string, slug: string, visibility: string) {
    const response = await authed(token, 'POST', '/v1/communities', {
      slug, name: `Refs ${slug}`, description: 'Entity reference fixture.', category: 'Technology',
      visibility, membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data.community.id as string
  }

  async function createEvent(token: string, communityId: string, title: string, capacity: number | null) {
    const response = await authed(token, 'POST', `/v1/communities/${communityId}/events`, {
      title, description: EVENT_DESCRIPTION,
      startsAt: new Date(Date.now() + 172_800_000).toISOString(),
      endsAt: new Date(Date.now() + 176_400_000).toISOString(),
      timezone: 'Europe/London',
      location: {type: 'online', name: LOCATION_NAME, onlineUrl: ONLINE_URL},
      capacity,
    })
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data.event.id as string
  }

  it('previews public references without content or location, and bounds only real capacity', async () => {
    const owner = await createVerifiedUser(`erown${runSuffix}`.slice(0, 20), 'Ref Owner')
    const outsider = await createVerifiedUser(`erout${runSuffix}`.slice(0, 20), 'Ref Outsider')
    const publicPost = await createPost(owner.accessToken, POST_TEXT, `er-public-${runSuffix}`)
    const privatePost = await createPost(owner.accessToken, 'private', `er-private-${runSuffix}`, 'private')
    const communityId = await createCommunity(owner.accessToken, `refs-${runSuffix}`, 'public')
    const privateCommunityId = await createCommunity(owner.accessToken, `refs-p-${runSuffix}`, 'private')
    const capped = await createEvent(owner.accessToken, communityId, 'Capped call', 10)
    const uncapped = await createEvent(owner.accessToken, communityId, 'Open call', null)
    const privateEvent = await createEvent(owner.accessToken, privateCommunityId, 'Private call', 5)
    const going = await authed(owner.accessToken, 'PUT',
      `/v1/communities/${communityId}/events/${capped}/response`, {response: 'going'})
    expect(going.statusCode, going.body).toBe(200)

    const post = await authed(outsider.accessToken, 'GET', `/v1/entity-references/post/${publicPost}/preview`)
    expect(post.statusCode, post.body).toBe(200)
    expect(post.json().data.preview).toMatchObject({kind: 'post', id: publicPost, boundedMeasure: null})
    expect(post.body).not.toContain(POST_TEXT)

    const community = await authed(outsider.accessToken, 'GET', `/v1/entity-references/community/${communityId}/preview`)
    expect(community.statusCode, community.body).toBe(200)
    expect(community.json().data.preview.boundedMeasure).toBeNull()

    const event = await authed(outsider.accessToken, 'GET', `/v1/entity-references/communityEvent/${capped}/preview`)
    expect(event.statusCode, event.body).toBe(200)
    expect(event.json().data.preview).toMatchObject({
      kind: 'communityEvent', id: capped, communityId, locationType: 'online', status: 'scheduled',
      boundedMeasure: {value: 1, minimum: 0, maximum: 10, unit: 'people going'},
    })
    expect(Date.parse(event.json().data.preview.boundedMeasure.asOf)).not.toBeNaN()
    for (const secret of [ONLINE_URL, LOCATION_NAME, EVENT_DESCRIPTION]) expect(event.body).not.toContain(secret)

    const open = await authed(outsider.accessToken, 'GET', `/v1/entity-references/communityEvent/${uncapped}/preview`)
    expect(open.statusCode, open.body).toBe(200)
    expect(open.json().data.preview.boundedMeasure).toBeNull()

    // Private, non-public and missing are the same 404 — including for
    // the owner, because a tap preview is public-only.
    for (const [token, url] of [
      [outsider.accessToken, `/v1/entity-references/post/${privatePost}/preview`],
      [owner.accessToken, `/v1/entity-references/post/${privatePost}/preview`],
      [outsider.accessToken, `/v1/entity-references/community/${privateCommunityId}/preview`],
      [owner.accessToken, `/v1/entity-references/communityEvent/${privateEvent}/preview`],
      [outsider.accessToken, `/v1/entity-references/post/${randomUUID()}/preview`],
    ] as const) {
      expect((await authed(token, 'GET', url)).statusCode, url).toBe(404)
    }
    expect((await app.inject({method: 'GET', url: `/v1/entity-references/post/${publicPost}/preview`})).statusCode).toBe(401)
  })

  it('re-authorises a drag against real targets and writes nothing', async () => {
    const owner = await createVerifiedUser(`edown${runSuffix}`.slice(0, 20), 'Drag Owner')
    const other = await createVerifiedUser(`edoth${runSuffix}`.slice(0, 20), 'Drag Other')
    const savedPost = await createPost(other.accessToken, POST_TEXT, `ed-saved-${runSuffix}`)
    const unsavedPost = await createPost(other.accessToken, 'unsaved', `ed-unsaved-${runSuffix}`)
    const privatePost = await createPost(other.accessToken, 'hidden', `ed-private-${runSuffix}`, 'private')
    const communityId = await createCommunity(other.accessToken, `drag-${runSuffix}`, 'public')
    expect((await authed(owner.accessToken, 'POST', `/v1/posts/${savedPost}/save`)).statusCode).toBe(200)
    const created = await authed(owner.accessToken, 'POST', '/v1/me/collections', {name: 'Dragged'})
    expect(created.statusCode, created.body).toBe(201)
    const collectionId = created.json().data.collection.id as string

    const check = await authed(owner.accessToken, 'POST', '/v1/entity-references/drop-check', {
      target: {kind: 'collection', id: collectionId},
      items: [
        {kind: 'post', id: savedPost},
        {kind: 'post', id: savedPost},
        {kind: 'post', id: unsavedPost},
        {kind: 'post', id: privatePost},
        {kind: 'post', id: randomUUID()},
        {kind: 'community', id: communityId},
      ],
    })
    expect(check.statusCode, check.body).toBe(200)
    const data = check.json().data
    expect(data.target).toEqual({kind: 'collection', id: collectionId, accepts: ['post']})
    expect(data.acceptedCount).toBe(1)
    expect(data.items).toHaveLength(5)
    expect(data.items[0]).toMatchObject({id: savedPost, accepted: true, reason: null})
    expect(data.items[1]).toMatchObject({id: unsavedPost, accepted: false, reason: 'post_not_saved'})
    expect(data.items[2]).toMatchObject({id: privatePost, accepted: false, reason: 'not_available', preview: null})
    expect(data.items[3]).toMatchObject({accepted: false, reason: 'not_available', preview: null})
    expect(data.items[4]).toMatchObject({kind: 'community', accepted: false, reason: 'unsupported_kind'})
    expect(check.body).not.toContain(POST_TEXT)

    // Read-only: the collection is still empty after an accepted check.
    const items = await authed(owner.accessToken, 'GET', `/v1/me/collections/${collectionId}/items`)
    expect(items.statusCode, items.body).toBe(200)
    expect(items.json().data.items).toHaveLength(0)

    // Saved items accept a readable post whether or not it is saved yet.
    const saved = await authed(owner.accessToken, 'POST', '/v1/entity-references/drop-check', {
      target: {kind: 'saved'}, items: [{kind: 'post', id: unsavedPost}],
    })
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().data.items[0]).toMatchObject({accepted: true, reason: null})

    // Someone else's collection is a 404, and a stale reference that has
    // since gone private stops being available.
    expect((await authed(other.accessToken, 'POST', '/v1/entity-references/drop-check', {
      target: {kind: 'collection', id: collectionId}, items: [{kind: 'post', id: savedPost}],
    })).statusCode).toBe(404)
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', savedPost).execute()
    const stale = await authed(owner.accessToken, 'POST', '/v1/entity-references/drop-check', {
      target: {kind: 'collection', id: collectionId}, items: [{kind: 'post', id: savedPost}],
    })
    expect(stale.json().data.items[0]).toMatchObject({accepted: false, reason: 'not_available', preview: null})

    expect((await authed(owner.accessToken, 'POST', '/v1/entity-references/drop-check', {
      target: {kind: 'collection'}, items: [{kind: 'post', id: unsavedPost}],
    })).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'POST', '/v1/entity-references/drop-check', {
      target: {kind: 'saved', id: collectionId}, items: [{kind: 'post', id: unsavedPost}],
    })).statusCode).toBe(400)
  })
})
