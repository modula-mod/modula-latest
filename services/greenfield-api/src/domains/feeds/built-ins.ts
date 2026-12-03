import type {GreenfieldModuleFeedContribution} from '@modula/greenfield-module-manifest'

/**
 * Built-in feeds (design §2.2) — first-party, defined in code, not in a
 * module manifest. They are the feeds the app ships with; community feeds
 * arrive later as feed modules (phase 4) and resolve through the same
 * FeedService shape.
 *
 * Phase 1 set (D4, D7): `video` is Reels only; `popular-with-friends`
 * ships with phase 2, NOT phase 1, so it is deliberately absent here.
 * `for-you` runs ranking-v1 (design §2.2 as built in phase 1; ranking-v2
 * is phase 2 and must NOT be implemented here).
 *
 * `moduleId` is the first-party pseudo-module that owns the built-in;
 * built-in pins store NULL module_id (see migration 123).
 */
export const BUILT_IN_FEED_MODULE_ID = 'modula'

export const BUILT_IN_FEEDS: readonly GreenfieldModuleFeedContribution[] = [
  {
    id: 'discover',
    title: 'Discover',
    description: 'Trending topics, featured modules, people and media from across Modula.',
    kind: 'curated',
    mode: 'builtIn',
    feedId: 'discover',
    sources: [{type: 'posts', authors: 'everyone'}, {type: 'modules', kind: 'featured'}, {type: 'reels'}],
    filters: {excludeBlockedMuted: true},
    ranking: 'chrono',
  },
  {
    id: 'following',
    title: 'Following',
    description: 'Posts from accounts you follow, newest first.',
    kind: 'following',
    mode: 'builtIn',
    feedId: 'following',
    sources: [{type: 'posts', authors: 'following'}],
    filters: {excludeBlockedMuted: true},
    ranking: 'chrono',
  },
  {
    id: 'for-you',
    title: 'For You',
    description: 'Public posts ranked by engagement and recency (ranking-v1).',
    kind: 'algorithmic',
    mode: 'builtIn',
    feedId: 'for-you',
    sources: [{type: 'posts', authors: 'everyone'}],
    filters: {excludeBlockedMuted: true},
    ranking: 'ranking-v1',
  },
  {
    id: 'video',
    title: 'Video',
    description: 'Latest public Reels, newest first.',
    kind: 'video',
    mode: 'builtIn',
    feedId: 'video',
    sources: [{type: 'reels'}],
    filters: {excludeBlockedMuted: true},
    ranking: 'chrono',
  },
  {
    id: 'modules',
    title: 'Modules',
    description: 'Module updates and announcements, newest first.',
    kind: 'topic',
    mode: 'builtIn',
    feedId: 'modules',
    sources: [{type: 'posts', feedTag: 'modules'}],
    filters: {excludeBlockedMuted: true},
    ranking: 'chrono',
  },
  {
    id: 'week-summary',
    title: 'Week Summary',
    description: 'BBC headlines from the past week, newest first.',
    kind: 'curated',
    mode: 'builtIn',
    feedId: 'week-summary',
    sources: [{type: 'news'}],
    // excludeBlockedMuted stays true per the feed invariant (manifest
    // validation requires it on every feed); it is a no-op here because
    // news items have no authors to block or mute.
    filters: {excludeBlockedMuted: true, maxAgeHours: 168},
    ranking: 'chrono',
  },
]

export const BUILT_IN_FEED_IDS = BUILT_IN_FEEDS.map(feed => feed.feedId)

export function getBuiltInFeed(feedId: string): GreenfieldModuleFeedContribution | null {
  return BUILT_IN_FEEDS.find(feed => feed.feedId === feedId) ?? null
}
