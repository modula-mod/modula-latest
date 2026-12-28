import {randomUUID} from 'node:crypto'
import Fastify, {type FastifyInstance} from 'fastify'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {registerQuietWordsRoutes} from '../src/app/register-quiet-words-routes.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {normalizeQuietTerm, QuietWordsService, quietRuleMatchesText} from '../src/domains/feeds/quiet-words.js'
import {FeedService} from '../src/domains/feeds/service.js'
import {SettingsV2Service} from '../src/settings-v2/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('find 149 quiet word matching (pure)', () => {
  const text = (term: string) => ({term, scope: 'text-and-tags' as const})
  const tag = (term: string) => ({term, scope: 'tags-only' as const})

  it('matches whole words only, case-insensitively, including inside a hashtag', () => {
    expect(quietRuleMatchesText(text('spoiler'), 'Big SPOILER ahead')).toBe(true)
    expect(quietRuleMatchesText(text('spoiler'), 'spoiler!')).toBe(true)
    expect(quietRuleMatchesText(text('spoiler'), 'talk #spoiler here')).toBe(true)
    expect(quietRuleMatchesText(text('spoiler'), 'spoilers everywhere')).toBe(false)
    expect(quietRuleMatchesText(text('spoiler'), 'unspoilered')).toBe(false)
    expect(quietRuleMatchesText(text('spoiler'), '#spoilers')).toBe(false)
    expect(quietRuleMatchesText(text('spoiler'), null)).toBe(false)
  })

  it('matches phrases across whitespace and treats regex characters literally', () => {
    expect(quietRuleMatchesText(text('final score'), 'the final\n  score was')).toBe(true)
    expect(quietRuleMatchesText(text('final score'), 'finals score')).toBe(false)
    expect(quietRuleMatchesText(text('c++ notes'), 'my c++ notes today')).toBe(true)
    expect(quietRuleMatchesText(text('c++ notes'), 'my cxx notes today')).toBe(false)
  })

  it('does not fold Romanian diacritics or stem plurals', () => {
    expect(quietRuleMatchesText(text('școală'), 'la ȘCOALĂ azi')).toBe(true)
    expect(quietRuleMatchesText(text('școală'), 'la scoala azi')).toBe(false)
    expect(quietRuleMatchesText(text('meci'), 'meciuri multe')).toBe(false)
  })

  it('tags-only matches only the exact hashtag token', () => {
    expect(quietRuleMatchesText(tag('photo'), 'a #Photo today')).toBe(true)
    expect(quietRuleMatchesText(tag('photo'), 'a photo today')).toBe(false)
    expect(quietRuleMatchesText(tag('photo'), '#photography')).toBe(false)
    expect(quietRuleMatchesText(tag('photo'), 'x#photo')).toBe(false)
  })

  it('validates terms per scope', () => {
    expect(normalizeQuietTerm('  final   score ', 'text-and-tags')).toBe('final score')
    expect(normalizeQuietTerm('#Photo', 'tags-only')).toBe('Photo')
    expect(() => normalizeQuietTerm('#photo', 'text-and-tags')).toThrow(/tags-only/)
    expect(() => normalizeQuietTerm('two words', 'tags-only')).toThrow()
    expect(() => normalizeQuietTerm('!!!', 'text-and-tags')).toThrow()
    expect(() => normalizeQuietTerm('x'.repeat(81), 'text-and-tags')).toThrow()
    expect(() => normalizeQuietTerm(42, 'text-and-tags')).toThrow()
  })
})

describeIfDb('find 149 quiet words (database)', () => {
  let db: ModulaDb
  let quiet: QuietWordsService
  let feeds: FeedService
  let app: FastifyInstance
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const id = (name: string) => `qw-${name}-${suffix}`
  type Identity = {accountId: string; actorId: string; handle: string}
  let viewer: Identity
  let followed: Identity
  let stranger: Identity

  async function identity(name: string): Promise<Identity> {
    const now = new Date()
    const accountId = id(`${name}-acct`)
    const actorId = id(`${name}-actor`)
    const handle = (`q${name}${suffix}`).slice(0, 24)
    await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: handle, status: 'active', created_at: now, updated_at: now}).execute()
    await db.insertInto('actors').values({id: actorId, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('profiles').values({
      id: id(`${name}-prof`), actor_id: actorId, handle, display_name: name, kind: 'person', bio: '', avatar_url: null,
      cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null,
      focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '',
      focus_status_updated_at: now, visibility: 'public', module_count: 0, featured_module_ids: [], identity_claims: [],
      joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    return {accountId, actorId, handle}
  }

  async function post(name: string, actorId: string, text: string, minutesAgo: number) {
    const at = new Date(Date.now() - minutesAgo * 60_000)
    await db.insertInto('posts').values({
      id: id(name), author_actor_id: actorId, kind: 'text', text, feed: 'following', audience: 'public',
      reply_permission: 'everyone', idempotency_key: null, link_domain: null, link_title: null,
      link_description: null, link_image: null, module_name: null, module_action_label: null, module_status: null,
      glow_colour: null, like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0,
      created_at: at, updated_at: at, deleted_at: null, version: 1,
    } as never).execute()
    return id(name)
  }

  const followingIds = async (limit = 50) =>
    (await feeds.resolveFeed('following', {viewerActorId: viewer.actorId, limit})).items.map(item => item.id)

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    quiet = new QuietWordsService(db)
    feeds = new FeedService(db)
    viewer = await identity('viewer')
    followed = await identity('followed')
    stranger = await identity('stranger')
    const now = new Date()
    await db.insertInto('follows').values({id: id('follow'), follower_actor_id: viewer.actorId, followed_actor_id: followed.actorId, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()

    app = Fastify()
    app.addHook('onRequest', async (request: any) => {
      if (request.headers['x-test-identity'] === 'viewer') {
        request.auth = {
          sessionId: 'test', accountId: viewer.accountId, actorId: viewer.actorId,
          capabilities: new Set(['social:mute']), session: {},
        }
      }
    })
    await registerQuietWordsRoutes(app, db, {} as any, {feedConfig: {}, writeConfig: {}, mutationsAllowed: true})
    await app.ready()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('hides active text rules from the following feed and legacy home, scanning past a full quiet page', async () => {
    // Twelve newest posts are quiet, three clean ones sit behind them:
    // a post-hoc trim of one upstream page would return an empty page.
    for (let at = 0; at < 12; at += 1) await post(`loud-${at}`, followed.actorId, `match spoiler number ${at}`, at + 1)
    await post('clean-1', followed.actorId, 'a calm morning', 20)
    await post('clean-2', followed.actorId, 'spoilers are a different word', 21)
    await post('clean-3', followed.actorId, 'garden notes', 22)

    const rule = await quiet.create(viewer.accountId, viewer.actorId, {term: 'spoiler', duration: '7d'})
    expect(rule.state).toBe('active')
    expect(rule.expiresAt).not.toBeNull()

    const page = await feeds.resolveFeed('following', {viewerActorId: viewer.actorId, limit: 2})
    expect(page.items.map(item => item.id)).toEqual([id('clean-1'), id('clean-2')])
    expect(page.hasMore).toBe(true)

    const home = await feeds.listHomeForViewer('following', 50, null, [], viewer.actorId, new Date())
    expect(home.map(item => item.id)).toEqual([id('clean-1'), id('clean-2'), id('clean-3')])

    // Another identity on the same feed shape is untouched, and a
    // signed-out resolve never sees the viewer's rules.
    expect(await quiet.list(stranger.accountId, stranger.actorId)).toMatchObject({active: [], finished: []})
    await quiet.remove(viewer.accountId, viewer.actorId, rule.id)
    expect((await followingIds()).length).toBe(15)
  })

  it('finished rules stop hiding, are listed as finished, renew, and refuse duplicates', async () => {
    const past = new QuietWordsService(db, () => new Date(Date.now() - 3 * 24 * 3_600_000))
    const rule = await past.create(viewer.accountId, viewer.actorId, {term: 'spoiler', duration: '24h'})
    const listed = await quiet.list(viewer.accountId, viewer.actorId)
    expect(listed.active).toEqual([])
    expect(listed.finished.map(item => item.id)).toEqual([rule.id])
    expect(listed.enforcement).toMatchObject({homeFeed: true, search: false, notifications: false, directOpen: false})
    expect((await followingIds()).length).toBe(15)

    await expect(quiet.create(viewer.accountId, viewer.actorId, {term: 'SPOILER'}))
      .rejects.toMatchObject({code: 'CONFLICT', details: {ruleId: rule.id, state: 'finished'}})

    const renewed = await quiet.renew(viewer.accountId, viewer.actorId, rule.id, {duration: 'forever'})
    expect(renewed).toMatchObject({state: 'active', expiresAt: null, duration: 'forever'})
    expect(await followingIds()).toEqual([id('clean-1'), id('clean-2'), id('clean-3')])
    await quiet.remove(viewer.accountId, viewer.actorId, rule.id)
  })

  it('excludeFollowed spares followed authors, own posts always stay, quotes cannot smuggle', async () => {
    await post('stranger-loud', stranger.actorId, 'the spoiler from a stranger', 5)
    await post('own-loud', viewer.actorId, 'my own spoiler note', 4)
    await post('quote-clean', stranger.actorId, 'look at this', 3)
    await db.insertInto('greenfield_quote_posts').values({
      post_id: id('quote-clean'), quoted_post_id: id('loud-0'), commentary: 'look at this', created_at: new Date(),
    }).execute()
    const custom = await feeds.createCustomFeed(viewer.accountId, {
      title: 'Quiet check',
      definition: {rules: [{type: 'profiles', actorIds: [followed.actorId, stranger.actorId, viewer.actorId]}], ranking: 'chrono'},
    })

    const rule = await quiet.create(viewer.accountId, viewer.actorId, {term: 'spoiler', excludeFollowed: true})
    const ids = (await feeds.resolveFeed(custom.id, {viewerActorId: viewer.actorId, limit: 50})).items.map(item => item.id)
    expect(ids).toContain(id('loud-0')) // followed author, spared
    expect(ids).toContain(id('own-loud'))
    expect(ids).not.toContain(id('stranger-loud'))
    expect(ids).not.toContain(id('quote-clean')) // quoted text carries the word
    await quiet.remove(viewer.accountId, viewer.actorId, rule.id)
  })

  it('tags-only hides the hashtag, not the plain word', async () => {
    await post('tagged', followed.actorId, 'match day #derby', 2)
    await post('plain-derby', followed.actorId, 'the derby was calm', 6)
    const rule = await quiet.create(viewer.accountId, viewer.actorId, {term: '#derby', scope: 'tags-only', duration: '30d'})
    expect(rule.term).toBe('derby')
    const ids = await followingIds()
    expect(ids).not.toContain(id('tagged'))
    expect(ids).toContain(id('plain-derby'))
    await quiet.remove(viewer.accountId, viewer.actorId, rule.id)
  })

  it('a settings preference patch never wipes quiet words, and identities stay separate', async () => {
    const rule = await quiet.create(viewer.accountId, viewer.actorId, {term: 'spoiler'})
    const settings = new SettingsV2Service(db)
    await settings.updatePreferences(viewer.accountId, {'feed.mediaOnly': true})
    expect((await quiet.list(viewer.accountId, viewer.actorId)).active.map(item => item.id)).toEqual([rule.id])
    // The same account cannot write rules for an identity it does not own.
    await expect(quiet.create(viewer.accountId, stranger.actorId, {term: 'xword'}))
      .rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(quiet.renew(viewer.accountId, viewer.actorId, 'no-such-rule', {duration: '7d'}))
      .rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(quiet.create(viewer.accountId, viewer.actorId, {term: 'okword', sneaky: true}))
      .rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await quiet.remove(viewer.accountId, viewer.actorId, rule.id)
  })

  it('routes require auth and round-trip create, list, renew and delete', async () => {
    const anonymous = await app.inject({method: 'GET', url: '/v1/me/quiet-words'})
    expect(anonymous.statusCode).toBe(401)
    const headers = {'x-test-identity': 'viewer'}
    const created = await app.inject({
      method: 'POST', url: '/v1/me/quiet-words', headers,
      payload: {term: 'derby', scope: 'tags-only', duration: '24h'},
    })
    expect(created.statusCode).toBe(201)
    const rule = created.json().data
    expect(rule).toMatchObject({term: 'derby', scope: 'tags-only', state: 'active'})

    const duplicate = await app.inject({
      method: 'POST', url: '/v1/me/quiet-words', headers, payload: {term: 'derby', scope: 'tags-only'},
    })
    expect(duplicate.statusCode).toBe(409)

    const listed = await app.inject({method: 'GET', url: '/v1/me/quiet-words', headers})
    expect(listed.statusCode).toBe(200)
    expect(listed.json().data.active.map((item: any) => item.id)).toEqual([rule.id])
    expect(listed.json().data.enforcement.search).toBe(false)

    const renewed = await app.inject({
      method: 'POST', url: `/v1/me/quiet-words/${rule.id}/renew`, headers, payload: {duration: 'forever'},
    })
    expect(renewed.json().data.expiresAt).toBeNull()

    const bad = await app.inject({
      method: 'POST', url: '/v1/me/quiet-words', headers, payload: {term: '#nope'},
    })
    expect(bad.statusCode).toBe(400)

    const removed = await app.inject({method: 'DELETE', url: `/v1/me/quiet-words/${rule.id}`, headers})
    expect(removed.json().data).toEqual({id: rule.id, deleted: true})
    const gone = await app.inject({method: 'DELETE', url: `/v1/me/quiet-words/${rule.id}`, headers})
    expect(gone.statusCode).toBe(404)
  })
})
