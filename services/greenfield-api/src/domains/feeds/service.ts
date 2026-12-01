import type {CursorPage, FeaturedModuleDto, ModulaProfileDto, PostMediaDto, ReelItemDto, SocialPostDto, TrendingTopicDto} from '@modula/api-contracts'
import type {FeedFilter, GreenfieldModuleFeedContribution} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {toCursorPage} from '../../transport/pagination.js'
import {DiscoveryRepository} from '../discovery/repository.js'
import {ModerationRepository} from '../moderation/repository.js'
import {PostRepository} from '../posts/repository.js'
import {BUILT_IN_FEEDS, getBuiltInFeed} from './built-ins.js'

export type FeedItemKind = 'post' | 'reel' | 'trending-topic' | 'featured-module' | 'suggested-profile' | 'media'

export type FeedItemPayload =
  | SocialPostDto
  | ReelItemDto
  | TrendingTopicDto
  | FeaturedModuleDto
  | ModulaProfileDto
  | PostMediaDto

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
 * carry their module author. `installCount` is null for built-ins — they
 * are not installed through the marketplace — and is filled for community
 * feeds in phase 4. `installed` is always true for built-ins.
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
  pinned: boolean
  installed: boolean
}

export type FeedLikeState = {
  feedId: string
  liked: boolean
  likeCount: number
}

export type ResolveFeedOptions = {
  viewerActorId: string | null
  limit?: number
  cursor?: string | null
}

const MAX_PAGE_LIMIT = 50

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
 * Cursor: `score|createdAt|id` for ranked feeds, `createdAt|id` for
 * chronological post feeds — the same scheme listHome uses. The discover
 * feed is a curated section list, not a timestamp-ordered post list, so it
 * pages with an opaque positional cursor instead (see resolveDiscover).
 */
export class FeedService {
  private readonly posts: PostRepository
  private readonly discovery: DiscoveryRepository
  private readonly moderation: ModerationRepository

  constructor(private readonly db: ModulaDb, private readonly publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
    this.discovery = new DiscoveryRepository(db, publicApiUrl)
    this.moderation = new ModerationRepository(db)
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
    if (!definition) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 20), 1), MAX_PAGE_LIMIT)
    const viewerActorId = options.viewerActorId
    switch (feedId) {
      case 'following':
        return this.resolvePostFeed(definition, 'following', {viewerActorId, limit, cursor: options.cursor ?? null})
      case 'modules':
        return this.resolvePostFeed(definition, 'modules', {viewerActorId, limit, cursor: options.cursor ?? null})
      case 'for-you':
        return this.resolvePostFeed(definition, 'forYou', {viewerActorId, limit, cursor: options.cursor ?? null})
      case 'video':
        return this.resolveVideoFeed(definition, {viewerActorId, limit, cursor: options.cursor ?? null})
      case 'discover':
        return this.resolveDiscoverFeed(definition, {viewerActorId, limit, cursor: options.cursor ?? null})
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

  private async resolvePostFeed(
    definition: GreenfieldModuleFeedContribution,
    mode: 'following' | 'modules' | 'forYou',
    options: {viewerActorId: string | null; limit: number; cursor: string | null},
  ): Promise<FeedPage> {
    const excluded = await this.excludedActorIds(options.viewerActorId)
    const posts = await this.posts.listHome(mode, options.limit, options.cursor, excluded, options.viewerActorId)
    const filtered = this.applyPostFilters(posts, definition.filters, options.viewerActorId)
    const ranked = mode === 'forYou'
    const items: FeedItem[] = filtered.map(post => ({
      kind: 'post' as const,
      id: post.id,
      rankScore: ranked ? rankingV1Score(post) : null,
      rankedAt: post.createdAt,
      payload: post,
    }))
    // listHome already fetched limit+1; filtering can only shrink the page,
    // never grow it, so the limit+1 boundary still marks hasMore.
    const page = toCursorPage(items, options.limit, item =>
      item.rankScore !== null ? `${item.rankScore}|${item.rankedAt}|${item.id}` : `${item.rankedAt}|${item.id}`,
    )
    return { ...page, feedId: definition.feedId, ranking: definition.ranking }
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
    // Chrono within sections (design §2.2): sections in fixed order, each
    // in the order getDiscover returns it. Sections have no single
    // timestamp (topics carry counts, modules sort order), so paging is
    // positional over the flattened list — a createdAt|id cursor cannot
    // order heterogeneous section items.
    const all: FeedItem[] = [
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
   * Feed-level post filters (design §1.1). Blocks/mutes and audience are
   * enforced upstream by the collect step, not here. `languages` has no
   * post-side data (SocialPostDto carries no language), so it cannot filter
   * and is ignored — a filter that cannot be evaluated must not silently
   * drop items.
   */
  private applyPostFilters(posts: SocialPostDto[], filters: FeedFilter, viewerActorId: string | null): SocialPostDto[] {
    return posts.filter(post => {
      if (filters.minLikeCount !== undefined && post.likeCount < filters.minLikeCount) return false
      if (filters.maxAgeHours !== undefined) {
        const ageHours = (Date.now() - new Date(post.createdAt).getTime()) / 3_600_000
        if (ageHours > filters.maxAgeHours) return false
      }
      if (filters.excludeAuthors?.includes(post.author.id)) return false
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
    if (!definition) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    if (definition.mode === 'builtIn' && moduleId !== null) {
      throw moduleError('VALIDATION_FAILED', 'Built-in feeds have no module id')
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
   * GET /v1/feeds: the five built-ins, pinned feeds first in pin order,
   * then the remaining built-ins in canonical order. Anonymous callers
   * (accountId/viewerActorId null) see the built-ins unpinned and unliked.
   * Community feed modules join this list in phase 4; until then the list
   * is exactly the built-ins.
   */
  async listMyFeeds(accountId: string | null, viewerActorId: string | null): Promise<MyFeedDto[]> {
    const builtIns = this.listBuiltInFeeds()
    const pins = accountId ? await this.listPins(accountId) : []
    const positionByFeed = new Map(pins.map(pin => [pin.feedId, pin.position]))
    const feedIds = builtIns.map(feed => feed.feedId)
    const counts = await this.feedLikeCounts(feedIds)
    const liked = viewerActorId ? await this.feedLikedSet(viewerActorId, feedIds) : new Set<string>()
    const rows: MyFeedDto[] = builtIns.map(feed => ({
      id: feed.feedId,
      title: feed.title,
      description: feed.description ?? '',
      icon: feed.icon ?? null,
      kind: feed.kind,
      author: 'Modula',
      likeCount: counts.get(feed.feedId) ?? 0,
      liked: liked.has(feed.feedId),
      installCount: null,
      pinned: positionByFeed.has(feed.feedId),
      installed: true,
    }))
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
   * a COUNT(*) over the table. Only built-ins can be liked in phase 1;
   * community feeds resolve in phase 4.
   */
  async likeFeed(actorId: string, feedId: string): Promise<FeedLikeState> {
    if (!getBuiltInFeed(feedId)) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    await this.db
      .insertInto('greenfield_feed_likes')
      .values({actor_id: actorId, feed_id: feedId, liked_at: new Date()})
      .onConflict(oc => oc.columns(['actor_id', 'feed_id']).doNothing())
      .execute()
    return this.getFeedLikeState(feedId, actorId)
  }

  async unlikeFeed(actorId: string, feedId: string): Promise<FeedLikeState> {
    if (!getBuiltInFeed(feedId)) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    await this.db
      .deleteFrom('greenfield_feed_likes')
      .where('actor_id', '=', actorId)
      .where('feed_id', '=', feedId)
      .execute()
    return this.getFeedLikeState(feedId, actorId)
  }

  async getFeedLikeState(feedId: string, viewerActorId: string | null): Promise<FeedLikeState> {
    if (!getBuiltInFeed(feedId)) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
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

  /** Uninstall removes pins for that module (design §2.3). */
  async removePinsForModule(moduleId: string): Promise<number> {
    const deleted = await this.db
      .deleteFrom('greenfield_feed_pins')
      .where('module_id', '=', moduleId)
      .executeTakeFirst()
    return Number(deleted.numDeletedRows ?? 0n)
  }
}

/**
 * ranking-v1, exactly as the home feed route computes it from the DTO:
 * engagement + recency, deterministic, not personalised.
 */
export function rankingV1Score(post: SocialPostDto): number {
  const ageHours = (Date.now() - new Date(post.createdAt).getTime()) / 3_600_000
  return (
    post.likeCount * 2 +
    post.replyCount * 3 +
    post.repostCount * 4 +
    (post.reactionCount ?? 0) * 2 +
    Math.max(0, 48 - ageHours)
  )
}
