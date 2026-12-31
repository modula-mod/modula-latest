import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Find 415: related posts after the thread ends -- shared hashtags only,
// reasons named, audience/block/mute/test-account rules, no backfill.
describeIfDb('Related posts (find 415)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-x415-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4051'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4051'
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
    const config = loadConfig()
    const created = await createServer(config)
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
    expect(register.statusCode).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode).toBe(200)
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

  const anon = (method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, ...(payload === undefined ? {} : {payload})})

  async function createPost(user: User, text: string, feedMode: 'following' | 'forYou' | 'modules' = 'forYou'): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: feedMode,
      idempotencyKey: `x415-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  const related = async (user: User | null, postId: string, query = '') => {
    const res = user ? await authed(user, 'GET', `/v1/posts/${postId}/related${query}`) : await anon('GET', `/v1/posts/${postId}/related${query}`)
    return res
  }

  it('ranks by shared-tag count then newest, names the reason, exact tokens only', async () => {
    const a = await createVerifiedUser(`x415-a-${suffix}`, 'Rel A')
    const b = await createVerifiedUser(`x415-b-${suffix}`, 'Rel B')
    const one = `alpha${suffix}`
    const two = `beta${suffix}`
    const source = await createPost(a, `Source #${one} #${two}`)
    const olderOne = await createPost(b, `Older #${one}`)
    const both = await createPost(b, `Both #${two} #${one}`)
    const newerOne = await createPost(b, `Newer #${one}`)
    await createPost(b, `Prefix only #${one}extra`)
    await createPost(b, 'No tags at all')
    const priv = await createPost(b, `Private #${one} #${two}`)
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', priv).execute()
    const gone = await createPost(b, `Deleted #${one} #${two}`)
    await db.updateTable('posts').set({deleted_at: new Date()}).where('id', '=', gone).execute()
    await createPost(b, `Module post #${one} #${two}`, 'modules')

    const res = await related(null, source)
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.items.map((i: any) => i.post.id)).toEqual([both, newerOne, olderOne])
    expect(data.items[0].sharedHashtags).toEqual([one, two])
    expect(data.items[1].sharedHashtags).toEqual([one])
    expect(data.basis).toMatchObject({kind: 'shared_hashtags', tagsUsed: [one, two], candidateWindow: 200, ranking: 'shared_tag_count_then_newest'})
    expect(data.items.map((i: any) => i.post.id)).not.toContain(source)

    const limited = await related(null, source, '?limit=1')
    expect(limited.json().data.items).toHaveLength(1)
    for (const bad of ['?limit=0', '?limit=11', '?limit=abc', '?limit=1.5']) {
      expect((await related(null, source, bad)).statusCode, bad).toBe(400)
    }
  })

  it('honours blocks and mutes for the viewer, and never shows test accounts', async () => {
    const viewer = await createVerifiedUser(`x415-v-${suffix}`, 'Rel Viewer')
    const blockedUser = await createVerifiedUser(`x415-blk-${suffix}`, 'Rel Blocked')
    const mutedUser = await createVerifiedUser(`x415-mut-${suffix}`, 'Rel Muted')
    const testUser = await createVerifiedUser(`x415-tst-${suffix}`, 'Rel Test')
    const tag = `gamma${suffix}`
    const source = await createPost(viewer, `Source #${tag}`)
    const keep = await createPost(viewer, `Mine again #${tag}`)
    await createPost(blockedUser, `Blocked #${tag}`)
    await createPost(mutedUser, `Muted #${tag}`)
    await createPost(testUser, `Fixture #${tag}`)
    await db.updateTable('greenfield_accounts').set({is_test_account: true}).where('account_id', '=', testUser.accountId).execute()
    expect((await authed(viewer, 'POST', `/v1/profiles/${blockedUser.profileId}/block`)).statusCode).toBe(200)
    expect((await authed(viewer, 'POST', `/v1/profiles/${mutedUser.profileId}/mute`)).statusCode).toBe(200)

    const res = await related(viewer, source)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data.items.map((i: any) => i.post.id)).toEqual([keep])
    // An anonymous viewer has no blocks, but test accounts still never appear.
    const anonRes = await related(null, source)
    expect(anonRes.json().data.items).toHaveLength(3)
  })

  it('an unreadable or missing source is a plain 404, its tags seed nothing', async () => {
    const a = await createVerifiedUser(`x415-p-${suffix}`, 'Rel Private')
    const tag = `delta${suffix}`
    const source = await createPost(a, `Secret #${tag}`)
    await createPost(a, `Public #${tag}`)
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', source).execute()
    expect((await related(null, source)).statusCode).toBe(404)
    expect((await related(null, `missing-${suffix}`)).statusCode).toBe(404)
    // The author may still read their own post, so their rail works.
    const own = await related(a, source)
    expect(own.statusCode, own.body).toBe(200)
    expect(own.json().data.items).toHaveLength(1)
  })

  it('no hashtags or no matches is an honest empty rail, never a popular backfill', async () => {
    const a = await createVerifiedUser(`x415-e-${suffix}`, 'Rel Empty')
    const plain = await createPost(a, 'Plain words only')
    const lonely = await createPost(a, `Alone #lonely${suffix}`)
    const plainRes = await related(null, plain)
    expect(plainRes.json().data).toMatchObject({items: [], basis: {tagsUsed: [], emptyReason: 'source_has_no_hashtags'}})
    const lonelyRes = await related(null, lonely)
    expect(lonelyRes.json().data.items).toEqual([])
    expect(lonelyRes.json().data.basis.emptyReason).toBe('no_related_public_posts')
  })
})
