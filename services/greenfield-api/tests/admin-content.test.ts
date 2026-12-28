import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('admin content moderation (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let admin: TestUser
  let alice: TestUser
  const suffix = Date.now().toString(36)
  const adminHandle = `acadmin${suffix}`.slice(0, 20)

  let postId: string
  let commentId: string
  let channelId: string
  let communityId: string
  let storyGroupId: string
  let storyItemId: string

  async function createVerifiedUser(handle: string, displayName: string): Promise<TestUser> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }

  async function auditRows(eventType: string, resourceId: string) {
    return db.selectFrom('audit_events').selectAll().where('event_type', '=', eventType).where('resource_id', '=', resourceId).execute()
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4041'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4041'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    admin = await createVerifiedUser(adminHandle, 'Content Admin')
    alice = await createVerifiedUser(`aca${suffix}`.slice(0, 20), 'Content Alice')

    // Alice authors a post and a comment through the public API.
    const post = await authed(alice.accessToken, 'POST', '/v1/posts', {text: `admin content fixture post ${suffix}`, idempotencyKey: `ac-post-${suffix}`})
    expect(post.statusCode, post.body).toBe(201)
    postId = post.json().data.id as string
    const comment = await authed(alice.accessToken, 'POST', `/v1/posts/${postId}/comments`, {text: `admin content fixture comment ${suffix}`})
    expect(comment.statusCode, comment.body).toBe(201)
    commentId = comment.json().data.comment_id as string

    // Channel, community and story fixtures are seeded directly: the admin
    // surface under test only reads/moderates these rows.
    const now = new Date()
    channelId = randomUUID()
    await db.insertInto('greenfield_broadcast_channels').values({
      channel_id: channelId, owner_actor_id: alice.actorId, owner_account_id: alice.accountId,
      title: `Fixture Channel ${suffix}`, description: 'seeded for admin content tests', icon: null,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    communityId = randomUUID()
    await db.insertInto('greenfield_communities').values({
      community_id: communityId, slug: `fixture-${suffix}`, owner_actor_id: alice.actorId,
      name: `Fixture Community ${suffix}`, description: 'seeded for admin content tests', category: 'general',
      visibility: 'public', discoverable: true, featured: false, membership_policy: 'open', posting_policy: 'members',
      icon_attachment_id: null, cover_attachment_id: null, created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    storyGroupId = randomUUID()
    await db.insertInto('greenfield_story_groups').values({
      group_id: storyGroupId, owner_actor_id: alice.actorId, visibility: 'public',
      expires_at: new Date(Date.now() + 86_400_000), created_at: now, updated_at: now, deleted_at: null,
    }).execute()
    storyItemId = randomUUID()
    await db.insertInto('greenfield_story_items').values({
      item_id: storyItemId, owner_actor_id: alice.actorId, group_id: storyGroupId, media_kind: 'image',
      media_url: 'https://example.com/fixture.jpg', media_file_name: null, caption: 'fixture story',
      status: 'ready', sort_order: 0, duration_ms: null, effect_id: null, created_at: now, deleted_at: null,
    } as any).execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('gates every content route: 401 unauthenticated, 403 non-admin', async () => {
    const urls: Array<[string, string]> = [
      ['GET', '/v1/admin/content/posts'],
      ['GET', `/v1/admin/content/posts/${postId}`],
      ['POST', `/v1/admin/content/posts/${postId}/remove`],
      ['GET', '/v1/admin/content/comments'],
      ['GET', `/v1/admin/content/comments/${commentId}`],
      ['POST', `/v1/admin/content/comments/${commentId}/remove`],
      ['GET', '/v1/admin/content/stories'],
      ['POST', `/v1/admin/content/stories/${storyItemId}/remove`],
      ['GET', '/v1/admin/content/channels'],
      ['POST', `/v1/admin/content/channels/${channelId}/remove`],
      ['GET', '/v1/admin/content/communities'],
      ['POST', `/v1/admin/content/communities/${communityId}/feature`],
    ]
    for (const [method, url] of urls) {
      const unauth = await app.inject({method: method as any, url})
      expect(unauth.statusCode, `${method} ${url} unauth`).toBe(401)
      const nonAdmin = await authed(alice.accessToken, method, url)
      expect(nonAdmin.statusCode, `${method} ${url} non-admin`).toBe(403)
    }
  })

  it('lists and gets posts with filters', async () => {
    const list = await authed(admin.accessToken, 'GET', `/v1/admin/content/posts?authorActorId=${alice.actorId}`)
    expect(list.statusCode, list.body).toBe(200)
    const data = list.json().data
    expect(data.items.map((p: any) => p.id)).toContain(postId)
    expect(data.total).toBeGreaterThanOrEqual(1)

    const search = await authed(admin.accessToken, 'GET', `/v1/admin/content/posts?search=${encodeURIComponent('fixture post ' + suffix)}`)
    expect(search.json().data.items.map((p: any) => p.id)).toContain(postId)

    const one = await authed(admin.accessToken, 'GET', `/v1/admin/content/posts/${postId}`)
    expect(one.statusCode).toBe(200)
    expect(one.json().data.id).toBe(postId)
    expect(one.json().data.deleted).toBe(false)

    const missing = await authed(admin.accessToken, 'GET', `/v1/admin/content/posts/${randomUUID()}`)
    expect(missing.statusCode).toBe(404)
  })

  it('removes a post (hidden from the public read), restores it, and audits both', async () => {
    const removed = await authed(admin.accessToken, 'POST', `/v1/admin/content/posts/${postId}/remove`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json().data.changed).toBe(true)
    expect(removed.json().data.post.deleted).toBe(true)
    expect(removed.json().data.post.deletedAt).toBeTruthy()

    // Public visibility semantics: a deleted_at post no longer resolves.
    const publicRead = await authed(alice.accessToken, 'GET', `/v1/posts/${postId}`)
    expect(publicRead.statusCode).toBe(404)

    // Default admin list hides it; deletedOnly shows it.
    const liveList = await authed(admin.accessToken, 'GET', `/v1/admin/content/posts?authorActorId=${alice.actorId}`)
    expect(liveList.json().data.items.map((p: any) => p.id)).not.toContain(postId)
    const deletedList = await authed(admin.accessToken, 'GET', '/v1/admin/content/posts?deletedOnly=true')
    expect(deletedList.json().data.items.map((p: any) => p.id)).toContain(postId)

    // Idempotent: removing again is a 200 no-op with changed:false.
    const removedAgain = await authed(admin.accessToken, 'POST', `/v1/admin/content/posts/${postId}/remove`)
    expect(removedAgain.statusCode).toBe(200)
    expect(removedAgain.json().data.changed).toBe(false)

    const restored = await authed(admin.accessToken, 'POST', `/v1/admin/content/posts/${postId}/restore`)
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json().data.changed).toBe(true)
    expect(restored.json().data.post.deleted).toBe(false)
    const publicReadBack = await authed(alice.accessToken, 'GET', `/v1/posts/${postId}`)
    expect(publicReadBack.statusCode).toBe(200)

    // Restoring a live post is also a no-op.
    const restoredAgain = await authed(admin.accessToken, 'POST', `/v1/admin/content/posts/${postId}/restore`)
    expect(restoredAgain.json().data.changed).toBe(false)

    const removeAudits = await auditRows('admin.content.post.remove', postId)
    expect(removeAudits).toHaveLength(1)
    expect(removeAudits[0].account_id).toBe(admin.accountId)
    expect(removeAudits[0].actor_id).toBe(admin.actorId)
    expect(removeAudits[0].resource_type).toBe('post')
    const restoreAudits = await auditRows('admin.content.post.restore', postId)
    expect(restoreAudits).toHaveLength(1)
  })

  it('removes a comment with moderation tombstone semantics and restores it', async () => {
    const before = await db.selectFrom('posts').select('reply_count').where('id', '=', postId).executeTakeFirstOrThrow()
    expect(before.reply_count).toBe(1)

    const removed = await authed(admin.accessToken, 'POST', `/v1/admin/content/comments/${commentId}/remove`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json().data.changed).toBe(true)
    const dto = removed.json().data.comment
    expect(dto.deleted).toBe(true)
    expect(dto.deletionKind).toBe('moderation')
    // No replies on this comment, so the moderation path blanks the text.
    expect(dto.text).toBe('')

    const row = await db.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', commentId).executeTakeFirstOrThrow()
    expect(row.deletion_kind).toBe('moderation')
    expect(row.deleted_at).not.toBeNull()
    const afterRemove = await db.selectFrom('posts').select('reply_count').where('id', '=', postId).executeTakeFirstOrThrow()
    expect(afterRemove.reply_count).toBe(0)

    const restored = await authed(admin.accessToken, 'POST', `/v1/admin/content/comments/${commentId}/restore`)
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json().data.changed).toBe(true)
    expect(restored.json().data.comment.deleted).toBe(false)
    expect(restored.json().data.comment.deletionKind).toBeNull()
    const afterRestore = await db.selectFrom('posts').select('reply_count').where('id', '=', postId).executeTakeFirstOrThrow()
    expect(afterRestore.reply_count).toBe(1)

    const removeAudits = await auditRows('admin.content.comment.remove', commentId)
    expect(removeAudits).toHaveLength(1)
    expect(removeAudits[0].resource_type).toBe('comment')
    expect((removeAudits[0].metadata as any).deletionKind).toBe('moderation')
    expect(await auditRows('admin.content.comment.restore', commentId)).toHaveLength(1)

    // Comment list/get surface works for admins.
    const list = await authed(admin.accessToken, 'GET', `/v1/admin/content/comments?postId=${postId}`)
    expect(list.json().data.items.map((c: any) => c.commentId)).toContain(commentId)
    const missing = await authed(admin.accessToken, 'GET', `/v1/admin/content/comments/${randomUUID()}`)
    expect(missing.statusCode).toBe(404)
  })

  it('removes and restores a story item (model supports deleted_at)', async () => {
    const list = await authed(admin.accessToken, 'GET', `/v1/admin/content/stories?ownerActorId=${alice.actorId}`)
    expect(list.json().data.items.map((s: any) => s.itemId)).toContain(storyItemId)

    const removed = await authed(admin.accessToken, 'POST', `/v1/admin/content/stories/${storyItemId}/remove`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json().data.changed).toBe(true)
    expect(removed.json().data.storyItem.deleted).toBe(true)

    const restored = await authed(admin.accessToken, 'POST', `/v1/admin/content/stories/${storyItemId}/restore`)
    expect(restored.json().data.changed).toBe(true)
    expect(restored.json().data.storyItem.deleted).toBe(false)

    expect(await auditRows('admin.content.story.remove', storyItemId)).toHaveLength(1)
    expect(await auditRows('admin.content.story.restore', storyItemId)).toHaveLength(1)
  })

  it('removes and restores a channel', async () => {
    const removed = await authed(admin.accessToken, 'POST', `/v1/admin/content/channels/${channelId}/remove`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json().data.changed).toBe(true)
    expect(removed.json().data.channel.deleted).toBe(true)

    const liveList = await authed(admin.accessToken, 'GET', `/v1/admin/content/channels?ownerActorId=${alice.actorId}`)
    expect(liveList.json().data.items.map((c: any) => c.channelId)).not.toContain(channelId)

    const restored = await authed(admin.accessToken, 'POST', `/v1/admin/content/channels/${channelId}/restore`)
    expect(restored.json().data.changed).toBe(true)
    expect(restored.json().data.channel.deleted).toBe(false)

    expect(await auditRows('admin.content.channel.remove', channelId)).toHaveLength(1)
    expect(await auditRows('admin.content.channel.restore', channelId)).toHaveLength(1)
    const missing = await authed(admin.accessToken, 'POST', `/v1/admin/content/channels/${randomUUID()}/remove`)
    expect(missing.statusCode).toBe(404)
  })

  it('features, unfeatures, removes and restores a community', async () => {
    const featured = await authed(admin.accessToken, 'POST', `/v1/admin/content/communities/${communityId}/feature`)
    expect(featured.statusCode, featured.body).toBe(200)
    expect(featured.json().data.changed).toBe(true)
    expect(featured.json().data.community.featured).toBe(true)

    const featuredAgain = await authed(admin.accessToken, 'POST', `/v1/admin/content/communities/${communityId}/feature`)
    expect(featuredAgain.json().data.changed).toBe(false)

    const featuredList = await authed(admin.accessToken, 'GET', '/v1/admin/content/communities?featuredOnly=true')
    expect(featuredList.json().data.items.map((c: any) => c.communityId)).toContain(communityId)

    const unfeatured = await authed(admin.accessToken, 'POST', `/v1/admin/content/communities/${communityId}/unfeature`)
    expect(unfeatured.json().data.changed).toBe(true)
    expect(unfeatured.json().data.community.featured).toBe(false)

    const removed = await authed(admin.accessToken, 'POST', `/v1/admin/content/communities/${communityId}/remove`)
    expect(removed.json().data.changed).toBe(true)
    expect(removed.json().data.community.deleted).toBe(true)
    const restored = await authed(admin.accessToken, 'POST', `/v1/admin/content/communities/${communityId}/restore`)
    expect(restored.json().data.changed).toBe(true)
    expect(restored.json().data.community.deleted).toBe(false)

    expect(await auditRows('admin.content.community.feature', communityId)).toHaveLength(1)
    expect(await auditRows('admin.content.community.unfeature', communityId)).toHaveLength(1)
    expect(await auditRows('admin.content.community.remove', communityId)).toHaveLength(1)
    expect(await auditRows('admin.content.community.restore', communityId)).toHaveLength(1)
  })
})
