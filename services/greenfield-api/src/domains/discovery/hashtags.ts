import {sql} from 'kysely'
import type {HashtagTimelineDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {ModerationRepository} from '../moderation/repository.js'
import type {FeedPage} from '../feeds/service.js'
import {PostRepository} from '../posts/repository.js'
import {decodeRankedCursor} from '../posts/ranked-cursor.js'
import {postFeedPage, rankedSessionRef} from './feed-page.js'
import {hashtagMatchPattern, normalizeHashtag} from './hashtag-utils.js'

/**
 * Hashtag timelines (P10, migration 142).
 *
 * Tapping a hashtag opens a live timeline of public posts carrying it.
 * Items resolve through PostRepository.listCustomFeed with a single
 * `hashtags` rule — the exact-match, case-insensitive token semantics
 * P3 already proved (`#photo` never matches `#photography`), with the
 * same blocks/mutes enforcement and the same chrono / ranking-v1 cursor
 * protocol as custom feeds. Nothing about post matching is reimplemented
 * here.
 *
 * `postCount` is the all-time count of public, non-deleted posts carrying
 * the tag; `relatedTags` are the most frequent co-occurring tags in the
 * last 180 days (the same window the suggest endpoint scans).
 */

export type HashtagTimelinePage = FeedPage & {hashtag: HashtagTimelineDto}

export type HashtagFollowState = {
  tag: string
  followed: boolean
  followerCount: number
}

export class HashtagDiscoveryService {
  private readonly posts: PostRepository
  private readonly moderation: ModerationRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
    this.moderation = new ModerationRepository(db)
  }

  private async excludedActorIds(viewerActorId: string | null): Promise<string[]> {
    const [blocked, muted] = await Promise.all([
      this.moderation.blockedSet(viewerActorId),
      this.moderation.mutedSet(viewerActorId),
    ])
    return [...new Set([...blocked, ...muted])]
  }

  /** Tag metadata: counts, follow state, related tags. Unknown tags are not an error — they have zero posts. */
  async getHashtag(tag: string, viewerActorId: string | null, viewerAccountId: string | null): Promise<HashtagTimelineDto> {
    const normalized = normalizeHashtag(tag)
    const [countRow, followerRow, followedRow, related] = await Promise.all([
      this.db
        .selectFrom('posts')
        .select(({fn}) => fn.countAll<number>().as('count'))
        .where('deleted_at', 'is', null)
        .where('audience', '=', 'public')
        .where('text', '~*', hashtagMatchPattern([normalized]))
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('greenfield_hashtag_follows')
        .select(({fn}) => fn.countAll<number>().as('count'))
        .where('tag', '=', normalized)
        .executeTakeFirstOrThrow(),
      viewerAccountId
        ? this.db
            .selectFrom('greenfield_hashtag_follows')
            .select('tag')
            .where('account_id', '=', viewerAccountId)
            .where('tag', '=', normalized)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      this.relatedTags(normalized),
    ])
    return {
      tag: normalized,
      postCount: Number(countRow.count),
      followerCount: Number(followerRow.count),
      followed: Boolean(followedRow),
      relatedTags: related,
    }
  }

  /** The timeline itself: a FeedPage of posts carrying the tag. */
  async getTimeline(
    tag: string,
    viewerActorId: string | null,
    viewerAccountId: string | null,
    options: {limit: number; cursor: string | null; ranking: 'chrono' | 'ranking-v1'},
  ): Promise<HashtagTimelinePage> {
    const normalized = normalizeHashtag(tag)
    const ranked = options.ranking === 'ranking-v1'
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 20), 1), 50)
    const ref = rankedSessionRef(options.cursor)
    // decodeRankedCursor throws VALIDATION_FAILED on a malformed cursor;
    // decoding here (before the fetch) keeps the error identical to the
    // feed routes instead of surfacing it from the repository.
    decodeRankedCursor(options.cursor)
    const excluded = await this.excludedActorIds(viewerActorId)
    const items = await this.posts.listCustomFeed(
      [{type: 'hashtags', tags: [normalized]}],
      limit,
      options.cursor,
      excluded,
      viewerActorId,
      {ranked, rankedReferenceTime: ref},
    )
    const hashtag = await this.getHashtag(normalized, viewerActorId, viewerAccountId)
    return {...postFeedPage(items, limit, ranked, ref, `hashtag:${normalized}`, options.ranking), hashtag}
  }

  async followTag(accountId: string, tag: string): Promise<HashtagFollowState> {
    const normalized = normalizeHashtag(tag)
    await this.db
      .insertInto('greenfield_hashtag_follows')
      .values({account_id: accountId, tag: normalized})
      .onConflict(oc => oc.columns(['account_id', 'tag']).doNothing())
      .execute()
    return {tag: normalized, followed: true, followerCount: await this.followerCount(normalized)}
  }

  async unfollowTag(accountId: string, tag: string): Promise<HashtagFollowState> {
    const normalized = normalizeHashtag(tag)
    await this.db
      .deleteFrom('greenfield_hashtag_follows')
      .where('account_id', '=', accountId)
      .where('tag', '=', normalized)
      .execute()
    return {tag: normalized, followed: false, followerCount: await this.followerCount(normalized)}
  }

  async listFollowedTags(accountId: string): Promise<Array<{tag: string; followerCount: number; followedAt: string}>> {
    const rows = await this.db
      .selectFrom('greenfield_hashtag_follows')
      .selectAll()
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .execute()
    const counts = new Map<string, number>()
    if (rows.length > 0) {
      const countRows = await this.db
        .selectFrom('greenfield_hashtag_follows')
        .select(['tag', ({fn}) => fn.countAll<number>().as('count')])
        .where('tag', 'in', rows.map(row => row.tag))
        .groupBy('tag')
        .execute()
      for (const row of countRows) counts.set(row.tag, Number(row.count))
    }
    return rows.map(row => ({
      tag: row.tag,
      followerCount: counts.get(row.tag) ?? 0,
      followedAt: row.created_at.toISOString(),
    }))
  }

  private async followerCount(tag: string): Promise<number> {
    const row = await this.db
      .selectFrom('greenfield_hashtag_follows')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('tag', '=', tag)
      .executeTakeFirstOrThrow()
    return Number(row.count)
  }

  /** Top co-occurring tags in public posts carrying this tag (last 180 days). */
  private async relatedTags(tag: string, limit = 8): Promise<Array<{tag: string; uses: number}>> {
    const rows = await sql<{tag: string; uses: number}>`
      SELECT lower(m[1]) AS tag, count(*)::int AS uses FROM (
        SELECT text FROM posts
        WHERE deleted_at IS NULL AND audience = 'public' AND text LIKE '%#%'
          AND created_at > NOW() - INTERVAL '180 days'
          AND text ~* ${hashtagMatchPattern([tag])}
      ) src, regexp_matches(src.text, '#([A-Za-z0-9_]{2,40})', 'g') AS m
      WHERE lower(m[1]) <> ${tag}
      GROUP BY 1 ORDER BY uses DESC, tag ASC LIMIT ${limit}`.execute(this.db)
    return rows.rows.map(row => ({tag: row.tag, uses: row.uses}))
  }
}
