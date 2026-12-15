import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/index.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {HydratedSearchService, hydratedSearchQuery} from '../src/domains/search/hydrated.js'
import {parseSearchRequest} from '../src/domains/search/query-parser.js'
import {SearchRepository} from '../src/domains/search/repository.js'

/**
 * Hydrated search: the index page, with posts and identities read back
 * through the live post-detail and profile paths. The index documents
 * are written the way the worker writes them, then the live rows are
 * changed underneath them - hydration must never widen what the index
 * search authorised.
 */

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('hydrated search limit', () => {
  it('caps a readable limit at the feed page cap and leaves refusals to the parser', () => {
    expect(hydratedSearchQuery({query: 'x', limit: '100'}, 20)).toEqual({query: 'x', limit: 50})
    expect(hydratedSearchQuery({query: 'x', limit: 20}, 20)).toEqual({query: 'x', limit: 20})
    expect(hydratedSearchQuery({query: 'x'}, 20)).toEqual({query: 'x', limit: 20})
    // Not silently repaired: the search parser refuses these exactly.
    expect(hydratedSearchQuery({query: 'x', limit: '50.5'}, 20)).toEqual({query: 'x', limit: '50.5'})
    expect(hydratedSearchQuery({query: 'x', limit: 'many'}, 20)).toEqual({query: 'x', limit: 'many'})
  })

  it('holds the cap through the real parser for a repeated limit and a default above 50', () => {
    // A config the env validation allows: default and max both 100.
    const limits = {
      minQueryLength: 1, maxQueryLength: 200, defaultLimit: 100, maxLimit: 100,
      maxEntityTypes: 7, maxTags: 10, timeoutMs: 1000, recentLimit: 20,
    }
    const parsedLimit = (raw: Record<string, unknown>) => parseSearchRequest(hydratedSearchQuery(raw, limits.defaultLimit), limits).limit
    // Fastify parses limit=100&limit=1 as an array and the search parser
    // reads its first element, so the cap must clamp that element.
    expect(hydratedSearchQuery({query: 'x', limit: ['100', '1']}, 100)).toEqual({query: 'x', limit: 50})
    expect(parsedLimit({query: 'x', limit: ['100', '1']})).toBe(50)
    // First element wins in the parser, so a small first value stays small.
    expect(parsedLimit({query: 'x', limit: ['20', '100']})).toBe(20)
    // An invalid first element is still the parser's refusal, not repaired.
    expect(() => parsedLimit({query: 'x', limit: ['50.5', '1']})).toThrow()
    // Omitted limit: the configured default of 100 must not hydrate 100.
    expect(hydratedSearchQuery({query: 'x'}, 100)).toEqual({query: 'x', limit: 50})
    expect(parsedLimit({query: 'x'})).toBe(50)
    // A default under the cap is honoured as configured.
    expect(parseSearchRequest(hydratedSearchQuery({query: 'x'}, 20), {...limits, defaultLimit: 20}).limit).toBe(20)
  })
})

describeIfDb('hydrated search against the database', () => {
  let db: ModulaDb
  let hydrated: HydratedSearchService
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const viewer = person('viewer')
  const author = person('author')
  const blockedAuthor = person('blocked')

  function person(name: string) {
    return {accountId: `hyd-${name}-${suffix}`, actorId: `hyd-${name}-actor-${suffix}`, handle: `hyd${name}${suffix}`.slice(0, 30)}
  }
  const ctx = (who: {actorId: string; accountId: string} | null, id: string) => ({
    actorId: who?.actorId ?? null,
    accountId: who?.accountId ?? null,
    capabilities: [],
    requestId: `req-hyd-${id}-${suffix}`,
    correlationId: `req-hyd-${id}-${suffix}`,
  })

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4023'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4023'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    hydrated = new HydratedSearchService(db, loadConfig())
    await seedIdentity(viewer, 'Viewer')
    await seedIdentity(author, 'Author')
    await seedIdentity(blockedAuthor, 'Blocked')
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('hydrates a public post and identity, and leaves other types exactly as authorised', async () => {
    const token = `hydbright${suffix}`
    const postId = await seedPost('bright', author, `${token} a real post body`, {like_count: 7})
    await seedProfileDocument(author, token)
    await new SearchRepository(db).upsertDocument({
      documentId: `module:hyd-module-${suffix}`, schemaVersion: '1.0.0', entityType: 'module',
      entityId: `hyd-module-${suffix}`, sourceVersion: 1, accountId: undefined, ownerId: undefined,
      title: token, body: token, summary: token, keywords: [token], tags: [],
      visibility: 'public', status: 'active', language: 'en', metadata: {status: 'published'},
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), indexedAt: new Date().toISOString(),
    })

    const page = await hydrated.search({query: token, ephemeral: true}, ctx(viewer, 'bright'))
    expect(page.ephemeral).toBe(true)
    const post = page.results.find(row => row.entityType === 'post')
    expect(post?.entityId).toBe(postId)
    expect(post?.hydrated).toMatchObject({
      kind: 'post',
      post: {id: postId, text: `${token} a real post body`, likeCount: 7, author: {handle: author.handle}},
    })
    const profile = page.results.find(row => row.entityType === 'profile')
    expect(profile?.hydrated).toMatchObject({kind: 'profile', profile: {handle: author.handle}})
    const moduleRow = page.results.find(row => row.entityType === 'module')
    expect(moduleRow).toBeTruthy()
    expect(moduleRow?.hydrated).toBeNull()

    // Ephemeral means ephemeral here too: no recent search was recorded.
    expect(await db.selectFrom('recent_searches').selectAll().where('account_id', '=', viewer.accountId).execute()).toEqual([])
  })

  it('never widens: private, deleted, blocked and hidden rows stay out, anonymous included', async () => {
    const token = `hydstale${suffix}`
    const flipped = await seedPost('flipped', author, `${token} was public`, {})
    const deleted = await seedPost('gone', author, `${token} was here`, {})
    const blocked = await seedPost('blocked', blockedAuthor, `${token} blocked words`, {})
    await seedProfileDocument(author, token)
    expect((await hydrated.search({query: token}, ctx(viewer, 'stale-before'))).results.length).toBeGreaterThan(0)

    // The index still says public and active for all of them.
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', flipped).execute()
    await db.updateTable('posts').set({deleted_at: new Date()}).where('id', '=', deleted).execute()
    await db.updateTable('profiles').set({visibility: 'private'}).where('actor_id', '=', author.actorId).execute()
    await db.insertInto('blocks').values({
      id: `hyd-block-${suffix}`, blocker_actor_id: blockedAuthor.actorId, blocked_actor_id: viewer.actorId,
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    } as never).execute()

    for (const [who, id] of [[viewer, 'stale-viewer'], [null, 'stale-anon']] as const) {
      const page = await hydrated.search({query: token}, ctx(who, id))
      expect(page.results.map(row => row.entityId)).not.toContain(flipped)
      expect(page.results.map(row => row.entityId)).not.toContain(deleted)
      expect(page.results.some(row => row.entityType === 'profile')).toBe(false)
      expect(JSON.stringify(page.results)).not.toContain('was public')
    }
    expect((await hydrated.search({query: token}, ctx(viewer, 'stale-blocked'))).results.map(row => row.entityId)).not.toContain(blocked)
    // The author still finds their own private post, hydrated.
    const own = await hydrated.search({query: token, entityTypes: ['post']}, ctx(author, 'stale-own'))
    expect(own.results.find(row => row.entityId === flipped)?.hydrated).toMatchObject({kind: 'post'})
    await db.updateTable('profiles').set({visibility: 'public'}).where('actor_id', '=', author.actorId).execute()
  })

  it('pages on the index cursor without repeats, and refuses a bad query', async () => {
    const token = `hydpage${suffix}`
    for (let i = 0; i < 3; i++) await seedPost(`page${i}`, author, `${token} number ${i}`, {})
    const first = await hydrated.search({query: token, entityTypes: ['post'], limit: 2, sort: 'recent'}, ctx(viewer, 'page-1'))
    expect(first.results).toHaveLength(2)
    expect(first.results.every(row => row.hydrated?.kind === 'post')).toBe(true)
    expect(first.nextCursor).toBeTruthy()
    const second = await hydrated.search(
      {query: token, entityTypes: ['post'], limit: 2, sort: 'recent', cursor: first.nextCursor},
      ctx(viewer, 'page-2'),
    )
    const seen = [...first.results, ...second.results].map(row => row.entityId)
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen).toHaveLength(3)

    await expect(hydrated.search({query: '  '}, ctx(viewer, 'bad'))).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(hydrated.search({query: token, limit: '50.5'}, ctx(viewer, 'bad-limit'))).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(
      hydrated.search({query: token, accountId: author.accountId}, ctx(viewer, 'foreign-scope')),
    ).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  async function seedIdentity(who: {accountId: string; actorId: string; handle: string}, displayName: string) {
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({account_id: who.accountId, primary_handle: who.handle, status: 'active', created_at: now, updated_at: now} as never).execute()
    await db.insertInto('actors').values({id: who.actorId, account_id: who.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as never).execute()
    await db.insertInto('profiles').values({
      id: `profile-${who.actorId}`, actor_id: who.actorId, handle: who.handle, display_name: displayName, kind: 'person',
      bio: '', avatar_url: null, cover_url: null, cover_colour: null, pronouns: null,
      location_label: null, location_visibility: null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null,
      focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now,
      visibility: 'public', module_count: 0, featured_module_ids: [], identity_claims: [],
      joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
  }

  async function seedProfileDocument(who: {accountId: string; actorId: string; handle: string}, token: string) {
    await new SearchRepository(db).upsertDocument({
      documentId: `profile:profile-${who.actorId}`, schemaVersion: '1.0.0', entityType: 'profile',
      entityId: `profile-${who.actorId}`, sourceVersion: 1, accountId: who.accountId, ownerId: who.actorId,
      title: token, body: token, summary: undefined, keywords: [token], tags: [],
      visibility: 'public', status: 'active', language: 'en', metadata: {handle: who.handle, kind: 'person'},
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), indexedAt: new Date().toISOString(),
    })
  }

  async function seedPost(name: string, who: {accountId: string; actorId: string; handle: string}, text: string, extra: Record<string, unknown>): Promise<string> {
    const now = new Date()
    const id = `hyd-post-${name}-${suffix}`
    await db.insertInto('posts').values({
      id, author_actor_id: who.actorId, kind: 'text', text, feed: 'forYou', audience: 'public',
      reply_permission: 'everyone', idempotency_key: null, link_domain: null, link_title: null,
      link_description: null, link_image: null, module_name: null, module_action_label: null,
      module_status: null, glow_colour: null, like_count: 0, reaction_count: 0, quote_count: 0,
      reply_count: 0, repost_count: 0, community_id: null, community_moderation_state: null,
      community_featured_at: null, edited_at: null, edit_count: 0, created_at: now, updated_at: now,
      deleted_at: null, version: 1, ...extra,
    } as never).execute()
    await new SearchRepository(db).upsertDocument({
      documentId: `post:${id}`, schemaVersion: '1.0.0', entityType: 'post', entityId: id, sourceVersion: 1,
      accountId: who.accountId, ownerId: who.actorId, title: text, body: text, summary: text,
      keywords: [], tags: [], visibility: 'public', status: 'active', language: 'en',
      metadata: {handle: who.handle, kind: 'text', audience: 'public'},
      createdAt: now.toISOString(), updatedAt: now.toISOString(), indexedAt: now.toISOString(),
    })
    return id
  }
})
