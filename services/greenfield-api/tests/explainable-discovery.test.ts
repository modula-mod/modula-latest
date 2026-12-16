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
  it('defaults to nothing hidden, no swipe gesture and related posts off', () => {
    const defaults = defaultAppPreferences()
    expect(defaults['feed.calm.hideCounts']).toBe(false)
    expect(defaults['feed.calm.hideActions']).toBe(false)
    expect(defaults['feed.swipe.left']).toBe('none')
    expect(defaults['feed.swipe.right']).toBe('none')
    expect(defaults['discovery.relatedPosts']).toBe(false)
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

// Finds 415, 424, 855 and 987 against the real routes: opt-in related
// posts with named reasons, frequent public identity topics, and a
// search explanation whose factors are the SQL score components.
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

  it('related posts are off until asked for, then shared tags order them with reasons', async () => {
    const viewer = await createVerifiedUser(`x415-viewer-${suffix}`, 'Viewer')
    const alpha = await createVerifiedUser(`x415-alpha-${suffix}`, 'Alpha')
    const beta = await createVerifiedUser(`x415-beta-${suffix}`, 'Beta')
    const blockedAuthor = await createVerifiedUser(`x415-blocked-${suffix}`, 'Blocked')
    const tagA = `comet${suffix}`
    const tagB = `harbour${suffix}`
    const source = await createPost(alpha, `Source #${tagA} #${tagB}`)
    const both = await createPost(beta, `Both #${tagA} #${tagB}`)
    const one = await createPost(beta, `Newer but one #${tagA}`)
    const privatePost = await createPost(beta, `Private #${tagA} #${tagB}`, 'private')
    const blockedPost = await createPost(blockedAuthor, `Blocked #${tagA} #${tagB}`)
    const fixture = await createVerifiedUser(`x415-fixture-${suffix}`, 'Fixture')
    const fixturePost = await createPost(fixture, `Fixture #${tagA} #${tagB}`)
    await db.updateTable('greenfield_accounts').set({is_test_account: true} as never).where('account_id', '=', fixture.accountId).execute()
    expect((await authed(viewer, 'POST', `/v1/profiles/${blockedAuthor.profileId}/block`)).statusCode).toBe(200)

    expect((await app.inject({method: 'GET', url: `/v1/posts/${source}/related`})).statusCode).toBe(401)
    const off = await authed(viewer, 'GET', `/v1/posts/${source}/related`)
    expect(off.statusCode, off.body).toBe(200)
    expect(off.json().data).toMatchObject({enabled: false, sourcePostId: source, items: []})
    // Off reads nothing about the post: an unknown id answers the same.
    const offUnknown = await authed(viewer, 'GET', '/v1/posts/does-not-exist/related')
    expect(offUnknown.statusCode).toBe(200)
    expect(offUnknown.json().data.enabled).toBe(false)

    const patched = await authed(viewer, 'PATCH', '/v1/accounts/me/app-preferences', {
      preferences: {
        'discovery.relatedPosts': true,
        'feed.calm.hideCounts': true,
        'feed.swipe.left': 'like',
        'feed.swipe.right': 'save',
      },
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.preferences['feed.calm.hideCounts']).toBe(true)
    expect(patched.json().data.preferences['feed.calm.hideActions']).toBe(false)

    const on = await authed(viewer, 'GET', `/v1/posts/${source}/related`)
    expect(on.statusCode, on.body).toBe(200)
    const data = on.json().data
    expect(data.enabled).toBe(true)
    expect(data.basis).toEqual({
      kind: 'shared-hashtags',
      scope: 'public-feed-posts',
      candidateWindow: 100,
      ordering: 'shared-tag-count-then-newest',
      ads: false,
    })
    // Two shared tags beat newer; private and blocked never appear.
    expect(data.items.map((item: any) => item.post.id)).toEqual([both, one])
    expect(data.items.map((item: any) => item.post.id)).not.toContain(privatePost)
    expect(data.items.map((item: any) => item.post.id)).not.toContain(blockedPost)
    expect(data.items.map((item: any) => item.post.id)).not.toContain(fixturePost)
    expect(data.items[0].reasons).toEqual([{kind: 'shared-hashtags', tags: [tagA, tagB]}])
    expect(data.items[1].reasons).toEqual([{kind: 'shared-hashtags', tags: [tagA]}])

    // A muted topic produces nothing, even riding on an unmuted tag.
    expect((await authed(viewer, 'PUT', `/v1/me/algorithm/topics/${tagB}`, {preference: 'muted'})).statusCode).toBe(200)
    const muted = await authed(viewer, 'GET', `/v1/posts/${source}/related`)
    expect(muted.json().data.items.map((item: any) => item.post.id)).toEqual([one])

    // Unreadable and unknown sources are one 404.
    expect((await authed(viewer, 'GET', `/v1/posts/${privatePost}/related`)).statusCode).toBe(404)
    expect((await authed(viewer, 'GET', '/v1/posts/does-not-exist/related')).statusCode).toBe(404)
    expect((await authed(viewer, 'GET', `/v1/posts/${source}/related?limit=11`)).statusCode).toBe(400)
    expect((await authed(viewer, 'GET', `/v1/posts/${source}/related?limit=two`)).statusCode).toBe(400)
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
