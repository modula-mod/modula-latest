import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

// Find 210a: GET /v1/posts/:postId/quotes over the existing quote index.
// The leak cases are the point: private, followers-only, blocked, muted,
// deleted and community-hidden quoting posts must never appear, and a
// private/blocked/hidden/missing original must answer one identical 404.
describeIfDb('Quotes list (find 210a)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let registrationIp = 40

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

  it('lists quotes newest first with cursor pagination and the stored count', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`qla${suffix}`.slice(0, 20), `quotes-author-${suffix}@example.com`, 'Quotes Author')
    const quoter = await createVerifiedUser(`qlq${suffix}`.slice(0, 20), `quotes-quoter-${suffix}@example.com`, 'Quotes Quoter')
    const post = await createPost(author, `Quoted original ${suffix}`, 'public')

    const empty = await authed(quoter.accessToken, 'GET', `/v1/posts/${post}/quotes`)
    expect(empty.statusCode, empty.body).toBe(200)
    expect(empty.json().data).toEqual({items: [], hasMore: false, nextCursor: null, quoteCount: 0})

    const first = await quote(quoter, post, `First quote ${suffix}`, 1)
    const second = await quote(quoter, post, `Second quote ${suffix}`, 2)
    const third = await quote(author, post, `Third quote ${suffix}`, 3)

    const page = await authed(quoter.accessToken, 'GET', `/v1/posts/${post}/quotes?limit=2`)
    expect(page.statusCode, page.body).toBe(200)
    const data = page.json().data
    expect(data.items.map((item: any) => item.id)).toEqual([third, second])
    expect(data.items[0].text).toBe(`Third quote ${suffix}`)
    expect(data.items[0].quotedPost?.id).toBe(post)
    expect(data.hasMore).toBe(true)
    expect(data.quoteCount).toBe(3)

    const rest = await authed(quoter.accessToken, 'GET', `/v1/posts/${post}/quotes?limit=2&cursor=${encodeURIComponent(data.nextCursor)}`)
    expect(rest.statusCode, rest.body).toBe(200)
    expect(rest.json().data.items.map((item: any) => item.id)).toEqual([first])
    expect(rest.json().data.hasMore).toBe(false)
    expect(rest.json().data.nextCursor).toBeNull()

    const badCursor = await authed(quoter.accessToken, 'GET', `/v1/posts/${post}/quotes?cursor=not-a-cursor`)
    expect(badCursor.statusCode).toBe(400)
    expect(badCursor.json().error.code).toBe('VALIDATION_FAILED')

    // Authenticated only: even a public original with public quotes is 401
    // signed out, before any lookup (never a public enumeration surface).
    const anon = await app.inject({method: 'GET', url: `/v1/posts/${post}/quotes`})
    expect(anon.statusCode, anon.body).toBe(401)
    expect(anon.json().error.code).toBe('UNAUTHENTICATED')
    const anonMissing = await app.inject({method: 'GET', url: `/v1/posts/${randomUUID()}/quotes`})
    expect(anonMissing.statusCode).toBe(401)
  })

  it('never leaks private, followers-only, blocked, muted, deleted or hidden quotes', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`qsa${suffix}`.slice(0, 20), `quotes-skip-author-${suffix}@example.com`, 'Skip Author')
    const quoter = await createVerifiedUser(`qsq${suffix}`.slice(0, 20), `quotes-skip-quoter-${suffix}@example.com`, 'Skip Quoter')
    const other = await createVerifiedUser(`qso${suffix}`.slice(0, 20), `quotes-skip-other-${suffix}@example.com`, 'Skip Other')
    const viewer = await createVerifiedUser(`qsv${suffix}`.slice(0, 20), `quotes-skip-viewer-${suffix}@example.com`, 'Skip Viewer')
    const post = await createPost(author, `Skip original ${suffix}`, 'public')

    const visible = await quote(quoter, post, `Visible quote ${suffix}`, 1)
    const privateQuote = await quote(quoter, post, `Private quote ${suffix}`, 2)
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', privateQuote).execute()
    const followersQuote = await quote(quoter, post, `Followers quote ${suffix}`, 3)
    await db.updateTable('posts').set({audience: 'followers'}).where('id', '=', followersQuote).execute()
    const hiddenQuote = await quote(quoter, post, `Hidden quote ${suffix}`, 4)
    await moderate(author, suffix, hiddenQuote, 'hidden')
    const deletedQuote = await quote(quoter, post, `Deleted quote ${suffix}`, 5)
    expect((await authed(quoter.accessToken, 'DELETE', `/v1/posts/${deletedQuote}`)).statusCode).toBe(200)
    const otherQuote = await quote(other, post, `Other quote ${suffix}`, 6)

    // Outsider: only the two public quotes; the stored count honestly
    // exceeds the visible list and no placeholder rows stand in.
    const outsider = await authed(viewer.accessToken, 'GET', `/v1/posts/${post}/quotes`)
    expect(outsider.statusCode, outsider.body).toBe(200)
    expect(outsider.json().data.items.map((item: any) => item.id)).toEqual([otherQuote, visible])
    expect(outsider.json().data.quoteCount).toBe(6)
    expect(outsider.body).not.toContain(`Private quote ${suffix}`)
    expect(outsider.body).not.toContain(`Hidden quote ${suffix}`)

    // The quoter still sees their own private/followers quotes, never the hidden one.
    const own = await authed(quoter.accessToken, 'GET', `/v1/posts/${post}/quotes`)
    expect(own.json().data.items.map((item: any) => item.id)).toEqual([otherQuote, followersQuote, privateQuote, visible])

    // Muting the quoter removes their quotes for the muter only.
    expect((await authed(viewer.accessToken, 'POST', `/v1/profiles/${quoter.profileId}/mute`)).statusCode).toBe(200)
    const muted = await authed(viewer.accessToken, 'GET', `/v1/posts/${post}/quotes`)
    expect(muted.json().data.items.map((item: any) => item.id)).toEqual([otherQuote])

    // A block in either direction removes the blocked author's quotes.
    expect((await authed(other.accessToken, 'POST', `/v1/profiles/${viewer.profileId}/block`)).statusCode).toBe(200)
    const blocked = await authed(viewer.accessToken, 'GET', `/v1/posts/${post}/quotes`)
    expect(blocked.json().data.items).toHaveLength(0)
    expect(blocked.json().data.quoteCount).toBe(6)
  })

  it('answers one identical 404 for a missing, unreadable, blocked or hidden original', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`qna${suffix}`.slice(0, 20), `quotes-404-author-${suffix}@example.com`, 'Missing Author')
    const viewer = await createVerifiedUser(`qnv${suffix}`.slice(0, 20), `quotes-404-viewer-${suffix}@example.com`, 'Missing Viewer')
    const closed = await createPost(author, `Closed original ${suffix}`, 'followers')
    const open = await createPost(author, `Open original ${suffix}`, 'public')
    await quote(author, open, `Self quote ${suffix}`, 1)

    for (const id of [randomUUID(), closed]) {
      const res = await authed(viewer.accessToken, 'GET', `/v1/posts/${id}/quotes`)
      expect(res.statusCode).toBe(404)
      expect(res.json().error.code).toBe('NOT_FOUND')
    }
    // The author can open the list on their own followers-only post.
    const own = await authed(author.accessToken, 'GET', `/v1/posts/${closed}/quotes`)
    expect(own.statusCode, own.body).toBe(200)

    await moderate(author, suffix, open, 'removed')
    const hidden = await authed(viewer.accessToken, 'GET', `/v1/posts/${open}/quotes`)
    expect(hidden.statusCode).toBe(404)
    await db.updateTable('posts').set({community_id: null, community_moderation_state: null}).where('id', '=', open).execute()

    expect((await authed(author.accessToken, 'POST', `/v1/profiles/${viewer.profileId}/block`)).statusCode).toBe(200)
    const blocked = await authed(viewer.accessToken, 'GET', `/v1/posts/${open}/quotes`)
    expect(blocked.statusCode).toBe(404)
    expect(blocked.json().error.code).toBe('NOT_FOUND')
  })

  // Review 6312243331 B1: work per request is capped at 6 batches of 50
  // (the profile replies/likes precedent). Blocked/muted authors are
  // excluded in SQL, so their runs consume no batches at all; a
  // policy-invisible run larger than the cap returns an empty page with
  // hasMore true and a frontier cursor, never a faked end, and following
  // the cursor reaches every visible quote with no skip or duplicate.
  it('bounds the scan: muted runs cost nothing, an invisible run past the cap resumes by frontier cursor', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`qba${suffix}`.slice(0, 20), `quotes-bound-author-${suffix}@example.com`, 'Bound Author')
    const viewer = await createVerifiedUser(`qbv${suffix}`.slice(0, 20), `quotes-bound-viewer-${suffix}@example.com`, 'Bound Viewer')
    const noisy = await createVerifiedUser(`qbn${suffix}`.slice(0, 20), `quotes-bound-noisy-${suffix}@example.com`, 'Bound Noisy')
    const closed = await createVerifiedUser(`qbc${suffix}`.slice(0, 20), `quotes-bound-closed-${suffix}@example.com`, 'Bound Closed')

    // 350 newer public quotes by an author the viewer muted (more than the
    // 300-row cap): excluded in SQL, so the first page is the two visible
    // quotes behind them, with a real end of list.
    const mutedPost = await createPost(author, `Muted-run original ${suffix}`, 'public')
    const mutedVisible = await insertQuotes(author, mutedPost, 2, 0, 'public', `Muted-run visible ${suffix}`)
    await insertQuotes(noisy, mutedPost, 350, 10, 'public', `Muted-run noisy ${suffix}`)
    expect((await authed(viewer.accessToken, 'POST', `/v1/profiles/${noisy.profileId}/mute`)).statusCode).toBe(200)
    const muted = await authed(viewer.accessToken, 'GET', `/v1/posts/${mutedPost}/quotes?limit=10`)
    expect(muted.statusCode, muted.body).toBe(200)
    expect(muted.json().data.items.map((item: any) => item.id)).toEqual([...mutedVisible].reverse())
    expect(muted.json().data.hasMore).toBe(false)
    expect(muted.json().data.nextCursor).toBeNull()
    expect(muted.json().data.quoteCount).toBe(352)

    // 320 newer private quotes (policy-invisible, not excluded authors, so
    // they do consume batches) in front of three visible ones: the first
    // request stops at the cap with an empty page, hasMore true and a
    // frontier cursor; following cursors then collects exactly the three.
    const privatePost = await createPost(author, `Private-run original ${suffix}`, 'public')
    const visible = await insertQuotes(author, privatePost, 3, 0, 'public', `Private-run visible ${suffix}`)
    await insertQuotes(closed, privatePost, 320, 10, 'private', `Private-run hidden ${suffix}`)

    const first = await authed(viewer.accessToken, 'GET', `/v1/posts/${privatePost}/quotes?limit=10`)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data.items).toEqual([])
    expect(first.json().data.hasMore).toBe(true)
    expect(first.json().data.nextCursor).toBeTruthy()
    expect(first.body).not.toContain(`Private-run hidden ${suffix}`)

    const collected: string[] = []
    let cursor: string | null = first.json().data.nextCursor
    for (let page = 0; page < 5 && cursor; page += 1) {
      const res = await authed(viewer.accessToken, 'GET', `/v1/posts/${privatePost}/quotes?limit=10&cursor=${encodeURIComponent(cursor)}`)
      expect(res.statusCode, res.body).toBe(200)
      collected.push(...res.json().data.items.map((item: any) => item.id))
      expect(res.body).not.toContain(`Private-run hidden ${suffix}`)
      cursor = res.json().data.hasMore ? res.json().data.nextCursor : null
      if (!res.json().data.hasMore) expect(res.json().data.nextCursor).toBeNull()
    }
    expect(cursor).toBeNull()
    expect(collected).toEqual([...visible].reverse())
    expect(new Set(collected).size).toBe(collected.length)
  })

  async function createPost(author: TestUser, text: string, audience: 'public' | 'followers'): Promise<string> {
    const created = await authed(author.accessToken, 'POST', '/v1/posts', {
      text, audience, feed: 'following', idempotencyKey: `quotes-${randomUUID()}`,
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id as string
  }

  async function quote(quoter: TestUser, postId: string, commentary: string, order: number): Promise<string> {
    const created = await authed(quoter.accessToken, 'POST', `/v1/posts/${postId}/quote`, {commentary})
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().data.postId as string
    // Distinct link times so newest-first never rides on a UUID tie-break.
    const at = new Date(Date.UTC(2026, 11, 1, 0, order, 0))
    await db.updateTable('greenfield_quote_posts').set({created_at: at}).where('post_id', '=', id).execute()
    return id
  }

  // Bulk quote fixtures in the exact row shape createQuote writes (the
  // bounded-scan runs need hundreds; hundreds of route calls would only
  // test the rate of the fixture). Distinct second-spaced link times,
  // ascending with the returned ids; the stored counter is kept honest.
  async function insertQuotes(quoter: TestUser, postId: string, count: number, startOrder: number, audience: 'public' | 'private', label: string): Promise<string[]> {
    const ids: string[] = []
    for (let offset = 0; offset < count; offset += 100) {
      const chunk = Array.from({length: Math.min(100, count - offset)}, (_, index) => {
        const order = startOrder + offset + index
        return {id: randomUUID(), at: new Date(Date.UTC(2026, 10, 1, 0, 0, order)), order}
      })
      await db.insertInto('posts').values(chunk.map(({id, at, order}) => ({
        id, author_actor_id: quoter.actorId, kind: 'text', text: `${label} ${order}`, feed: 'following', audience,
        reply_permission: 'everyone', idempotency_key: null, link_domain: null, link_title: null, link_description: null,
        link_image: null, module_name: null, module_action_label: null, module_status: null, glow_colour: null,
        like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0, edited_at: null,
        edit_count: 0, created_at: at, updated_at: at, deleted_at: null, version: 1,
      }))).execute()
      await db.insertInto('greenfield_quote_posts').values(chunk.map(({id, at, order}) => ({
        post_id: id, quoted_post_id: postId, commentary: `${label} ${order}`, created_at: at,
      }))).execute()
      ids.push(...chunk.map(entry => entry.id))
    }
    const counter = await db.selectFrom('posts').select('quote_count').where('id', '=', postId).executeTakeFirstOrThrow()
    await db.updateTable('posts').set({quote_count: counter.quote_count + count}).where('id', '=', postId).execute()
    return ids
  }

  // The posts CHECK ties a moderation state to a real community, so hidden
  // fixtures live in one (created through the real route), not a bare flag.
  async function moderate(owner: TestUser, suffix: string, postId: string, state: 'hidden' | 'removed') {
    const slug = `quotes-${suffix}-${randomUUID().slice(0, 8)}`
    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug, name: 'Quotes QA', description: '', category: 'Technology',
      visibility: 'public', membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    await db.updateTable('posts')
      .set({community_id: created.json().data.community.id as string, community_moderation_state: state})
      .where('id', '=', postId).execute()
  }

  async function createVerifiedUser(handle: string, email: string, displayName: string): Promise<TestUser> {
    const password = `Quotes-${handle}-password`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      remoteAddress: `198.18.0.${registrationIp++}`,
      payload: {email, password, handle, displayName, acceptedTerms: true},
    })
    expect(register.statusCode).toBe(201)
    const verificationToken = register.json().data.verificationToken
    expect(verificationToken).toBeTruthy()
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.id as actor_id', 'profiles.id as profile_id'])
      .where('actors.account_id', '=', me.json().data.accountId)
      .executeTakeFirstOrThrow()
    return {accountId: me.json().data.accountId as string, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken: accessToken as string}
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
  process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
  process.env.MODULA_API_HOST = '127.0.0.1'
  process.env.MODULA_API_PORT = '4027'
  process.env.MODULA_PUBLIC_API_URL = process.env.MODULA_PUBLIC_API_URL ?? 'http://127.0.0.1:4022'
  process.env.MODULA_ALLOWED_ORIGINS = process.env.MODULA_ALLOWED_ORIGINS ?? 'http://127.0.0.1:4174,http://localhost:4174'
  process.env.MODULA_DATABASE_URL = databaseUrl!
  process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
  process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
  process.env.MODULA_REGISTRATION_MODE = 'open'
  delete process.env.MODULA_REGISTRATION_INVITE_CODES
  process.env.MODULA_INVITE_ONLY = 'false'
  process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
}
