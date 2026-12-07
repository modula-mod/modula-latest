import type {SocialPostDto} from '@modula/api-contracts'
import {toCursorPage} from '../../transport/pagination.js'
import type {FeedItem, FeedPage} from '../feeds/service.js'
import {decodeRankedCursor, encodeRankedCursor, rankingV1Score} from '../posts/ranked-cursor.js'

/**
 * Shared page wrapper for the P10 post timelines (hashtag timelines and
 * topic-feed items): the same FeedPage shape `GET /v1/feeds/:feedId/items`
 * returns, with the same cursor protocol — ranked-v2 frozen-reference
 * cursors when `ranked`, `createdAt|id` chrono cursors otherwise. The
 * caller fetched `limit + 1` rows (limit + 1 signals hasMore), exactly as
 * resolveCustomFeed does.
 */
export function postFeedPage(
  items: SocialPostDto[],
  limit: number,
  ranked: boolean,
  ref: Date,
  feedId: string,
  ranking: 'chrono' | 'ranking-v1',
): FeedPage {
  const feedItems: FeedItem[] = items.map(post => ({
    kind: 'post' as const,
    id: post.id,
    rankScore: ranked ? rankingV1Score(post, ref) : null,
    rankedAt: post.createdAt,
    payload: post,
  }))
  const page = toCursorPage(feedItems, limit, item =>
    item.rankScore !== null
      ? encodeRankedCursor({score: item.rankScore, createdAt: item.rankedAt, id: item.id, ref})
      : `${item.rankedAt}|${item.id}`,
  )
  return {...page, feedId, ranking}
}

/**
 * The frozen reference time for a ranked pagination session: the ref
 * stored in a v2 cursor on later pages, captured now for page 1 — the
 * same rule listHomeForYou and resolveCustomFeed use, so the SQL ranking
 * and the JS cursor score share the exact same instant.
 */
export function rankedSessionRef(cursor: string | null): Date {
  const decoded = decodeRankedCursor(cursor)
  return decoded?.kind === 'ranked' ? decoded.ref : new Date()
}
