// Find 416 — mute this conversation, not the person.
import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  CONVERSATION_MUTES_PREFERENCE_KEY,
  mutedConversationsFromPreferences,
  mutedPostIdsAcrossIdentities,
  parseMutedConversations,
} from '../src/domains/notifications/conversation-mute.js'

describe('conversation mute parsing (find 416, unit)', () => {
  it('drops malformed and duplicate rows, keeps the first mute', () => {
    const at = '2026-12-17T10:00:00.000Z'
    expect(parseMutedConversations([
      {postId: 'p1', mutedAt: at},
      {postId: 'p1', mutedAt: '2026-12-17T11:00:00.000Z'},
      {postId: '', mutedAt: at},
      {postId: 'p2', mutedAt: 'not-a-date'},
      'p3',
      null,
      {postId: 'p4', mutedAt: at},
    ])).toEqual([{postId: 'p1', mutedAt: at}, {postId: 'p4', mutedAt: at}])
    expect(parseMutedConversations('nope')).toEqual([])
  })

  it('identities on one account never share mutes', () => {
    const preferences = {[CONVERSATION_MUTES_PREFERENCE_KEY]: {
      actorA: [{postId: 'p1', mutedAt: '2026-12-17T10:00:00.000Z'}],
      actorB: [{postId: 'p2', mutedAt: '2026-12-17T10:00:00.000Z'}],
    }}
    expect(mutedConversationsFromPreferences(preferences, 'actorA').map(m => m.postId)).toEqual(['p1'])
    expect(mutedConversationsFromPreferences(preferences, 'actorC')).toEqual([])
  })

  it('the account union covers current identities only, once per post', () => {
    const at = '2026-12-17T10:00:00.000Z'
    const preferences = {[CONVERSATION_MUTES_PREFERENCE_KEY]: {
      actorA: [{postId: 'p1', mutedAt: at}, {postId: 'p2', mutedAt: at}],
      actorB: [{postId: 'p2', mutedAt: at}, {postId: 'p3', mutedAt: at}],
      deletedActor: [{postId: 'p4', mutedAt: at}],
    }}
    expect(mutedPostIdsAcrossIdentities(preferences, ['actorA', 'actorB']).sort()).toEqual(['p1', 'p2', 'p3'])
    expect(mutedPostIdsAcrossIdentities(preferences, [])).toEqual([])
    expect(mutedPostIdsAcrossIdentities(null, ['actorA'])).toEqual([])
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('conversation mute (find 416, live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
  const suffix = Date.now().toString(36)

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

  const authed = (user: TestUser, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`}, ...(payload === undefined ? {} : {payload})})

  async function makePost(user: TestUser, text: string, audience = 'public'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text, audience, feed: 'forYou', idempotencyKey: `find416-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  async function insertNotification(values: Record<string, unknown>): Promise<string> {
    const id = randomUUID()
    await db.insertInto('notifications').values({
      id, recipient_actor_id: alice.actorId, actor_id: bob.actorId, type: 'mention',
      category: 'social', channels: JSON.stringify(['in-app']), dedupe_key: null, aggregate_count: 1,
      aggregate_window_started_at: null, last_aggregated_at: null, resource_type: 'post',
      resource_id: randomUUID(), body: 'mentioned you', title: null, deep_link: null,
      read_at: null, created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
      priority_tier: null, priority_reason: null, priority_scope: null, digest_due_at: null, digest_bundled_at: null,
      ...values,
    } as any).execute()
    return id
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4043'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4043'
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
    alice = await createVerifiedUser(`cma${suffix}`.slice(0, 20), 'Mute Alice')
    bob = await createVerifiedUser(`cmb${suffix}`.slice(0, 20), 'Mute Bob')
    carol = await createVerifiedUser(`cmc${suffix}`.slice(0, 20), 'Mute Carol')
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('requires sign-in; muting your own conversation is idempotent and private', async () => {
    expect((await app.inject({method: 'GET', url: '/v1/me/muted-conversations'})).statusCode).toBe(401)
    const postId = await makePost(alice, 'a conversation that took off')
    const first = await authed(alice, 'POST', `/v1/posts/${postId}/mute-conversation`)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data).toMatchObject({postId, muted: true})
    const again = await authed(alice, 'POST', `/v1/posts/${postId}/mute-conversation`)
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json().data.mutedAt).toBe(first.json().data.mutedAt)

    const list = await authed(alice, 'GET', '/v1/me/muted-conversations')
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().data.items).toEqual([{postId, mutedAt: first.json().data.mutedAt}])
    expect(list.json().data.enforcement).toMatchObject({
      newSocialNotifications: true, notificationList: true, mentionsInTheConversation: true,
      dailyDigest: true, morningAndWeeklyDigestCounts: false,
      securityAndSystemNotificationsHidden: false, feeds: false, search: false, authorMuted: false,
    })
    // Nobody else sees it, and the author was not muted as a person.
    expect((await authed(bob, 'GET', '/v1/me/muted-conversations')).json().data.items).toEqual([])
    expect(await db.selectFrom('mutes').select('id').where('muter_actor_id', '=', alice.actorId).execute()).toEqual([])
  })

  it('the list drops the muted conversation in SQL, mentions included, security never', async () => {
    const mutedPost = await makePost(alice, 'please stop buzzing')
    const otherPost = await makePost(alice, 'an ordinary post')
    const commentId = randomUUID()
    const now = Date.now()
    await db.insertInto('greenfield_comments').values({
      comment_id: commentId, post_id: mutedPost, author_actor_id: bob.actorId,
      parent_comment_id: null, root_comment_id: null, text: 'hey @alice', depth: 0,
      reply_count: 0, version: 1, created_at: new Date(now), updated_at: new Date(now),
      deleted_at: null, deletion_kind: null,
    } as any).execute()
    // A run of muted rows newer than everything clean: a read-time filter
    // after LIMIT would return a short or empty first page.
    for (let index = 0; index < 8; index += 1) {
      await insertNotification({resource_id: mutedPost, created_at: new Date(now + 60_000 + index * 1000)})
    }
    const commentMention = await insertNotification({
      resource_type: 'comment', resource_id: commentId, created_at: new Date(now + 50_000),
    })
    const security = await insertNotification({
      type: 'admin_announcement', category: 'security', actor_id: null,
      resource_id: mutedPost, body: 'security notice', created_at: new Date(now + 40_000),
    })
    const clean = await insertNotification({resource_id: otherPost, created_at: new Date(now + 30_000)})

    expect((await authed(alice, 'POST', `/v1/posts/${mutedPost}/mute-conversation`)).statusCode).toBe(200)
    const page = await authed(alice, 'GET', '/v1/notifications?limit=2')
    expect(page.statusCode, page.body).toBe(200)
    const ids = page.json().data.items.map((item: any) => item.id)
    expect(ids).toEqual([security, clean])
    expect(ids).not.toContain(commentMention)

    // Undo brings the existing rows back: nothing was deleted.
    expect((await authed(alice, 'DELETE', `/v1/posts/${mutedPost}/mute-conversation`)).statusCode).toBe(200)
    const restored = await authed(alice, 'GET', '/v1/notifications?limit=20')
    expect(restored.json().data.items.map((item: any) => item.id)).toContain(commentMention)
    expect((await authed(alice, 'DELETE', `/v1/posts/${mutedPost}/mute-conversation`)).statusCode).toBe(404)
  })

  it('a private, deleted or missing post is the same 404; undo survives deletion', async () => {
    const privatePost = await makePost(bob, 'not for alice', 'private')
    expect((await authed(alice, 'POST', `/v1/posts/${privatePost}/mute-conversation`)).statusCode).toBe(404)
    expect((await authed(alice, 'POST', `/v1/posts/${randomUUID()}/mute-conversation`)).statusCode).toBe(404)

    const postId = await makePost(bob, 'soon deleted')
    expect((await authed(alice, 'POST', `/v1/posts/${postId}/mute-conversation`)).statusCode).toBe(200)
    await db.updateTable('posts').set({deleted_at: new Date()}).where('id', '=', postId).execute()
    expect((await authed(alice, 'POST', `/v1/posts/${postId}/mute-conversation`)).statusCode).toBe(404)
    // The stale mute is still removable, and the list never replayed text.
    const list = await authed(alice, 'GET', '/v1/me/muted-conversations')
    expect(JSON.stringify(list.json().data)).not.toContain('soon deleted')
    expect((await authed(alice, 'DELETE', `/v1/posts/${postId}/mute-conversation`)).statusCode).toBe(200)
  })

  it('a preference patch never wipes muted conversations; the cap is enforced', async () => {
    const postId = await makePost(carol, 'keep my mute')
    expect((await authed(carol, 'POST', `/v1/posts/${postId}/mute-conversation`)).statusCode).toBe(200)
    const patched = await authed(carol, 'PATCH', '/v1/accounts/me/app-preferences', {preferences: {announcements: false}})
    expect(patched.statusCode, patched.body).toBe(200)
    expect((await authed(carol, 'GET', '/v1/me/muted-conversations')).json().data.items.map((m: any) => m.postId)).toEqual([postId])

    const at = new Date().toISOString()
    const full = Array.from({length: 500}, (_, index) => ({postId: `seeded-${index}`, mutedAt: at}))
    const row = await db.selectFrom('greenfield_account_app_preferences').select('preferences')
      .where('account_id', '=', carol.accountId).executeTakeFirstOrThrow()
    const preferences = {...(row.preferences as Record<string, unknown>),
      [CONVERSATION_MUTES_PREFERENCE_KEY]: {[carol.actorId]: full}}
    await db.updateTable('greenfield_account_app_preferences')
      .set({preferences: JSON.stringify(preferences) as any, updated_at: new Date()})
      .where('account_id', '=', carol.accountId).execute()
    const refused = await authed(carol, 'POST', `/v1/posts/${postId}/mute-conversation`)
    expect(refused.statusCode).toBe(400)
  })
  it('the daily digest drops muted replies and mentions in SQL, union across identities', async () => {
    // A fixed past day, so the window never depends on when CI runs.
    // Current mutes apply to whichever day is requested, exactly as they
    // hide existing notification-list rows.
    const nowUtc = new Date()
    const day = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate()) - 86_400_000)
    const date = day.toISOString().slice(0, 10)
    const at = (minutes: number) => new Date(day.getTime() + (12 * 60 + minutes) * 60_000)

    const mutedOwnPost = await makePost(alice, 'my post that took off, digest edition')
    const cleanOwnPost = await makePost(alice, 'an ordinary digest post')
    const secondIdentityPost = await makePost(alice, 'muted only as my other identity')
    const mutedMentionPost = await makePost(bob, 'muted mention post unique text')
    const cleanMentionPost = await makePost(bob, 'clean mention post')

    async function insertComment(postId: string, authorActorId: string, text: string, createdAt: Date, parentCommentId: string | null = null): Promise<string> {
      const commentId = randomUUID()
      await db.insertInto('greenfield_comments').values({
        comment_id: commentId, post_id: postId, author_actor_id: authorActorId,
        parent_comment_id: parentCommentId, root_comment_id: parentCommentId, text,
        depth: parentCommentId ? 1 : 0, reply_count: 0, version: 1,
        created_at: createdAt, updated_at: createdAt, deleted_at: null, deletion_kind: null,
      } as any).execute()
      return commentId
    }
    async function insertMention(sourceType: 'post' | 'comment', sourceId: string, createdAt: Date): Promise<string> {
      const mentionId = randomUUID()
      await db.insertInto('greenfield_mentions').values({
        mention_id: mentionId, source_type: sourceType, source_id: sourceId,
        mentioned_account_id: alice.accountId, mentioned_actor_id: alice.actorId,
        handle_at_mention: alice.handle, created_at: createdAt,
      }).execute()
      return mentionId
    }

    // Clean items oldest, then more muted items than a whole digest
    // section (20) newer than them: a filter after LIMIT would return
    // empty sections instead of the clean items.
    const cleanReply = await insertComment(cleanOwnPost, bob.actorId, 'clean digest reply', at(0))
    const cleanMention = await insertMention('post', cleanMentionPost, at(0))
    const mutedReplies: string[] = []
    for (let index = 0; index < 20; index += 1) {
      mutedReplies.push(await insertComment(mutedOwnPost, bob.actorId, `muted digest reply ${index} unique`, at(10 + index)))
      await insertMention('post', mutedMentionPost, at(10 + index))
    }
    const commentMentionSource = await insertComment(mutedOwnPost, bob.actorId, 'muted comment mention unique', at(40))
    const commentMention = await insertMention('comment', commentMentionSource, at(40))
    const secondReply = await insertComment(secondIdentityPost, bob.actorId, 'other identity muted reply unique', at(50))
    // A reply to Alice's own comment inside a conversation she mutes:
    // the replies-to-my-comments query must drop it too, not just the
    // replies-to-my-posts one.
    const aliceComment = await insertComment(mutedMentionPost, alice.actorId, 'alice was here', at(5))
    const replyToAliceComment = await insertComment(mutedMentionPost, bob.actorId, 'muted reply to my comment unique', at(60), aliceComment)

    const digest = async () => {
      const response = await authed(alice, 'GET', `/v1/me/digest/daily?date=${date}`)
      expect(response.statusCode, response.body).toBe(200)
      return response.json().data
    }
    // Prime the 60-second digest cache before muting.
    const before = await digest()
    expect(before.replies.map((r: any) => r.commentId)).toContain(replyToAliceComment)

    expect((await authed(alice, 'POST', `/v1/posts/${mutedOwnPost}/mute-conversation`)).statusCode).toBe(200)
    expect((await authed(alice, 'POST', `/v1/posts/${mutedMentionPost}/mute-conversation`)).statusCode).toBe(200)
    // A second, current identity on the same account mutes a different
    // conversation. The digest is account-scoped, so the union applies:
    // switching identity must not resurface it.
    const secondActorId = randomUUID()
    await db.insertInto('actors').values({
      id: secondActorId, account_id: alice.accountId, kind: 'person',
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    } as any).execute()
    const row = await db.selectFrom('greenfield_account_app_preferences').select('preferences')
      .where('account_id', '=', alice.accountId).executeTakeFirstOrThrow()
    const preferences = {...(row.preferences as Record<string, unknown>)}
    const byIdentity = {...(preferences[CONVERSATION_MUTES_PREFERENCE_KEY] as Record<string, unknown>),
      [secondActorId]: [{postId: secondIdentityPost, mutedAt: new Date().toISOString()}]}
    preferences[CONVERSATION_MUTES_PREFERENCE_KEY] = byIdentity
    await db.updateTable('greenfield_account_app_preferences')
      .set({preferences: JSON.stringify(preferences) as any, updated_at: new Date()})
      .where('account_id', '=', alice.accountId).execute()

    // Same day, straight after the mutes: the mute set is part of the
    // cache key, so this is not the primed digest served again.
    const after = await digest()
    const replyIds = after.replies.map((r: any) => r.commentId)
    expect(replyIds).toContain(cleanReply)
    for (const muted of [...mutedReplies, commentMentionSource, secondReply, replyToAliceComment]) {
      expect(replyIds).not.toContain(muted)
    }
    const mentionIds = after.mentions.map((m: any) => m.mentionId)
    expect(mentionIds).toContain(cleanMention)
    expect(mentionIds).not.toContain(commentMention)
    expect(after.mentions.map((m: any) => m.sourceId)).not.toContain(mutedMentionPost)
    expect(after.counts.replies).toBe(after.replies.length)
    expect(after.counts.mentions).toBe(after.mentions.length)
    const serialised = JSON.stringify(after)
    expect(serialised).not.toContain('muted digest reply')
    expect(serialised).not.toContain('muted comment mention unique')
    expect(serialised).not.toContain('muted mention post unique text')
    expect(serialised).not.toContain('other identity muted reply unique')
    expect(serialised).not.toContain('muted reply to my comment unique')

    // Undo brings that conversation's digest items back; nothing was deleted.
    expect((await authed(alice, 'DELETE', `/v1/posts/${mutedOwnPost}/mute-conversation`)).statusCode).toBe(200)
    const restored = await digest()
    expect(restored.replies.map((r: any) => r.commentId)).toContain(commentMentionSource)
    expect(restored.replies.map((r: any) => r.commentId)).not.toContain(secondReply)
  })
})
