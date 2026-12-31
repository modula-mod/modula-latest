import type {CursorPage, FeaturedModuleDto, LiveStreamDto, ModulaProfileDto, PostMediaDto, ReelItemDto, SocialPostDto, TrendingTopicDto} from '@modula/api-contracts'
import type {FeedFilter, GreenfieldModuleFeedContribution} from '@modula/greenfield-module-manifest'
import type {Selectable} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {moduleError} from '../../modules/module-errors.js'
import {toCursorPage} from '../../transport/pagination.js'
import {DiscoveryRepository} from '../discovery/repository.js'
import {LiveService} from '../live/service.js'
import {ModerationRepository} from '../moderation/repository.js'
import {PostRepository} from '../posts/repository.js'
import {decodeRankedCursor, encodeRankedCursor, rankingV1Score} from '../posts/ranked-cursor.js'
import {QuietRulesService, withoutRestedTopics} from '../quiet/service.js'
import {BUILT_IN_FEEDS, getBuiltInFeed} from './built-ins.js'
import {
  customFeedFilters,
  customFeedProfileIds,
  deriveCustomFeedKind,
  MAX_CUSTOM_FEEDS_PER_ACCOUNT,
  newCustomFeedId,
  validateCustomFeedDefinition,
  validateCustomFeedMeta,
  type CustomFeedDefinition,
  type CustomFeedDto,
} from './custom-feeds.js'
import {postIsQuieted, QuietWordsService, type QuietWordsFeedContext} from './quiet-words.js'

export type FeedItemKind = 'post' | 'reel' | 'trending-topic' | 'featured-module' | 'suggested-profile' | 'media' | 'news' | 'live'

/**
 * One Week Summary entry (fixed contract): the ingested headline, the
 * plain-text one-line RSS description as `summary`, and the link-out.
 * No publisher HTML, no article text — the client renders the headline
 * and links out to `url`.
 */
export type NewsFeedItemDto = {
  title: string
  sourceName: string
  url: string
  imageUrl: string | null
  publishedAt: string
  summary: string
}

export type FeedItemPayload =
  | SocialPostDto
  | ReelItemDto
  | TrendingTopicDto
  | FeaturedModuleDto
  | ModulaProfileDto
  | PostMediaDto
  | NewsFeedItemDto
  | LiveStreamDto

/**
 * One timeline entry (design §1.3). `rankScore` is the ranking-v1 score for
 * ranked feeds, null otherwise; `rankedAt` is the post's createdAt for post
 * items, the resolve time for curated discover items (which have no single
 * timestamp — see resolveDiscover). The payload is the DTO the client
 * already knows how to render; no new rendering primitives.
 */
export type FeedItem = {
  kind: FeedItemKind
  id: string
  rankScore: number | null
  rankedAt: string
  payload: FeedItemPayload
}

export type FeedPage = CursorPage<FeedItem> & {
  feedId: string
  ranking: GreenfieldModuleFeedContribution['ranking']
}

export type FeedPin = {
  feedId: string
  moduleId: string | null
  position: number
  pinnedAt: string
}

/**
 * One row of GET /v1/feeds ("My Feeds", design §2). `author` is the
 * first-party publisher for built-ins; community feed modules (phase 4)
 * carry their module author; custom feeds (P3) carry the owner's handle.
 * `installCount` is null for built-ins — they are not installed through
 * the marketplace — and is filled for community feeds in phase 4.
 * `installed` is always true for built-ins. `followerCount` is null for
 * built-ins (they are not followable) and the follow count for custom
 * feeds; `followed` is false for built-ins.
 */
export type MyFeedDto = {
  id: string
  title: string
  description: string
  icon: string | null
  kind: GreenfieldModuleFeedContribution['kind']
  author: string
  likeCount: number
  liked: boolean
  installCount: number | null
  followerCount: number | null
  followed: boolean
  pinned: boolean
  installed: boolean
}

export type FeedLikeState = {
  feedId: string
  liked: boolean
  likeCount: number
}

export type FeedFollowState = {
  feedId: string
  followed: boolean
  followerCount: number
}

/**
 * One feed's detail (GET /v1/feeds/:feedId — the shared-link target).
 * Built-ins carry their manifest contribution as `definition` and null
 * owner/createdAt/updatedAt; custom feeds carry the stored definition.
 */
export type FeedDetailDto = {
  id: string
  title: string
  description: string
  icon: string | null
  kind: GreenfieldModuleFeedContribution['kind']
  author: string
  likeCount: number
  liked: boolean
  installCount: number | null
  followerCount: number | null
  followed: boolean
  pinned: boolean
  installed: boolean
  ranking: GreenfieldModuleFeedContribution['ranking']
  definition: CustomFeedDefinition | GreenfieldModuleFeedContribution
  ownerAccountId: string | null
  ownerHandle: string | null
  createdAt: string | null
  updatedAt: string | null
}

export type ResolveFeedOptions = {
  viewerActorId: string | null
  /** Signed-in account, when known: scopes exclusive-feed Home exclusion (find 89). */
  viewerAccountId?: string | null
  limit?: number
  cursor?: string | null
}

const MAX_PAGE_LIMIT = 50

/** Upstream pages scanned at most while filling one filtered page (see collectFilteredPosts). */
const MAX_FILTER_SCAN_PAGES = 100

/** Positional cursor for the curated discover feed (see resolveDiscover). */
type DiscoverCursor = {v: 1; offset: number}

function encodeDiscoverCursor(offset: number): string {
  return Buffer.from(JSON.stringify({v: 1, offset} satisfies DiscoverCursor), 'utf8').toString('base64url')
}

function decodeDiscoverCursor(raw: string | null): number {
  if (!raw) return 0
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw moduleError('VALIDATION_FAILED', 'Invalid cursor')
  }
  const cursor = parsed as Partial<DiscoverCursor>
  if (cursor?.v !== 1 || typeof cursor.offset !== 'number' || !Number.isInteger(cursor.offset) || cursor.offset < 0) {
    throw moduleError('VALIDATION_FAILED', 'Invalid cursor')
  }
  return cursor.offset
}

/**
 * FeedService (design §2.1): collect → filter → rank.
 *
 * Collect runs a feed's sources against the existing domains (posts
 * listHome-style queries, reels, discover). Filter applies the feed's
 * filters, then the viewer's blocks/mutes and audience=public — reusing
 * the exact moderation sets the home feed route uses
 * (ModerationRepository.blockedSet/mutedSet), never reimplemented here.
 * Rank is `chrono` or `ranking-v1` (the existing deterministic score);
 * ranking-v2 is phase 2 and is NOT implemented here.
 *
 * Cursor: v2 frozen-reference cursor for ranked feeds (see
 * ranked-cursor.ts), `createdAt|id` for chronological post feeds — the
 * same scheme listHome uses. The discover feed is a curated section list,
 * not a timestamp-ordered post list, so it pages with an opaque positional
 * cursor instead (see resolveDiscover).
 */
export class FeedService {
  private readonly posts: PostRepository
  private readonly discovery: DiscoveryRepository
  private readonly moderation: ModerationRepository
  private readonly live: LiveService | null
  private readonly quietWords: QuietWordsService

  constructor(private readonly db: ModulaDb, private readonly publicApiUrl = '', options: {live?: LiveService} = {}) {
    this.posts = new PostRepository(db, publicApiUrl)
    this.discovery = new DiscoveryRepository(db, publicApiUrl)
    this.moderation = new ModerationRepository(db)
    this.live = options.live ?? null
    this.quietWords = new QuietWordsService(db)
  }

  listBuiltInFeeds(): GreenfieldModuleFeedContribution[] {
    return [...BUILT_IN_FEEDS]
  }

  /** Built-in definitions only. Community feed modules resolve here in phase 4. */
  getFeedDefinition(feedId: string): GreenfieldModuleFeedContribution | null {
    return getBuiltInFeed(feedId)
  }

  async resolveFeed(feedId: string, options: ResolveFeedOptions): Promise<FeedPage> {
    const definition = getBuiltInFeed(feedId)
    if (!definition) return this.resolveCustomFeed(feedId, options)
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 20), 1), MAX_PAGE_LIMIT)
    const viewerActorId = options.viewerActorId
    switch (feedId) {
      case 'following':
        return this.resolvePostFeed(definition, 'following', {viewerActorId, viewerAccountId: options.viewerAccountId ?? null, limit, cursor: options.cursor ?? null})
      case 'modules':
        return this.resolvePostFeed(definition, 'modules', {viewerActorId, limit, cursor: options.cursor ?? null})
      case 'for-you':
        return this.resolvePostFeed(definition, 'forYou', {viewerActorId, viewerAccountId: options.viewerAccountId ?? null, limit, cursor: options.cursor ?? null})
      case 'video':
        return this.resolveVideoFeed(definition, {viewerActorId, limit, cursor: options.cursor ?? null})
      case 'discover':
        return this.resolveDiscoverFeed(definition, {viewerActorId, limit, cursor: options.cursor ?? null})
      case 'week-summary':
        return this.resolveNewsFeed(definition, {viewerActorId, limit, cursor: options.cursor ?? null})
      default:
        throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    }
  }

  /**
   * The viewer's blocks/mutes, exactly as the home feed route computes
   * them: blocked (either direction) ∪ muted.
   */
  private async excludedActorIds(viewerActorId: string | null): Promise<string[]> {
    const [blocked, muted] = await Promise.all([
      this.moderation.blockedSet(viewerActorId),
      this.moderation.mutedSet(viewerActorId),
    ])
    return [...new Set([...blocked, ...muted])]
  }

  /**
   * Find 89, exclusive slice: actor ids the signed-in account removed
   * from its own Home by marking a custom feed `exclusive`. Members are
   * the `profiles` rules of the account's OWN feeds only -- a followed
   * feed never changes the follower's Home. Ids heal through the
   * profiles table exactly as listCustomFeed does (a stored profile id
   * resolves to its actor id). The viewer is never removed from their
   * own Home. A malformed stored definition is skipped here so one bad
   * row cannot break Home; that feed's own endpoints still report it.
   */
  async exclusiveHomeActorIds(viewerAccountId: string | null, viewerActorId: string | null): Promise<string[]> {
    if (!viewerAccountId) return []
    const rows = await this.db
      .selectFrom('greenfield_custom_feeds')
      .select('definition')
      .where('owner_account_id', '=', viewerAccountId)
      .execute()
    const requested = new Set<string>()
    for (const row of rows) {
      let definition: CustomFeedDefinition
      try {
        definition = validateCustomFeedDefinition(row.definition)
      } catch {
        continue
      }
      if (definition.exclusive !== true) continue
      for (const id of customFeedProfileIds(definition)) requested.add(id)
    }
    if (requested.size === 0) return []
    const profileRows = await this.db
      .selectFrom('profiles')
      .select('actor_id')
      .where(eb => eb.or([eb('id', 'in', [...requested]), eb('actor_id', 'in', [...requested])]))
      .execute()
    const excluded = new Set(requested)
    for (const row of profileRows) excluded.add(row.actor_id)
    if (viewerActorId) excluded.delete(viewerActorId)
    return [...excluded]
  }

  /**
   * The legacy home feed with find-149 Quiet words applied. With no
   * active rule this is the old single listHome fetch, unchanged; with
   * one it runs the same filter-aware collect the feed items use, so a
   * hidden post never shortens the page or fakes an end-of-feed.
   */
  async listHomeForViewer(
    mode: string,
    limit: number,
    cursor: string | null,
    excluded: string[],
    viewerActorId: string | null,
    ref: Date,
  ): Promise<SocialPostDto[]> {
    const quiet = await this.quietWords.feedContext(viewerActorId)
    const rested = mode === 'forYou'
      ? await new QuietRulesService(this.db).activeRestedTagsForActor(viewerActorId)
      : new Set<string>()
    if (!quiet && !rested.size) return this.posts.listHome(mode, limit, cursor, excluded, viewerActorId, {rankedReferenceTime: ref})
    return this.collectFilteredPosts(
      {excludeBlockedMuted: true},
      (fetchLimit, scanCursor) =>
        this.posts.listHome(mode, fetchLimit, scanCursor, excluded, viewerActorId, {rankedReferenceTime: ref}),
      {viewerActorId, limit, cursor},
      mode === 'forYou',
      ref,
      quiet,
      posts => withoutRestedTopics(posts, rested),
    )
  }

  private async resolvePostFeed(
    definition: GreenfieldModuleFeedContribution,
    mode: 'following' | 'modules' | 'forYou',
    options: {viewerActorId: string | null; viewerAccountId?: string | null; limit: number; cursor: string | null},
  ): Promise<FeedPage> {
    const blockedMuted = await this.excludedActorIds(options.viewerActorId)
    // Find 89: exclusive custom feeds remove their profile members from
    // the owner's Home following/for-you only. The modules feed is never
    // touched, so announcements cannot be hidden this way.
    const exclusive = mode === 'modules'
      ? []
      : await this.exclusiveHomeActorIds(options.viewerAccountId ?? null, options.viewerActorId)
    const excluded = [...new Set([...blockedMuted, ...exclusive])]
    const quiet = await this.quietWords.feedContext(options.viewerActorId)
    const ranked = mode === 'forYou'
    // Frozen reference time for the whole pagination session: the ref
    // stored in a v2 cursor on later pages; captured now for page 1 so
    // the SQL ranking and the JS cursor score below share the exact same
    // instant (see ranked-cursor.ts). Chronological modes ignore it.
    const decoded = ranked ? decodeRankedCursor(options.cursor ?? null) : null
    const ref = decoded?.kind === 'ranked' ? decoded.ref : new Date()
    // Filters run AFTER the collect step, so a single limit+1 fetch can
    // return a short page — or a false end-of-feed — when the filter drops
    // items (e.g. a mediaOnly feed whose newest posts are text-only: the
    // first page would claim hasMore=false while media posts sit further
    // down). When no post filter is set this stays the old single fetch,
    // unchanged. Otherwise collectFilteredPosts pages upstream until the
    // page is full (limit+1 filtered items, so hasMore is exact) or
    // upstream is exhausted. The fix is general — mediaOnly,
    // minLikeCount, maxAgeHours and excludeAuthors alike — because they
    // all truncate the same way; fixing only mediaOnly would leave the
    // identical latent bug in the other filters. The scan threads the
    // frozen ref through every upstream page, so no scan step scores
    // against the wall clock.
    // An active Quiet word (find 149) is a post filter like any other:
    // it takes the collect path, never a post-hoc trim of one page.
    // Find 401: topic rests hold posts back from the ranked For You feed
    // only. Chronological modes never read them, and the same filter-proof
    // scan carries the rule so a rested page cannot read as end-of-feed.
    const rested = ranked
      ? await new QuietRulesService(this.db).activeRestedTagsForActor(options.viewerActorId)
      : new Set<string>()
    const filtered = hasPostFilters(definition.filters) || quiet || rested.size > 0
      ? await this.collectFilteredPosts(
          definition.filters,
          (fetchLimit, cursor) =>
            this.posts.listHome(mode, fetchLimit, cursor, excluded, options.viewerActorId, {rankedReferenceTime: ref}),
          options,
          ranked,
          ref,
          quiet,
          posts => withoutRestedTopics(posts, rested),
        )
      : this.applyPostFilters(
          await this.posts.listHome(mode, options.limit, options.cursor, excluded, options.viewerActorId, {rankedReferenceTime: ref}),
          definition.filters,
          options.viewerActorId,
          quiet,
        )
    const items: FeedItem[] = filtered.map(post => ({
      kind: 'post' as const,
      id: post.id,
      rankScore: ranked ? rankingV1Score(post, ref) : null,
      rankedAt: post.createdAt,
      payload: post,
    }))
    const page = toCursorPage(items, options.limit, item =>
      item.rankScore !== null
        ? encodeRankedCursor({score: item.rankScore, createdAt: item.rankedAt, id: item.id, ref})
        : `${item.rankedAt}|${item.id}`,
    )
    return { ...page, feedId: definition.feedId, ranking: definition.ranking }
  }

  /**
   * Filter-aware collect for resolvePostFeed and resolveCustomFeed: pages
   * the upstream query (listHome, or listCustomFeed via `fetchUpstream`)
   * until limit+1 posts survive the feed's filters, or upstream runs
   * out. The cursor always advances past the last upstream row examined
   * (filtered-out rows included), so no post is skipped; rows already seen
   * are deduped, so a boundary row re-served by ranked-score drift cannot
   * duplicate an item. Guards: stops on an empty fetch, when the cursor
   * stops advancing, or after MAX_FILTER_SCAN_PAGES upstream pages
   * (>=1000 rows scanned — unreachable for a real page, since upstream is
   * finite and the cursor advances past at least one row per page).
   */
  private async collectFilteredPosts(
    filters: FeedFilter,
    fetchUpstream: (limit: number, cursor: string | null) => Promise<SocialPostDto[]>,
    options: {viewerActorId: string | null; limit: number; cursor: string | null},
    ranked: boolean,
    ref: Date,
    quiet: QuietWordsFeedContext | null = null,
    alsoDrop: (posts: SocialPostDto[]) => SocialPostDto[] = posts => posts,
  ): Promise<SocialPostDto[]> {
    const collected: SocialPostDto[] = []
    const seenUpstream = new Set<string>()
    // At least 10 rows per upstream round trip; never more than the page cap.
    const fetchLimit = Math.min(MAX_PAGE_LIMIT, Math.max(options.limit, 10))
    // Scan cursors are v2 cursors carrying the frozen ref, so every
    // upstream page scores against the same instant as page 1.
    const cursorFor = (post: SocialPostDto): string =>
      ranked
        ? encodeRankedCursor({score: rankingV1Score(post, ref), createdAt: post.createdAt, id: post.id, ref})
        : `${post.createdAt}|${post.id}`
    let cursor = options.cursor
    for (let pageNo = 0; pageNo < MAX_FILTER_SCAN_PAGES && collected.length <= options.limit; pageNo += 1) {
      const batch = await fetchUpstream(fetchLimit, cursor)
      if (batch.length === 0) break
      const upstreamHasMore = batch.length > fetchLimit
      const fresh = batch.filter(post => !seenUpstream.has(post.id))
      for (const post of fresh) seenUpstream.add(post.id)
      collected.push(...alsoDrop(this.applyPostFilters(fresh, filters, options.viewerActorId, quiet)))
      if (!upstreamHasMore) break
      const last = batch[batch.length - 1]
      if (!last) break
      const nextCursor = cursorFor(last)
      if (nextCursor === cursor) break
      cursor = nextCursor
    }
    return collected
  }

  /**
   * Custom-feed resolution (P3, migration 136): the stored definition's
   * rules collect via PostRepository.listCustomFeed; filters and ranking
   * reuse the exact built-in machinery (applyPostFilters, the
   * collectFilteredPosts scan, ranking-v1 scores and cursors).
   */
  private async resolveCustomFeed(feedId: string, options: ResolveFeedOptions): Promise<FeedPage> {
    const row = await this.db
      .selectFrom('greenfield_custom_feeds')
      .selectAll()
      .where('id', '=', feedId)
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    const definition = validateCustomFeedDefinition(row.definition)
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 20), 1), MAX_PAGE_LIMIT)
    const viewerActorId = options.viewerActorId
    const ranked = definition.ranking === 'ranking-v1'
    const filters = customFeedFilters(definition)
    const excluded = await this.excludedActorIds(viewerActorId)
    const quiet = await this.quietWords.feedContext(viewerActorId)
    const decoded = ranked ? decodeRankedCursor(options.cursor ?? null) : null
    const ref = decoded?.kind === 'ranked' ? decoded.ref : new Date()
    const pageOptions = {viewerActorId, limit, cursor: options.cursor ?? null}
    const fetchUpstream = (fetchLimit: number, cursor: string | null) =>
      this.posts.listCustomFeed(definition.rules, fetchLimit, cursor, excluded, viewerActorId, {
        ranked,
        rankedReferenceTime: ref,
      })
    const filtered = hasPostFilters(filters) || quiet
      ? await this.collectFilteredPosts(filters, fetchUpstream, pageOptions, ranked, ref, quiet)
      : this.applyPostFilters(await fetchUpstream(limit, pageOptions.cursor), filters, viewerActorId, quiet)
    const items: FeedItem[] = filtered.map(post => ({
      kind: 'post' as const,
      id: post.id,
      rankScore: ranked ? rankingV1Score(post, ref) : null,
      rankedAt: post.createdAt,
      payload: post,
    }))
    const page = toCursorPage(items, limit, item =>
      item.rankScore !== null
        ? encodeRankedCursor({score: item.rankScore, createdAt: item.rankedAt, id: item.id, ref})
        : `${item.rankedAt}|${item.id}`,
    )
    return {...page, feedId, ranking: definition.ranking}
  }

  private async resolveVideoFeed(
    definition: GreenfieldModuleFeedContribution,
    options: {viewerActorId: string | null; limit: number; cursor: string | null},
  ): Promise<FeedPage> {
    const excluded = await this.excludedActorIds(options.viewerActorId)
    const reels = await this.discovery.listReels(options.viewerActorId, excluded, {limit: options.limit, cursor: options.cursor})
    const items: FeedItem[] = reels.map(reel => ({
      kind: 'reel' as const,
      id: reel.id,
      rankScore: null,
      rankedAt: reel.post?.createdAt ?? new Date(0).toISOString(),
      payload: reel,
    }))
    const page = toCursorPage(items, options.limit, item => `${item.rankedAt}|${item.id}`)
    return { ...page, feedId: definition.feedId, ranking: definition.ranking }
  }

  private async resolveDiscoverFeed(
    definition: GreenfieldModuleFeedContribution,
    options: {viewerActorId: string | null; limit: number; cursor: string | null},
  ): Promise<FeedPage> {
    // getDiscover applies the viewer's blocks/mutes internally with the
    // same sets (blocked either direction + muted) as excludedActorIds.
    const discovered = await this.discovery.getDiscover(options.viewerActorId)
    const resolvedAt = new Date().toISOString()
    // P1 LIVE: live-now streams sit above ordinary posts (the "live now"
    // shelf). Blocked/muted hosts are excluded inside listLiveForFeed.
    // The shelf is capped at 5 so one viral hour cannot push everything else off the first page.
    const liveNow = this.live ? await this.live.listLiveForFeed(options.viewerActorId, 5) : []
    // Chrono within sections (design §2.2): sections in fixed order, each
    // in the order getDiscover returns it. Sections have no single
    // timestamp (topics carry counts, modules sort order), so paging is
    // positional over the flattened list — a createdAt|id cursor cannot
    // order heterogeneous section items.
    const all: FeedItem[] = [
      ...liveNow.map(stream => ({kind: 'live' as const, id: stream.id, rankScore: null, rankedAt: stream.startedAt ?? resolvedAt, payload: stream})),
      ...discovered.trendingTopics.map(topic => ({kind: 'trending-topic' as const, id: topic.id, rankScore: null, rankedAt: resolvedAt, payload: topic})),
      ...discovered.featuredModules.map((module, index) => ({kind: 'featured-module' as const, id: `featured-module:${index}`, rankScore: null, rankedAt: resolvedAt, payload: module})),
      ...discovered.suggestedProfiles.map(profile => ({kind: 'suggested-profile' as const, id: profile.id, rankScore: null, rankedAt: resolvedAt, payload: profile})),
      ...discovered.media.map(item => ({kind: 'media' as const, id: item.id, rankScore: null, rankedAt: resolvedAt, payload: item})),
      ...discovered.reels.map(reel => ({kind: 'reel' as const, id: reel.id, rankScore: null, rankedAt: reel.post?.createdAt ?? resolvedAt, payload: reel})),
    ]
    const offset = decodeDiscoverCursor(options.cursor)
    const slice = all.slice(offset, offset + options.limit)
    const nextOffset = offset + slice.length
    return {
      items: slice,
      nextCursor: nextOffset < all.length ? encodeDiscoverCursor(nextOffset) : null,
      hasMore: nextOffset < all.length,
      feedId: definition.feedId,
      ranking: definition.ranking,
    }
  }

  /**
   * Week Summary news feed: chronological headlines from
   * `greenfield_news_items` (ingested by the worker, migration 132).
   * Same collect → filter → rank shape as the other resolvers, with the
   * existing `createdAt|id` cursor over (`published_at`, `news_item_id`).
   * The feed window is the definition's `maxAgeHours` (168 = past 7
   * days); a manifest `news` source may further restrict `source_id`.
   *
   * One story can be carried by several sources (e.g. Top Stories and
   * Technology both run the same BBC article), so the feed dedupes by
   * URL, keeping the newest occurrence. The collect scans upstream with
   * the cursor until the page holds limit+1 unique items (same pattern
   * as collectFilteredPosts), so a duplicate at a page boundary can
   * never short-page or end the feed early.
   */
  private async resolveNewsFeed(
    definition: GreenfieldModuleFeedContribution,
    options: {viewerActorId: string | null; limit: number; cursor: string | null},
  ): Promise<FeedPage> {
    void options.viewerActorId
    const maxAgeHours = definition.filters.maxAgeHours ?? 168
    const ref = new Date()
    const oldest = new Date(ref.getTime() - maxAgeHours * 3_600_000)
    // Manifest `news` sources match the stored `source_id` exactly;
    // the worker stores the normalized `url.toString()` form, so a
    // manifest entry must use the canonical feed URL — a non-normalized
    // variant (trailing slash, default port) silently matches nothing.
    const allowedSources = definition.sources
      .filter((source): source is {type: 'news'; sources?: string[]} => source.type === 'news')
      .flatMap(source => source.sources ?? [])
    let cursor = decodeNewsCursor(options.cursor)
    const collected: NewsRow[] = []
    const seenUrls = new Set<string>()
    for (let round = 0; round < MAX_NEWS_SCAN_ROUNDS && collected.length <= options.limit; round += 1) {
      const batch = await this.fetchNewsBatch(oldest, allowedSources, cursor, options.limit + 1)
      if (batch.length === 0) break
      for (const row of batch) {
        if (seenUrls.has(row.url)) continue
        seenUrls.add(row.url)
        collected.push(row)
      }
      if (batch.length <= options.limit) break
      const last = batch[batch.length - 1]!
      const nextCursor = {publishedAt: last.published_at, id: last.news_item_id}
      if (cursor && nextCursor.publishedAt.getTime() === cursor.publishedAt.getTime() && nextCursor.id === cursor.id) break
      cursor = nextCursor
    }
    const items: FeedItem[] = collected.map(row => ({
      kind: 'news' as const,
      id: row.news_item_id,
      rankScore: null,
      rankedAt: row.published_at.toISOString(),
      payload: {
        title: row.title,
        sourceName: newsSourceName(row.source_id),
        url: row.url,
        imageUrl: row.image_url,
        publishedAt: row.published_at.toISOString(),
        summary: row.description,
      } satisfies NewsFeedItemDto,
    }))
    const page = toCursorPage(items, options.limit, item => `${item.rankedAt}|${item.id}`)
    return {...page, feedId: definition.feedId, ranking: definition.ranking}
  }

  private async fetchNewsBatch(
    oldest: Date,
    allowedSources: string[],
    cursor: {publishedAt: Date; id: string} | null,
    limit: number,
  ): Promise<NewsRow[]> {
    let query = this.db
      .selectFrom('greenfield_news_items')
      .selectAll()
      .where('published_at', '>=', oldest)
    if (allowedSources.length > 0) query = query.where('source_id', 'in', allowedSources)
    if (cursor) {
      query = query.where(eb =>
        eb.or([
          eb('published_at', '<', cursor.publishedAt),
          eb.and([eb('published_at', '=', cursor.publishedAt), eb('news_item_id', '<', cursor.id)]),
        ]),
      )
    }
    return query.orderBy('published_at', 'desc').orderBy('news_item_id', 'desc').limit(limit).execute()
  }

  /**
   * Feed-level post filters (design §1.1). Blocks/mutes and audience are
   * enforced upstream by the collect step, not here. `languages` has no
   * post-side data (SocialPostDto carries no language), so it cannot filter
   * and is ignored — a filter that cannot be evaluated must not silently
   * drop items.
   */
  private applyPostFilters(posts: SocialPostDto[], filters: FeedFilter, viewerActorId: string | null, quiet: QuietWordsFeedContext | null = null): SocialPostDto[] {
    return posts.filter(post => {
      if (quiet && postIsQuieted(post, quiet)) return false
      if (filters.minLikeCount !== undefined && post.likeCount < filters.minLikeCount) return false
      if (filters.maxAgeHours !== undefined) {
        const ageHours = (Date.now() - new Date(post.createdAt).getTime()) / 3_600_000
        if (ageHours > filters.maxAgeHours) return false
      }
      // Id-space healing, as listCustomFeed does for profiles rules:
      // excludeAuthors entries are validated as ACTOR ids, but the post
      // DTO's author.id is the PROFILE id (author.actorId is the actor),
      // so comparing only author.id silently let an actor-id exclusion
      // through. Match either id: actor-id entries now exclude, and any
      // stored legacy profile-id entry keeps excluding as before.
      if (filters.excludeAuthors && (filters.excludeAuthors.includes(post.author.actorId) || filters.excludeAuthors.includes(post.author.id))) return false
      // mediaOnly: a post counts as media if it carries legacy post_media
      // rows OR rich content attachments (image/video/audio/pdf/document).
      // Text posts carry neither in the DTO — hydrate only attaches them
      // to kind='media' posts — so checking content here does NOT let text
      // through; it is the rich-attachment half of the media signal.
      if (filters.mediaOnly && !(post.media?.length || post.content?.length)) return false
      void viewerActorId
      return true
    })
  }

  // --- Pins (design §2.3) -------------------------------------------------

  async listPins(accountId: string): Promise<FeedPin[]> {
    const rows = await this.db
      .selectFrom('greenfield_feed_pins')
      .selectAll()
      .where('account_id', '=', accountId)
      .orderBy('position', 'asc')
      .orderBy('pinned_at', 'asc')
      .execute()
    return rows.map(row => ({feedId: row.feed_id, moduleId: row.module_id, position: row.position, pinnedAt: row.pinned_at.toISOString()}))
  }

  /**
   * Pin a feed. Built-ins store NULL module_id; community feed modules
   * (phase 4) store their module id. Re-pinning is idempotent — the
   * original position is kept. A pinned feed is always installed; install
   * itself stays the module install flow (PR 3 routes enforce it).
   * The insert carries ON CONFLICT DO NOTHING (mirroring likeFeed): the
   * pre-check above cannot see a pin inserted by a concurrent transaction,
   * so without it a simultaneous double-pin would hit the PK and 500.
   */
  async pinFeed(accountId: string, feedId: string, moduleId: string | null = null): Promise<FeedPin> {
    const definition = getBuiltInFeed(feedId)
    if (definition) {
      if (definition.mode === 'builtIn' && moduleId !== null) {
        throw moduleError('VALIDATION_FAILED', 'Built-in feeds have no module id')
      }
    } else {
      // P3: custom feeds pin with NULL module_id, like built-ins.
      if (moduleId !== null) throw moduleError('VALIDATION_FAILED', 'Custom feeds have no module id')
      if (!(await this.customFeedExists(feedId))) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    }
    return this.db.transaction().execute(async trx => {
      const existing = await trx
        .selectFrom('greenfield_feed_pins')
        .selectAll()
        .where('account_id', '=', accountId)
        .where('feed_id', '=', feedId)
        .executeTakeFirst()
      if (existing) {
        return {feedId: existing.feed_id, moduleId: existing.module_id, position: existing.position, pinnedAt: existing.pinned_at.toISOString()}
      }
      const max = await trx
        .selectFrom('greenfield_feed_pins')
        .select(eb => eb.fn.max<number>('position').as('maxPosition'))
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      const position = (max?.maxPosition ?? -1) + 1
      // ON CONFLICT hardening (PR #279 review follow-up): the pre-check
      // above cannot see a pin inserted by a concurrent transaction, so a
      // simultaneous double-pin would hit the (account_id, feed_id) PK and
      // 500. doNothing makes the loser a no-op; the re-select below returns
      // the winning row, so both callers observe the same single pin.
      const inserted = await trx
        .insertInto('greenfield_feed_pins')
        .values({account_id: accountId, feed_id: feedId, module_id: moduleId, position, pinned_at: new Date()})
        .onConflict(oc => oc.columns(['account_id', 'feed_id']).doNothing())
        .returningAll()
        .executeTakeFirst()
      const row = inserted ?? (await trx
        .selectFrom('greenfield_feed_pins')
        .selectAll()
        .where('account_id', '=', accountId)
        .where('feed_id', '=', feedId)
        .executeTakeFirstOrThrow())
      return {feedId: row.feed_id, moduleId: row.module_id, position: row.position, pinnedAt: row.pinned_at.toISOString()}
    })
  }

  async unpinFeed(accountId: string, feedId: string): Promise<boolean> {
    const deleted = await this.db
      .deleteFrom('greenfield_feed_pins')
      .where('account_id', '=', accountId)
      .where('feed_id', '=', feedId)
      .executeTakeFirst()
    return (deleted.numDeletedRows ?? 0n) > 0n
  }

  // --- My Feeds + likes (design §2) ----------------------------------------

  /**
   * GET /v1/feeds: the built-ins plus the caller's own custom feeds and
   * the custom feeds they follow (P3). Pinned feeds first in pin order;
   * then the remaining built-ins in canonical order; then unpinned custom
   * feeds newest first (the sort is stable, so the pre-sort order holds
   * within each group). Anonymous callers (accountId/viewerActorId null)
   * see the built-ins unpinned and unliked, and no custom feeds — there
   * is no global custom-feed directory in v1; other people's feeds are
   * reached from a shared link (GET /v1/feeds/:feedId) and then followed.
   * Community feed modules join this list in phase 4.
   */
  async listMyFeeds(accountId: string | null, viewerActorId: string | null): Promise<MyFeedDto[]> {
    const builtIns = this.listBuiltInFeeds()
    const pins = accountId ? await this.listPins(accountId) : []
    const positionByFeed = new Map(pins.map(pin => [pin.feedId, pin.position]))
    const customRows = accountId ? await this.listVisibleCustomFeeds(accountId) : []
    const feedIds = [...builtIns.map(feed => feed.feedId), ...customRows.map(row => row.id)]
    const counts = await this.feedLikeCounts(feedIds)
    const liked = viewerActorId ? await this.feedLikedSet(viewerActorId, feedIds) : new Set<string>()
    const followerCounts = await this.customFeedFollowerCounts(customRows.map(row => row.id))
    const followed = accountId ? await this.customFeedFollowedSet(accountId, customRows.map(row => row.id)) : new Set<string>()
    const ownerHandles = await this.ownerHandles(customRows.map(row => row.owner_account_id))
    const rows: MyFeedDto[] = [
      ...builtIns.map(feed => ({
        id: feed.feedId,
        title: feed.title,
        description: feed.description ?? '',
        icon: feed.icon ?? null,
        kind: feed.kind,
        author: 'Modula',
        likeCount: counts.get(feed.feedId) ?? 0,
        liked: liked.has(feed.feedId),
        installCount: null,
        followerCount: null,
        followed: false,
        pinned: positionByFeed.has(feed.feedId),
        installed: true,
      })),
      ...customRows.map(row => {
        const definition = validateCustomFeedDefinition(row.definition)
        return {
          id: row.id,
          title: row.title,
          description: row.description,
          icon: row.icon,
          kind: deriveCustomFeedKind(definition),
          author: ownerHandles.get(row.owner_account_id) ?? 'Modula',
          likeCount: counts.get(row.id) ?? 0,
          liked: liked.has(row.id),
          installCount: null,
          followerCount: followerCounts.get(row.id) ?? 0,
          followed: followed.has(row.id),
          pinned: positionByFeed.has(row.id),
          installed: true,
        }
      }),
    ]
    rows.sort((a, b) => {
      const aPos = positionByFeed.get(a.id)
      const bPos = positionByFeed.get(b.id)
      if (aPos !== undefined && bPos !== undefined) return aPos - bPos
      if (aPos !== undefined) return -1
      if (bPos !== undefined) return 1
      return 0
    })
    return rows
  }

  /**
   * Feed likes (design §2, migration 124). The like store is the
   * dedicated `greenfield_feed_likes` table — `greenfield_reactions`
   * cannot hold a feed target (its `post_id` is `REFERENCES posts(id)`,
   * see the migration comment). Like/unlike are idempotent; the count is
   * a COUNT(*) over the table. Built-ins and custom feeds (P3) can be
   * liked; community feeds resolve in phase 4.
   */
  async likeFeed(actorId: string, feedId: string): Promise<FeedLikeState> {
    if (!(await this.feedExists(feedId))) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    await this.db
      .insertInto('greenfield_feed_likes')
      .values({actor_id: actorId, feed_id: feedId, liked_at: new Date()})
      .onConflict(oc => oc.columns(['actor_id', 'feed_id']).doNothing())
      .execute()
    return this.getFeedLikeState(feedId, actorId)
  }

  async unlikeFeed(actorId: string, feedId: string): Promise<FeedLikeState> {
    if (!(await this.feedExists(feedId))) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    await this.db
      .deleteFrom('greenfield_feed_likes')
      .where('actor_id', '=', actorId)
      .where('feed_id', '=', feedId)
      .execute()
    return this.getFeedLikeState(feedId, actorId)
  }

  async getFeedLikeState(feedId: string, viewerActorId: string | null): Promise<FeedLikeState> {
    if (!(await this.feedExists(feedId))) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    const counts = await this.feedLikeCounts([feedId])
    const liked = viewerActorId ? (await this.feedLikedSet(viewerActorId, [feedId])).has(feedId) : false
    return {feedId, liked, likeCount: counts.get(feedId) ?? 0}
  }

  private async feedLikeCounts(feedIds: string[]): Promise<Map<string, number>> {
    if (feedIds.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('greenfield_feed_likes')
      .select(['feed_id', eb => eb.fn.countAll<number>().as('count')])
      .where('feed_id', 'in', feedIds)
      .groupBy('feed_id')
      .execute()
    return new Map(rows.map(row => [row.feed_id, Number(row.count)]))
  }

  private async feedLikedSet(actorId: string, feedIds: string[]): Promise<Set<string>> {
    if (feedIds.length === 0) return new Set()
    const rows = await this.db
      .selectFrom('greenfield_feed_likes')
      .select('feed_id')
      .where('actor_id', '=', actorId)
      .where('feed_id', 'in', feedIds)
      .execute()
    return new Set(rows.map(row => row.feed_id))
  }

  /**
   * Uninstall removes that account's pins for the module (design §2.3).
   * Called by GreenfieldModuleUninstallService when the uninstall transition
   * is enqueued. Account-scoped on purpose: uninstall is per-account, so
   * one account uninstalling a module must never drop another account's
   * pins for it. Built-in pins (module_id NULL) are never touched.
   */
  async removePinsForModule(accountId: string, moduleId: string): Promise<number> {
    const deleted = await this.db
      .deleteFrom('greenfield_feed_pins')
      .where('account_id', '=', accountId)
      .where('module_id', '=', moduleId)
      .executeTakeFirst()
    return Number(deleted.numDeletedRows ?? 0n)
  }
  // --- Custom feeds (P3, migration 136) ------------------------------------

  /** True for built-ins and for stored custom feeds. */
  async feedExists(feedId: string): Promise<boolean> {
    if (getBuiltInFeed(feedId)) return true
    return this.customFeedExists(feedId)
  }

  private async customFeedExists(feedId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('greenfield_custom_feeds')
      .select('id')
      .where('id', '=', feedId)
      .executeTakeFirst()
    return Boolean(row)
  }

  /**
   * POST /v1/feeds: create a custom feed. The body is `{title,
   * description?, icon?, definition}`; unknown top-level fields are
   * rejected. Per-account cap is MAX_CUSTOM_FEEDS_PER_ACCOUNT (20).
   */
  async createCustomFeed(accountId: string, body: unknown): Promise<CustomFeedDto> {
    const raw = requireObjectBody(body)
    for (const key of Object.keys(raw)) {
      if (!['title', 'description', 'icon', 'definition'].includes(key)) {
        throw moduleError('VALIDATION_FAILED', `Unknown field: ${key}`)
      }
    }
    const meta = validateCustomFeedMeta(raw)
    const definition = validateCustomFeedDefinition(raw.definition)
    const counted = await this.db
      .selectFrom('greenfield_custom_feeds')
      .select(eb => eb.fn.countAll<number>().as('count'))
      .where('owner_account_id', '=', accountId)
      .executeTakeFirst()
    if (Number(counted?.count ?? 0) >= MAX_CUSTOM_FEEDS_PER_ACCOUNT) {
      throw moduleError('VALIDATION_FAILED', `Custom feed limit reached (${MAX_CUSTOM_FEEDS_PER_ACCOUNT} per account)`)
    }
    const id = newCustomFeedId()
    const now = new Date()
    await this.db
      .insertInto('greenfield_custom_feeds')
      .values({
        id,
        owner_account_id: accountId,
        title: meta.title,
        description: meta.description,
        icon: meta.icon,
        definition: JSON.stringify(definition),
        ranking: definition.ranking,
        created_at: now,
        updated_at: now,
      })
      .execute()
    const row = await this.db
      .selectFrom('greenfield_custom_feeds')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const ownerHandle = await this.ownerHandleForAccount(accountId)
    return this.customFeedRowToDto(row, {likeCount: 0, liked: false, followerCount: 0, followed: false, pinned: false, ownerHandle, viewerAccountId: accountId})
  }

  /**
   * GET /v1/feeds/:feedId: the shared-link target. Built-ins resolve to
   * their manifest definition; custom feeds to the stored definition.
   */
  async getFeedDetail(feedId: string, accountId: string | null, viewerActorId: string | null): Promise<FeedDetailDto> {
    const builtIn = getBuiltInFeed(feedId)
    if (builtIn) {
      const like = await this.getFeedLikeState(feedId, viewerActorId)
      const pinned = accountId ? (await this.listPins(accountId)).some(pin => pin.feedId === feedId) : false
      return {
        id: builtIn.feedId,
        title: builtIn.title,
        description: builtIn.description ?? '',
        icon: builtIn.icon ?? null,
        kind: builtIn.kind,
        author: 'Modula',
        likeCount: like.likeCount,
        liked: like.liked,
        installCount: null,
        followerCount: null,
        followed: false,
        pinned,
        installed: true,
        ranking: builtIn.ranking,
        definition: builtIn,
        ownerAccountId: null,
        ownerHandle: null,
        createdAt: null,
        updatedAt: null,
      }
    }
    const row = await this.db
      .selectFrom('greenfield_custom_feeds')
      .selectAll()
      .where('id', '=', feedId)
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    const dto = await this.customFeedDtoForViewer(row, accountId, viewerActorId)
    return {...dto, installCount: null, author: dto.ownerHandle ?? 'Modula'}
  }

  /**
   * PATCH /v1/feeds/:feedId: owner-only. Any subset of
   * title/description/icon/definition; unknown fields are rejected; an
   * empty body is a validation failure. The ranking column follows the
   * stored definition.
   */
  async updateCustomFeed(accountId: string, feedId: string, body: unknown, viewerActorId: string | null): Promise<CustomFeedDto> {
    await this.loadOwnedCustomFeed(accountId, feedId)
    const raw = requireObjectBody(body)
    for (const key of Object.keys(raw)) {
      if (!['title', 'description', 'icon', 'definition'].includes(key)) {
        throw moduleError('VALIDATION_FAILED', `Unknown field: ${key}`)
      }
    }
    if (Object.keys(raw).length === 0) throw moduleError('VALIDATION_FAILED', 'Nothing to update')
    const patch: {
      title?: string
      description?: string
      icon?: string | null
      definition?: string
      ranking?: string
      updated_at: Date
    } = {updated_at: new Date()}
    if (raw.title !== undefined) {
      patch.title = validateCustomFeedMeta({title: raw.title}).title
    }
    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string' || raw.description.length > 280) {
        throw moduleError('VALIDATION_FAILED', 'description must be at most 280 characters')
      }
      patch.description = raw.description
    }
    if (raw.icon !== undefined) {
      if (raw.icon !== null && (typeof raw.icon !== 'string' || raw.icon.trim().length < 1 || raw.icon.length > 200)) {
        throw moduleError('VALIDATION_FAILED', 'icon must be a non-empty string of at most 200 characters')
      }
      patch.icon = raw.icon as string | null
    }
    if (raw.definition !== undefined) {
      const definition = validateCustomFeedDefinition(raw.definition)
      patch.definition = JSON.stringify(definition)
      patch.ranking = definition.ranking
    }
    await this.db.updateTable('greenfield_custom_feeds').set(patch).where('id', '=', feedId).execute()
    const updated = await this.db
      .selectFrom('greenfield_custom_feeds')
      .selectAll()
      .where('id', '=', feedId)
      .executeTakeFirstOrThrow()
    return this.customFeedDtoForViewer(updated, accountId, viewerActorId)
  }

  /**
   * DELETE /v1/feeds/:feedId: owner-only. Pins/likes on the feed are
   * deleted explicitly (TEXT feed_id, no FK); follows cascade via FK.
   */
  async deleteCustomFeed(accountId: string, feedId: string): Promise<{feedId: string; deleted: boolean}> {
    await this.loadOwnedCustomFeed(accountId, feedId)
    await this.db.transaction().execute(async trx => {
      await trx.deleteFrom('greenfield_feed_pins').where('feed_id', '=', feedId).execute()
      await trx.deleteFrom('greenfield_feed_likes').where('feed_id', '=', feedId).execute()
      await trx.deleteFrom('greenfield_custom_feeds').where('id', '=', feedId).execute()
    })
    return {feedId, deleted: true}
  }

  private async loadOwnedCustomFeed(
    accountId: string,
    feedId: string,
  ): Promise<Selectable<Database['greenfield_custom_feeds']>> {
    const row = await this.db
      .selectFrom('greenfield_custom_feeds')
      .selectAll()
      .where('id', '=', feedId)
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    if (row.owner_account_id !== accountId) throw moduleError('FORBIDDEN', 'Only the feed owner can change it')
    return row
  }

  /**
   * Follow/unfollow a custom feed (P3 — the shared-link flow). Built-ins
   * cannot be followed. Both are idempotent; the count is a COUNT(*) over
   * the follows table.
   */
  async followCustomFeed(accountId: string, feedId: string): Promise<FeedFollowState> {
    if (getBuiltInFeed(feedId)) throw moduleError('VALIDATION_FAILED', 'Built-in feeds cannot be followed')
    if (!(await this.customFeedExists(feedId))) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    await this.db
      .insertInto('greenfield_custom_feed_follows')
      .values({feed_id: feedId, follower_account_id: accountId, followed_at: new Date()})
      .onConflict(oc => oc.columns(['feed_id', 'follower_account_id']).doNothing())
      .execute()
    return this.getCustomFeedFollowState(feedId, accountId)
  }

  async unfollowCustomFeed(accountId: string, feedId: string): Promise<FeedFollowState> {
    if (getBuiltInFeed(feedId)) throw moduleError('VALIDATION_FAILED', 'Built-in feeds cannot be followed')
    if (!(await this.customFeedExists(feedId))) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    await this.db
      .deleteFrom('greenfield_custom_feed_follows')
      .where('feed_id', '=', feedId)
      .where('follower_account_id', '=', accountId)
      .execute()
    return this.getCustomFeedFollowState(feedId, accountId)
  }

  async getCustomFeedFollowState(feedId: string, accountId: string): Promise<FeedFollowState> {
    const [counts, followed] = await Promise.all([
      this.customFeedFollowerCounts([feedId]),
      this.customFeedFollowedSet(accountId, [feedId]),
    ])
    return {feedId, followed: followed.has(feedId), followerCount: counts.get(feedId) ?? 0}
  }

  /** Own feeds + followed feeds, newest first. */
  private async listVisibleCustomFeeds(
    accountId: string,
  ): Promise<Array<Selectable<Database['greenfield_custom_feeds']>>> {
    const followed = await this.db
      .selectFrom('greenfield_custom_feed_follows')
      .select('feed_id')
      .where('follower_account_id', '=', accountId)
      .execute()
    const followedIds = followed.map(row => row.feed_id)
    let query = this.db.selectFrom('greenfield_custom_feeds').selectAll()
    if (followedIds.length > 0) {
      query = query.where(eb =>
        eb.or([eb('owner_account_id', '=', accountId), eb('id', 'in', followedIds)]),
      )
    } else {
      query = query.where('owner_account_id', '=', accountId)
    }
    return query.orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
  }

  private async customFeedFollowerCounts(feedIds: string[]): Promise<Map<string, number>> {
    if (feedIds.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('greenfield_custom_feed_follows')
      .select(['feed_id', eb => eb.fn.countAll<number>().as('count')])
      .where('feed_id', 'in', feedIds)
      .groupBy('feed_id')
      .execute()
    return new Map(rows.map(row => [row.feed_id, Number(row.count)]))
  }

  private async customFeedFollowedSet(accountId: string, feedIds: string[]): Promise<Set<string>> {
    if (feedIds.length === 0) return new Set()
    const rows = await this.db
      .selectFrom('greenfield_custom_feed_follows')
      .select('feed_id')
      .where('follower_account_id', '=', accountId)
      .where('feed_id', 'in', feedIds)
      .execute()
    return new Set(rows.map(row => row.feed_id))
  }

  /** Owner account id → `@handle` (the author shown in My Feeds). */
  private async ownerHandles(accountIds: string[]): Promise<Map<string, string>> {
    if (accountIds.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.account_id', 'profiles.handle'])
      .where('actors.account_id', 'in', [...new Set(accountIds)])
      .where('actors.deleted_at', 'is', null)
      .execute()
    const handles = new Map<string, string>()
    for (const row of rows) {
      if (row.account_id) handles.set(row.account_id, `@${row.handle}`)
    }
    return handles
  }

  private async ownerHandleForAccount(accountId: string): Promise<string | null> {
    return (await this.ownerHandles([accountId])).get(accountId) ?? null
  }

  private customFeedRowToDto(
    row: Selectable<Database['greenfield_custom_feeds']>,
    ctx: {likeCount: number; liked: boolean; followerCount: number; followed: boolean; pinned: boolean; ownerHandle: string | null; viewerAccountId: string | null},
  ): CustomFeedDto {
    const stored = validateCustomFeedDefinition(row.definition)
    // Find 89: whether the owner removed these identities from their
    // Home is the owner's business. The shared definition keeps its
    // rules, but the exclusive flag is served only to the owner.
    const definition = ctx.viewerAccountId === row.owner_account_id || stored.exclusive === undefined
      ? stored
      : (({exclusive: _exclusive, ...rest}) => rest)(stored)
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      icon: row.icon,
      kind: deriveCustomFeedKind(definition),
      ranking: definition.ranking,
      definition,
      ownerAccountId: row.owner_account_id,
      ownerHandle: ctx.ownerHandle,
      likeCount: ctx.likeCount,
      liked: ctx.liked,
      followerCount: ctx.followerCount,
      followed: ctx.followed,
      pinned: ctx.pinned,
      installed: true,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private async customFeedDtoForViewer(
    row: Selectable<Database['greenfield_custom_feeds']>,
    accountId: string | null,
    viewerActorId: string | null,
  ): Promise<CustomFeedDto> {
    const like = await this.getFeedLikeState(row.id, viewerActorId)
    const followerCounts = await this.customFeedFollowerCounts([row.id])
    const followed = accountId ? (await this.customFeedFollowedSet(accountId, [row.id])).has(row.id) : false
    const pinned = accountId ? (await this.listPins(accountId)).some(pin => pin.feedId === row.id) : false
    const ownerHandle = await this.ownerHandleForAccount(row.owner_account_id)
    return this.customFeedRowToDto(row, {
      likeCount: like.likeCount,
      liked: like.liked,
      followerCount: followerCounts.get(row.id) ?? 0,
      followed,
      pinned,
      ownerHandle,
      viewerAccountId: accountId,
    })
  }
}

type NewsRow = Selectable<Database['greenfield_news_items']>

/** Upper bound on upstream scan rounds while deduping the news feed (see resolveNewsFeed). */
const MAX_NEWS_SCAN_ROUNDS = 10

/** Display name for a news source id (an RSS feed URL). Unknown feeds fall back to their hostname. */
export function newsSourceName(sourceId: string): string {
  const known: Record<string, string> = {
    'https://feeds.bbci.co.uk/news/rss.xml': 'BBC News',
    'https://feeds.bbci.co.uk/news/uk/rss.xml': 'BBC News UK',
    'https://feeds.bbci.co.uk/news/technology/rss.xml': 'BBC Technology',
  }
  const name = known[sourceId]
  if (name) return name
  try {
    return new URL(sourceId).hostname.replace(/^www\./, '')
  } catch {
    return sourceId
  }
}

type NewsCursor = {publishedAt: Date; id: string}

/** Decode the news feed's `createdAt|id` cursor; bogus cursors are a validation failure, like the post feeds. */
function decodeNewsCursor(raw: string | null): NewsCursor | null {
  if (!raw) return null
  const separator = raw.lastIndexOf('|')
  if (separator <= 0 || separator === raw.length - 1) throw moduleError('VALIDATION_FAILED', 'Invalid cursor')
  const publishedAt = new Date(raw.slice(0, separator))
  const id = raw.slice(separator + 1)
  if (Number.isNaN(publishedAt.getTime()) || id.length === 0) throw moduleError('VALIDATION_FAILED', 'Invalid cursor')
  return {publishedAt, id}
}

/**
 * Whether a feed's filters can drop posts after the collect step. Only
 * these filters are evaluated by applyPostFilters; `languages` is
 * documented as ignored there, and `excludeBlockedMuted` is enforced
 * upstream by the collect step, so neither triggers the scan.
 */
/** Create/update bodies must be plain objects; arrays and scalars are a validation failure. */
function requireObjectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw moduleError('VALIDATION_FAILED', 'Feed body must be an object')
  }
  return body as Record<string, unknown>
}

function hasPostFilters(filters: FeedFilter): boolean {
  return Boolean(
    filters.mediaOnly ||
      filters.minLikeCount !== undefined ||
      filters.maxAgeHours !== undefined ||
      (filters.excludeAuthors?.length ?? 0) > 0,
  )
}

// ranking-v1 lives in ../posts/ranked-cursor.ts (shared with the home route);
// re-exported here so existing import sites keep working.
export {rankingV1Score}
