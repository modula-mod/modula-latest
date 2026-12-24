import type {SocialPostDto} from '@modula/api-contracts'
import type {FeedFilter, FeedSource} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {getBuiltInFeed} from './built-ins.js'
import {
  customFeedFilters,
  validateCustomFeedDefinition,
  type CustomFeedRule,
} from './custom-feeds.js'
import {FeedService} from './service.js'

/**
 * Find 298 — inspectable Feed Recipes.
 *
 * Custom feeds already store a validated definition (migration 136) and
 * GET /v1/feeds/:feedId already returns it raw, but nothing said, in one
 * place, how the rules combine, what is always excluded, how ranking
 * works, who owns the feed, when it last changed, or WHY the posts it
 * currently returns qualify. This service is that read-only view.
 *
 * Truth rules:
 * - Samples come from FeedService.resolveFeed itself, so audience,
 *   blocks/mutes, active Quiet words, stored filters and ranking are
 *   exactly the ones the feed items route enforces — a sample can never
 *   show a post the feed would not show this viewer.
 * - Each sample's matched rules are re-evaluated against the stored post
 *   row (author + full text), mirroring PostRepository.listCustomFeed:
 *   profiles (including the profile-id healing), following (viewer
 *   scoped), hashtag/topic token match (a tag never matches a longer
 *   tag), keyword case-insensitive substring. The raw text is never
 *   returned beyond what the post DTO already carries.
 * - What does not exist is named in `unavailable`, not simulated: no
 *   remote/independent generators, no stored definition version history
 *   (only the current definition and its updated_at), no per-rule quotas.
 */

export const FEED_RECIPE_MAX_SAMPLES = 10

export type FeedRecipeMatchedRule = {
  ruleIndex: number
  type: CustomFeedRule['type']
  /** The exact stored values that matched (tags, terms, author ids); empty for following. */
  matched: string[]
}

export type FeedRecipeSection = {
  kind: string
  description: string
  ordering: string
  exclusions: string[]
}

export type FeedRecipe = {
  feedId: string
  title: string
  /** What the resolver actually does, in plain words (see BUILT_IN_RECIPES). */
  description: string
  feedKind: 'custom' | 'builtIn'
  owner: {accountId: string; handle: string | null} | null
  /** Custom feeds: the stored row's updated_at. Built-ins are code, so null. */
  lastChangedAt: string | null
  /** Custom rules are OR-ed; built-ins resolve from their code sources. */
  combination: 'any-rule' | 'built-in-sources'
  rules: Array<{index: number; rule: CustomFeedRule; description: string}>
  /** Null where manifest-shaped sources would be untrue (Discover: see sections). */
  sources: FeedSource[] | null
  /** Fixed resolver sections (Discover only); null for single-list feeds. */
  sections: FeedRecipeSection[] | null
  /** Null where one feed-level filter set would be untrue (Discover: per-section exclusions). */
  filters: FeedFilter | null
  alwaysExcluded: string[]
  ranking: {mode: string; description: string}
  chronologicalFollowing: {feedId: 'following'; available: true}
  samples: Array<{post: SocialPostDto; matchedRules: FeedRecipeMatchedRule[]}>
  unavailable: Array<{feature: string; reason: string}>
}

const UNAVAILABLE: FeedRecipe['unavailable'] = [
  {feature: 'remoteGenerators', reason: 'Only built-in rule blocks exist; no independent or remote feed generator runs.'},
  {feature: 'definitionVersionHistory', reason: 'Only the current definition and when it last changed are stored.'},
  {feature: 'perRuleQuotas', reason: 'Rules have no quotas or weights; any matching rule admits a post.'},
]

/**
 * Built-in recipes, read off the resolvers in service.ts (and the
 * repositories they call), NOT off the manifest summaries in
 * built-ins.ts — the summaries are not the resolver: Discover's manifest
 * says chrono posts/modules/reels while resolveDiscoverFeed returns
 * fixed sections with positional paging and no ordinary post items, and
 * Week Summary's manifest carries excludeBlockedMuted (a manifest
 * invariant) while resolveNewsFeed ignores the viewer entirely. Each
 * entry below states only what its resolver enforces. A built-in with no
 * entry here is reported as recipe-unavailable rather than described
 * from its manifest.
 */
type BuiltInRecipe = {
  description: string
  sources: FeedSource[] | null
  sections: FeedRecipeSection[] | null
  filters: FeedFilter | null
  alwaysExcluded: string[]
  ranking: {mode: string; description: string}
}

const BLOCKED = 'blocked-or-muted-authors'
const EXCLUSIVE = 'exclusive-feed-profile-members'
const QUIET = 'posts-hidden-by-active-quiet-words'
const CHRONO = {mode: 'chrono', description: 'Chronological, newest first (created_at descending, then id descending).'}

// Read off the combined resolvers, not generalised across feeds:
// resolvePostFeed removes exclusive-feed profile members for following
// and for-you only (modules is explicitly untouched, and a custom feed
// is never changed by the flag), while its Quiet context and the one in
// resolveCustomFeed cover following, for-you, modules and custom feeds.
// Video, Discover and Week Summary resolve without either filter, so
// neither sentence nor exclusion appears in their recipes.
const EXCLUSIVE_DESCRIPTION =
  'Profile members of exclusive custom feeds owned by the signed-in account are also removed, never the viewer themself.'
const QUIET_DESCRIPTION =
  'Active Quiet words for the viewing identity hide matching posts, including a match in quoted text, except posts by the viewer themself; a rule may also spare followed authors.'

const BUILT_IN_RECIPES: Record<string, BuiltInRecipe> = {
  following: {
    description:
      `Public posts by identities the viewer follows (live follow edges only), with no feed-tag restriction. Blocked or muted authors are removed. ${EXCLUSIVE_DESCRIPTION} ${QUIET_DESCRIPTION} Empty when signed out.`,
    sources: [{type: 'posts', authors: 'following'}],
    sections: null,
    filters: {excludeBlockedMuted: true},
    alwaysExcluded: ['non-public-posts', 'deleted-posts', BLOCKED, EXCLUSIVE, QUIET],
    ranking: CHRONO,
  },
  'for-you': {
    description:
      `Public posts from everyone, restricted to the forYou and following feed tags, scored by ranking-v1. Blocked or muted authors are removed. ${EXCLUSIVE_DESCRIPTION} ${QUIET_DESCRIPTION} The score itself is not personalised.`,
    sources: [{type: 'posts', authors: 'everyone'}],
    sections: null,
    filters: {excludeBlockedMuted: true},
    alwaysExcluded: ['non-public-posts', 'deleted-posts', 'posts-outside-forYou-and-following-feed-tags', BLOCKED, EXCLUSIVE, QUIET],
    ranking: {
      mode: 'ranking-v1',
      description:
        'ranking-v1: the deterministic engagement and recency score, frozen at one reference time per pagination session; ties newest first, then id descending.',
    },
  },
  modules: {
    description:
      `Public posts carrying the modules feed tag (module updates and announcements). Blocked or muted authors are removed. ${QUIET_DESCRIPTION}`,
    sources: [{type: 'posts', feedTag: 'modules'}],
    sections: null,
    filters: {excludeBlockedMuted: true},
    alwaysExcluded: ['non-public-posts', 'deleted-posts', 'posts-without-the-modules-feed-tag', BLOCKED, QUIET],
    ranking: CHRONO,
  },
  video: {
    description:
      'Public posts with a ready video attachment (Reels). An active trial reel is hidden from a viewer who follows its author (never from the author); posts the post.read policy refuses are dropped when the reel is hydrated.',
    sources: [{type: 'reels'}],
    sections: null,
    filters: {excludeBlockedMuted: true},
    alwaysExcluded: [
      'non-public-posts',
      'deleted-posts',
      'posts-without-a-ready-video-attachment',
      'test-account-authors',
      'active-trial-reels-of-authors-the-viewer-follows',
      BLOCKED,
    ],
    ranking: CHRONO,
  },
  'week-summary': {
    description:
      'Stored news items published within the last 168 hours, with no source restriction in the resolver and duplicate URLs deduped within a page scan (newest occurrence kept). The viewer is ignored: news items have no authors, so blocks and mutes do not apply and excludeBlockedMuted is false here, whatever the manifest invariant says.',
    sources: [{type: 'news'}],
    sections: null,
    filters: {excludeBlockedMuted: false, maxAgeHours: 168},
    alwaysExcluded: ['news-older-than-168-hours', 'duplicate-urls-beyond-the-newest-occurrence-in-a-page-scan'],
    ranking: {
      mode: 'chrono',
      description: 'Chronological, newest first (published_at descending, then news item id descending).',
    },
  },
  discover: {
    description:
      'Fixed sections in the order listed, flattened and paged positionally by offset. It is not chronological overall and contains no ordinary post items; each section carries its own ordering and exclusions, so there is no single feed-level source list or filter set to state.',
    sources: null,
    sections: [
      {
        kind: 'live',
        description: 'Live-now streams, only when live is enabled; up to 5 are fetched before blocked or muted hosts are removed.',
        ordering: 'Viewer count descending, then start time descending.',
        exclusions: ['streams-not-live', 'blocked-or-muted-hosts', 'streams-whose-host-does-not-resolve'],
      },
      {
        kind: 'trending-topic',
        description: 'Worker-computed trending topics.',
        ordering: 'Decayed engagement score descending, then post count descending.',
        exclusions: ['deleted-topics'],
      },
      {
        kind: 'featured-module',
        description: 'Stored featured modules.',
        ordering: 'Stored sort_order ascending.',
        exclusions: ['deleted-featured-modules'],
      },
      {
        kind: 'suggested-profile',
        description: 'Public identities; the resolver does not remove the viewer themself or identities already followed.',
        ordering: 'Joined date ascending.',
        exclusions: ['non-public-identities', 'deleted-identities', BLOCKED],
      },
      {
        kind: 'media',
        description: 'Post media rows from public posts, at most 24.',
        ordering: 'Post created_at descending.',
        exclusions: ['non-public-posts', 'deleted-posts', 'deleted-media', 'test-account-authors', BLOCKED],
      },
      {
        kind: 'reel',
        description:
          'The same reels list as Video (public posts with a ready video attachment, active trial reels hidden from followers of the author), at most 30.',
        ordering: 'Created_at descending, then id descending.',
        exclusions: [
          'non-public-posts',
          'deleted-posts',
          'posts-without-a-ready-video-attachment',
          'test-account-authors',
          'active-trial-reels-of-authors-the-viewer-follows',
          BLOCKED,
        ],
      },
    ],
    filters: null,
    alwaysExcluded: ['ordinary-post-items'],
    ranking: {
      mode: 'fixed-sections',
      description: 'Fixed section order with positional offset paging over the flattened list; not a chronological or scored ranking.',
    },
  },
}

function rankingDescription(mode: string): string {
  if (mode === 'ranking-v1') {
    return 'ranking-v1: the deterministic engagement and recency score For You uses, newest tie-break first.'
  }
  if (mode === 'chrono') return 'Chronological, newest first.'
  return `Ranking mode ${mode}, as defined by the feed.`
}

function ruleDescription(rule: CustomFeedRule): string {
  switch (rule.type) {
    case 'profiles': return `Posts by ${rule.actorIds.length} listed ${rule.actorIds.length === 1 ? 'identity' : 'identities'}.`
    case 'following': return 'Posts by identities you follow; resolves per viewer, so it is empty signed out.'
    case 'hashtags': return `Posts carrying ${rule.tags.map(tag => `#${tag}`).join(' or ')}.`
    case 'topics': return `Posts carrying ${rule.topics.map(topic => `#${topic}`).join(' or ')} (a topic is a hashtag).`
    case 'keywords': return `Posts whose text contains ${rule.terms.map(term => `"${term}"`).join(' or ')}, case-insensitive.`
  }
}

/** JS mirror of the listCustomFeed hashtag token: start/whitespace, #tag, then a non-tag character or end. */
function carriesTag(text: string, tag: string): boolean {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|\\s)#${escaped}([^\\p{L}\\p{N}_-]|$)`, 'iu').test(text)
}

export function parseSampleLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') return 5
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > FEED_RECIPE_MAX_SAMPLES) {
    throw moduleError('VALIDATION_FAILED', `samples must be an integer from 0 to ${FEED_RECIPE_MAX_SAMPLES}`)
  }
  return parsed
}

export class FeedRecipeService {
  private readonly feeds: FeedService

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.feeds = new FeedService(db, publicApiUrl)
  }

  async getRecipe(feedId: string, viewerActorId: string | null, sampleLimit: number): Promise<FeedRecipe> {
    const builtIn = getBuiltInFeed(feedId)
    if (builtIn) {
      const recipe = BUILT_IN_RECIPES[feedId]
      if (!recipe) {
        // Never describe a resolver from its manifest summary.
        return {
          feedId,
          title: builtIn.title,
          description: 'No resolver-checked recipe exists for this built-in feed yet.',
          feedKind: 'builtIn',
          owner: null,
          lastChangedAt: null,
          combination: 'built-in-sources',
          rules: [],
          sources: null,
          sections: null,
          filters: null,
          alwaysExcluded: [],
          ranking: {mode: 'unavailable', description: 'Unavailable until the resolver is read and pinned in BUILT_IN_RECIPES.'},
          chronologicalFollowing: {feedId: 'following', available: true},
          samples: [],
          unavailable: [
            ...UNAVAILABLE,
            {feature: 'exactRecipe', reason: 'This built-in has no resolver-checked recipe; its manifest summary is not stated as one.'},
            {feature: 'sampleExplanations', reason: 'Built-in feeds have no stored rules to match a sample against.'},
          ],
        }
      }
      return {
        feedId,
        title: builtIn.title,
        description: recipe.description,
        feedKind: 'builtIn',
        owner: null,
        lastChangedAt: null,
        combination: 'built-in-sources',
        rules: [],
        sources: recipe.sources,
        sections: recipe.sections,
        filters: recipe.filters,
        alwaysExcluded: recipe.alwaysExcluded,
        ranking: recipe.ranking,
        chronologicalFollowing: {feedId: 'following', available: true},
        samples: [],
        unavailable: [
          ...UNAVAILABLE,
          {feature: 'sampleExplanations', reason: 'Built-in feeds have no stored rules to match a sample against; the description, sections, exclusions and ranking above describe the resolver, and per-item explanations are not provided.'},
        ],
      }
    }

    const row = await this.db.selectFrom('greenfield_custom_feeds').selectAll().where('id', '=', feedId).executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    const definition = validateCustomFeedDefinition(row.definition)

    const ownerRow = await this.db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.handle'])
      .where('actors.account_id', '=', row.owner_account_id)
      .where('actors.deleted_at', 'is', null)
      .executeTakeFirst()

    const samples = sampleLimit > 0 ? await this.explainedSamples(feedId, definition.rules, viewerActorId, sampleLimit) : []

    return {
      feedId,
      title: row.title,
      description:
        `Public posts restricted to the forYou and following feed tags that match any stored rule, then the stored filters. Blocked or muted authors are removed. ${QUIET_DESCRIPTION} An excludeAuthors entry matches the author actor id, or a legacy profile id for the same author.`,
      feedKind: 'custom',
      owner: {accountId: row.owner_account_id, handle: ownerRow ? `@${ownerRow.handle}` : null},
      lastChangedAt: row.updated_at.toISOString(),
      combination: 'any-rule',
      rules: definition.rules.map((rule, index) => ({index, rule, description: ruleDescription(rule)})),
      sources: null,
      sections: null,
      filters: customFeedFilters(definition),
      alwaysExcluded: [
        'non-public-posts',
        'deleted-posts',
        'posts-outside-forYou-and-following-feed-tags',
        'module-announcement-posts',
        BLOCKED,
        QUIET,
      ],
      ranking: {mode: definition.ranking, description: rankingDescription(definition.ranking)},
      chronologicalFollowing: {feedId: 'following', available: true},
      samples,
      unavailable: UNAVAILABLE,
    }
  }

  private async explainedSamples(
    feedId: string,
    rules: CustomFeedRule[],
    viewerActorId: string | null,
    limit: number,
  ): Promise<FeedRecipe['samples']> {
    const page = await this.feeds.resolveFeed(feedId, {viewerActorId, limit, cursor: null})
    const posts = page.items.filter(item => item.kind === 'post').map(item => item.payload as SocialPostDto)
    if (posts.length === 0) return []

    // Match against the stored row, not the DTO: an article DTO carries an
    // excerpt, while listCustomFeed matched the full stored text.
    const rows = await this.db
      .selectFrom('posts')
      .select(['id', 'author_actor_id', 'text'])
      .where('id', 'in', posts.map(post => post.id))
      .execute()
    const rowById = new Map(rows.map(row => [row.id, row]))

    // Profile-rule id healing, exactly as listCustomFeed: a listed id may
    // be a profile id, so each rule also matches the resolved actor ids.
    const profileMatchIds = new Map<number, Set<string>>()
    const listedIds = [...new Set(rules.flatMap(rule => (rule.type === 'profiles' ? rule.actorIds : [])))]
    if (listedIds.length > 0) {
      const profileRows = await this.db
        .selectFrom('profiles')
        .select(['id', 'actor_id'])
        .where(eb => eb.or([eb('id', 'in', listedIds), eb('actor_id', 'in', listedIds)]))
        .execute()
      rules.forEach((rule, index) => {
        if (rule.type !== 'profiles') return
        const ids = new Set(rule.actorIds)
        for (const profile of profileRows) {
          if (rule.actorIds.includes(profile.id) || rule.actorIds.includes(profile.actor_id)) ids.add(profile.actor_id)
        }
        profileMatchIds.set(index, ids)
      })
    }

    let followed = new Set<string>()
    if (viewerActorId && rules.some(rule => rule.type === 'following')) {
      const followRows = await this.db
        .selectFrom('follows')
        .select('followed_actor_id')
        .where('follower_actor_id', '=', viewerActorId)
        .where('deleted_at', 'is', null)
        .execute()
      followed = new Set(followRows.map(row => row.followed_actor_id))
    }

    return posts.map(post => {
      const stored = rowById.get(post.id)
      const text = stored?.text ?? ''
      const authorActorId = stored?.author_actor_id ?? post.author.actorId
      const matchedRules: FeedRecipeMatchedRule[] = []
      rules.forEach((rule, ruleIndex) => {
        if (rule.type === 'profiles') {
          if (profileMatchIds.get(ruleIndex)?.has(authorActorId)) {
            matchedRules.push({ruleIndex, type: rule.type, matched: [authorActorId]})
          }
        } else if (rule.type === 'following') {
          if (followed.has(authorActorId)) matchedRules.push({ruleIndex, type: rule.type, matched: []})
        } else if (rule.type === 'hashtags' || rule.type === 'topics') {
          const tags = rule.type === 'hashtags' ? rule.tags : rule.topics
          const matched = tags.filter(tag => carriesTag(text, tag))
          if (matched.length > 0) matchedRules.push({ruleIndex, type: rule.type, matched})
        } else {
          const matched = rule.terms.filter(term => text.toLowerCase().includes(term.toLowerCase()))
          if (matched.length > 0) matchedRules.push({ruleIndex, type: rule.type, matched})
        }
      })
      return {post, matchedRules}
    })
  }
}
