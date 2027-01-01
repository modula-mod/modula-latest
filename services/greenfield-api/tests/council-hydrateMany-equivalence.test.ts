import {randomUUID} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {Kysely, PostgresDialect} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import type {Database} from '../src/database/types.js'
import {migrateUp} from '../src/database/migrate.js'
import {PostRepository} from '../src/domains/posts/repository.js'
import {FeedService} from '../src/domains/feeds/service.js'

// Council 2026-12-14, batched feed hydration. The golden file was captured
// from the OLD sequential code at main 5dcd38f1 (post-#451, so
// replyPermission is present on the base DTO, on the recursively hydrated
// quoted post, and on the profile-reply projection) before the batched
// implementation replaced it. Equivalence is canonical JSON: object keys
// sorted recursively, undefined properties dropped exactly as JSON drops
// them, null preserved, dates as the ISO strings the DTO carries, array
// order asserted (never sorted). The only normalisations are the random
// run suffix in seeded ids/handles and the random
// tab UUIDs and wall-clock times of materialised built-in tabs (their key, title, icon, position, hidden
// flag, version and target are still asserted). Set COUNCIL_GOLDEN_OUT to
// recapture; normal runs compare against the committed golden.
// #671 adds coAuthors to both article views. Neither fixture has
// accepted co-authors. The only two changes are empty byline arrays.
// 2026-12-16 identity media (188): the Pictures built-in tab intentionally
// joins every tab set (canonical position 2 on a fresh profile, appended
// after the current max on a partial one), so the golden tab arrays were
// recaptured with exactly that tab and nothing else.
// 2026-12-15 merge train: find 196 intentionally adds the badge claim
// record (description, awardedAt, issuerLabel, status, expiresAt) to
// every badge DTO, so the golden badge objects were updated with exactly
// those seeded facts and nothing else; equivalence assertions unchanged.
// Article summaries include tags after migration 197. The seeded article
// has none, so both signed-in and anonymous snapshots expect tags: [].
//
// Matrix: empty page; repeat author starting with no built-in tabs
// (materialisation exactly once, no double-insert on rerun); an author
// with some built-ins missing (appended after the current max position);
// self-author (hidden tab and private link included); private-profile
// author of a public post; blocked and missing authors skipped in input
// order; badge/affiliation/live/follow-bearing author; a verified page
// author; ordered profile links; media ordering with a deleted media row
// excluded; ordered rich content attachments; link, module and long
// kinds; edited post; quote, quote of a deleted post, quote of a private
// post, a quote whose quoted author is blocked (policy
// denies it to null), and a quote of a missing-author post (the quoting
// post is skipped, exactly as the sequential code skipped it); article with a
// header attachment and article with no article row; viewer
// reaction/save/repost including deleted save/repost rows; anonymous
// viewer; a profile reply; and one filtered-feed shape (mediaOnly over
// collectFilteredPosts, scanning past a full upstream page of text).
// post_content has no soft-delete column, so deleted content cannot exist
// to seed; deleted media is the soft-delete case.
const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const FIXED = new Date('2026-12-14T20:00:00.000Z')

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

function normalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalise)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = normalise(v)
    if ('builtinKey' in out && 'position' in out && 'hidden' in out) {
      out.id = out.kind === 'builtin' ? 'builtin-' + String(out.builtinKey) : 'tab-' + String(out.title)
      if (out.kind === 'builtin') { out.createdAt = 'materialised'; out.updatedAt = 'materialised' }
    }
    return out
  }
  return value
}

describeIfDb('council hydrateMany equivalence and query bound', () => {
  let db: Kysely<Database>
  let pool: pg.Pool
  let queries = 0
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const id = (name: string) => 'cncl-' + name + '-' + suffix
  type Row = Database['posts']
  type Internals = {
    hydrateMany(rows: Row[], viewer: string | null): Promise<Array<Record<string, any>>>
    hydrate(row: Row, viewer: string | null): Promise<Record<string, any>>
    listHome(mode: string, limit: number, cursor: string | null, excluded: string[], viewer: string | null): Promise<unknown[]>
    listRepliesForHandle(handle: string, limit: number, cursor: string | null, viewer: string | null): Promise<Array<Record<string, any>> | null>
  }
  let repo: Internals
  let postRepository: PostRepository

  async function identity(
    name: string,
    options: {visibility?: 'public' | 'private'; organisation?: boolean; publicLikes?: boolean} = {},
  ) {
    const accountId = id(name + '-acct'), actorId = id(name + '-actor'), profileId = id(name + '-prof')
    const handle = ('c' + name + suffix).slice(0, 24)
    await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: handle, status: 'active', created_at: FIXED, updated_at: FIXED}).execute()
    await db.insertInto('actors').values({id: actorId, account_id: accountId, kind: options.organisation ? 'organisation' : 'person', created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1}).execute()
    await db.insertInto('profiles').values({
      id: profileId, actor_id: actorId, handle, display_name: name, kind: options.organisation ? 'organisation' : 'person', bio: '', avatar_url: null,
      cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null,
      focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: '',
      focus_status_updated_at: FIXED, visibility: options.visibility ?? 'public',
      ...(options.publicLikes ? {public_likes: true} : {}),
      module_count: 0, featured_module_ids: [], identity_claims: [],
      joined_at: FIXED, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1,
    }).execute()
    return {accountId, actorId, profileId, handle}
  }

  async function post(
    name: string,
    actorId: string,
    kind: Row['kind'] = 'text',
    minutes = 0,
    extra: Partial<Row> = {},
  ) {
    const at = new Date(FIXED.getTime() + minutes * 60_000)
    await db.insertInto('posts').values({
      id: id(name), author_actor_id: actorId, kind, text: 'text-' + name, feed: 'following', audience: 'public',
      reply_permission: 'everyone', idempotency_key: null, link_domain: null, link_title: null,
      link_description: null, link_image: null, module_name: null, module_action_label: null, module_status: null,
      glow_colour: null, like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0,
      created_at: at, updated_at: at, deleted_at: null, version: 1, ...extra,
    } as never).execute()
    return id(name)
  }

  async function attachment(name: string, accountId: string, kind: 'image' | 'pdf', extra: Record<string, unknown> = {}) {
    await db.insertInto('attachments').values({
      attachment_id: id(name), owner_account_id: accountId, kind,
      mime_type: kind === 'image' ? 'image/png' : 'application/pdf',
      original_filename: name + (kind === 'image' ? '.png' : '.pdf'),
      byte_size: '1234', checksum: 'checksum-' + name, storage_key: null, storage_provider: 'local',
      status: 'ready', width: kind === 'image' ? 800 : null, height: kind === 'image' ? 600 : null,
      duration_seconds: null, page_count: kind === 'pdf' ? 3 : null,
      thumbnail_key: null, preview_key: null, metadata: {}, attached_at: FIXED,
      created_at: FIXED, updated_at: FIXED, ...extra,
    } as never).execute()
    return id(name)
  }

  async function tab(name: string, actorId: string, kind: string, builtinKey: string | null, position: number, hidden = false) {
    await db.insertInto('greenfield_profile_tabs').values({
      tab_id: randomUUID(), owner_actor_id: actorId, kind, builtin_key: builtinKey,
      title: 'Tab ' + name, icon: 'star', target: kind === 'builtin' ? {} : {url: 'https://example.invalid/' + name},
      position, hidden, version: 1, created_at: FIXED, updated_at: FIXED, deleted_at: null,
    } as never).execute()
  }

  const rowsFor = async (ids: string[]) => {
    const rows = await db.selectFrom('posts').selectAll().where('id', 'in', ids).execute()
    return ids.map(wanted => rows.find(row => row.id === wanted)!).filter(Boolean)
  }
  const builtinTabs = (actorId: string) => db.selectFrom('greenfield_profile_tabs')
    .select(['tab_id', 'builtin_key', 'position'])
    .where('owner_actor_id', '=', actorId).where('kind', '=', 'builtin').where('deleted_at', 'is', null)
    .orderBy('position', 'asc').execute()

  let viewer: Awaited<ReturnType<typeof identity>>
  let author: Awaited<ReturnType<typeof identity>>
  let partial: Awaited<ReturnType<typeof identity>>
  let filterViewer: Awaited<ReturnType<typeof identity>>
  let matrixIds: string[] = []
  let expectedIds: string[] = []

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    pool = new pg.Pool({connectionString: databaseUrl!, max: 10})
    // Test-only instrumentation on the exact pool the repository uses.
    db = new Kysely<Database>({dialect: new PostgresDialect({pool}), log: event => { if (event.level === 'query') queries += 1 }})
    postRepository = new PostRepository(db, 'http://127.0.0.1:4047')
    repo = postRepository as unknown as Internals

    viewer = await identity('viewer')
    author = await identity('author', {publicLikes: true})
    const priv = await identity('priv', {visibility: 'private'})
    const blocked = await identity('blocked')
    partial = await identity('partial')
    const page = await identity('page', {organisation: true})
    await db.insertInto('blocks').values({id: id('block'), blocker_actor_id: viewer.actorId, blocked_actor_id: blocked.actorId, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1}).execute()
    // Missing author: an actor with no profile row.
    await db.insertInto('greenfield_accounts').values({account_id: id('ghost-acct'), primary_handle: ('cghost' + suffix).slice(0, 24), status: 'active', created_at: FIXED, updated_at: FIXED}).execute()
    await db.insertInto('actors').values({id: id('ghost-actor'), account_id: id('ghost-acct'), kind: 'person', created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1}).execute()

    // Author dressing: ordered links (plus a private one), follows both
    // ways with the viewer, a live stream, two badges, a displayable
    // affiliation to a verified page, and custom tabs (one hidden) with
    // NO built-ins yet.
    await db.insertInto('profile_links').values([
      {id: id('link2'), profile_id: author.profileId, label: 'Second', url: 'https://example.invalid/2', domain: 'example.invalid', visibility: 'public', sort_order: 2, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('link1'), profile_id: author.profileId, label: 'First', url: 'https://example.invalid/1', domain: 'example.invalid', visibility: 'public', sort_order: 1, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('linkp'), profile_id: author.profileId, label: 'Private', url: 'https://example.invalid/p', domain: 'example.invalid', visibility: 'private', sort_order: 0, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('linkself'), profile_id: viewer.profileId, label: 'Mine', url: 'https://example.invalid/me', domain: 'example.invalid', visibility: 'private', sort_order: 1, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
    ]).execute()
    await db.insertInto('follows').values([
      {id: id('f1'), follower_actor_id: viewer.actorId, followed_actor_id: author.actorId, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('f2'), follower_actor_id: author.actorId, followed_actor_id: viewer.actorId, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
    ]).execute()
    await db.insertInto('live_streams').values({
      id: id('live'), host_actor_id: author.actorId, title: 'Council live', status: 'live', audience: 'public',
      scheduled_for: null, started_at: FIXED, ended_at: null, viewer_count: 3, peak_viewers: 5,
      chat_mode: 'open', recording_url: null, replay_reel_id: null, created_at: FIXED, updated_at: FIXED,
    }).execute()
    for (const badgeId of ['founder', 'builder']) {
      await db.insertInto('greenfield_identity_badges').values({
        badge_row_id: id('badge-' + badgeId), subject_actor_id: author.actorId, badge_id: badgeId,
        state: 'active', source: 'grant', basis_actor_id: null, granted_by_account_id: null,
        evidence: {}, awarded_at: FIXED, revoked_at: null, revoke_reason: null, revision: 1,
        created_at: FIXED, updated_at: FIXED,
      } as never).execute()
    }
    await db.insertInto('greenfield_verification_statuses').values({
      account_id: page.accountId, state: 'verified', verification_type: 'organization',
      active_application_id: null, effective_at: FIXED, reverification_due_at: null, revision: 1,
      updated_at: FIXED, verified_via: 'application', verified_by_org_id: null,
    } as never).execute()
    await db.insertInto('greenfield_pages').values({
      actor_id: page.actorId, category: 'company', about: 'Council page',
      links: JSON.stringify([{label: 'Site', url: 'https://example.invalid'}]), created_at: FIXED, updated_at: FIXED,
    } as never).execute()
    await db.insertInto('greenfield_page_affiliations').values({
      affiliation_id: randomUUID(), page_actor_id: page.actorId, person_actor_id: author.actorId,
      title: 'Founder', state: 'active', invited_by: 'page', person_hidden: false, page_hidden: false,
      created_at: FIXED, updated_at: FIXED, accepted_at: FIXED,
    } as never).execute()
    await tab('tabcust', author.actorId, 'link', null, 10)
    await tab('tabhidden', author.actorId, 'link', null, 11, true)
    await tab('tabself', viewer.actorId, 'link', null, 10, true)
    // Partial built-ins: posts/media present, a custom tab at 7, so the
    // three missing built-ins must append at 8, 9, 10.
    await tab('tabpp', partial.actorId, 'builtin', 'posts', 0)
    await tab('tabpm', partial.actorId, 'builtin', 'media', 1)
    await tab('tabpc', partial.actorId, 'link', null, 7)

    const first = await post('p1', author.actorId, 'text', 1, {
      reply_permission: 'followers', like_count: 4, reaction_count: 5, reply_count: 2,
      repost_count: 1, quote_count: 1, edit_count: 2, edited_at: new Date(FIXED.getTime() + 90_000), version: 3,
    })
    const repeat = await post('p2', author.actorId, 'text', 2)
    const self = await post('pself', viewer.actorId, 'text', 3, {reply_permission: 'none'})
    const privateAuthor = await post('ppriv', priv.actorId, 'text', 4)
    const blockedPost = await post('pblocked', blocked.actorId, 'text', 5)
    const ghost = await post('pghost', id('ghost-actor'), 'text', 5)
    const partialPost = await post('ppartial', partial.actorId, 'text', 5)
    const pagePost = await post('ppage', page.actorId, 'text', 5)
    const media = await post('pmedia', author.actorId, 'media', 6, {glow_colour: '#123456'})
    await db.insertInto('post_media').values([
      {id: id('m2'), post_id: media, kind: 'image', url: 'https://example.invalid/2.png', title: null, colour: null, aspect_ratio: '1.5', alt_text: 'two', sort_order: 2, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('m1'), post_id: media, kind: 'image', url: 'https://example.invalid/1.png', title: null, colour: null, aspect_ratio: '1', alt_text: 'one', sort_order: 1, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('mgone'), post_id: media, kind: 'image', url: 'https://example.invalid/gone.png', title: null, colour: null, aspect_ratio: '1', alt_text: 'gone', sort_order: 0, created_at: FIXED, updated_at: FIXED, deleted_at: FIXED, version: 1},
    ]).execute()
    const richImage = await attachment('attimg', author.accountId, 'image')
    const richPdf = await attachment('attpdf', author.accountId, 'pdf')
    await db.insertInto('post_content').values([
      {content_id: id('c2'), post_id: media, content_type: 'pdf', attachment_id: richPdf, sort_order: 2, caption: null, created_at: FIXED},
      {content_id: id('c1'), post_id: media, content_type: 'image', attachment_id: richImage, sort_order: 1, caption: 'first caption', created_at: FIXED},
    ]).execute()
    const link = await post('plink', author.actorId, 'link', 6, {
      link_domain: 'example.invalid', link_title: 'Council link', link_description: 'A link', link_image: 'https://example.invalid/l.png',
    })
    const modulePost = await post('pmodule', author.actorId, 'module', 6, {
      module_name: 'Council Module', module_action_label: 'Open it', module_status: 'Live',
    })
    const long = await post('plong', author.actorId, 'long', 6)
    const quote = await post('pquote', author.actorId, 'text', 7, {reply_permission: 'mentioned'})
    await db.insertInto('greenfield_quote_posts').values({post_id: quote, quoted_post_id: first, commentary: '', created_at: FIXED}).execute()
    const deletedQuoted = await post('pqgone-src', author.actorId, 'text', 7, {deleted_at: FIXED})
    const quoteDeleted = await post('pqgone', author.actorId, 'text', 7)
    await db.insertInto('greenfield_quote_posts').values({post_id: quoteDeleted, quoted_post_id: deletedQuoted, commentary: '', created_at: FIXED}).execute()
    const privateQuoted = await post('pqpriv-src', author.actorId, 'text', 7, {audience: 'private'})
    const quotePrivate = await post('pqpriv', author.actorId, 'text', 7)
    await db.insertInto('greenfield_quote_posts').values({post_id: quotePrivate, quoted_post_id: privateQuoted, commentary: '', created_at: FIXED}).execute()
    const quoteBlocked = await post('pqblocked', author.actorId, 'text', 7)
    await db.insertInto('greenfield_quote_posts').values({post_id: quoteBlocked, quoted_post_id: blockedPost, commentary: '', created_at: FIXED}).execute()
    const quoteGhost = await post('pqghost', author.actorId, 'text', 7)
    await db.insertInto('greenfield_quote_posts').values({post_id: quoteGhost, quoted_post_id: ghost, commentary: '', created_at: FIXED}).execute()
    const header = await attachment('attheader', author.accountId, 'image')
    const article = await post('particle', author.actorId, 'article', 8)
    await db.insertInto('greenfield_post_articles').values({
      post_id: article, title: 'Council article', header_image_attachment_id: header,
      body: JSON.stringify([{type: 'paragraph', text: 'Body text for the council article.'}]),
      body_text: 'Body text for the council article.', reading_time_minutes: 1, word_count: 7,
      version: 1, created_at: FIXED, updated_at: FIXED,
    }).execute()
    const articleBare = await post('partbare', author.actorId, 'article', 8)
    await db.insertInto('greenfield_reactions').values([
      {reaction_id: id('rx'), actor_id: viewer.actorId, post_id: first, reaction_type: 'love', created_at: FIXED, updated_at: FIXED},
      {reaction_id: id('rxlike'), actor_id: author.actorId, post_id: self, reaction_type: 'like', created_at: FIXED, updated_at: FIXED},
    ]).execute()
    await db.insertInto('post_saves').values([
      {id: id('save'), actor_id: viewer.actorId, post_id: first, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('savegone'), actor_id: viewer.actorId, post_id: repeat, created_at: FIXED, updated_at: FIXED, deleted_at: FIXED, version: 1},
    ]).execute()
    await db.insertInto('post_reposts').values([
      {id: id('repost'), actor_id: viewer.actorId, post_id: repeat, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1},
      {id: id('repostgone'), actor_id: viewer.actorId, post_id: first, created_at: FIXED, updated_at: FIXED, deleted_at: FIXED, version: 1},
    ]).execute()
    // Profile reply: the author comments on a parent whose
    // reply_permission the projection must carry (#451).
    const parent = await post('pparent', viewer.actorId, 'text', 9, {reply_permission: 'mentioned'})
    await db.insertInto('greenfield_comments').values({
      comment_id: id('comment'), post_id: parent, author_actor_id: author.actorId,
      parent_comment_id: null, root_comment_id: null, text: 'council reply', depth: 0,
      reply_count: 1, version: 2, created_at: FIXED, updated_at: FIXED, deleted_at: null, deletion_kind: null,
    } as never).execute()

    // Filtered feed: a viewer who follows only this author, twelve newer
    // text posts over one older media post, so mediaOnly must scan past
    // the first upstream page.
    filterViewer = await identity('fviewer')
    const filterAuthor = await identity('fauthor')
    await db.insertInto('follows').values({id: id('ff'), follower_actor_id: filterViewer.actorId, followed_actor_id: filterAuthor.actorId, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1}).execute()
    const filterMedia = await post('fmedia', filterAuthor.actorId, 'media', 30)
    await db.insertInto('post_media').values({id: id('fm1'), post_id: filterMedia, kind: 'image', url: 'https://example.invalid/f.png', title: null, colour: null, aspect_ratio: '1', alt_text: 'filtered', sort_order: 1, created_at: FIXED, updated_at: FIXED, deleted_at: null, version: 1}).execute()
    for (let i = 0; i < 12; i += 1) await post('ftext' + i, filterAuthor.actorId, 'text', 31 + i)

    // Deliberate input order, skipped rows in the middle: order and skip
    // are asserted, never normalised away.
    matrixIds = [
      first, blockedPost, media, privateAuthor, quote, ghost, self, article,
      quoteBlocked, quoteGhost, partialPost, link, quoteDeleted, pagePost, modulePost,
      quotePrivate, long, articleBare, repeat,
    ]
    expectedIds = matrixIds.filter(x => ![blockedPost, ghost, quoteGhost].includes(x))
  }, 180_000)

  afterAll(async () => { await db?.destroy() })

  it('empty page hydrates to empty without empty-IN errors', async () => {
    expect(await repo.hydrateMany([], viewer.actorId)).toEqual([])
    expect(await repo.hydrateMany([], null)).toEqual([])
  })

  it('matches the old-code golden and sequential hydrate, with tab materialisation', async () => {
    expect(await builtinTabs(author.actorId)).toHaveLength(0)
    expect((await builtinTabs(partial.actorId)).map(t => t.builtin_key)).toEqual(['posts', 'media'])
    const rows = await rowsFor(matrixIds)
    const many = await repo.hydrateMany(rows, viewer.actorId)

    // ensureBuiltins side effects: six built-ins for the repeat author
    // (two posts in one page, materialised once), the partial author's
    // missing four appended after the current max, and a rerun inserts
    // nothing.
    const authorTabs = await builtinTabs(author.actorId)
    expect(authorTabs.map(t => [t.builtin_key, t.position])).toEqual([
      ['posts', 0], ['media', 1], ['pictures', 2], ['video', 3], ['modules', 4], ['saved', 5],
    ])
    expect((await builtinTabs(partial.actorId)).map(t => [t.builtin_key, t.position])).toEqual([
      ['posts', 0], ['media', 1], ['pictures', 8], ['video', 9], ['modules', 10], ['saved', 11],
    ])
    console.log(JSON.stringify({councilMissingBuiltinFallbackAuthors: ['author', 'partial', 'viewer', 'priv', 'page'].length}))
    await repo.hydrateMany(rows, viewer.actorId)
    expect((await builtinTabs(author.actorId)).map(t => t.tab_id)).toEqual(authorTabs.map(t => t.tab_id))

    const sequentialFor = async (viewerActorId: string | null) => {
      const out: unknown[] = []
      for (const row of rows) {
        try { out.push(await repo.hydrate(row, viewerActorId)) }
        catch (error: any) { if (error?.code !== 'NOT_FOUND') throw error }
      }
      return out
    }
    expect(canonical(many)).toBe(canonical(await sequentialFor(viewer.actorId)))
    const anonymous = await repo.hydrateMany(rows, null)
    expect(canonical(anonymous)).toBe(canonical(await sequentialFor(null)))

    expect(many.map(p => p.id)).toEqual(expectedIds)
    expect(many.some(p => p.id === id('ppriv'))).toBe(true)
    const byId = new Map(many.map(p => [p.id, p]))
    expect(byId.get(id('p1'))!.replyPermission).toBe('followers')
    expect(byId.get(id('pquote'))!.replyPermission).toBe('mentioned')
    expect(byId.get(id('pquote'))!.quotedPost.replyPermission).toBe('followers')
    expect(byId.get(id('pqgone'))!.quotedPost).toBeNull()
    expect(byId.get(id('pqpriv'))!.quotedPost).toBeNull()
    expect(byId.get(id('pqblocked'))!.quotedPost).toBeNull()
    expect(byId.get(id('pmedia'))!.media.map((m: any) => m.altText)).toEqual(['one', 'two'])
    expect(byId.get(id('pmedia'))!.content.map((c: any) => c.type)).toEqual(['image', 'pdf'])
    expect(byId.get(id('p1'))!.author.badges.map((b: any) => b.id)).toEqual(['builder', 'founder'])
    expect(byId.get(id('p1'))!.author.affiliations).toHaveLength(1)
    expect(byId.get(id('ppage'))!.author.page.teamCount).toBe(1)
    expect(byId.get(id('p1'))!.author.tabs.map((t: any) => t.position)).toEqual([0, 1, 2, 3, 4, 5, 10])

    const replies = await repo.listRepliesForHandle(author.handle, 10, null, viewer.actorId)
    expect(replies).toHaveLength(1)
    expect(replies![0]!.replyPermission).toBe('mentioned')

    const feeds = new FeedService(db, 'http://127.0.0.1:4047') as any
    const filtered = await feeds.collectFilteredPosts(
      {mediaOnly: true},
      (fetchLimit: number, cursor: string | null) => repo.listHome('following', fetchLimit, cursor, [], filterViewer.actorId),
      {viewerActorId: filterViewer.actorId, limit: 1, cursor: null},
      false,
      FIXED,
    )
    expect(filtered.map((p: any) => p.id)).toEqual([id('fmedia')])

    const golden = canonical(normalise({matrix: many, anonymous, replies, filtered})).replaceAll(suffix, 'SUFFIX') + '\n'
    if (process.env.COUNCIL_GOLDEN_OUT) {
      await writeFile(process.env.COUNCIL_GOLDEN_OUT, golden)
    } else {
      const committed = await readFile(new URL('./council-hydrateMany-golden-old-code-5dcd38f1.json', import.meta.url), 'utf8')
      expect(golden).toBe(committed)
    }
  })

  it('common-page query count does not grow per post or per author', async () => {
    const ids: string[] = []
    for (let i = 0; i < 10; i += 1) {
      const fresh = await identity('q' + i)
      ids.push(await post('qp' + i, fresh.actorId, 'text', 60 + i))
    }
    const rows = await rowsFor(ids)
    await repo.hydrateMany(rows, viewer.actorId) // materialise built-ins, warm identity cache
    queries = 0; await repo.hydrateMany(rows.slice(0, 2), viewer.actorId); const two = queries
    queries = 0; await repo.hydrateMany(rows, viewer.actorId); const ten = queries
    queries = 0; await repo.hydrateMany([...rows, ...rows], viewer.actorId); const twenty = queries
    console.log(JSON.stringify({councilQueryCounts: {posts2: two, posts10: ten, posts20Repeat: twenty}}))
    // Old code measured 44 queries for 2 posts and 220 for 10 (22/post).
    expect(ten).toBe(two)
    expect(twenty).toBe(two)
    expect(ten).toBeLessThanOrEqual(25)
  })
})
