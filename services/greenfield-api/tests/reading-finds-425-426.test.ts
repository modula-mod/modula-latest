import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {extractPostLinks} from '../src/domains/reading/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

type TestUser = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

describe('extractPostLinks (find 425)', () => {
  it('keeps written http and https links in order, deduplicated, punctuation trimmed', () => {
    const {links, truncated} = extractPostLinks(
      'Read https://example.com/story?a=1#part-two, then (https://example.org/a_(b)) ' +
      'and https://example.com/story?a=1#part-two again. Plain http://example.net/x. ' +
      'Bare example.com is prose, javascript:alert(1) is not a link.',
    )
    expect(truncated).toBe(false)
    expect(links).toEqual([
      {url: 'https://example.com/story?a=1#part-two', domain: 'example.com'},
      {url: 'https://example.org/a_(b)', domain: 'example.org'},
      {url: 'http://example.net/x', domain: 'example.net'},
    ])
  })

  it('leaves out credentials, non-standard ports and local addresses, and says when it truncates', () => {
    expect(extractPostLinks(
      'https://user:secret@example.com/ https://example.com:8443/ http://localhost/admin ' +
      'http://127.0.0.1/ https://thing.internal/ https://nodot/',
    ).links).toEqual([])
    const many = Array.from({length: 25}, (_, index) => `https://example.com/${index}`).join(' ')
    const cut = extractPostLinks(many)
    expect(cut.links).toHaveLength(20)
    expect(cut.truncated).toBe(true)
    expect(extractPostLinks('no links here')).toEqual({links: [], truncated: false})
  })

  it('trims only unbalanced closing brackets, of every kind, through punctuation', () => {
    expect(extractPostLinks(
      '(https://example.com/a(b)) [https://example.org/a[b]] ' +
      '{https://example.net/a{b}}. https://example.com/plain).). ' +
      'https://example.com/nested(b)] https://example.com/open(',
    ).links).toEqual([
      {url: 'https://example.com/a(b)', domain: 'example.com'},
      {url: 'https://example.org/a[b]', domain: 'example.org'},
      {url: 'https://example.net/a%7Bb%7D', domain: 'example.net'},
      {url: 'https://example.com/plain', domain: 'example.com'},
      {url: 'https://example.com/nested(b)', domain: 'example.com'},
      {url: 'https://example.com/open(', domain: 'example.com'},
    ])
  })

  it('stays linear on an article-length closing-bracket run and keeps the valid link', () => {
    // An article stores its plain body text as the post text, up to
    // 100,000 characters, and one whitespace-free candidate can be
    // nearly all of it. Recounting brackets per trimmed character took
    // 411 ms at 9,992 characters when this was reviewed, so the full
    // size was tens of seconds of blocked event loop; the bound here is
    // generous for a loaded machine and still far below that.
    const link = 'https://example.com/story'
    const text = link + ')'.repeat(100000 - link.length)
    expect(text).toHaveLength(100000)
    const started = performance.now()
    const result = extractPostLinks(text)
    expect(performance.now() - started).toBeLessThan(2000)
    expect(result).toEqual({links: [{url: link, domain: 'example.com'}], truncated: false})
    // Every bracket kind and punctuation interleaved, still one link.
    expect(extractPostLinks('https://example.org/mixed' + ']).}'.repeat(10000)).links)
      .toEqual([{url: 'https://example.org/mixed', domain: 'example.org'}])
    // Trimming happens before the length cap, so a link exactly at the
    // 2048 characters normaliseUrl accepts survives a bracket run.
    const base = 'https://example.com/'
    const longest = base + 'a'.repeat(2048 - base.length)
    expect(extractPostLinks(longest + ')'.repeat(1000)).links)
      .toEqual([{url: longest, domain: 'example.com'}])
    // Still over the cap after trimming: left out, and scanning goes on.
    expect(extractPostLinks(
      'https://example.net/' + 'a'.repeat(5000) + ')'.repeat(5000) + ' https://example.com/after',
    ).links).toEqual([{url: 'https://example.com/after', domain: 'example.com'}])
  })

  it('scans an article-length text and finds a plain URL written in the body', () => {
    const link = 'https://example.com/at-the-end'
    const text = 'reading '.repeat(12500).slice(0, 100000 - link.length - 1) + ' ' + link
    expect(text).toHaveLength(100000)
    expect(extractPostLinks(text)).toEqual({links: [{url: link, domain: 'example.com'}], truncated: false})
  })
})

// Finds 425 and 426. The leak cases are the point: a link context must
// never confirm a private, blocked, hidden or deleted post, and private
// History must show only the caller's own saves and likes, re-authorised
// live, with Watching and Reading honestly unavailable.
describeIfDb('Link context and private History (finds 425, 426)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let registrationIp = 90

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

  it('returns server-extracted links with the originating post, and one 404 for anything unreadable', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`rla${suffix}`.slice(0, 20), `reading-author-${suffix}@example.com`, 'Reading Author')
    const viewer = await createVerifiedUser(`rlv${suffix}`.slice(0, 20), `reading-viewer-${suffix}@example.com`, 'Reading Viewer')
    const post = await createPost(author, `Worth reading ${suffix} https://example.com/story#middle and https://example.org/notes.`, 'public')
    expect((await authed(viewer.accessToken, 'POST', `/v1/posts/${post}/save`)).statusCode).toBe(200)

    const res = await authed(viewer.accessToken, 'GET', `/v1/posts/${post}/link-context`)
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.links).toEqual([
      {url: 'https://example.com/story#middle', domain: 'example.com'},
      {url: 'https://example.org/notes', domain: 'example.org'},
    ])
    expect(data.truncated).toBe(false)
    expect(data.provenance.source).toBe('post-text')
    expect(data.provenance.postId).toBe(post)
    expect(data.post.id).toBe(post)
    expect(data.post.saved).toBe(true)
    expect(data.post.author.handle).toContain(author.handle)

    const plain = await createPost(author, `No links ${suffix}`, 'public')
    const empty = await authed(viewer.accessToken, 'GET', `/v1/posts/${plain}/link-context`)
    expect(empty.statusCode, empty.body).toBe(200)
    expect(empty.json().data.links).toEqual([])

    // Authenticated only, before any lookup.
    expect((await app.inject({method: 'GET', url: `/v1/posts/${post}/link-context`})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: `/v1/posts/${randomUUID()}/link-context`})).statusCode).toBe(401)

    // A hidden quoted post is dropped from the context, not repeated.
    const quoted = await createPost(author, `Quoted secret ${suffix} https://example.com/secret`, 'public')
    const quoteRes = await authed(viewer.accessToken, 'POST', `/v1/posts/${quoted}/quote`, {commentary: `Look ${suffix} https://example.net/mine`})
    expect(quoteRes.statusCode, quoteRes.body).toBe(201)
    const quoteId = quoteRes.json().data.postId as string
    await moderate(author, suffix, quoted, 'hidden')
    const quoteContext = await authed(viewer.accessToken, 'GET', `/v1/posts/${quoteId}/link-context`)
    expect(quoteContext.statusCode, quoteContext.body).toBe(200)
    expect(quoteContext.json().data.post.quotedPost).toBeNull()
    expect(quoteContext.body).not.toContain('example.com/secret')

    const closed = await createPost(author, `Closed ${suffix} https://example.com/closed`, 'followers')
    const gone = await createPost(author, `Gone ${suffix} https://example.com/gone`, 'public')
    expect((await authed(author.accessToken, 'DELETE', `/v1/posts/${gone}`)).statusCode).toBe(200)
    for (const id of [randomUUID(), closed, gone, quoted]) {
      const missing = await authed(viewer.accessToken, 'GET', `/v1/posts/${id}/link-context`)
      expect(missing.statusCode, missing.body).toBe(404)
      expect(missing.json().error.code).toBe('NOT_FOUND')
      expect(missing.body).not.toContain(suffix)
    }
    // The author still opens their own followers-only post.
    expect((await authed(author.accessToken, 'GET', `/v1/posts/${closed}/link-context`)).statusCode).toBe(200)

    // A block placed after the card was loaded closes the context too.
    expect((await authed(author.accessToken, 'POST', `/v1/profiles/${viewer.profileId}/block`)).statusCode).toBe(200)
    const blocked = await authed(viewer.accessToken, 'GET', `/v1/posts/${post}/link-context`)
    expect(blocked.statusCode).toBe(404)
    expect(blocked.body).not.toContain('example.com/story')
  })

  it('lists only the caller own saves and likes, paginated, with watching and reading unavailable', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`rha${suffix}`.slice(0, 20), `history-author-${suffix}@example.com`, 'History Author')
    const other = await createVerifiedUser(`rho${suffix}`.slice(0, 20), `history-other-${suffix}@example.com`, 'History Other')
    const viewer = await createVerifiedUser(`rhv${suffix}`.slice(0, 20), `history-viewer-${suffix}@example.com`, 'History Viewer')
    const stranger = await createVerifiedUser(`rhs${suffix}`.slice(0, 20), `history-stranger-${suffix}@example.com`, 'History Stranger')

    const first = await createPost(author, `First ${suffix}`, 'public')
    const second = await createPost(author, `Second ${suffix}`, 'public')
    const third = await createPost(author, `Third ${suffix}`, 'public')
    const fromOther = await createPost(other, `Other ${suffix}`, 'public')
    for (const [index, id] of [first, second, third, fromOther].entries()) {
      expect((await authed(viewer.accessToken, 'POST', `/v1/posts/${id}/save`)).statusCode).toBe(200)
      await db.updateTable('post_saves').set({created_at: new Date(Date.UTC(2026, 11, 2, 0, index, 0))})
        .where('actor_id', '=', viewer.actorId).where('post_id', '=', id).execute()
    }
    for (const [index, id] of [second, third].entries()) {
      expect((await authed(viewer.accessToken, 'POST', `/v1/posts/${id}/like`)).statusCode).toBe(200)
      await db.updateTable('greenfield_reactions').set({created_at: new Date(Date.UTC(2026, 11, 3, 0, index, 0))})
        .where('actor_id', '=', viewer.actorId).where('post_id', '=', id).execute()
    }

    const page = await authed(viewer.accessToken, 'GET', '/v1/me/history?section=saved&limit=2')
    expect(page.statusCode, page.body).toBe(200)
    const data = page.json().data
    expect(data.section).toBe('saved')
    expect(data.available).toBe(true)
    expect(data.items.map((item: any) => item.post.id)).toEqual([fromOther, third])
    expect(data.items[0].historyAt).toBe(new Date(Date.UTC(2026, 11, 2, 0, 3, 0)).toISOString())
    expect(data.hasMore).toBe(true)
    expect(data.sections.watching.available).toBe(false)
    expect(data.sections.reading.available).toBe(false)
    const rest = await authed(viewer.accessToken, 'GET', `/v1/me/history?section=saved&limit=2&cursor=${encodeURIComponent(data.nextCursor)}`)
    expect(rest.json().data.items.map((item: any) => item.post.id)).toEqual([second, first])
    expect(rest.json().data.hasMore).toBe(false)
    expect(rest.json().data.nextCursor).toBeNull()

    // Default section is saved; liked is the canonical like rows.
    expect((await authed(viewer.accessToken, 'GET', '/v1/me/history')).json().data.section).toBe('saved')
    const liked = await authed(viewer.accessToken, 'GET', '/v1/me/history?section=liked')
    expect(liked.json().data.items.map((item: any) => item.post.id)).toEqual([third, second])

    // Nobody else sees any of it, and signed out is 401.
    expect((await authed(stranger.accessToken, 'GET', '/v1/me/history?section=saved')).json().data.items).toEqual([])
    expect((await app.inject({method: 'GET', url: '/v1/me/history'})).statusCode).toBe(401)

    // Unavailable sections say so; cursors belong to their section.
    for (const section of ['watching', 'reading']) {
      const res = await authed(viewer.accessToken, 'GET', `/v1/me/history?section=${section}`)
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json().data.available).toBe(false)
      expect(res.json().data.items).toEqual([])
      expect(res.json().data.reason).toContain('does not record')
    }
    expect((await authed(viewer.accessToken, 'GET', '/v1/me/history?section=watching&cursor=x')).statusCode).toBe(400)
    expect((await authed(viewer.accessToken, 'GET', `/v1/me/history?section=liked&cursor=${encodeURIComponent(data.nextCursor)}`)).statusCode).toBe(400)
    expect((await authed(viewer.accessToken, 'GET', '/v1/me/history?cursor=not-a-cursor')).statusCode).toBe(400)

    // Per-item removal is the existing unsave and unlike routes.
    const spare = await createPost(author, `Spare ${suffix}`, 'public')
    expect((await authed(viewer.accessToken, 'POST', `/v1/posts/${spare}/save`)).statusCode).toBe(200)
    expect((await authed(viewer.accessToken, 'POST', `/v1/posts/${spare}/like`)).statusCode).toBe(200)
    expect((await authed(viewer.accessToken, 'DELETE', `/v1/posts/${spare}/save`)).statusCode).toBe(200)
    expect((await authed(viewer.accessToken, 'DELETE', `/v1/posts/${spare}/like`)).statusCode).toBe(200)
    expect((await authed(viewer.accessToken, 'GET', '/v1/me/history?section=saved')).body).not.toContain(spare)
    expect((await authed(viewer.accessToken, 'GET', '/v1/me/history?section=liked')).body).not.toContain(spare)

    // Re-authorised live: made private, hidden and deleted posts drop
    // out of both sections, then a mute and a block close the rest.
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', third).execute()
    await moderate(author, suffix, second, 'hidden')
    expect((await authed(author.accessToken, 'DELETE', `/v1/posts/${first}`)).statusCode).toBe(200)
    const shrunk = await authed(viewer.accessToken, 'GET', '/v1/me/history?section=saved')
    expect(shrunk.json().data.items.map((item: any) => item.post.id)).toEqual([fromOther])
    expect(shrunk.body).not.toContain(`Third ${suffix}`)
    expect((await authed(viewer.accessToken, 'GET', '/v1/me/history?section=liked')).json().data.items).toEqual([])

    const blockerPost = await createPost(stranger, `Blocker ${suffix}`, 'public')
    expect((await authed(viewer.accessToken, 'POST', `/v1/posts/${blockerPost}/save`)).statusCode).toBe(200)
    expect((await authed(viewer.accessToken, 'POST', `/v1/profiles/${other.profileId}/mute`)).statusCode).toBe(200)
    expect((await authed(stranger.accessToken, 'POST', `/v1/profiles/${viewer.profileId}/block`)).statusCode).toBe(200)
    expect((await authed(viewer.accessToken, 'GET', '/v1/me/history?section=saved')).json().data.items).toEqual([])
  })

  it('bounds the scan: an invisible run past the cap resumes by frontier cursor, never a faked end', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const author = await createVerifiedUser(`rba${suffix}`.slice(0, 20), `history-bound-author-${suffix}@example.com`, 'Bound Author')
    const viewer = await createVerifiedUser(`rbv${suffix}`.slice(0, 20), `history-bound-viewer-${suffix}@example.com`, 'Bound Viewer')
    const visible = await insertSaved(author, viewer, 2, 0, 'public', `Bound visible ${suffix}`)
    await insertSaved(author, viewer, 320, 10, 'private', `Bound hidden ${suffix}`)

    const first = await authed(viewer.accessToken, 'GET', '/v1/me/history?section=saved&limit=10')
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data.items).toEqual([])
    expect(first.json().data.hasMore).toBe(true)
    expect(first.json().data.nextCursor).toBeTruthy()
    expect(first.body).not.toContain(`Bound hidden ${suffix}`)

    const collected: string[] = []
    let cursor: string | null = first.json().data.nextCursor
    for (let page = 0; page < 5 && cursor; page += 1) {
      const res = await authed(viewer.accessToken, 'GET', `/v1/me/history?section=saved&limit=10&cursor=${encodeURIComponent(cursor)}`)
      expect(res.statusCode, res.body).toBe(200)
      collected.push(...res.json().data.items.map((item: any) => item.post.id))
      expect(res.body).not.toContain(`Bound hidden ${suffix}`)
      cursor = res.json().data.hasMore ? res.json().data.nextCursor : null
      if (!res.json().data.hasMore) expect(res.json().data.nextCursor).toBeNull()
    }
    expect(cursor).toBeNull()
    expect(collected).toEqual([...visible].reverse())
  })

  async function createPost(author: TestUser, text: string, audience: 'public' | 'followers'): Promise<string> {
    const created = await authed(author.accessToken, 'POST', '/v1/posts', {
      text, audience, feed: 'following', idempotencyKey: `reading-${randomUUID()}`,
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id as string
  }

  // Bulk saved fixtures in the row shapes the post and save paths write
  // (the bounded-scan run needs hundreds). Distinct second-spaced save
  // times, ascending with the returned ids.
  async function insertSaved(author: TestUser, viewer: TestUser, count: number, startOrder: number, audience: 'public' | 'private', label: string): Promise<string[]> {
    const ids: string[] = []
    for (let offset = 0; offset < count; offset += 100) {
      const chunk = Array.from({length: Math.min(100, count - offset)}, (_, index) => {
        const order = startOrder + offset + index
        return {id: randomUUID(), at: new Date(Date.UTC(2026, 10, 2, 0, 0, order)), order}
      })
      await db.insertInto('posts').values(chunk.map(({id, at, order}) => ({
        id, author_actor_id: author.actorId, kind: 'text', text: `${label} ${order}`, feed: 'following', audience,
        reply_permission: 'everyone', idempotency_key: null, link_domain: null, link_title: null, link_description: null,
        link_image: null, module_name: null, module_action_label: null, module_status: null, glow_colour: null,
        like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0, edited_at: null,
        edit_count: 0, created_at: at, updated_at: at, deleted_at: null, version: 1,
      }))).execute()
      await db.insertInto('post_saves').values(chunk.map(({id, at}) => ({
        id: randomUUID(), actor_id: viewer.actorId, post_id: id, created_at: at, updated_at: at, deleted_at: null, version: 1,
      }))).execute()
      ids.push(...chunk.map(entry => entry.id))
    }
    return ids
  }

  // The posts CHECK ties a moderation state to a real community, so
  // hidden fixtures live in one, not a bare flag.
  async function moderate(owner: TestUser, suffix: string, postId: string, state: 'hidden' | 'removed') {
    const slug = `reading-${suffix}-${randomUUID().slice(0, 8)}`
    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug, name: 'Reading QA', description: '', category: 'Technology',
      visibility: 'public', membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    await db.updateTable('posts')
      .set({community_id: created.json().data.community.id as string, community_moderation_state: state})
      .where('id', '=', postId).execute()
  }

  async function createVerifiedUser(handle: string, email: string, displayName: string): Promise<TestUser> {
    const password = `Reading-${handle}-password`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      remoteAddress: `198.18.0.${registrationIp++}`,
      payload: {email, password, handle, displayName, acceptedTerms: true},
    })
    expect(register.statusCode, register.body).toBe(201)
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
  process.env.MODULA_API_PORT = '4031'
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
