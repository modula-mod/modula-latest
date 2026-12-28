import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {PostRepository} from '../src/domains/posts/repository.js'
import {PublicIdentityPreviewService} from '../src/domains/profiles/public-preview.js'
import {ProfileRepository} from '../src/domains/profiles/repository.js'
import {InteractedPostsService, parseInteractionKinds} from '../src/domains/search/interacted.js'

/**
 * Finds 1004 and 1002. The preview tests compare against the real
 * signed-out reads, not against a hand-written expectation of them:
 * if the two ever disagree, the preview is lying and this fails.
 */

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('find 1002 interaction scope parsing', () => {
  it('defaults to the three real kinds and refuses opened rather than faking it', () => {
    expect(parseInteractionKinds(undefined)).toEqual(['reacted', 'commented', 'saved'])
    expect(parseInteractionKinds('saved, reacted, saved')).toEqual(['saved', 'reacted'])
    for (const raw of ['opened', 'seen', 'reacted,impressions', ',', 3]) {
      expect(() => parseInteractionKinds(raw)).toThrowError(expect.objectContaining({code: 'VALIDATION_FAILED'}))
    }
  })
})

describeIfDb('finds 1004 and 1002 against the database', () => {
  let db: ModulaDb
  let preview: PublicIdentityPreviewService
  let interacted: InteractedPostsService
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const me = person('me')
  const author = person('author')
  const other = person('other')
  const t0 = new Date('2026-12-01T10:00:00Z').getTime()
  const at = (minutes: number) => new Date(t0 + minutes * 60_000)

  function person(name: string) {
    return {accountId: `x1002-${name}-${suffix}`, actorId: `x1002-${name}-actor-${suffix}`, handle: `x1002${name}${suffix}`.slice(0, 30)}
  }

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    preview = new PublicIdentityPreviewService(db)
    interacted = new InteractedPostsService(db)
    await seedIdentity(me, 'Me')
    await seedIdentity(author, 'Author')
    await seedIdentity(other, 'Other')
  })

  afterAll(async () => { await db?.destroy() })

  it('public preview is the real signed-out read, explained and audited', async () => {
    const publicPost = await seedPost('mine-public', me, `x1004 open words ${suffix}`, {created_at: at(10), updated_at: at(10)})
    await seedPost('mine-private', me, `x1004 private words ${suffix}`, {audience: 'private', created_at: at(11), updated_at: at(11)})
    await seedPost('mine-followers', me, `x1004 followers words ${suffix}`, {audience: 'followers', created_at: at(12), updated_at: at(12)})
    const now = new Date()
    await db.insertInto('profile_links').values([
      {id: `x1004-link-pub-${suffix}`, profile_id: `profile-${me.actorId}`, label: 'Open', url: 'https://example.invalid/open', domain: 'example.invalid', visibility: 'public', sort_order: 0, created_at: now, updated_at: now, deleted_at: null, version: 1},
      {id: `x1004-link-priv-${suffix}`, profile_id: `profile-${me.actorId}`, label: 'Hidden', url: 'https://example.invalid/hidden', domain: 'example.invalid', visibility: 'private', sort_order: 1, created_at: now, updated_at: now, deleted_at: null, version: 1},
    ] as never).execute()

    const result = await preview.preview(me.actorId, me.accountId, {limit: 20, cursor: null, requestId: `x1004-req-${suffix}`})
    expect(result).toMatchObject({preview: true, readOnly: true, viewerClass: 'anonymous', visible: true})
    // Byte for byte the anonymous DTO and posts, not a re-derivation.
    expect(result.identity).toEqual(await new ProfileRepository(db).getByActorId(me.actorId, null))
    expect(result.posts.items).toEqual(await new PostRepository(db).listForHandle(me.handle, 20, null, null))
    expect(result.posts.items.map(post => post.id)).toEqual([publicPost])
    expect(result.identity?.links.map(link => link.label)).toEqual(['Open'])
    expect(JSON.stringify(result)).not.toContain('private words')
    expect(JSON.stringify(result)).not.toContain('followers words')
    expect(JSON.stringify(result)).not.toContain('example.invalid/hidden')
    expect(result.explanations.find(row => row.item === 'identity')).toMatchObject({visible: true, setting: 'public'})
    expect(result.explanations.find(row => row.item === 'likes')).toMatchObject({visible: false, setting: 'private'})
    expect(result.scope.notPreviewed).toContain('search')
    expect(result.scope.unavailableViewerClasses).toContain('follower')
    const audit = await db.selectFrom('audit_events').selectAll()
      .where('event_type', '=', 'identity.public-preview').where('actor_id', '=', me.actorId).execute()
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0]?.metadata)).not.toContain('open words')
  })

  it('a private identity previews as nothing, counts included', async () => {
    await seedPost('other-public', other, `x1004 other open ${suffix}`, {created_at: at(20), updated_at: at(20)})
    await db.updateTable('profiles').set({visibility: 'private', bio: `secret bio ${suffix}`}).where('actor_id', '=', other.actorId).execute()
    const result = await preview.preview(other.actorId, other.accountId, {limit: 20, cursor: null})
    expect(result.visible).toBe(false)
    expect(result.identity).toBeNull()
    expect(result.posts.items).toEqual([])
    expect(result.explanations.every(row => !row.visible)).toBe(true)
    expect(JSON.stringify(result)).not.toContain('secret bio')
    expect(JSON.stringify(result)).not.toContain('other open')
    await db.updateTable('profiles').set({visibility: 'public', bio: ''}).where('actor_id', '=', other.actorId).execute()
  })

  it('interacted search covers reacted, commented and saved, and only those', async () => {
    const token = `x1002comet${suffix}`
    const reacted = await seedPost('reacted', author, `${token} reacted`, {created_at: at(30), updated_at: at(30)})
    const commented = await seedPost('commented', author, `${token} commented`, {created_at: at(31), updated_at: at(31)})
    const saved = await seedPost('saved', other, `${token} saved`, {created_at: at(32), updated_at: at(32)})
    await seedPost('untouched', author, `${token} untouched`, {created_at: at(33), updated_at: at(33)})
    await db.insertInto('greenfield_reactions').values({
      reaction_id: `x1002-r-${suffix}`, actor_id: me.actorId, post_id: reacted, reaction_type: 'love', created_at: at(40), updated_at: at(40),
    } as never).execute()
    await db.insertInto('greenfield_comments').values({
      comment_id: `x1002-c-${suffix}`, post_id: commented, author_actor_id: me.actorId,
      parent_comment_id: null, root_comment_id: null, text: 'mine', depth: 0, created_at: at(41), updated_at: at(41),
    } as never).execute()
    await db.insertInto('post_saves').values({
      id: `x1002-s-${suffix}`, actor_id: me.actorId, post_id: saved, created_at: at(42), updated_at: at(42), deleted_at: null, version: 1,
    } as never).execute()
    // A second touch on one post: one result, both kinds named.
    await db.insertInto('post_saves').values({
      id: `x1002-s2-${suffix}`, actor_id: me.actorId, post_id: reacted, created_at: at(43), updated_at: at(43), deleted_at: null, version: 1,
    } as never).execute()

    const all = await interacted.search(me.actorId, {q: token, limit: 20, cursor: null})
    expect(all.items.map(row => row.post.id)).toEqual([reacted, saved, commented])
    expect(all.items[0]?.interactions).toEqual(['reacted', 'saved'])
    expect(all.scope.unavailable).toEqual(['opened'])
    expect((await interacted.search(me.actorId, {q: token, kinds: 'commented', limit: 20, cursor: null})).items.map(r => r.post.id)).toEqual([commented])
    expect((await interacted.search(me.actorId, {q: token, authorHandle: `@${other.handle}`, limit: 20, cursor: null})).items.map(r => r.post.id)).toEqual([saved])
    expect((await interacted.search(me.actorId, {q: token, createdAfter: at(31).toISOString(), createdBefore: at(32).toISOString(), limit: 20, cursor: null})).items.map(r => r.post.id)).toEqual([commented])
    // ILIKE wildcards in the query are text, not a pattern.
    expect((await interacted.search(me.actorId, {q: '%', limit: 20, cursor: null})).items).toEqual([])
    // Nobody else inherits my scope.
    expect((await interacted.search(author.actorId, {q: token, limit: 20, cursor: null})).items).toEqual([])
    await expect(interacted.search(me.actorId, {q: token, cursor: 'nonsense', limit: 20})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  it('read-time truth wins: private flip, block, deletion and un-touching all leave', async () => {
    const token = `x1002stale${suffix}`
    const flipped = await seedPost('flipped', author, `${token} flipped`, {created_at: at(50), updated_at: at(50)})
    const blocked = await seedPost('blocked', other, `${token} blocked`, {created_at: at(51), updated_at: at(51)})
    const kept = await seedPost('kept', author, `${token} kept`, {created_at: at(52), updated_at: at(52)})
    for (const [name, postId, minute] of [['f', flipped, 60], ['b', blocked, 61], ['k', kept, 62]] as const) {
      await db.insertInto('greenfield_reactions').values({
        reaction_id: `x1002-r${name}-${suffix}`, actor_id: me.actorId, post_id: postId, reaction_type: 'like', created_at: at(minute), updated_at: at(minute),
      } as never).execute()
    }
    expect((await interacted.search(me.actorId, {q: token, limit: 20, cursor: null})).items).toHaveLength(3)

    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', flipped).execute()
    await db.insertInto('blocks').values({
      id: `x1002-block-${suffix}`, blocker_actor_id: other.actorId, blocked_actor_id: me.actorId,
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    } as never).execute()
    const after = await interacted.search(me.actorId, {q: token, limit: 20, cursor: null})
    expect(after.items.map(row => row.post.id)).toEqual([kept])
    expect(JSON.stringify(after)).not.toContain(flipped)
    expect(JSON.stringify(after)).not.toContain(blocked)

    // Un-reacting is the removal: no separate history copy survives.
    await db.deleteFrom('greenfield_reactions').where('post_id', '=', kept).where('actor_id', '=', me.actorId).execute()
    expect((await interacted.search(me.actorId, {q: token, limit: 20, cursor: null})).items).toEqual([])
    await db.deleteFrom('blocks').where('id', '=', `x1002-block-${suffix}`).execute()
  })

  it('pages on interaction time without hidden posts eating slots', async () => {
    const token = `x1002page${suffix}`
    const ids: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const id = await seedPost(`page-${i}`, author, `${token} ${i}`, {created_at: at(70 + i), updated_at: at(70 + i)})
      ids.push(id)
      await db.insertInto('post_saves').values({
        id: `x1002-page-s${i}-${suffix}`, actor_id: me.actorId, post_id: id,
        created_at: at(80 + i), updated_at: at(80 + i), deleted_at: null, version: 1,
      } as never).execute()
    }
    // The newest candidate is invisible now; page one is still full.
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', ids[3]!).execute()
    const first = await interacted.search(me.actorId, {q: token, limit: 2, cursor: null})
    expect(first.items.map(row => row.post.id)).toEqual([ids[2], ids[1]])
    expect(first.hasMore).toBe(true)
    const second = await interacted.search(me.actorId, {q: token, limit: 2, cursor: first.nextCursor})
    expect(second.items.map(row => row.post.id)).toEqual([ids[0]])
    expect(second.hasMore).toBe(false)
    expect(second.nextCursor).toBeNull()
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

  async function seedPost(name: string, who: {actorId: string}, text: string, extra: Record<string, unknown>): Promise<string> {
    const now = new Date()
    const id = `x1002-post-${name}-${suffix}`
    await db.insertInto('posts').values({
      id, author_actor_id: who.actorId, kind: 'text', text, feed: 'forYou', audience: 'public',
      reply_permission: 'everyone', idempotency_key: null, link_domain: null, link_title: null,
      link_description: null, link_image: null, module_name: null, module_action_label: null,
      module_status: null, glow_colour: null, like_count: 0, reaction_count: 0, quote_count: 0,
      reply_count: 0, repost_count: 0, community_id: null, community_moderation_state: null,
      community_featured_at: null, edited_at: null, edit_count: 0, created_at: now, updated_at: now,
      deleted_at: null, version: 1, ...extra,
    } as never).execute()
    return id
  }
})
