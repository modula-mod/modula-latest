import {randomUUID} from 'node:crypto'
import {rm} from 'node:fs/promises'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig, TEEN_SAFETY_DEFAULTS} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {ModerationRepository} from '../src/domains/moderation/repository.js'
import {ThoughtService} from '../src/domains/thoughts/service.js'
import {runThoughtRetentionSweeps} from '../src/domains/thoughts/sweeps.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const GIF = {
  provider: 'giphy',
  id: 'abc123',
  url: 'https://media.giphy.com/media/abc123/giphy.gif',
  previewUrl: 'https://media1.giphy.com/media/abc123/200.gif',
  width: 480,
  height: 270,
  title: 'A test GIF',
}

/**
 * Thoughts domain (provisional migration 188) on disposable Postgres:
 * the exact capability contract, grapheme/emoji/GIF validation, one
 * live thought under replace and concurrency, edit-in-place with
 * optimistic concurrency, audience intersected with profile visibility
 * and blocks, the rail, owner-only reactions, real DM replies with the
 * encrypted refusal, reports, expiry and the retention sweep.
 */
describeIfDb('GreenField thoughts domain (provisional migration 188)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const mediaRoot = `/tmp/modula-thoughts-${process.pid}`

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}
  let owner: User
  let follower: User
  let closeFriend: User
  let outsider: User
  let other: User
  let youngTeen: User

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4047'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4047'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = mediaRoot
    // Presence only: the GIF proxy is never called in this suite.
    process.env.GIPHY_API_KEY = 'configured-for-tests'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()

    owner = await createVerifiedUser(`th-own-${suffix}`, 'Thought Owner')
    follower = await createVerifiedUser(`th-fol-${suffix}`, 'Thought Follower')
    closeFriend = await createVerifiedUser(`th-clo-${suffix}`, 'Thought Close')
    outsider = await createVerifiedUser(`th-out-${suffix}`, 'Thought Outsider')
    other = await createVerifiedUser(`th-oth-${suffix}`, 'Thought Other')
    youngTeen = await createVerifiedUser(`th-teen-${suffix}`, 'Thought Teen', dobYearsAgo(13))

    await follow(follower, owner)
    await follow(closeFriend, owner)
    await follow(follower, other)
    const now = new Date()
    await db.insertInto('greenfield_close_friends').values({
      owner_actor_id: owner.actorId, friend_actor_id: closeFriend.actorId,
      created_at: now, deleted_at: null,
    }).execute()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  it('capabilities are the exact shared contract, with music honestly off', async () => {
    const anon = await app.inject({method: 'GET', url: '/v1/thoughts/capabilities'})
    expect(anon.statusCode, anon.body).toBe(200)
    expect(anon.json().data).toEqual({
      version: 1,
      enabled: true,
      textMaxGraphemes: 60,
      emojiMax: 3,
      durationsSeconds: [14_400, 86_400, 259_200],
      defaultDurationSeconds: 86_400,
      audiences: ['public', 'followers', 'close', 'private'],
      feelingIds: [
        'calm', 'happy', 'grateful', 'excited', 'hopeful', 'focused',
        'creative', 'playful', 'thoughtful', 'quiet', 'tired', 'celebrating',
      ],
      gif: {enabled: true, provider: 'giphy'},
      reactions: {enabled: true},
      replies: {enabled: true},
      music: {enabled: false},
    })
    // Without a configured GIF proxy the flag, and the write, say so.
    const unconfigured = new ThoughtService(db, {teenSafety: TEEN_SAFETY_DEFAULTS, gifConfigured: () => false})
    expect(unconfigured.capabilities().gif).toEqual({enabled: false, provider: 'giphy'})
    await expect(unconfigured.put(other.actorId, {gif: GIF, audience: 'private'}, 'test'))
      .rejects.toMatchObject({code: 'CAPABILITY_DISABLED'})

    const unresolved = await app.inject({
      method: 'GET', url: '/v1/thoughts/capabilities', headers: {authorization: 'Bearer not-a-session'},
    })
    expect(unresolved.statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: '/v1/me/thought'})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: '/v1/thoughts/rail'})).statusCode).toBe(401)
  })

  it('validation: graphemes, feelings, emojis, GIF host, durations, unknown and music fields', async () => {
    const invalid: Array<[string, unknown]> = [
      ['empty content', {audience: 'public'}],
      ['audience required', {text: 'hello'}],
      ['61 graphemes', {text: 'a'.repeat(61), audience: 'public'}],
      ['blank text', {text: '   ', audience: 'public'}],
      ['unknown feeling', {feelingId: 'ecstatic', audience: 'public'}],
      ['four emojis', {emojis: ['🔥', '🌿', '✨', '🎧'], audience: 'public'}],
      ['duplicate emojis', {emojis: ['🔥', '🔥'], audience: 'public'}],
      ['non-emoji', {emojis: ['x'], audience: 'public'}],
      ['two graphemes in one emoji', {emojis: ['🔥🌿'], audience: 'public'}],
      ['bad duration', {text: 'hello', audience: 'public', durationSeconds: 3_600}],
      ['music is not a field', {text: 'hello', audience: 'public', music: {title: 'Nope'}}],
      ['owner smuggling', {text: 'hello', audience: 'public', ownerActorId: outsider.actorId}],
      ['gif off provider host', {gif: {...GIF, url: 'https://example.com/x.gif'}, audience: 'public'}],
      ['gif http', {gif: {...GIF, url: 'http://media.giphy.com/media/abc123/giphy.gif'}, audience: 'public'}],
      ['gif unknown field', {gif: {...GIF, autoplay: true}, audience: 'public'}],
      ['gif wrong provider', {gif: {...GIF, provider: 'elsewhere'}, audience: 'public'}],
    ]
    for (const [label, payload] of invalid) {
      const res = await authed(owner, 'PUT', '/v1/me/thought', payload)
      expect(res.statusCode, `${label}: ${res.body}`).toBe(400)
      expect(res.json().error.code, label).toBe('VALIDATION_FAILED')
    }
    expect((await authed(owner, 'GET', '/v1/me/thought')).json().data).toEqual({thought: null})

    // 60 joined-emoji graphemes pass: the cap counts graphemes, not
    // code units, and the text is stored trimmed rather than cut.
    const joined = '👨‍👩‍👧‍👦'.repeat(60)
    const saved = await putThought(owner, {text: `  ${joined}  `, audience: 'private', durationSeconds: 14_400})
    expect(saved.text).toBe(joined)
    expect(new Date(saved.expiresAt).getTime() - new Date(saved.createdAt).getTime()).toBe(14_400_000)
    expect(saved).toMatchObject({
      feelingId: null, emojis: [], gif: null, audience: 'private',
      editedAt: null, version: 1, isOwner: true, viewerReaction: null, reactionCount: 0,
      owner: {actorId: owner.actorId, profileId: owner.profileId, handle: owner.handle},
    })

    const gifThought = await putThought(owner, {
      feelingId: 'playful', emojis: ['🔥', '🌿'], gif: GIF, audience: 'public',
    })
    expect(gifThought.gif).toEqual(GIF)
    expect(gifThought.text).toBeNull()
    expect(new Date(gifThought.expiresAt).getTime() - new Date(gifThought.createdAt).getTime()).toBe(86_400_000)

    expect((await authed(owner, 'GET', `/v1/thoughts?actorIds=${Array(51).fill(owner.actorId).join(',')}`)).statusCode).toBe(400)
    expect((await authed(owner, 'GET', '/v1/thoughts')).statusCode).toBe(400)
    expect((await authed(owner, 'GET', `/v1/thoughts?actorIds=${owner.actorId}&extra=1`)).statusCode).toBe(400)
    expect((await authed(owner, 'GET', '/v1/thoughts/rail?limit=nope')).statusCode).toBe(400)
  })

  it('visibility: audience intersected with profile visibility, blocks first, close is the real list', async () => {
    const seenBy = async (viewer: User | null, actorId = owner.actorId) => {
      const res = viewer
        ? await authed(viewer, 'GET', `/v1/thoughts?actorIds=${actorId}`)
        : await app.inject({method: 'GET', url: `/v1/thoughts?actorIds=${actorId}`})
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data.items as any[]
    }

    await putThought(owner, {text: 'for everyone', audience: 'public'})
    expect(await seenBy(null)).toHaveLength(1)
    expect(await seenBy(outsider)).toHaveLength(1)
    expect((await seenBy(outsider))[0].reactionCount).toBeNull()

    await putThought(owner, {text: 'for followers', audience: 'followers'})
    expect(await seenBy(null)).toHaveLength(0)
    expect(await seenBy(outsider)).toHaveLength(0)
    expect(await seenBy(follower)).toHaveLength(1)

    await putThought(owner, {text: 'for close friends', audience: 'close'})
    expect(await seenBy(follower)).toHaveLength(0)
    expect(await seenBy(closeFriend)).toHaveLength(1)
    expect(await seenBy(owner)).toHaveLength(1)

    await putThought(owner, {text: 'only me', audience: 'private'})
    expect(await seenBy(closeFriend)).toHaveLength(0)
    expect(await seenBy(owner)).toHaveLength(1)

    // Blocks beat a public audience, in either direction.
    await putThought(owner, {text: 'public again', audience: 'public'})
    const now = new Date()
    await db.insertInto('blocks').values({
      id: randomUUID(), blocker_actor_id: outsider.actorId, blocked_actor_id: owner.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    expect(await seenBy(outsider)).toHaveLength(0)
    await db.deleteFrom('blocks').where('blocker_actor_id', '=', outsider.actorId).execute()
    expect(await seenBy(outsider)).toHaveLength(1)

    // A public thought on a followers profile is followers-only in
    // effect, and on a private profile it is owner-only.
    await putThought(other, {text: 'profile gated', audience: 'public'})
    await setProfileVisibility(other, 'followers')
    expect(await seenBy(null, other.actorId)).toHaveLength(0)
    expect(await seenBy(outsider, other.actorId)).toHaveLength(0)
    expect(await seenBy(follower, other.actorId)).toHaveLength(1)
    await setProfileVisibility(other, 'private')
    expect(await seenBy(follower, other.actorId)).toHaveLength(0)
    expect(await seenBy(other, other.actorId)).toHaveLength(1)
    await setProfileVisibility(other, 'public')

    // A teen who may not hold a public profile may not think in public.
    const teenPublic = await authed(youngTeen, 'PUT', '/v1/me/thought', {text: 'hello', audience: 'public'})
    expect(teenPublic.statusCode, teenPublic.body).toBe(403)
    expect((await authed(youngTeen, 'PUT', '/v1/me/thought', {text: 'hello', audience: 'followers'})).statusCode).toBe(200)
  })

  it('rail: own plus followed, visible only, newest first, bounded', async () => {
    await putThought(follower, {text: 'my own', audience: 'private'})
    const ownerThought = await putThought(owner, {text: 'owner thought', audience: 'followers'})
    const otherThought = await putThought(other, {text: 'other thought', audience: 'public'})
    await putThought(outsider, {text: 'not followed', audience: 'public'})
    // Deterministic order: other newest, then owner, then own.
    const base = Date.now()
    await db.updateTable('greenfield_thoughts').set({created_at: new Date(base - 3_000)})
      .where('owner_actor_id', '=', follower.actorId).where('deleted_at', 'is', null).execute()
    await db.updateTable('greenfield_thoughts').set({created_at: new Date(base - 2_000)})
      .where('thought_id', '=', ownerThought.thoughtId).execute()
    await db.updateTable('greenfield_thoughts').set({created_at: new Date(base - 1_000)})
      .where('thought_id', '=', otherThought.thoughtId).execute()

    const rail = await authed(follower, 'GET', '/v1/thoughts/rail?limit=50')
    expect(rail.statusCode, rail.body).toBe(200)
    const texts = rail.json().data.items.map((item: any) => item.text)
    expect(texts).toEqual(['other thought', 'owner thought', 'my own'])
    const bounded = await authed(follower, 'GET', '/v1/thoughts/rail?limit=2')
    expect(bounded.json().data.items).toHaveLength(2)
    // A private followed thought leaves the rail rather than leaving a hole.
    await putThought(other, {text: 'hidden now', audience: 'private'})
    const after = await authed(follower, 'GET', '/v1/thoughts/rail')
    expect(after.json().data.items.map((item: any) => item.text)).toEqual(['owner thought', 'my own'])
  })

  it('edit in place preserves id and reactions; replace carries neither; stale conflicts', async () => {
    const thought = await putThought(owner, {
      text: 'first words', feelingId: 'calm', audience: 'followers', durationSeconds: 259_200,
    })
    const reacted = await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})
    expect(reacted.statusCode, reacted.body).toBe(200)
    expect(reacted.json().data).toMatchObject({thoughtId: thought.thoughtId, emoji: '🔥', changed: true})
    const again = await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})
    expect(again.json().data.changed).toBe(false)

    // Explicit null clears the text; the feeling keeps the thought real,
    // expiry does not move without a duration, reactions survive.
    const edited = await authed(owner, 'PATCH', '/v1/me/thought', {
      thoughtId: thought.thoughtId, expectedVersion: 1, text: null, emojis: ['🌿'],
    })
    expect(edited.statusCode, edited.body).toBe(200)
    expect(edited.json().data.thought).toMatchObject({
      thoughtId: thought.thoughtId, text: null, feelingId: 'calm', emojis: ['🌿'],
      version: 2, expiresAt: thought.expiresAt, reactionCount: 1,
    })
    expect(edited.json().data.thought.editedAt).not.toBeNull()

    const stale = await authed(owner, 'PATCH', '/v1/me/thought', {
      thoughtId: thought.thoughtId, expectedVersion: 1, text: 'stale write',
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('CONFLICT')
    const emptied = await authed(owner, 'PATCH', '/v1/me/thought', {
      thoughtId: thought.thoughtId, expectedVersion: 2, feelingId: null, emojis: null,
    })
    expect(emptied.statusCode).toBe(400)
    const foreign = await authed(follower, 'PATCH', '/v1/me/thought', {
      thoughtId: thought.thoughtId, expectedVersion: 2, text: 'hijack',
    })
    expect(foreign.statusCode).toBe(404)

    // A duration moves expiry from now.
    const shortened = await authed(owner, 'PATCH', '/v1/me/thought', {
      thoughtId: thought.thoughtId, expectedVersion: 2, durationSeconds: 14_400,
    })
    expect(shortened.statusCode, shortened.body).toBe(200)
    const moved = new Date(shortened.json().data.thought.expiresAt).getTime()
    expect(moved).toBeLessThan(new Date(thought.expiresAt).getTime())
    expect(moved).toBeGreaterThan(Date.now() + 14_000_000)

    // Replace: a new id, no inherited reaction, one non-deleted row.
    const replacement = await putThought(owner, {text: 'a new thought', audience: 'followers'})
    expect(replacement.thoughtId).not.toBe(thought.thoughtId)
    expect(replacement.reactionCount).toBe(0)
    expect((await authed(follower, 'GET', `/v1/thoughts?actorIds=${owner.actorId}`)).json().data.items[0].viewerReaction).toBeNull()
    const rows = await db.selectFrom('greenfield_thoughts').selectAll()
      .where('owner_actor_id', '=', owner.actorId).where('deleted_at', 'is', null).execute()
    expect(rows).toHaveLength(1)

    // Concurrent replaces serialise: every save answers, one row lives.
    const saves = await Promise.all(Array.from({length: 6}, (_, index) =>
      authed(owner, 'PUT', '/v1/me/thought', {text: `concurrent ${index}`, audience: 'followers'})))
    expect(saves.map(res => res.statusCode)).toEqual([200, 200, 200, 200, 200, 200])
    expect(await db.selectFrom('greenfield_thoughts').selectAll()
      .where('owner_actor_id', '=', owner.actorId).where('deleted_at', 'is', null).execute()).toHaveLength(1)
  })

  it('reactions: one grapheme, never own, invisible is NOT_FOUND, totals owner-only', async () => {
    const thought = await putThought(owner, {text: 'react to this', audience: 'followers'})
    expect((await authed(owner, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})).statusCode).toBe(400)
    expect((await authed(outsider, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})).statusCode).toBe(404)
    expect((await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥🌿'})).statusCode).toBe(400)
    expect((await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: 'x'})).statusCode).toBe(400)
    expect((await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥', extra: 1})).statusCode).toBe(400)
    expect((await authed(follower, 'PUT', `/v1/thoughts/${randomUUID()}/reaction`, {emoji: '🔥'})).statusCode).toBe(404)

    await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})
    await authed(closeFriend, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🌿'})
    const changed = await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '✨'})
    expect(changed.json().data).toMatchObject({emoji: '✨', changed: true})

    // A reactor whose profile is later deleted leaves the owner count,
    // list and summary together: one definition for all three.
    const departed = await createVerifiedUser(`th-dep-${suffix}`, 'Thought Departed')
    await follow(departed, owner)
    expect((await authed(departed, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🎧'})).statusCode).toBe(200)
    await db.updateTable('profiles').set({deleted_at: new Date()}).where('actor_id', '=', departed.actorId).execute()

    expect((await authed(follower, 'GET', `/v1/thoughts/${thought.thoughtId}/reactions`)).statusCode).toBe(404)
    const list = await authed(owner, 'GET', `/v1/thoughts/${thought.thoughtId}/reactions`)
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().data.items).toHaveLength(2)
    expect(list.json().data.items.map((item: any) => item.emoji).sort()).toEqual(['✨', '🌿'].sort())
    expect(list.json().data.summary).toHaveLength(2)
    expect(list.json().data.summary.reduce((total: number, entry: any) => total + entry.count, 0)).toBe(2)
    expect((await authed(owner, 'GET', '/v1/me/thought')).json().data.thought.reactionCount).toBe(2)
    expect((await authed(follower, 'GET', `/v1/thoughts?actorIds=${owner.actorId}`)).json().data.items[0])
      .toMatchObject({viewerReaction: '✨', reactionCount: null})

    const removed = await authed(follower, 'DELETE', `/v1/thoughts/${thought.thoughtId}/reaction`)
    expect(removed.json().data).toEqual({thoughtId: thought.thoughtId, removed: true})
    const removedAgain = await authed(follower, 'DELETE', `/v1/thoughts/${thought.thoughtId}/reaction`)
    expect(removedAgain.json().data.removed).toBe(false)
    expect((await authed(owner, 'GET', '/v1/me/thought')).json().data.thought.reactionCount).toBe(1)

    // Removing your own reaction is idempotent and needs no thought
    // lookup: invisible, expired, unknown and malformed ids all answer
    // the same shape, and only your own row can make removed true.
    await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})
    await db.updateTable('greenfield_thoughts').set({audience: 'private'})
      .where('thought_id', '=', thought.thoughtId).execute()
    expect((await authed(follower, 'DELETE', `/v1/thoughts/${thought.thoughtId}/reaction`)).json().data)
      .toEqual({thoughtId: thought.thoughtId, removed: true})
    await db.updateTable('greenfield_thoughts').set({audience: 'followers'})
      .where('thought_id', '=', thought.thoughtId).execute()
    await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})
    await db.updateTable('greenfield_thoughts').set({created_at: new Date(Date.now() - 7_200_000), expires_at: new Date(Date.now() - 60_000)})
      .where('thought_id', '=', thought.thoughtId).execute()
    expect((await authed(follower, 'DELETE', `/v1/thoughts/${thought.thoughtId}/reaction`)).json().data)
      .toEqual({thoughtId: thought.thoughtId, removed: true})
    expect((await authed(follower, 'DELETE', `/v1/thoughts/${thought.thoughtId}/reaction`)).json().data)
      .toEqual({thoughtId: thought.thoughtId, removed: false})
    const unknown = randomUUID()
    expect((await authed(follower, 'DELETE', `/v1/thoughts/${unknown}/reaction`)).json().data)
      .toEqual({thoughtId: unknown, removed: false})
    expect((await authed(follower, 'DELETE', '/v1/thoughts/not-a-uuid/reaction')).json().data)
      .toEqual({thoughtId: 'not-a-uuid', removed: false})
  })

  it('replies are real DMs with identifier-only context, idempotent, and refused when encrypted', async () => {
    const thought = await putThought(owner, {text: 'reply to me', audience: 'followers'})
    expect((await authed(outsider, 'POST', `/v1/thoughts/${thought.thoughtId}/replies`,
      {text: 'hidden', idempotencyKey: `hidden-${suffix}`})).statusCode).toBe(404)
    expect((await authed(owner, 'POST', `/v1/thoughts/${thought.thoughtId}/replies`,
      {text: 'own', idempotencyKey: `own-${suffix}`})).statusCode).toBe(400)
    expect((await authed(follower, 'POST', `/v1/thoughts/${thought.thoughtId}/replies`,
      {text: 'no key'})).statusCode).toBe(400)

    const request = {text: 'That thought landed.', idempotencyKey: `thought-reply-${suffix}`}
    const responses = await Promise.all(Array.from({length: 6}, () =>
      authed(follower, 'POST', `/v1/thoughts/${thought.thoughtId}/replies`, request)))
    expect(responses.map(res => res.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 201])
    const conversationIds = new Set(responses.map(res => res.json().data.conversationId))
    const messageIds = new Set(responses.map(res => res.json().data.messageId))
    expect(conversationIds.size).toBe(1)
    expect(messageIds.size).toBe(1)
    const [conversationId] = conversationIds
    const [messageId] = messageIds

    const mismatched = await authed(follower, 'POST', `/v1/thoughts/${thought.thoughtId}/replies`,
      {text: 'different words', idempotencyKey: request.idempotencyKey})
    expect(mismatched.statusCode).toBe(409)

    const thread = await authed(follower, 'GET', `/v1/conversations/${conversationId}/messages`)
    expect(thread.statusCode, thread.body).toBe(200)
    const message = thread.json().data.items.find((item: any) => item.id === messageId)
    expect(message).toMatchObject({
      body: request.text,
      thoughtContext: {
        type: 'thought', thoughtId: thought.thoughtId, ownerActorId: owner.actorId,
        createdAt: thought.createdAt, expiresAt: thought.expiresAt,
      },
    })
    // Identifiers and times only: no content snapshot can leak later.
    expect(Object.keys(message.thoughtContext).sort())
      .toEqual(['createdAt', 'expiresAt', 'ownerActorId', 'thoughtId', 'type'])
    const events = await db.selectFrom('greenfield_domain_events').selectAll()
      .where('event_type', '=', 'message.thought-replied').where('aggregate_id', '=', messageId!).execute()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({visibility: 'actor', classification: 'private'})

    // An encrypted conversation never gains a server-stored plaintext
    // reply, and the client is told exactly why.
    await db.updateTable('greenfield_conversations').set({encryption: 'e2ee'})
      .where('conversation_id', '=', conversationId!).execute()
    const refused = await authed(follower, 'POST', `/v1/thoughts/${thought.thoughtId}/replies`,
      {text: 'plaintext must not land', idempotencyKey: `encrypted-${suffix}`})
    expect(refused.statusCode, refused.body).toBe(409)
    expect(refused.json().error.code).toBe('CONVERSATION_ENCRYPTED')
    expect(await db.selectFrom('greenfield_conversation_messages').selectAll()
      .where('conversation_id', '=', conversationId!).execute()).toHaveLength(1)
    await db.updateTable('greenfield_conversations').set({encryption: 'plaintext'})
      .where('conversation_id', '=', conversationId!).execute()
  })

  it('reports check existence and moderation removal soft-deletes the thought', async () => {
    expect((await authed(owner, 'POST', '/v1/reports',
      {targetType: 'thought', targetId: randomUUID(), category: 'spam'})).statusCode).toBe(404)
    const thought = await putThought(outsider, {text: 'reportable', audience: 'public'})
    const report = await authed(owner, 'POST', '/v1/reports',
      {targetType: 'thought', targetId: thought.thoughtId, category: 'harassment'})
    expect(report.statusCode, report.body).toBe(201)
    const reportRow = report.json().data
    await new ModerationRepository(db).applyAction({
      reportId: reportRow.id,
      reviewerActorId: owner.actorId,
      actionType: 'content_removed',
      expectedVersion: reportRow.version ?? 1,
    })
    expect((await authed(outsider, 'GET', '/v1/me/thought')).json().data).toEqual({thought: null})
    expect((await authed(owner, 'GET', `/v1/thoughts?actorIds=${outsider.actorId}`)).json().data.items).toHaveLength(0)
  })

  it('expiry is absence everywhere, delete is idempotent, and the sweep purges after 30 days', async () => {
    const thought = await putThought(other, {text: 'short lived', audience: 'public'})
    await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🔥'})
    await db.updateTable('greenfield_thoughts')
      .set({created_at: new Date(Date.now() - 86_400_000), expires_at: new Date(Date.now() - 1_000)})
      .where('thought_id', '=', thought.thoughtId).execute()
    expect((await authed(other, 'GET', '/v1/me/thought')).json().data).toEqual({thought: null})
    expect((await authed(follower, 'GET', `/v1/thoughts?actorIds=${other.actorId}`)).json().data.items).toHaveLength(0)
    expect((await authed(follower, 'PUT', `/v1/thoughts/${thought.thoughtId}/reaction`, {emoji: '🌿'})).statusCode).toBe(404)
    expect((await authed(follower, 'POST', `/v1/thoughts/${thought.thoughtId}/replies`,
      {text: 'too late', idempotencyKey: `expired-${suffix}`})).statusCode).toBe(404)
    expect((await authed(other, 'GET', `/v1/thoughts/${thought.thoughtId}/reactions`)).statusCode).toBe(404)

    // Still inside the report-triage window: the sweep keeps it.
    await runThoughtRetentionSweeps(db)
    expect(await db.selectFrom('greenfield_thoughts').selectAll()
      .where('thought_id', '=', thought.thoughtId).execute()).toHaveLength(1)
    await db.updateTable('greenfield_thoughts')
      .set({created_at: new Date(Date.now() - 32 * 24 * 60 * 60 * 1000), expires_at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)})
      .where('thought_id', '=', thought.thoughtId).execute()
    const swept = await runThoughtRetentionSweeps(db)
    expect(swept.purgedThoughts).toBeGreaterThanOrEqual(1)
    expect(await db.selectFrom('greenfield_thoughts').selectAll()
      .where('thought_id', '=', thought.thoughtId).execute()).toHaveLength(0)
    expect(await db.selectFrom('greenfield_thought_reactions').selectAll()
      .where('thought_id', '=', thought.thoughtId).execute()).toHaveLength(0)

    await putThought(other, {text: 'delete me', audience: 'public'})
    expect((await authed(other, 'DELETE', '/v1/me/thought')).json().data).toEqual({ok: true})
    expect((await authed(other, 'DELETE', '/v1/me/thought')).json().data).toEqual({ok: true})
    expect((await authed(other, 'GET', '/v1/me/thought')).json().data).toEqual({thought: null})
  })

  function dobYearsAgo(years: number): string {
    const now = new Date()
    return new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate()))
      .toISOString().slice(0, 10)
  }

  async function createVerifiedUser(handle: string, displayName: string, dateOfBirth?: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {
        email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite',
        ...(dateOfBirth ? {dateOfBirth} : {}),
      },
    })
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({
      method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken},
    })
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({
      method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`},
    })
    const accountId = account.json().data.accountId as string
    const profile = await db.selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  async function authed(user: User, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any, url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }

  async function follow(followerUser: User, followed: User) {
    const now = new Date()
    await db.insertInto('follows').values({
      id: randomUUID(), follower_actor_id: followerUser.actorId, followed_actor_id: followed.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
  }

  async function setProfileVisibility(user: User, visibility: 'public' | 'followers' | 'private') {
    await db.updateTable('profiles').set({visibility}).where('actor_id', '=', user.actorId).execute()
  }

  async function putThought(user: User, payload: unknown) {
    const res = await authed(user, 'PUT', '/v1/me/thought', payload)
    expect(res.statusCode, res.body).toBe(200)
    return res.json().data.thought
  }
})
