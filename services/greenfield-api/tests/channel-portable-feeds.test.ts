import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {escapeXml, parseOpml} from '../src/domains/channels/portable-feeds.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('OPML parser (find 990)', () => {
  it('reads quoted outlines, decodes entities and ignores folders', () => {
    const outlines = parseOpml(`<?xml version="1.0"?><opml version="2.0"><body>
      <outline text="Folder"><outline text="Fish &amp; Chips" xmlUrl="https://example.com/a.xml"/></outline>
      <outline title='Single' xmlUrl='https://example.com/b.xml'/>
    </body></opml>`)
    expect(outlines).toEqual([
      {title: 'Fish & Chips', xmlUrl: 'https://example.com/a.xml'},
      {title: 'Single', xmlUrl: 'https://example.com/b.xml'},
    ])
  })

  it('does not read outlines inside XML comments', () => {
    const outlines = parseOpml(`<opml version="2.0"><body>
      <!-- <outline text="Gone" xmlUrl="https://example.com/gone.xml"/> -->
      <outline text="Kept" xmlUrl="https://example.com/kept.xml"/>
      <!-- unterminated <outline text="Also gone" xmlUrl="https://example.com/also.xml"/>
    </body></opml>`)
    expect(outlines).toEqual([{title: 'Kept', xmlUrl: 'https://example.com/kept.xml'}])
  })

  it('refuses DOCTYPE, ENTITY, non-OPML and oversized documents', () => {
    expect(() => parseOpml('<!DOCTYPE opml [<!ENTITY x "y">]><opml></opml>')).toThrow(/DOCTYPE/)
    expect(() => parseOpml('<html></html>')).toThrow(/OPML/)
    expect(() => parseOpml(`<opml>${'x'.repeat(262_145)}</opml>`)).toThrow(/at most/)
    expect(() => parseOpml('')).toThrow(/non-empty/)
  })

  it('escapes markup and drops XML-invalid control characters', () => {
    expect(escapeXml(`<a href="x">&'\u0001</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;')
  })
})

describeIfDb('Channel portable feeds and background delta (finds 990, 579)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const api = 'http://127.0.0.1:4077'

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-portable-feeds-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4077'
    process.env.MODULA_PUBLIC_API_URL = api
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

  type User = {accountId: string; actorId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const profile = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: profile.id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: method as never, url,
      headers: {authorization: `Bearer ${user.accessToken}`, ...headers},
      ...(payload === undefined ? {} : {payload}),
    })

  async function makeChannel(user: User, title: string): Promise<string> {
    const created = await authed(user, 'POST', '/v1/channels', {title})
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id
  }

  async function post(user: User, channelId: string, text: string): Promise<string> {
    const created = await authed(user, 'POST', `/v1/channels/${channelId}/messages`, {kind: 'text', text})
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.id
  }

  const feedUrl = (id: string) => `${api}/v1/channels/${id}/feed.atom`
  const opmlOf = (urls: string[]) =>
    `<?xml version="1.0"?><opml version="2.0"><body>${urls.map(url => `<outline text="x" xmlUrl="${url}"/>`).join('')}</body></opml>`

  it('serves a public Atom feed with escaping, ETag/304, and deleted content gone', async () => {
    const owner = await createVerifiedUser(`pf-owner-${suffix}`, 'Feed Owner')
    const channelId = await makeChannel(owner, 'News <&> notes')
    const keep = await post(owner, channelId, 'Hello <script>alert(1)</script> & welcome')
    const gone = await post(owner, channelId, 'Delete me')
    const deleted = await authed(owner, 'DELETE', `/v1/channels/${channelId}/messages/${gone}`)
    expect([200, 204]).toContain(deleted.statusCode)

    const feed = await app.inject({method: 'GET', url: `/v1/channels/${channelId}/feed.atom`})
    expect(feed.statusCode).toBe(200)
    expect(feed.headers['content-type']).toContain('application/atom+xml')
    expect(feed.body).toContain('News &lt;&amp;&gt; notes')
    expect(feed.body).toContain('&lt;script&gt;')
    expect(feed.body).not.toContain('<script>')
    expect(feed.body).toContain(keep)
    expect(feed.body).not.toContain('Delete me')
    expect(feed.body).toContain(feedUrl(channelId))

    const etag = feed.headers.etag as string
    expect(etag).toBeTruthy()
    const cached = await app.inject({method: 'GET', url: `/v1/channels/${channelId}/feed.atom`, headers: {'if-none-match': etag}})
    expect(cached.statusCode).toBe(304)
    // RFC 9110 forms: star, a list, and a weak validator all match.
    for (const header of ['*', `"someone-else", ${etag}`, `W/${etag}`]) {
      const revalidated = await app.inject({method: 'GET', url: `/v1/channels/${channelId}/feed.atom`, headers: {'if-none-match': header}})
      expect(revalidated.statusCode, header).toBe(304)
    }
    // No freshness lifetime for a shared cache to keep deleted content in.
    expect(feed.headers['cache-control']).toBe('public, no-cache')

    // Feed updated advances for a deletion and for a channel rename,
    // and never moves backwards when the newest message goes.
    await db.updateTable('greenfield_broadcast_channel_messages')
      .set({updated_at: new Date('2029-01-01T00:00:00.000Z')})
      .where('message_id', '=', gone).execute()
    const afterDelete = await app.inject({method: 'GET', url: `/v1/channels/${channelId}/feed.atom`})
    expect(afterDelete.body).toContain('<updated>2029-01-01T00:00:00.000Z</updated>')
    expect(afterDelete.body).not.toContain('Delete me')
    await db.updateTable('greenfield_broadcast_channels')
      .set({updated_at: new Date('2030-01-01T00:00:00.000Z')})
      .where('channel_id', '=', channelId).execute()
    const afterRename = await app.inject({method: 'GET', url: `/v1/channels/${channelId}/feed.atom`})
    expect(afterRename.body).toContain('<updated>2030-01-01T00:00:00.000Z</updated>')

    const missing = await app.inject({method: 'GET', url: `/v1/channels/${randomUUID()}/feed.atom`})
    expect(missing.statusCode).toBe(404)
  })

  it('exports OPML excluding blocked owners, previews without subscribing, then confirms only new', async () => {
    const owner = await createVerifiedUser(`pf-src-${suffix}`, 'Source')
    const other = await createVerifiedUser(`pf-other-${suffix}`, 'Other')
    const reader = await createVerifiedUser(`pf-reader-${suffix}`, 'Reader')
    const blockedOwner = await createVerifiedUser(`pf-blocked-${suffix}`, 'Blocked')
    const first = await makeChannel(owner, 'First channel')
    const second = await makeChannel(other, 'Second channel')
    const hidden = await makeChannel(blockedOwner, 'Hidden channel')
    const own = await makeChannel(reader, 'Reader own')
    await post(owner, first, 'First post')

    expect((await authed(reader, 'POST', `/v1/channels/${first}/follow`)).statusCode).toBe(200)
    expect((await authed(reader, 'POST', `/v1/channels/${hidden}/follow`)).statusCode).toBe(200)
    const now = new Date()
    await db.insertInto('blocks').values({
      id: randomUUID(), blocker_actor_id: reader.actorId, blocked_actor_id: blockedOwner.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()

    const exported = await authed(reader, 'GET', '/v1/me/channel-subscriptions.opml')
    expect(exported.statusCode, exported.body).toBe(200)
    expect(exported.headers['x-modula-subscriptions-included']).toBe('1')
    expect(exported.headers['x-modula-subscriptions-excluded']).toBe('1')
    expect(exported.body).toContain(feedUrl(first))
    expect(exported.body).not.toContain(hidden)
    expect(exported.body).not.toContain('feed.atom?')

    const file = opmlOf([
      feedUrl(first), feedUrl(second), feedUrl(second), feedUrl(hidden), feedUrl(own),
      feedUrl(randomUUID()), 'https://feeds.example.com/news.xml', 'not a url',
      `${feedUrl(second)}?token=secret`, 'file:///etc/passwd',
    ])
    const preview = await authed(reader, 'POST', '/v1/me/channel-subscriptions/import/preview', {opml: file})
    expect(preview.statusCode, preview.body).toBe(200)
    const counts = preview.json().data.counts
    expect(counts).toEqual({
      new: 1, alreadySubscribed: 1, owned: 1, unavailable: 2, unsupported: 1, invalid: 3, duplicate: 1,
    })
    // Preview subscribed nothing.
    let follows = await db.selectFrom('greenfield_broadcast_channel_follows').select('channel_id')
      .where('actor_id', '=', reader.actorId).execute()
    expect(follows.map(row => row.channel_id)).not.toContain(second)

    const confirmed = await authed(reader, 'POST', '/v1/me/channel-subscriptions/import', {opml: file})
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect(confirmed.json().data.subscribed).toEqual([second])
    expect(confirmed.json().data.skipped).toHaveLength(9)
    expect(confirmed.json().data.counts).toEqual(counts)
    follows = await db.selectFrom('greenfield_broadcast_channel_follows').select('channel_id')
      .where('actor_id', '=', reader.actorId).execute()
    expect(follows.map(row => row.channel_id)).toContain(second)

    // Round trip: the export now imports as all already-subscribed.
    const reexported = await authed(reader, 'GET', '/v1/me/channel-subscriptions.opml')
    const roundTrip = await authed(reader, 'POST', '/v1/me/channel-subscriptions/import/preview', {opml: reexported.body})
    expect(roundTrip.json().data.counts.alreadySubscribed).toBe(2)
    expect(roundTrip.json().data.counts.new).toBe(0)
  })

  it('background delta: baseline, then only new headlines within budget, blocks honoured', async () => {
    const owner = await createVerifiedUser(`pf-delta-src-${suffix}`, 'Delta Source')
    const reader = await createVerifiedUser(`pf-delta-reader-${suffix}`, 'Delta Reader')
    const channelId = await makeChannel(owner, 'Delta channel')
    await post(owner, channelId, 'Old news')
    expect((await authed(reader, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)

    const baseline = await authed(reader, 'GET', '/v1/me/background-delta')
    expect(baseline.statusCode, baseline.body).toBe(200)
    expect(baseline.json().data.items).toEqual([])
    expect(baseline.json().data.cursor).toBeTruthy()
    expect(typeof baseline.json().data.unreadNotificationCount).toBe('number')

    await post(owner, channelId, `Fresh ${'long '.repeat(80)}headline`)
    const delta = await authed(reader, 'GET', `/v1/me/background-delta?cursor=${encodeURIComponent(baseline.json().data.cursor)}`)
    const data = delta.json().data
    expect(data.items).toHaveLength(1)
    expect(data.items[0].channelId).toBe(channelId)
    expect([...data.items[0].headline].length).toBeLessThanOrEqual(140)
    expect(data.payloadBytes).toBeLessThanOrEqual(data.budgetBytes)
    expect(data.payloadBytes).toBe(Buffer.byteLength(JSON.stringify(data), 'utf8'))
    expect(data.budgetBytes).toBeLessThan(100_000)
    expect(JSON.stringify(data)).not.toContain('media')

    const again = await authed(reader, 'GET', `/v1/me/background-delta?cursor=${encodeURIComponent(data.cursor)}`)
    expect(again.json().data.items).toEqual([])

    const bad = await authed(reader, 'GET', '/v1/me/background-delta?cursor=not-a-cursor')
    expect(bad.statusCode).toBe(400)

    // A block removes the channel from the delta entirely.
    await post(owner, channelId, 'After block')
    const now = new Date()
    await db.insertInto('blocks').values({
      id: randomUUID(), blocker_actor_id: reader.actorId, blocked_actor_id: owner.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    const blocked = await authed(reader, 'GET', `/v1/me/background-delta?cursor=${encodeURIComponent(data.cursor)}`)
    expect(blocked.json().data.items).toEqual([])
  })

  it('dedupes a percent-encoded channel address and redacts credentialed ones', async () => {
    const owner = await createVerifiedUser(`pf-dup-src-${suffix}`, 'Dup Source')
    const reader = await createVerifiedUser(`pf-dup-reader-${suffix}`, 'Dup Reader')
    const channelId = await makeChannel(owner, 'Dup channel')
    const encoded = feedUrl(channelId.replaceAll('-', '%2D'))
    const credentialed = `${api.replace('http://', 'http://PLACEHOLDER:PLACEHOLDER@')}/v1/channels/${channelId}/feed.atom?token=PLACEHOLDER`
    const file = opmlOf([feedUrl(channelId), encoded, credentialed])

    const preview = await authed(reader, 'POST', '/v1/me/channel-subscriptions/import/preview', {opml: file})
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.json().data.counts).toEqual({
      new: 1, alreadySubscribed: 0, owned: 0, unavailable: 0, unsupported: 0, invalid: 1, duplicate: 1,
    })
    expect(preview.body).not.toContain('PLACEHOLDER')

    const confirmed = await authed(reader, 'POST', '/v1/me/channel-subscriptions/import', {opml: file})
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect(confirmed.json().data.subscribed).toEqual([channelId])
    expect(confirmed.json().data.counts.new).toBe(1)
    expect(confirmed.body).not.toContain('PLACEHOLDER')
  })

  it('empty-channel baseline still returns a cursor, and the first burst is offered', async () => {
    const owner = await createVerifiedUser(`pf-empty-src-${suffix}`, 'Empty Source')
    const reader = await createVerifiedUser(`pf-empty-reader-${suffix}`, 'Empty Reader')
    const channelId = await makeChannel(owner, 'Empty channel')
    expect((await authed(reader, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)

    const baseline = await authed(reader, 'GET', '/v1/me/background-delta')
    expect(baseline.statusCode, baseline.body).toBe(200)
    expect(baseline.json().data.items).toEqual([])
    expect(baseline.json().data.cursor).toBeTruthy()

    const first = await post(owner, channelId, 'First ever message')
    const second = await post(owner, channelId, 'Second in the burst')
    const delta = await authed(reader, 'GET', `/v1/me/background-delta?cursor=${encodeURIComponent(baseline.json().data.cursor)}`)
    expect(delta.statusCode, delta.body).toBe(200)
    expect(delta.json().data.items.map((item: {messageId: string}) => item.messageId).sort()).toEqual([first, second].sort())
  })

  it('no-subscriptions baseline still returns a cursor, and the first message after following is offered', async () => {
    const owner = await createVerifiedUser(`pf-nosub-src-${suffix}`, 'Nosub Source')
    const reader = await createVerifiedUser(`pf-nosub-reader-${suffix}`, 'Nosub Reader')
    const channelId = await makeChannel(owner, 'Later channel')

    const baseline = await authed(reader, 'GET', '/v1/me/background-delta')
    expect(baseline.statusCode, baseline.body).toBe(200)
    expect(baseline.json().data.items).toEqual([])
    expect(baseline.json().data.cursor).toBeTruthy()

    expect((await authed(reader, 'POST', `/v1/channels/${channelId}/follow`)).statusCode).toBe(200)
    const first = await post(owner, channelId, 'First after following')
    const delta = await authed(reader, 'GET', `/v1/me/background-delta?cursor=${encodeURIComponent(baseline.json().data.cursor)}`)
    expect(delta.statusCode, delta.body).toBe(200)
    expect(delta.json().data.items.map((item: {messageId: string}) => item.messageId)).toEqual([first])
  })

  it('requires auth and refuses a non-primary acting identity', async () => {
    const reader = await createVerifiedUser(`pf-auth-${suffix}`, 'Auth Reader')
    expect((await app.inject({method: 'GET', url: '/v1/me/channel-subscriptions.opml'})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: '/v1/me/background-delta'})).statusCode).toBe(401)
    const acting = await authed(reader, 'GET', '/v1/me/background-delta', undefined, {'x-acting-actor': randomUUID()})
    expect(acting.statusCode).toBe(403)
    const empty = await authed(reader, 'GET', '/v1/me/channel-subscriptions.opml')
    expect(empty.statusCode).toBe(200)
    expect(empty.headers['x-modula-subscriptions-included']).toBe('0')
    expect(empty.body).toContain('<opml version="2.0">')
  })
})
