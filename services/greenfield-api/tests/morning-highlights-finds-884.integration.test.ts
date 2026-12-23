import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {parseHighlightDate, parseHighlightLimit} from '../src/domains/morning-highlights/service.js'
import {uuidv7} from '../src/lib/uuidv7.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('Morning Highlights date and limit parsing (find 884)', () => {
  it('accepts a real calendar date and refuses impossible ones', () => {
    expect(parseHighlightDate('2026-12-16').date).toBe('2026-12-16')
    expect(parseHighlightDate('2026-12-17').dayIndex - parseHighlightDate('2026-12-16').dayIndex).toBe(1)
    expect(() => parseHighlightDate('2026-02-30')).toThrow(/real calendar date/)
    expect(() => parseHighlightDate('16-12-2026')).toThrow(/YYYY-MM-DD/)
  })

  it('bounds the batch size', () => {
    expect(parseHighlightLimit(undefined)).toBe(5)
    expect(parseHighlightLimit(10)).toBe(10)
    expect(() => parseHighlightLimit(0)).toThrow(/between 1 and 10/)
    expect(() => parseHighlightLimit(11)).toThrow(/between 1 and 10/)
    expect(() => parseHighlightLimit(2.5)).toThrow(/between 1 and 10/)
  })
})

describeIfDb('Morning Highlights (find 884)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let owner: Awaited<ReturnType<typeof createVerifiedAccount>>
  let author: Awaited<ReturnType<typeof createVerifiedAccount>>
  let stranger: Awaited<ReturnType<typeof createVerifiedAccount>>
  let priv: Awaited<ReturnType<typeof createVerifiedAccount>>
  let ownerSavedPostIds: string[] = []
  let collectedPostId = ''
  let strangerOnlyPostId = ''

  async function latestMailCode(accountId: string, templateId: string): Promise<string> {
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', templateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error(`No OTP code found for ${templateId}`)
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const verificationCode = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: verificationCode},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    return {accountId, email, handle, accessToken: login.json().data.accessToken as string, actorId: actor.id}
  }

  async function createPost(
    authorActorId: string,
    text: string,
    extra: {audience?: 'public' | 'followers' | 'private'; deletedAt?: Date; moderation?: 'hidden' | 'removed'; communityId?: string} = {},
  ) {
    const id = uuidv7()
    await db.insertInto('posts').values({
      id,
      author_actor_id: authorActorId,
      kind: 'text',
      text,
      feed: 'following',
      audience: extra.audience ?? 'public',
      reply_permission: 'everyone',
      ...(extra.deletedAt ? {deleted_at: extra.deletedAt} : {}),
      ...(extra.moderation ? {community_moderation_state: extra.moderation} : {}),
      ...(extra.communityId ? {community_id: extra.communityId} : {}),
    }).execute()
    return id
  }

  async function save(actorId: string, postId: string, deletedAt: Date | null = null) {
    const id = randomUUID()
    const now = new Date()
    await db.insertInto('post_saves').values({
      id, actor_id: actorId, post_id: postId,
      created_at: now, updated_at: now, deleted_at: deletedAt, version: 1,
    }).execute()
    return id
  }

  const auth = (token: string) => ({authorization: `Bearer ${token}`})
  const getHighlights = (token: string, query = '') =>
    app.inject({method: 'GET', url: `/v1/me/morning-highlights${query}`, headers: auth(token)})
  const setOptIn = (token: string, enabled: boolean) => app.inject({
    method: 'PATCH',
    url: '/v1/accounts/me/app-preferences',
    headers: auth(token),
    payload: {preferences: {'highlights.morning': enabled}},
  })

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4041'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4041'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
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

    owner = await createVerifiedAccount('hl-owner-')
    author = await createVerifiedAccount('hl-author-')
    stranger = await createVerifiedAccount('hl-stranger-')
    priv = await createVerifiedAccount('hl-priv-')

    for (let index = 0; index < 12; index += 1) {
      const postId = await createPost(author.actorId, `Saved line number ${index}`)
      const saveId = await save(owner.actorId, postId)
      ownerSavedPostIds.push(postId)
      if (index === 0) {
        collectedPostId = postId
        const collectionId = randomUUID()
        const now = new Date()
        await db.insertInto('greenfield_saved_collections').values({
          collection_id: collectionId, owner_actor_id: owner.actorId, name: 'Morning lines',
          idempotency_key: null, created_at: now, updated_at: now, deleted_at: null, version: 1,
        }).execute()
        await db.insertInto('greenfield_saved_collection_items').values({
          item_id: randomUUID(), collection_id: collectionId, save_id: saveId, position: 0,
          created_at: now, updated_at: now, deleted_at: null, version: 1,
        }).execute()
      }
    }
    strangerOnlyPostId = await createPost(author.actorId, 'Only the stranger saved this')
    await save(stranger.actorId, strangerOnlyPostId)
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('is off by default: no items and the saves are not even counted', async () => {
    const res = await getHighlights(owner.accessToken, '?date=2026-12-16')
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.enabled).toBe(false)
    expect(data.items).toEqual([])
    expect(data.poolSize).toBeNull()
    expect(data.unavailable).toContain('vaultNotesHighlights')
    expect(data.unavailable).toContain('reviewHistory')
    expect(data.unavailable).toContain('notifications')
  })

  it('requires authentication', async () => {
    const res = await app.inject({method: 'GET', url: '/v1/me/morning-highlights'})
    expect([401, 403]).toContain(res.statusCode)
  })

  it('rotates disjointly: three consecutive days cover twelve saves exactly once', async () => {
    expect((await setOptIn(owner.accessToken, true)).statusCode).toBe(200)
    const days = []
    for (const date of ['2026-12-14', '2026-12-15', '2026-12-16']) {
      const res = await getHighlights(owner.accessToken, `?date=${date}&limit=5`)
      expect(res.statusCode).toBe(200)
      days.push(res.json().data)
    }
    for (const day of days) {
      expect(day.enabled).toBe(true)
      expect(day.poolSize).toBe(12)
      expect(day.poolCapped).toBe(false)
      expect(day.cycleDays).toBe(3)
      expect(day.skippedUnavailable).toBe(0)
      expect(day.selection).toBe('deterministic-disjoint-rotation')
    }
    expect(new Set(days.map(day => day.cycleDay)).size).toBe(3)
    const seen = days.flatMap(day => day.items.map((item: any) => item.postId))
    expect(seen).toHaveLength(12)
    expect(new Set(seen).size).toBe(12)
    expect([...seen].sort()).toEqual([...ownerSavedPostIds].sort())
    expect(seen).not.toContain(strangerOnlyPostId)

    // Same date, same answer; the source and its collection stay reachable.
    const again = await getHighlights(owner.accessToken, '?date=2026-12-14&limit=5')
    expect(again.json().data.items.map((item: any) => item.postId))
      .toEqual(days[0].items.map((item: any) => item.postId))
    const collected = days.flatMap(day => day.items).find((item: any) => item.postId === collectedPostId)
    expect(collected.sourceType).toBe('savedPost')
    expect(collected.collections.map((c: any) => c.name)).toEqual(['Morning lines'])
    expect(collected.post.id).toBe(collectedPostId)
    expect(collected.post.saved).toBe(true)
    expect(typeof collected.savedAt).toBe('string')
  })

  it('re-authorises at read time: private, followers-only, deleted, hidden, blocked and unsaved never surface', async () => {
    const publicPost = await createPost(author.actorId, 'Still public')
    const ownPrivate = await createPost(priv.actorId, 'My own private line', {audience: 'private'})
    const authorPrivate = await createPost(author.actorId, 'Author private line', {audience: 'private'})
    const followersOnly = await createPost(author.actorId, 'Followers only line', {audience: 'followers'})
    const deleted = await createPost(author.actorId, 'Deleted line', {deletedAt: new Date()})
    const communityId = randomUUID()
    await db.insertInto('greenfield_communities').values({
      community_id: communityId, slug: `hl-${communityId.slice(0, 8)}`, owner_actor_id: author.actorId,
      name: 'Highlights test', description: '', category: 'test', visibility: 'public',
      membership_policy: 'open', posting_policy: 'members',
    }).execute()
    const hidden = await createPost(author.actorId, 'Hidden line', {moderation: 'hidden', communityId})
    const blockedPost = await createPost(stranger.actorId, 'Blocked author line')
    const unsaved = await createPost(author.actorId, 'Unsaved line')
    const now = new Date()
    await db.insertInto('blocks').values({
      id: randomUUID(), blocker_actor_id: priv.actorId, blocked_actor_id: stranger.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    for (const postId of [publicPost, ownPrivate, authorPrivate, followersOnly, deleted, hidden, blockedPost]) {
      await save(priv.actorId, postId)
    }
    await save(priv.actorId, unsaved, now)

    expect((await setOptIn(priv.accessToken, true)).statusCode).toBe(200)
    const res = await getHighlights(priv.accessToken, '?date=2026-12-16&limit=10')
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    // Pool: public, own private, author private, followers-only. The last
    // two are refused by the canonical read check and counted, not leaked.
    expect(data.poolSize).toBe(4)
    expect(data.skippedUnavailable).toBe(2)
    expect(data.items.map((item: any) => item.postId).sort()).toEqual([ownPrivate, publicPost].sort())
    expect(JSON.stringify(data)).not.toContain('Author private line')
    expect(JSON.stringify(data)).not.toContain('Blocked author line')
    expect(JSON.stringify(data)).not.toContain('Hidden line')
  })

  it('answers an empty pool honestly and refuses bad input', async () => {
    expect((await setOptIn(author.accessToken, true)).statusCode).toBe(200)
    const empty = await getHighlights(author.accessToken, '?date=2026-12-16')
    expect(empty.statusCode).toBe(200)
    expect(empty.json().data).toMatchObject({enabled: true, poolSize: 0, cycleDays: null, cycleDay: null, items: []})

    expect((await getHighlights(owner.accessToken, '?date=2026-02-30')).statusCode).toBe(400)
    expect((await getHighlights(owner.accessToken, '?limit=11')).statusCode).toBe(400)
    expect((await getHighlights(owner.accessToken, '?limit=0')).statusCode).toBe(400)
  })

  it('turning the preference off stops the highlights again', async () => {
    expect((await setOptIn(owner.accessToken, false)).statusCode).toBe(200)
    const res = await getHighlights(owner.accessToken, '?date=2026-12-16')
    expect(res.json().data).toMatchObject({enabled: false, items: [], poolSize: null})
  })
})
