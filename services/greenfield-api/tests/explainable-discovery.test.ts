import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {SearchRepository} from '../src/domains/search/repository.js'
import {defaultAppPreferences, validateAppPreferencePatch} from '../src/settings-v2/preferences.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('find 424 calm and swipe preferences', () => {
  it('defaults to nothing hidden and no swipe gesture', () => {
    const defaults = defaultAppPreferences()
    expect(defaults['feed.calm.hideCounts']).toBe(false)
    expect(defaults['feed.calm.hideActions']).toBe(false)
    expect(defaults['feed.swipe.left']).toBe('none')
    expect(defaults['feed.swipe.right']).toBe('none')
    // Related posts are PR #561's route; no preference here reads nothing.
    expect(defaults).not.toHaveProperty('discovery.relatedPosts')
    expect(() => validateAppPreferencePatch({'discovery.relatedPosts': true})).toThrow(/Unknown preference/)
  })

  it('only offers swipe actions that already exist', () => {
    expect(validateAppPreferencePatch({'feed.swipe.left': 'like', 'feed.swipe.right': 'save'})).toEqual({
      'feed.swipe.left': 'like',
      'feed.swipe.right': 'save',
    })
    // There is no not-interested write path, so the preference cannot name it.
    expect(() => validateAppPreferencePatch({'feed.swipe.left': 'not-interested'})).toThrow(/one of/)
    expect(() => validateAppPreferencePatch({'feed.calm.hideCounts': 'yes'})).toThrow(/true or false/)
  })
})

// Finds 424, 855 and 987 against the real routes: calm and swipe
// preferences, frequent public identity topics, and a search
// explanation whose factors are the SQL score components. Find 415
// related posts are PR #561's single registration, not repeated here.
describeIfDb('explainable discovery', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-explainable-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4057'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4057'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    expect((await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})).statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })

  async function createPost(user: User, text: string, audience: 'public' | 'private' = 'public'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience,
      feed: 'forYou',
      idempotencyKey: `explainable-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  it('calm and swipe preferences persist independently through the real route', async () => {
    const viewer = await createVerifiedUser(`x424-viewer-${suffix}`, 'Calm Viewer')
    const patched = await authed(viewer, 'PATCH', '/v1/accounts/me/app-preferences', {
      preferences: {
        'feed.calm.hideCounts': true,
        'feed.swipe.left': 'like',
        'feed.swipe.right': 'save',
      },
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.preferences['feed.calm.hideCounts']).toBe(true)
    // Independent: hiding counts did not hide the action row.
    expect(patched.json().data.preferences['feed.calm.hideActions']).toBe(false)

    const fetched = await authed(viewer, 'GET', '/v1/accounts/me/app-preferences')
    expect(fetched.statusCode, fetched.body).toBe(200)
    expect(fetched.json().data.preferences).toMatchObject({
      'feed.calm.hideCounts': true,
      'feed.calm.hideActions': false,
      'feed.swipe.left': 'like',
      'feed.swipe.right': 'save',
    })
    expect(fetched.json().data.preferences).not.toHaveProperty('discovery.relatedPosts')
  })

  it('identity topics count distinct public posts only, and say they are not chosen', async () => {
    const person = await createVerifiedUser(`x855-person-${suffix}`, 'Topics Person')
    const viewer = await createVerifiedUser(`x855-viewer-${suffix}`, 'Topics Viewer')
    const native = `ModulaNative${suffix}`
    const other = `quiet${suffix}`
    await createPost(person, `One #${native} and again #${native.toLowerCase()}`)
    await createPost(person, `Two #${native}`)
    await createPost(person, `Private #${native} #${other}`, 'private')
    await createPost(person, `Other #${other}`)

    const res = await app.inject({method: 'GET', url: `/v1/profiles/${person.handle}/topics`})
    expect(res.statusCode, res.body).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const data = res.json().data
    expect(data.basis).toEqual({kind: 'frequent-public-hashtags', chosen: false, scope: 'public-non-deleted-posts'})
    expect(data.items).toHaveLength(2)
    expect(data.items[0]).toMatchObject({tag: native.toLowerCase(), displayTag: native, postCount: 2})
    expect(data.items[0].lastUsedAt).toBeTruthy()
    expect(data.items[1]).toMatchObject({tag: other, postCount: 1})

    expect((await app.inject({method: 'GET', url: `/v1/profiles/nobody-${suffix}/topics`})).statusCode).toBe(404)
    expect((await app.inject({method: 'GET', url: `/v1/profiles/${person.handle}/topics?limit=0`})).statusCode).toBe(400)
    // A block makes the identity indistinguishable from unknown.
    expect((await authed(viewer, 'POST', `/v1/profiles/${person.profileId}/block`)).statusCode).toBe(200)
    expect((await authed(viewer, 'GET', `/v1/profiles/${person.handle}/topics`)).statusCode).toBe(404)
  })

  it('search explanation factors sum to the score, and recent carries none', async () => {
    const author = await createVerifiedUser(`x987-author-${suffix}`, 'Search Author')
    const token = `x987bright${suffix}`
    const tag = `lantern${suffix}`
    const postId = await createPost(author, `${token} bright #${tag}`)
    const now = new Date()
    // Written the way the worker writes it; the live post row above is
    // what the read-time visibility predicates check.
    await new SearchRepository(db).upsertDocument({
      documentId: `post:${postId}`, schemaVersion: '1.0.0', entityType: 'post', entityId: postId, sourceVersion: 1,
      accountId: author.accountId, ownerId: author.actorId, title: `${token} bright`, body: `${token} bright #${tag}`,
      summary: `${token} bright`, keywords: [], tags: [tag], visibility: 'public', status: 'active', language: 'en',
      metadata: {handle: author.handle, kind: 'text', audience: 'public'},
      createdAt: now.toISOString(), updatedAt: now.toISOString(), indexedAt: now.toISOString(),
    })

    const query = encodeURIComponent(`${token} bright`)
    const res = await app.inject({method: 'GET', url: `/v1/search?query=${query}&entityTypes=post,profile&tags=${tag}`})
    expect(res.statusCode, res.body).toBe(200)
    const result = res.json().data.results.find((row: any) => row.entityId === postId)
    expect(result).toBeTruthy()
    const explanation = result.explanation
    expect(explanation.sort).toBe('relevance')
    expect(explanation.ordering).toBe('score-then-updated')
    expect(explanation.matchedTags).toEqual([tag])
    expect(explanation.matchedFields).toEqual(result.matchedFields)
    const kinds = explanation.rankingFactors.map((factor: any) => factor.kind)
    expect(kinds).toContain('text-match')
    expect(kinds).toContain('exact-title')
    expect(kinds).toContain('requested-tags')
    expect(kinds).toContain('result-type')
    // No factor the ranking does not have, and none it did not use here.
    expect(kinds).not.toContain('publisher-trust')
    expect(kinds).not.toContain('exact-handle')
    const total = explanation.rankingFactors.reduce((sum: number, factor: any) => sum + factor.points, 0)
    expect(total).toBeCloseTo(explanation.score, 6)
    expect(explanation.score).toBeCloseTo(result.score, 6)
    expect(explanation.refinements).toContainEqual({kind: 'exact-phrase', exactPhrase: `${token} bright`})
    expect(explanation.refinements).toContainEqual({kind: 'only-type', entityTypes: ['post']})
    expect(explanation.refinements).toContainEqual({kind: 'sort-recent', sort: 'recent'})

    const recent = await app.inject({method: 'GET', url: `/v1/search?query=${query}&entityTypes=post&tags=${tag}&sort=recent`})
    expect(recent.statusCode, recent.body).toBe(200)
    const recentResult = recent.json().data.results.find((row: any) => row.entityId === postId)
    expect(recentResult.explanation).toMatchObject({sort: 'recent', ordering: 'updated-desc', rankingFactors: []})
    expect(recentResult.explanation.score).toBeUndefined()
  })
})
