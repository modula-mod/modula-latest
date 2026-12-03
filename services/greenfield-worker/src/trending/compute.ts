import type {ModulaWorkerDb} from '../database.js'

/**
 * Creator Studio foundations (b): live trending-topics computation.
 *
 * How topic labels are derived today — and what this replaces:
 * the five rows in `trending_topics` were hand-written preview seeds
 * (`preview-seed.ts`: 'Profile OS', 'Module SDK', 'Composer Tools',
 * 'Board workflows', 'DIMON previews') with invented post counts.
 * They are not derived from posts at all — no writer existed anywhere
 * in the API or worker, so the Discover feed served the same five
 * labels forever. This module is the first real writer: labels come
 * from hashtags in real public posts, extracted with the same pattern
 * the search indexers use (`extractHashtags` — the API's
 * `domains/search/serializers/post.ts` and the worker's
 * `search/post-projector.ts` share the expression; the worker cannot
 * import API code, so it is repeated here, not redefined).
 *
 * Scoring formula (per hashtag, over public, non-deleted posts created
 * in the last TRENDING_WINDOW_DAYS days):
 *
 *   score(tag) = SUM over posts p carrying the tag of
 *     decay(age of p) * (1 + engagement(p) + VIEW_WEIGHT * views(p))
 *
 *   decay(ageHours) = 0.5 ^ (ageHours / TRENDING_HALF_LIFE_HOURS)
 *     — a 24-hour half-life: yesterday's post counts half as much as
 *       one posted an hour ago, last week's post ~1/128th.
 *   engagement(p) = likes + reactions + 2*replies + 2*reposts
 *       + 2*quotes + 2*shares + saves
 *     — the first four terms reuse the creator-insights top-post
 *       weights verbatim (`settings-v2/service.ts`: likes 1,
 *       reactions 1, replies 2, reposts 2); quotes weigh like reposts,
 *       shares (external/copy-link, `greenfield_post_shares`) weigh
 *       like reposts, saves (`post_saves`) weigh like likes.
 *   The leading 1 means a fresh post with no engagement yet still
 *   counts: a tag with many fresh posts trends even before anyone
 *   reacts to them.
 *
 * `post_count` stays honest: the number of distinct posts in the
 * window carrying the tag — never a view count, never an estimate.
 *
 * Ranking honesty — the view-data hook:
 * Modula records no post views today (creator insights reports
 * impressions/profileViews/reach as not tracked), so `views(p)` reads
 * as zero and the ranking is engagement-based; every row written by
 * this pass carries `rank_basis = 'engagement'`. The scorer already
 * accepts a PostViewSource, and the pass already adds
 * VIEW_WEIGHT * views(p) per post — today the wired source is
 * NO_VIEW_SOURCE, which reports zero views for every post.
 * When foundation (a)'s post-view tracking deploys, the ONLY change
 * needed is to pass its reader as the view source in main.ts (where
 * the pass is scheduled): no formula change, no migration, no
 * Discover change. The moment the source reports any views at all,
 * the pass writes `rank_basis = 'views'` — the ranking then leads
 * with raw view volume (TikTok-style: views dominate by count, the
 * engagement terms break ties between similarly-viewed posts) and
 * the Discover payload says so. Until that wire-up lands, nothing
 * here may be presented as a view ranking.
 */

export const TRENDING_WINDOW_DAYS = 7
export const TRENDING_HALF_LIFE_HOURS = 24
export const TRENDING_MAX_TOPICS = 10
export const TRENDING_REFRESH_INTERVAL_MS = 15 * 60 * 1000

/** Weight of one view in a post's score, once view data exists. */
export const TRENDING_VIEW_WEIGHT = 1

const ENGAGEMENT_WEIGHTS = {
  like: 1,
  reaction: 1,
  reply: 2,
  repost: 2,
  quote: 2,
  share: 2,
  save: 1,
} as const

export type TrendingRankBasis = 'engagement' | 'views'

export type ComputedTopic = {
  /** Lowercase hashtag without the '#', e.g. 'modula'. */
  tag: string
  /** Display label served to Discover, e.g. '#modula'. */
  label: string
  /** Distinct posts in the window carrying the tag. */
  postCount: number
  /** Decayed engagement score (see the header formula). */
  score: number
  /** What the score measures — 'engagement' until views exist. */
  rankBasis: TrendingRankBasis
}

/**
 * The view-data hook. A source reports recorded view counts per post
 * id; ids it does not report count as zero views. The shipped source
 * is NO_VIEW_SOURCE below; foundation (a) replaces it with a reader
 * over its view tracking when that deploys (see the header).
 */
export type PostViewSource = {
  readonly name: string
  viewsByPost(postIds: string[]): Promise<Map<string, number>>
}

/** No post-view tracking exists yet: every post reports zero views. */
export const NO_VIEW_SOURCE: PostViewSource = {
  name: 'none',
  viewsByPost: async () => new Map<string, number>(),
}

export type TrendingPassOptions = {
  now?: Date
  viewSource?: PostViewSource
}

export type TrendingRefreshSummary = {
  written: number
  pruned: number
  rankBasis: TrendingRankBasis
  /** True when the window held no hashtagged posts: nothing was written and the existing rows were left alone. */
  skippedEmpty: boolean
}

/**
 * Hashtags in post text, lowercased and deduplicated per post.
 * Same expression as the search indexers; kept in sync with them.
 */
export function extractHashtags(text: string | null | undefined): string[] {
  if (!text) return []
  return Array.from(new Set(Array.from(text.matchAll(/(^|\s)#([\p{L}\p{N}_-]{1,80})/gu)).map(match => match[2]!.toLowerCase())))
}

/** Age decay: 1 at age zero, halving every TRENDING_HALF_LIFE_HOURS. */
export function decayFactor(ageHours: number): number {
  if (!Number.isFinite(ageHours) || ageHours <= 0) return 1
  return 0.5 ** (ageHours / TRENDING_HALF_LIFE_HOURS)
}

export type PostEngagementCounts = {
  likes: number
  reactions: number
  replies: number
  reposts: number
  quotes: number
  shares: number
  saves: number
}

/** Weighted engagement for one post (see the header formula). */
export function postEngagement(counts: PostEngagementCounts): number {
  return (
    counts.likes * ENGAGEMENT_WEIGHTS.like +
    counts.reactions * ENGAGEMENT_WEIGHTS.reaction +
    counts.replies * ENGAGEMENT_WEIGHTS.reply +
    counts.reposts * ENGAGEMENT_WEIGHTS.repost +
    counts.quotes * ENGAGEMENT_WEIGHTS.quote +
    counts.shares * ENGAGEMENT_WEIGHTS.share +
    counts.saves * ENGAGEMENT_WEIGHTS.save
  )
}

export type ScoredPostInput = PostEngagementCounts & {
  ageHours: number
  views: number
}

/** One post's contribution to its hashtags' scores. */
export function scorePost(input: ScoredPostInput): number {
  return decayFactor(input.ageHours) * (1 + postEngagement(input) + TRENDING_VIEW_WEIGHT * input.views)
}

/**
 * Rank hashtags from real post activity. Reads public, non-deleted
 * posts from the window plus their shares and saves; private,
 * followers-only and deleted posts never contribute, and a post
 * counts once per tag no matter how often the tag appears in it.
 * Pure read — call refreshTrendingTopics to write the result.
 */
export async function computeTrendingTopics(
  db: ModulaWorkerDb,
  options: TrendingPassOptions = {},
): Promise<ComputedTopic[]> {
  const now = options.now ?? new Date()
  const viewSource = options.viewSource ?? NO_VIEW_SOURCE
  const windowStart = new Date(now.getTime() - TRENDING_WINDOW_DAYS * 24 * 60 * 60 * 1000)

  const posts = await db
    .selectFrom('posts')
    .select(['id', 'text', 'created_at', 'like_count', 'reaction_count', 'reply_count', 'repost_count', 'quote_count'])
    .where('deleted_at', 'is', null)
    .where('audience', '=', 'public')
    .where('created_at', '>=', windowStart)
    .execute()

  const shares = await db
    .selectFrom('greenfield_post_shares as s')
    .innerJoin('posts as p', 'p.id', 's.post_id')
    .select(['s.post_id as post_id', ({fn}) => fn.count<number>('s.share_id').as('share_count')])
    .where('p.deleted_at', 'is', null)
    .where('p.audience', '=', 'public')
    .where('p.created_at', '>=', windowStart)
    .groupBy('s.post_id')
    .execute()
  const sharesByPost = new Map(shares.map(row => [row.post_id, Number(row.share_count)]))

  const saves = await db
    .selectFrom('post_saves as v')
    .innerJoin('posts as p', 'p.id', 'v.post_id')
    .select(['v.post_id as post_id', ({fn}) => fn.count<number>('v.id').as('save_count')])
    .where('v.deleted_at', 'is', null)
    .where('p.deleted_at', 'is', null)
    .where('p.audience', '=', 'public')
    .where('p.created_at', '>=', windowStart)
    .groupBy('v.post_id')
    .execute()
  const savesByPost = new Map(saves.map(row => [row.post_id, Number(row.save_count)]))

  const viewsByPost = await viewSource.viewsByPost(posts.map(post => post.id))
  let totalViews = 0
  for (const views of viewsByPost.values()) totalViews += views
  const rankBasis: TrendingRankBasis = totalViews > 0 ? 'views' : 'engagement'

  const byTag = new Map<string, {postCount: number; score: number}>()
  for (const post of posts) {
    const tags = extractHashtags(post.text)
    if (tags.length === 0) continue
    const ageHours = Math.max(0, (now.getTime() - new Date(post.created_at).getTime()) / 3_600_000)
    const score = scorePost({
      ageHours,
      likes: post.like_count,
      reactions: post.reaction_count,
      replies: post.reply_count,
      reposts: post.repost_count,
      quotes: post.quote_count,
      shares: sharesByPost.get(post.id) ?? 0,
      saves: savesByPost.get(post.id) ?? 0,
      views: viewsByPost.get(post.id) ?? 0,
    })
    for (const tag of tags) {
      const entry = byTag.get(tag) ?? {postCount: 0, score: 0}
      entry.postCount += 1
      entry.score += score
      byTag.set(tag, entry)
    }
  }

  return [...byTag.entries()]
    .map(([tag, entry]) => ({
      tag,
      label: `#${tag}`,
      postCount: entry.postCount,
      score: entry.score,
      rankBasis,
    }))
    .sort((a, b) => b.score - a.score || b.postCount - a.postCount || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
    .slice(0, TRENDING_MAX_TOPICS)
}

/**
 * One refresh pass: compute the ranking and write it into
 * `trending_topics`, replacing the previous rows. Computed rows are
 * upserted under stable ids (`topic-tag-<tag>`) so a re-run never
 * duplicates; rows outside the computed top set are soft-deleted
 * (never hard-deleted), which retires the hand-written preview seeds
 * on the first pass. When the window holds no hashtagged posts at
 * all the pass writes nothing and leaves the existing rows alone, so
 * a quiet week — or a transient empty read — can never blank the
 * Discover feed. A failed compute throws before anything is written.
 */
export async function refreshTrendingTopics(
  db: ModulaWorkerDb,
  options: TrendingPassOptions = {},
): Promise<TrendingRefreshSummary> {
  const now = options.now ?? new Date()
  const computed = await computeTrendingTopics(db, {...options, now})
  if (computed.length === 0) {
    return {written: 0, pruned: 0, rankBasis: 'engagement', skippedEmpty: true}
  }
  const rankBasis = computed[0]!.rankBasis
  const ids = computed.map(topic => `topic-tag-${topic.tag}`)
  let pruned = 0
  await db.transaction().execute(async trx => {
    for (const topic of computed) {
      await trx
        .insertInto('trending_topics')
        .values({
          id: `topic-tag-${topic.tag}`,
          label: topic.label,
          post_count: topic.postCount,
          score: topic.score,
          rank_basis: topic.rankBasis,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        })
        .onConflict(oc =>
          oc.column('id').doUpdateSet({
            label: topic.label,
            post_count: topic.postCount,
            score: topic.score,
            rank_basis: topic.rankBasis,
            updated_at: now,
            deleted_at: null,
          }),
        )
        .execute()
    }
    const prunedResult = await trx
      .updateTable('trending_topics')
      .set({deleted_at: now, updated_at: now})
      .where('deleted_at', 'is', null)
      .where('id', 'not in', ids)
      .executeTakeFirst()
    pruned = Number(prunedResult.numUpdatedRows ?? 0n)
  })
  return {written: computed.length, pruned, rankBasis, skippedEmpty: false}
}

/** The periodic pass main.ts schedules: wall-clock now, no view source yet (see the header). */
export async function runTrendingPass(
  db: ModulaWorkerDb,
  options: {viewSource?: PostViewSource} = {},
): Promise<TrendingRefreshSummary> {
  return refreshTrendingTopics(db, {viewSource: options.viewSource ?? NO_VIEW_SOURCE})
}
