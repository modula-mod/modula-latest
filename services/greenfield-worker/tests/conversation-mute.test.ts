// Find 416, worker side: a muted conversation produces no new social
// notification row (so no push), while security and other posts still do.
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {handleNotificationCreate} from '../src/notifications/create.js'
import {handleSocialNotification} from '../src/notifications/social.js'
import {mutedPostIdsFromPreferences} from '../src/notifications/conversation-mute.js'

describe('worker conversation mute parsing (find 416, unit)', () => {
  it('matches the API stored shape and drops malformed rows', () => {
    const at = '2026-12-17T10:00:00.000Z'
    expect(mutedPostIdsFromPreferences({mutedConversationsV1: {a: [
      {postId: 'p1', mutedAt: at}, {postId: 'p1', mutedAt: at},
      {postId: 'p2', mutedAt: 'bad'}, 'p3',
    ]}}, 'a')).toEqual(['p1'])
    expect(mutedPostIdsFromPreferences(null, 'a')).toEqual([])
  })
})

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

describeLive('conversation mute worker (find 416, live Postgres)', () => {
  let db: ModulaWorkerDb
  const suffix = randomUUID()
  const recipientAccountId = `cmute-account-${suffix}`
  const recipientActorId = `cmute-actor-${suffix}`
  const senderAccountId = `cmute-sender-account-${suffix}`
  const senderActorId = `cmute-sender-${suffix}`
  const mutedPost = `cmute-post-${suffix}`
  const otherPost = `cmute-other-${suffix}`
  const commentId = `cmute-comment-${suffix}`

  async function seedActor(accountId: string, actorId: string): Promise<void> {
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId,
      primary_handle: `h${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      status: 'active', created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('actors').values({
      id: actorId, account_id: accountId, kind: 'person',
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
  }

  async function seedPost(id: string): Promise<void> {
    const now = new Date()
    await db.insertInto('posts').values({
      id, author_actor_id: recipientActorId, kind: 'text', text: 'mute fixture',
      feed: 'following', audience: 'public', reply_permission: 'everyone', idempotency_key: null,
      link_domain: null, link_title: null, link_description: null, link_image: null,
      module_name: null, module_action_label: null, module_status: null, glow_colour: null,
      like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
  }

  const rowsFor = (resourceId: string) => db.selectFrom('notifications').select(['id', 'category', 'type'])
    .where('recipient_actor_id', '=', recipientActorId).where('resource_id', '=', resourceId).execute()

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    await seedActor(recipientAccountId, recipientActorId)
    await seedActor(senderAccountId, senderActorId)
    await seedPost(mutedPost)
    await seedPost(otherPost)
    const now = new Date()
    await sql`
      INSERT INTO greenfield_comments
        (comment_id, post_id, author_actor_id, parent_comment_id, root_comment_id, text,
         depth, reply_count, version, created_at, updated_at, deleted_at, deletion_kind)
      VALUES (${commentId}, ${mutedPost}, ${senderActorId}, NULL, NULL, 'mention',
              0, 0, 1, ${now}, ${now}, NULL, NULL)
    `.execute(db)
    const preferences = {mutedConversationsV1: {[recipientActorId]: [{postId: mutedPost, mutedAt: now.toISOString()}]}}
    await sql`
      INSERT INTO greenfield_account_app_preferences (account_id, preferences, version, updated_at)
      VALUES (${recipientAccountId}, ${JSON.stringify(preferences)}::jsonb, 1, ${now})
    `.execute(db)
  }, 120_000)

  afterAll(async () => {
    if (!db) return
    await db.deleteFrom('notifications').where('recipient_actor_id', '=', recipientActorId).execute()
    await sql`DELETE FROM greenfield_comments WHERE comment_id = ${commentId}`.execute(db)
    await db.deleteFrom('posts').where('id', 'in', [mutedPost, otherPost]).execute()
    await sql`DELETE FROM greenfield_account_app_preferences WHERE account_id = ${recipientAccountId}`.execute(db)
    await db.deleteFrom('actors').where('id', 'in', [recipientActorId, senderActorId]).execute()
    await db.deleteFrom('greenfield_accounts').where('account_id', 'in', [recipientAccountId, senderAccountId]).execute()
    await db.destroy()
  })

  it('social jobs for the muted post and its comments write nothing', async () => {
    await handleSocialNotification(db, 'comment', {
      recipientActorId, actorId: senderActorId, resourceType: 'post', resourceId: mutedPost,
    })
    await handleSocialNotification(db, 'reaction', {
      recipientActorId, actorId: senderActorId, resourceType: 'post', resourceId: mutedPost,
    })
    await handleSocialNotification(db, 'mention', {
      recipientActorId, actorId: senderActorId, resourceType: 'comment', resourceId: commentId,
    })
    // The legacy like path goes through notification.create.
    await handleNotificationCreate(db, {
      recipientActorId, actorId: senderActorId, type: 'like', resourceType: 'post', resourceId: mutedPost,
    })
    expect(await rowsFor(mutedPost)).toEqual([])
    expect(await rowsFor(commentId)).toEqual([])
  })

  it('another post, and a security notice about the muted post, still arrive', async () => {
    await handleSocialNotification(db, 'comment', {
      recipientActorId, actorId: senderActorId, resourceType: 'post', resourceId: otherPost,
    })
    await handleNotificationCreate(db, {
      recipientActorId, type: 'admin_announcement', category: 'security',
      resourceType: 'post', resourceId: mutedPost, body: 'security notice',
    })
    expect((await rowsFor(otherPost)).map(row => row.category)).toEqual(['social'])
    expect((await rowsFor(mutedPost)).map(row => row.category)).toEqual(['security'])
  })
})
