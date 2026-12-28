import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {GreenfieldAccountDataService} from '../src/account-data/service.js'
import {loadConfig} from '../src/config/index.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {IdentityAboutService} from '../src/domains/profiles/about.js'
import {GreenfieldSearchService} from '../src/domains/search/index.js'
import {parseSearchRequest} from '../src/domains/search/query-parser.js'
import {SearchRepository} from '../src/domains/search/repository.js'
import {invalidatePublicIdentity, setPublicIdentityProjectionEnabled} from '../src/premium/badges.js'

/**
 * Finds 406 and 408. The index documents here are written the way the
 * worker writes them, and then the live rows are changed underneath
 * them on purpose: that gap between projection and truth is the whole
 * point of the read-time checks.
 */

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const LIMITS = {minQueryLength: 1, maxQueryLength: 500, defaultLimit: 20, maxLimit: 50, maxEntityTypes: 7, maxTags: 10, timeoutMs: 5000, recentLimit: 20}

describe('find 406 advanced filter parsing', () => {
  it('reads handles with or without @, strict booleans and engagement minimums', () => {
    const parsed = parseSearchRequest(
      {query: 'comet', authorHandles: '@Somebody,other', hasMedia: 'true', hasLink: false, minLikes: '5', postKinds: 'media,link', excludeWords: 'Dull'},
      LIMITS,
    )
    expect(parsed.authorHandles).toEqual(['somebody', 'other'])
    expect(parsed.hasMedia).toBe(true)
    expect(parsed.hasLink).toBe(false)
    expect(parsed.minLikes).toBe(5)
    expect(parsed.postKinds).toEqual(['media', 'link'])
    expect(parsed.excludeWords).toEqual(['dull'])
  })

  it('refuses what it cannot read exactly, rather than searching unfiltered', () => {
    for (const raw of [
      {query: 'x', hasMedia: 'yes'},
      {query: 'x', minLikes: '0'},
      {query: 'x', minLikes: '2.5'},
      {query: 'x', postKinds: 'video'},
      {query: 'x', authorHandles: 'not a handle!'},
      {query: 'x', authorHandles: Array.from({length: 11}, (_, i) => `person${i}`).join(',')},
      {query: 'x', createdAfter: '2026-12-10', createdBefore: '2026-12-01'},
    ]) {
      expect(() => parseSearchRequest(raw, LIMITS)).toThrowError(expect.objectContaining({code: 'VALIDATION_FAILED'}))
    }
  })
})

describeIfDb('finds 406 and 408 against the database', () => {
  let db: ModulaDb
  let search: GreenfieldSearchService
  let about: IdentityAboutService
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const viewer = person('viewer')
  const author = person('author')
  const other = person('other')
  const org = person('org')

  function person(name: string) {
    return {accountId: `x406-${name}-${suffix}`, actorId: `x406-${name}-actor-${suffix}`, handle: `x406${name}${suffix}`.slice(0, 30)}
  }
  const ctx = (who: {actorId: string; accountId: string} | null, id: string) => ({
    actorId: who?.actorId ?? null,
    accountId: who?.accountId ?? null,
    capabilities: [],
    requestId: `req-x406-${id}-${suffix}`,
    correlationId: `req-x406-${id}-${suffix}`,
  })

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4022'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4022'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    search = new GreenfieldSearchService(db, loadConfig())
    about = new IdentityAboutService(db)
    setPublicIdentityProjectionEnabled({premium: false, verification: true})
    await seedIdentity(viewer, 'Viewer')
    await seedIdentity(author, 'Author', {location: 'A very precise place', joined: new Date('2026-03-17T12:00:00Z')})
    await seedIdentity(other, 'Other')
    await seedIdentity(org, 'Organisation', {kind: 'organisation'})
  })

  afterAll(async () => {
    setPublicIdentityProjectionEnabled({premium: false, verification: false})
    await db?.destroy()
  })

  it('advanced filters combine, and read the live post row', async () => {
    const token = `x406bright${suffix}`
    const media = await seedPost('media', author, `${token} bright comet`, {kind: 'media', like_count: 10, reply_count: 3, repost_count: 2})
    await db.insertInto('post_media').values({
      id: `x406-media-${suffix}`, post_id: media, kind: 'image', url: null, title: null, colour: null,
      aspect_ratio: null, alt_text: 'A comet', sort_order: 0, created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    } as never).execute()
    await db.insertInto('greenfield_mentions').values({
      mention_id: `x406-mention-${suffix}`, source_type: 'post', source_id: media,
      mentioned_account_id: other.accountId, mentioned_actor_id: other.actorId,
      handle_at_mention: other.handle, created_at: new Date(),
    } as never).execute()
    await seedPost('link', author, `${token} bright dull`, {kind: 'link', like_count: 1, link_domain: 'example.invalid'})
    await seedPost('theirs', other, `${token} bright comet`, {kind: 'media', like_count: 20, reply_count: 9, repost_count: 9})

    const run = async (raw: Record<string, unknown>, id: string) =>
      (await search.search({query: token, entityTypes: ['post'], ...raw}, ctx(viewer, id))).results.map(row => row.entityId)

    expect(await run({}, 'all')).toHaveLength(3)
    expect(await run({exactPhrase: 'bright comet'}, 'exact')).toHaveLength(2)
    expect(await run({excludeWords: 'dull'}, 'exclude')).toHaveLength(2)
    expect(await run({authorHandles: `@${author.handle}`}, 'author')).toHaveLength(2)
    expect(await run({mentionedHandles: other.handle}, 'mentioned')).toEqual([media])
    expect(await run({hasMedia: true}, 'media')).toEqual([media])
    expect(await run({hasLink: true}, 'link')).toHaveLength(1)
    expect(await run({minLikes: 10, minReplies: 3, minReposts: 2}, 'engagement')).toHaveLength(2)
    expect(await run({postKinds: 'link'}, 'kind')).toHaveLength(1)
    // The count is live: drop it under the minimum and the post leaves,
    // with no reindex in between.
    await db.updateTable('posts').set({like_count: 0}).where('id', '=', media).execute()
    expect(await run({minLikes: 10}, 'live-count')).toHaveLength(1)
    // A post-only filter matches no identity, however well it matches.
    const people = await search.search({query: token, hasMedia: true}, ctx(viewer, 'post-only'))
    expect(people.results.every(row => row.entityType === 'post')).toBe(true)
    expect(people.totals.profile).toBe(0)
  })

  it('a block, a private audience, a deletion and a private identity win over a stale index, totals included', async () => {
    const token = `x406stale${suffix}`
    const flipped = await seedPost('flipped', author, `${token} was public`, {})
    const deleted = await seedPost('deleted', author, `${token} was here`, {})
    const blocked = await seedPost('blocked', other, `${token} blocked words`, {})
    const before = await search.search({query: token, entityTypes: ['post']}, ctx(viewer, 'stale-before'))
    expect(before.totals.post).toBe(3)

    // The index still says public and active for all three.
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', flipped).execute()
    await db.updateTable('posts').set({deleted_at: new Date()}).where('id', '=', deleted).execute()
    await db.insertInto('blocks').values({
      id: `x406-block-${suffix}`, blocker_actor_id: other.actorId, blocked_actor_id: viewer.actorId,
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    } as never).execute()

    const after = await search.search({query: token, entityTypes: ['post']}, ctx(viewer, 'stale-after'))
    expect(after.results).toEqual([])
    expect(after.totals.post).toBe(0)
    // The author still finds their own private post.
    const own = await search.search({query: token, entityTypes: ['post']}, ctx(author, 'stale-own'))
    expect(own.results.map(row => row.entityId)).toContain(flipped)
    expect(own.results.map(row => row.entityId)).not.toContain(deleted)
    void blocked

    const profileToken = `x406hidden${suffix}`
    await new SearchRepository(db).upsertDocument({
      documentId: `profile:profile-${author.actorId}`, schemaVersion: '1.0.0', entityType: 'profile',
      entityId: `profile-${author.actorId}`, sourceVersion: 1, accountId: author.accountId, ownerId: author.actorId,
      title: profileToken, body: profileToken, summary: undefined, keywords: [profileToken], tags: [],
      visibility: 'public', status: 'active', language: 'en', metadata: {handle: author.handle, kind: 'person'},
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), indexedAt: new Date().toISOString(),
    })
    expect((await search.search({query: profileToken}, ctx(viewer, 'profile-before'))).totals.profile).toBe(1)
    await db.updateTable('profiles').set({visibility: 'private'}).where('actor_id', '=', author.actorId).execute()
    const hidden = await search.search({query: profileToken}, ctx(viewer, 'profile-after'))
    expect(hidden.results).toEqual([])
    expect(hidden.totals.profile).toBe(0)
    await db.updateTable('profiles').set({visibility: 'public'}).where('actor_id', '=', author.actorId).execute()
  })

  it('saved searches are private, editable in place, capped and honest about names', async () => {
    const saved = await search.createSaved(ctx(viewer, 'save'), {
      name: 'Comets', query: `x406bright${suffix}`, entityTypes: ['post'],
      authorHandles: [author.handle], hasMedia: true, minLikes: 5, sort: 'recent',
    })
    expect(saved.filters).toMatchObject({authorHandles: [author.handle], hasMedia: true, minLikes: 5, sort: 'recent'})
    expect((await search.listSaved(ctx(other, 'save-other-list'))).items.map(row => row.savedSearchId)).not.toContain(saved.savedSearchId)
    await expect(search.patchSaved(ctx(other, 'save-other-patch'), saved.savedSearchId, {name: 'Taken'})).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(search.deleteSaved(ctx(other, 'save-other-delete'), saved.savedSearchId)).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(search.createSaved(ctx(viewer, 'save-dupe'), {name: 'comets', query: 'anything'})).rejects.toMatchObject({code: 'CONFLICT'})
    await expect(
      search.createSaved(ctx(viewer, 'save-foreign'), {name: 'Foreign', query: 'anything', accountId: other.accountId}),
    ).rejects.toMatchObject({code: 'FORBIDDEN'})

    const edited = await search.patchSaved(ctx(viewer, 'save-edit'), saved.savedSearchId, {
      name: 'Comets, quieter', query: `x406bright${suffix}`, entityTypes: ['post'], excludeWords: ['dull'],
    })
    expect(edited.savedSearchId).toBe(saved.savedSearchId)
    expect(edited.filters).toMatchObject({excludeWords: ['dull']})
    expect((await search.listSaved(ctx(viewer, 'save-list'))).items).toHaveLength(1)

    const now = new Date()
    await db.insertInto('saved_searches').values(Array.from({length: 50}, (_, i) => ({
      saved_search_id: `x406-cap-${suffix}-${i}`, account_id: other.accountId, name: `Cap ${i}`,
      query: 'comet', filters: {}, created_at: now, updated_at: now,
    })) as never).execute()
    await expect(search.createSaved(ctx(other, 'save-cap'), {name: 'One more', query: 'comet'})).rejects.toMatchObject({code: 'CONFLICT'})
  })

  it('about is coarse, explains its marks, and never opens a private identity', async () => {
    const now = new Date()
    await db.insertInto('greenfield_verification_statuses').values([
      {account_id: author.accountId, state: 'verified', verification_type: 'person', active_application_id: null, effective_at: now, reverification_due_at: null, revision: 1, updated_at: now, verified_via: 'application', verified_by_org_id: null},
      {account_id: org.accountId, state: 'verified', verification_type: 'organization', active_application_id: null, effective_at: now, reverification_due_at: null, revision: 1, updated_at: now, verified_via: 'application', verified_by_org_id: null},
    ] as never).execute()
    invalidatePublicIdentity()
    await db.insertInto('greenfield_handle_history').values([
      {history_id: `x408-h1-${suffix}`, account_id: author.accountId, handle: `oldsecretname${suffix}`, action: 'claimed', created_at: new Date('2026-03-17T12:00:00Z')},
      {history_id: `x408-h2-${suffix}`, account_id: author.accountId, handle: author.handle, action: 'changed', created_at: new Date('2026-11-02T12:00:00Z')},
    ] as never).execute()
    await db.insertInto('greenfield_pages').values({
      actor_id: org.actorId, category: 'company', about: 'A company', links: JSON.stringify([]), created_at: now, updated_at: now,
    } as never).execute()
    await db.insertInto('greenfield_page_affiliations').values({
      affiliation_id: randomUUID(), page_actor_id: org.actorId, person_actor_id: author.actorId,
      title: 'Founder', state: 'active', invited_by: 'page', person_hidden: false, page_hidden: false,
      created_at: now, updated_at: now, accepted_at: now,
    } as never).execute()

    const resolved = await about.about(author.handle, viewer.actorId)
    expect(resolved.status).toBe('ok')
    if (resolved.status !== 'ok') return
    expect(resolved.about).toMatchObject({
      handle: author.handle,
      kind: 'person',
      joinedMonth: '2026-03',
      verification: {status: 'verified', type: 'person', basis: {via: 'application'}},
      handleHistory: {recorded: true, changes: 1, lastChangedMonth: '2026-11'},
      affiliations: [{pageHandle: org.handle, title: 'Founder', basis: 'dual_consent_verified_organisation'}],
    })
    const wire = JSON.stringify(resolved.about)
    expect(wire).not.toContain('oldsecretname')
    expect(wire).not.toContain('precise place')
    expect(wire).not.toContain(author.accountId)
    expect(wire).not.toContain('2026-03-17')
    expect(wire.toLowerCase()).not.toContain('premium')

    const page = await about.about(org.handle, viewer.actorId)
    expect(page.status === 'ok' && page.about.page).toEqual({category: 'company', verifiedOrganisation: true})

    // Blocked in either direction, and private: the identity page's own answers.
    expect((await about.about(other.handle, viewer.actorId)).status).toBe('not-visible')
    await db.updateTable('profiles').set({visibility: 'private'}).where('actor_id', '=', author.actorId).execute()
    expect((await about.about(author.handle, viewer.actorId)).status).toBe('not-visible')
    expect((await about.about(author.handle, null)).status).toBe('not-visible')
    await db.updateTable('profiles').set({visibility: 'public'}).where('actor_id', '=', author.actorId).execute()
    expect((await about.about(`x408missing${suffix}`, viewer.actorId)).status).toBe('missing')

    // A secondary identity has no handle-change record, and says so.
    const secondaryActor = `x408-secondary-actor-${suffix}`
    const secondaryHandle = `x408second${suffix}`
    await db.insertInto('actors').values({id: secondaryActor, account_id: author.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as never).execute()
    await seedProfile(secondaryActor, secondaryHandle, 'Secondary', {})
    const secondary = await about.about(secondaryHandle, viewer.actorId)
    expect(secondary.status === 'ok' && secondary.about.handleHistory).toEqual({recorded: false})
  })

  it('account deletion erases saved and recent searches, and only that account', async () => {
    const doomed = person('doomed')
    await seedIdentity(doomed, 'Doomed')
    const now = new Date()
    const saved = await search.createSaved(ctx(doomed, 'save-doomed'), {
      name: 'Private comets', query: 'x406bright' + suffix, entityTypes: ['post'],
      authorHandles: [author.handle], excludeWords: ['dull'], hasMedia: true, minLikes: 5,
    })
    expect(saved.filters).toMatchObject({authorHandles: [author.handle], excludeWords: ['dull'], hasMedia: true, minLikes: 5})
    await db.insertInto('recent_searches').values([
      {recent_search_id: 'x406-recent-doomed-' + suffix, account_id: doomed.accountId, query: 'x406bright' + suffix, normalized_query: 'x406bright' + suffix, filters: {hasMedia: true}, searched_at: now, created_at: now},
      {recent_search_id: 'x406-recent-control-' + suffix, account_id: viewer.accountId, query: 'x406control' + suffix, normalized_query: 'x406control' + suffix, filters: {}, searched_at: now, created_at: now},
    ] as never).execute()
    await db.insertInto('saved_searches').values({
      saved_search_id: 'x406-saved-control-' + suffix, account_id: viewer.accountId, name: 'Control ' + suffix,
      query: 'comet', filters: {}, created_at: now, updated_at: now,
    } as never).execute()

    const service = new GreenfieldAccountDataService(db)
    const request = await service.requestDeletion(doomed.accountId, 'delete-x406-' + suffix, {at: new Date(), strength: 'strong'}, true)
    await db.updateTable('greenfield_account_data_requests').set({not_before: new Date(0)}).where('data_request_id', '=', request.data_request_id).execute()
    const completed = await service.advance(doomed.accountId, request.data_request_id)
    expect(completed.request.state).toBe('COMPLETED')
    expect(await db.selectFrom('saved_searches').selectAll().where('account_id', '=', doomed.accountId).execute()).toEqual([])
    expect(await db.selectFrom('recent_searches').selectAll().where('account_id', '=', doomed.accountId).execute()).toEqual([])
    expect(await db.selectFrom('saved_searches').selectAll().where('saved_search_id', '=', 'x406-saved-control-' + suffix).executeTakeFirst()).toBeTruthy()
    expect(await db.selectFrom('recent_searches').selectAll().where('recent_search_id', '=', 'x406-recent-control-' + suffix).executeTakeFirst()).toBeTruthy()
  })

  async function seedIdentity(who: {accountId: string; actorId: string; handle: string}, displayName: string, options: {kind?: string; location?: string; joined?: Date} = {}) {
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({account_id: who.accountId, primary_handle: who.handle, status: 'active', created_at: now, updated_at: now} as never).execute()
    await db.insertInto('actors').values({id: who.actorId, account_id: who.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as never).execute()
    await seedProfile(who.actorId, who.handle, displayName, options)
  }

  async function seedProfile(actorId: string, handle: string, displayName: string, options: {kind?: string; location?: string; joined?: Date}) {
    const now = new Date()
    await db.insertInto('profiles').values({
      id: `profile-${actorId}`, actor_id: actorId, handle, display_name: displayName, kind: options.kind ?? 'person',
      bio: '', avatar_url: null, cover_url: null, cover_colour: null, pronouns: null,
      location_label: options.location ?? null, location_visibility: options.location ? 'public' : null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null,
      focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now,
      visibility: 'public', module_count: 0, featured_module_ids: [], identity_claims: [],
      joined_at: options.joined ?? now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
  }

  async function seedPost(name: string, who: {accountId: string; actorId: string; handle: string}, text: string, extra: Record<string, unknown>): Promise<string> {
    const now = new Date()
    const id = `x406-post-${name}-${suffix}`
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
      metadata: {handle: who.handle, kind: String(extra.kind ?? 'text'), audience: 'public'},
      createdAt: now.toISOString(), updatedAt: now.toISOString(), indexedAt: now.toISOString(),
    })
    return id
  }
})
