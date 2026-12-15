// Finds 449/450: fallback rendering for types a client does not know yet,
// and viral reaction attention as one group with an expandable actor list.
import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import type {NotificationDto} from '@modula/api-contracts'
import {applyNotificationFallback, parseSupportedNotificationTypes, resolveNotificationLocale} from '../src/domains/notifications/fallback.js'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

describe('notification fallback (find 449, unit)', () => {
  const base: NotificationDto = {
    id: 'n1', type: 'live', category: 'social', channels: ['in-app'],
    dedupeKey: 'secret-key', aggregateCount: 1, actorId: 'actor-1',
    actor: {id: 'p1', actorId: 'actor-1', handle: 'someone', displayName: 'Someone'},
    resourceType: 'live_stream', resourceId: 'stream-1',
    body: 'PRIVATE BODY', title: 'PRIVATE TITLE', deepLink: 'modula://live/stream-1',
    readAt: null, priorityTier: 'interrupt', priorityReason: 'PRIVATE REASON',
    createdAt: '2026-12-15T00:00:00.000Z',
  }

  it('no negotiation keeps the legacy item exactly; supported types pass through', () => {
    expect(applyNotificationFallback(base, null, 'en-GB')).toBe(base)
    expect(applyNotificationFallback(base, new Set(['live']), 'en-GB')).toBe(base)
  })

  it('an unsupported known type is replaced wholesale — nothing original leaks, no actions', () => {
    const item = applyNotificationFallback(base, new Set(['like', 'reply']), 'en-GB')
    expect(item.type).toBe('fallback')
    expect(item.fallback).toMatchObject({version: 1, originalType: 'live', locale: 'en-GB', deepLink: null, actions: []})
    const serialised = JSON.stringify(item)
    for (const leaked of ['PRIVATE BODY', 'PRIVATE TITLE', 'PRIVATE REASON', 'secret-key', 'stream-1', 'someone', 'actor-1']) {
      expect(serialised).not.toContain(leaked)
    }
    expect(Object.keys(item).sort()).toEqual(['body', 'createdAt', 'fallback', 'id', 'readAt', 'type'])
  })

  it('a type this server does not know renders the honest unknown card, never a link', () => {
    const future = {...base, type: 'hologram_call' as NotificationDto['type'], resourceType: 'post', resourceId: randomUUID()}
    const item = applyNotificationFallback(future, new Set(['like']), 'en-GB')
    expect(item.fallback?.originalType).toBe('hologram_call')
    expect(item.fallback?.body).toContain('cannot show it yet')
    expect(item.fallback?.deepLink).toBeNull()
    const malformed = applyNotificationFallback({...base, type: 'x y;DROP' as NotificationDto['type']}, new Set(['like']), 'en-GB')
    expect(malformed.fallback?.originalType).toBe('unknown')
  })

  it('post subjects get only the stable post route, derived here; counts are stated', () => {
    const postId = randomUUID()
    const item = applyNotificationFallback(
      {...base, type: 'like', aggregateCount: 42, resourceType: 'post', resourceId: postId, deepLink: 'modula://evil/route'},
      new Set(['reply']), 'en-GB',
    )
    expect(item.fallback?.deepLink).toBe(`modula://post/${postId}`)
    expect(item.fallback?.body).toBe('42 people reacted to your post.')
    const badId = applyNotificationFallback({...base, type: 'like', resourceType: 'post', resourceId: '../etc'}, new Set(['reply']), 'en-GB')
    expect(badId.fallback?.deepLink).toBeNull()
  })

  it('Romanian templates and locale resolution; malformed negotiation is rejected', () => {
    expect(resolveNotificationLocale('ro-RO', undefined)).toBe('ro')
    expect(resolveNotificationLocale(undefined, 'ro, en;q=0.8')).toBe('ro')
    expect(resolveNotificationLocale('fr-FR', undefined)).toBe('en-GB')
    const item = applyNotificationFallback(base, new Set(['like']), 'ro')
    expect(item.fallback?.locale).toBe('ro')
    expect(item.fallback?.body).toContain('Această versiune')
    expect(parseSupportedNotificationTypes(undefined)).toBeNull()
    expect([...parseSupportedNotificationTypes('like, reply,like')!]).toEqual(['like', 'reply'])
    expect(() => parseSupportedNotificationTypes('')).toThrow()
    expect(() => parseSupportedNotificationTypes('like,Bad Type')).toThrow()
    expect(() => parseSupportedNotificationTypes(['like'])).toThrow()
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
type TestUser = {accountId: string; actorId: string; handle: string; accessToken: string}

describeIf('notification groups and fallback (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
  let dave: TestUser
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
    process.env.MODULA_API_PORT = '4042'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4042'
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
    alice = await createVerifiedUser(`nfa${suffix}`.slice(0, 20), 'Fallback Alice')
    bob = await createVerifiedUser(`nfb${suffix}`.slice(0, 20), 'Fallback Bob')
    carol = await createVerifiedUser(`nfc${suffix}`.slice(0, 20), 'Fallback Carol')
    dave = await createVerifiedUser(`nfd${suffix}`.slice(0, 20), 'Fallback Dave')
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('one group, canonical count, paginated actors, per-group read state; replies never group', async () => {
    const post = await authed(alice, 'POST', '/v1/posts', {
      text: 'a post that takes off', audience: 'public', feed: 'forYou',
      idempotencyKey: `find450-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    const postId = post.json().data.id as string
    // Bob and Carol react; Dave reacts but Alice mutes him; Alice's own
    // reaction never counts. Stored aggregate is deliberately drifted.
    const now = Date.now()
    for (const [user, offset] of [[bob, 3], [carol, 2], [dave, 1], [alice, 0]] as const) {
      await db.insertInto('greenfield_reactions').values({
        reaction_id: randomUUID(), actor_id: user.actorId, post_id: postId,
        reaction_type: 'love', created_at: new Date(now - offset * 1000), updated_at: new Date(now - offset * 1000),
      }).execute()
    }
    await db.insertInto('mutes').values({
      id: randomUUID(), muter_actor_id: alice.actorId, muted_actor_id: dave.actorId,
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    }).execute()
    const groupId = await insertNotification({
      type: 'like', actor_id: dave.actorId, resource_id: postId,
      dedupe_key: `social:reaction:post:${postId}`, aggregate_count: 99,
      body: '99 people reacted to your post',
    })
    const replyId = await insertNotification({type: 'reply', resource_id: postId, body: 'replied to you'})

    const list = await authed(alice, 'GET', '/v1/notifications?limit=10')
    expect(list.statusCode, list.body).toBe(200)
    const items = list.json().data.items
    const group = items.find((n: any) => n.id === groupId)
    // The group survives its latest actor being muted, that actor is
    // stripped, and the count is canonical (2), not the drifted 99.
    expect(group).toBeTruthy()
    expect(group.actor).toBeUndefined()
    expect(group.aggregateCount).toBe(2)
    expect(group.body).toBe('2 people reacted to your post')
    expect(group.group).toMatchObject({
      key: `social:reaction:post:${postId}`, kind: 'reactions',
      subject: {type: 'post', id: postId}, actorCount: 2, expandable: true,
      actorsPath: `/v1/notifications/${groupId}/actors`,
    })
    expect(items.find((n: any) => n.id === replyId).group).toBeUndefined()

    const page1 = await authed(alice, 'GET', `/v1/notifications/${groupId}/actors?limit=1`)
    expect(page1.statusCode, page1.body).toBe(200)
    expect(page1.json().data.group.actorCount).toBe(2)
    expect(page1.json().data.group.readAt).toBeNull()
    expect(page1.json().data.items).toHaveLength(1)
    expect(page1.json().data.hasMore).toBe(true)
    const page2 = await authed(alice, 'GET', `/v1/notifications/${groupId}/actors?limit=1&cursor=${encodeURIComponent(page1.json().data.nextCursor)}`)
    const handles = [...page1.json().data.items, ...page2.json().data.items].map((a: any) => a.actor.handle).sort()
    expect(handles).toEqual([bob.handle, carol.handle].sort())
    expect(page2.json().data.hasMore).toBe(false)

    // Read state is the group's: one mark-read covers every actor in it.
    expect((await authed(alice, 'POST', `/v1/notifications/${groupId}/read`)).statusCode).toBe(200)
    const after = await authed(alice, 'GET', `/v1/notifications/${groupId}/actors`)
    expect(after.json().data.group.readAt).toBeTruthy()

    // A reply is not a group; someone else's group does not exist for Bob.
    expect((await authed(alice, 'GET', `/v1/notifications/${replyId}/actors`)).statusCode).toBe(400)
    expect((await authed(bob, 'GET', `/v1/notifications/${groupId}/actors`)).statusCode).toBe(404)
    expect((await authed(alice, 'GET', `/v1/notifications/${randomUUID()}/actors`)).statusCode).toBe(404)
    expect((await authed(alice, 'GET', `/v1/notifications/${groupId}/actors?cursor=garbage`)).statusCode).toBe(400)
  })

  it('supportedTypes negotiation falls back over HTTP and legacy stays legacy', async () => {
    const liveId = await insertNotification({
      type: 'live', resource_type: 'live_stream', resource_id: randomUUID(),
      body: 'SECRET STREAM BODY', title: 'SECRET', deep_link: 'modula://live/secret',
    })
    const legacy = await authed(alice, 'GET', '/v1/notifications?limit=10')
    expect(legacy.json().data.items.find((n: any) => n.id === liveId).body).toBe('SECRET STREAM BODY')

    const negotiated = await authed(alice, 'GET', '/v1/notifications?limit=10&supportedTypes=like,reply&locale=ro')
    expect(negotiated.statusCode, negotiated.body).toBe(200)
    const item = negotiated.json().data.items.find((n: any) => n.id === liveId)
    expect(item.type).toBe('fallback')
    expect(item.fallback).toMatchObject({originalType: 'live', locale: 'ro', deepLink: null, actions: []})
    expect(JSON.stringify(item)).not.toContain('SECRET')
    // Supported rows in the same page are untouched, group included.
    expect(negotiated.json().data.items.some((n: any) => n.type === 'like' && n.group)).toBe(true)
    expect((await authed(alice, 'GET', '/v1/notifications?supportedTypes=Bad%20Type')).statusCode).toBe(400)
  })
})
