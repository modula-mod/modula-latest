/**
 * Year in Review / Recap (P20, FEATURES.md §12) — YouTube Recap 2026
 * model, Modula way: a personalised annual recap of up to 13 cards,
 * generated from data that already exists. Server computes the cards
 * (services/greenfield-api/src/domains/recap/service.ts); native renders
 * them and shares via the share token. No new data collection.
 *
 * Card rules:
 * - At most 13 cards, in the order below. Empty cards are omitted — a
 *   new account gets fewer cards, never empty placeholders.
 * - `yearInNumbers` is always present (its counts may be zero).
 * - "Most-listened" has no Modula source (there is no listening data):
 *   the Modula mapping is `mostPlayed` — the games the account played
 *   most (Gubic play sessions). Game titles resolve client-side from the
 *   Gubic catalogue (`gameId`); the catalogue entry carries no title
 *   column, so the server reports `genre` alongside the id.
 * - Reel views are not tracked (the `reels` table carries likes and
 *   replies only), so `topReel` ranks by likes. Post views ARE tracked
 *   (migration 134, deduped per viewer per day); `mostViewed` reports
 *   `viewTrackingSince` so clients can say "views tracked since <date>"
 *   instead of showing a flat zero for the pre-tracking past.
 * - Follower milestones are computed from the `follows` table as known
 *   now: an unfollow after the fact is not reconstructed, so a milestone
 *   a follower later undid still counts as crossed.
 */

export type RecapPostRef = {
  postId: string
  excerpt: string | null
  kind: 'text' | 'media' | 'link' | 'module'
  createdAt: string
  likeCount: number
  reactionCount: number
  replyCount: number
  repostCount: number
}

export type RecapCard =
  | {
      kind: 'yearInNumbers'
      posts: number
      reactionsReceived: number
      commentsReceived: number
      commentsWritten: number
      reactionsGiven: number
      followersGained: number
      followsMade: number
      postViews: number
      postReach: number
      storiesPosted: number
      reelsPosted: number
      gamesPlayed: number
      molibooCareDays: number
    }
  | {kind: 'topPosts'; posts: RecapPostRef[]}
  | {
      kind: 'topMolibooMoments'
      molibooName: string | null
      bornThisYear: boolean
      revealedThisYear: boolean
      careByAction: {action: 'feed' | 'play' | 'groom' | 'chat'; days: number; total: number}[]
      longestCareStreakDays: number
      topEventTypes: {eventType: string; count: number}[]
    }
  | {
      kind: 'mostPlayed'
      games: {gameId: string; genre: string; sessions: number; totalPlaySeconds: number; firstPlayedAt: string; lastPlayedAt: string}[]
    }
  | {
      kind: 'topReel'
      reelId: string
      caption: string
      likeCount: number
      replyCount: number
      createdAt: string
    }
  | {
      kind: 'topReaction'
      mostGiven: {reactionType: string; count: number} | null
      mostReceived: {reactionType: string; count: number} | null
    }
  | {
      kind: 'biggestFans'
      fans: {handle: string | null; actorId: string; reactions: number; comments: number; total: number}[]
      topFanBadge: boolean
    }
  | {
      kind: 'firsts'
      firstPost: RecapPostRef | null
      firstFollowerHandle: string | null
      firstFollowerAt: string | null
      molibooBornAt: string | null
    }
  | {kind: 'monthlyRhythm'; months: {month: number; posts: number}[]}
  | {kind: 'topHashtags'; hashtags: {tag: string; count: number}[]}
  | {kind: 'milestones'; milestones: {followers: number; crossedAt: string}[]}
  | {kind: 'streaks'; longestPostingStreakDays: number; longestCareStreakDays: number}
  | {
      kind: 'mostViewed'
      totalViews: number
      reach: number
      viewTrackingSince: string | null
      topPost: (RecapPostRef & {views: number}) | null
    }

/** One generated recap. `shareToken` is present only on owner reads. */
export type YearRecapDto = {
  accountId: string
  year: number
  complete: boolean
  windowStart: string
  windowEnd: string
  generatedAt: string
  cardCount: number
  cards: RecapCard[]
  shareToken: string | null
  shareCreatedAt: string | null
}

export type YearRecapListItemDto = {
  year: number
  complete: boolean
  hasRecap: boolean
  generatedAt: string | null
  cardCount: number | null
}
