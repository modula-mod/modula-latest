import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

// Finds 399/409/410: identity post views and named sort, the owner
// identity-look colour, and followers you know first.
describeIfDb('Identity views, look colour and known-first followers', () => {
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

  it('filters photos, videos, media and text on the server, and pages most-liked ties', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`iva${suffix}`.slice(0, 20), `identity-views-author-${suffix}@example.com`, 'Views Author')
    const viewer = await createVerifiedUser(`ivv${suffix}`.slice(0, 20), `identity-views-viewer-${suffix}@example.com`, 'Views Viewer')
    const text = await createPost(author, `Text ${suffix}`, 'public')
    const photo = await mediaPost(author, 'image', 'ready')
    const video = await mediaPost(author, 'video', 'ready')
    const pending = await mediaPost(author, 'video', 'processing')
    // Stored counts are the sort key the name promises; photo and
    // video tie, so the cursor must carry time and id as well.
    await db.updateTable('posts').set({like_count: 5}).where('id', 'in', [photo, video]).execute()
    await db.updateTable('posts').set({like_count: 9}).where('id', '=', text).execute()

    const ids = async (query: string) => {
      const res = await authed(viewer.accessToken, 'GET', `/v1/profiles/${author.handle}/posts?${query}`)
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data
    }
    expect((await ids('view=photos')).items.map((i: any) => i.id)).toEqual([photo])
    expect((await ids('view=videos')).items.map((i: any) => i.id)).toEqual([video])
    expect((await ids('view=media')).items.map((i: any) => i.id).sort()).toEqual([photo, video].sort())
    expect((await ids('view=text')).items.map((i: any) => i.id)).toEqual([text])
    // The plain list is unchanged: every public post, unready media included.
    expect((await ids('')).items).toHaveLength(4)
    expect(pending).toBeTruthy()

    // The applied echo is what clients gate most-liked on.
    expect((await ids('view=photos&sort=most-liked')).applied)
      .toEqual({view: 'photos', sort: 'most-liked'})
    expect((await ids('')).applied).toEqual({view: 'all', sort: 'recent'})
    const first = await ids('sort=most-liked&limit=2')
    expect(first.items[0].id).toBe(text)
    expect(first.hasMore).toBe(true)
    const rest = await ids(`sort=most-liked&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)
    const paged = [...first.items, ...rest.items].map((i: any) => i.id)
    expect(new Set(paged).size).toBe(paged.length)
    expect(paged).toHaveLength(4)

    for (const bad of ['view=highlights', 'view=livestreams', 'sort=popular', 'sort=most-liked&cursor=nope', 'cursor=1|2|3']) {
      const res = await authed(viewer.accessToken, 'GET', `/v1/profiles/${author.handle}/posts?${bad}`)
      expect(res.statusCode, bad).toBe(400)
    }
  })

  it('puts followers the viewer follows first, pages across the seam, and leaves the plain list alone', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const target = await createVerifiedUser(`ikt${suffix}`.slice(0, 20), `identity-known-target-${suffix}@example.com`, 'Known Target')
    const viewer = await createVerifiedUser(`ikv${suffix}`.slice(0, 20), `identity-known-viewer-${suffix}@example.com`, 'Known Viewer')
    const people: TestUser[] = []
    for (let i = 0; i < 4; i += 1) {
      const person = await createVerifiedUser(`ik${i}${suffix}`.slice(0, 20), `identity-known-${i}-${suffix}@example.com`, `Known Person ${i}`)
      expect((await authed(person.accessToken, 'POST', `/v1/profiles/${target.profileId}/follow`)).statusCode).toBe(200)
      people.push(person)
    }
    // The viewer follows two of them; no badge or count is involved.
    for (const person of [people[0]!, people[2]!]) {
      expect((await authed(viewer.accessToken, 'POST', `/v1/profiles/${person.profileId}/follow`)).statusCode).toBe(200)
    }
    const page = async (query: string) => {
      const res = await authed(viewer.accessToken, 'GET', `/v1/profiles/${target.handle}/followers?${query}`)
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data
    }
    const all = await page('order=known-first&limit=10')
    expect(all.applied).toEqual({order: 'known-first'})
    expect((await page('limit=10')).applied).toEqual({order: 'standing'})
    expect(all.items).toHaveLength(4)
    expect(all.items.slice(0, 2).every((i: any) => i.isFollowing)).toBe(true)
    expect(all.items.slice(2).every((i: any) => !i.isFollowing)).toBe(true)
    // A page boundary inside the known group and one on the seam.
    const first = await page('order=known-first&limit=1')
    const second = await page(`order=known-first&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)
    const rest = await page(`order=known-first&limit=10&cursor=${encodeURIComponent(second.nextCursor)}`)
    const paged = [...first.items, ...second.items, ...rest.items].map((i: any) => i.id)
    expect(paged).toEqual(all.items.map((i: any) => i.id))
    expect((await page('limit=10')).items).toHaveLength(4)
    const badOrder = await authed(viewer.accessToken, 'GET', `/v1/profiles/${target.handle}/followers?order=verified-first`)
    expect(badOrder.statusCode).toBe(400)
    const badCursor = await authed(viewer.accessToken, 'GET', `/v1/profiles/${target.handle}/followers?order=known-first&cursor=2|x`)
    expect(badCursor.statusCode).toBe(400)
  })

  it('stores one free hex identity colour, clears it, and refuses anything else', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const owner = await createVerifiedUser(`ilo${suffix}`.slice(0, 20), `identity-look-${suffix}@example.com`, 'Look Owner')
    const set = await authed(owner.accessToken, 'PATCH', '/v1/profiles/me', {coverColour: '#7656d6'})
    expect(set.statusCode, set.body).toBe(200)
    expect(set.json().data.coverColour).toBe('#7656D6')
    for (const bad of ['violet', '#12345', '#1234567', 'red; background:url(x)']) {
      const res = await authed(owner.accessToken, 'PATCH', '/v1/profiles/me', {coverColour: bad})
      expect(res.statusCode, bad).toBe(400)
    }
    const still = await authed(owner.accessToken, 'GET', `/v1/profiles/${owner.handle}`)
    expect(still.json().data.coverColour).toBe('#7656D6')
    const cleared = await authed(owner.accessToken, 'PATCH', '/v1/profiles/me', {coverColour: null})
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().data.coverColour).toBeUndefined()
  })

  async function mediaPost(author: TestUser, type: 'image' | 'video', status: string): Promise<string> {
    const now = new Date()
    const postId = randomUUID()
    const attachmentId = randomUUID()
    await db.insertInto('posts').values({
      id: postId, author_actor_id: author.actorId, kind: 'media', text: `${type} post`,
      feed: 'following', audience: 'public', reply_permission: 'everyone', idempotency_key: null,
      link_domain: null, link_title: null, link_description: null, link_image: null,
      module_name: null, module_action_label: null, module_status: null, glow_colour: null,
      like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0,
      community_id: null, community_moderation_state: null, community_featured_at: null,
      edited_at: null, edit_count: 0, created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as any).execute()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: author.accountId, kind: type,
      mime_type: type === 'image' ? 'image/jpeg' : 'video/mp4', original_filename: `x.${type}`,
      byte_size: '10', checksum: null, storage_key: `test/${attachmentId}`, storage_provider: 'local',
      status, width: 10, height: 10, duration_seconds: null, page_count: null,
      thumbnail_key: null, preview_key: null, metadata: {}, attached_at: now,
      created_at: now, updated_at: now,
    } as any).execute()
    await db.insertInto('post_content').values({
      content_id: randomUUID(), post_id: postId, content_type: type,
      attachment_id: attachmentId, sort_order: 0, caption: null, created_at: now,
    } as any).execute()
    return postId
  }

  async function createPost(author: TestUser, text: string, audience: 'public' | 'followers'): Promise<string> {
    const created = await authed(author.accessToken, 'POST', '/v1/posts', {
      text,
      audience,
      feed: 'following',
      idempotencyKey: `identity-views-${randomUUID()}`,
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id as string
  }

  async function createVerifiedUser(handle: string, email: string, displayName: string): Promise<TestUser> {
    const password = `IdentityViews-${handle}-password`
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
  process.env.MODULA_API_PORT = '4049'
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
