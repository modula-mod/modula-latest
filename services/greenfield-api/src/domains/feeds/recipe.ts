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
 *   blocks/mutes, stored filters and ranking are exactly the ones the
 *   feed items route enforces — a sample can never show a post the feed
 *   would not show this viewer.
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

export type FeedRecipe = {
  feedId: string
  title: string
  feedKind: 'custom' | 'builtIn'
  owner: {accountId: string; handle: string | null} | null
  /** Custom feeds: the stored row's updated_at. Built-ins are code, so null. */
  lastChangedAt: string | null
  /** Custom rules are OR-ed; built-ins resolve from their code sources. */
  combination: 'any-rule' | 'built-in-sources'
  rules: Array<{index: number; rule: CustomFeedRule; description: string}>
  sources: FeedSource[] | null
  filters: FeedFilter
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
      return {
        feedId,
        title: builtIn.title,
        feedKind: 'builtIn',
        owner: null,
        lastChangedAt: null,
        combination: 'built-in-sources',
        rules: [],
        sources: builtIn.sources,
        filters: builtIn.filters,
        alwaysExcluded: ['blocked-or-muted-authors'],
        ranking: typeof builtIn.ranking === 'string'
          ? {mode: builtIn.ranking, description: rankingDescription(builtIn.ranking)}
          : {mode: 'function', description: `Ranked by the built-in function ${builtIn.ranking.functionId}.`},
        chronologicalFollowing: {feedId: 'following', available: true},
        samples: [],
        unavailable: [
          ...UNAVAILABLE,
          {feature: 'sampleExplanations', reason: 'Built-in feeds have no stored rules to match a sample against; their sources and ranking above are the whole recipe.'},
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
      feedKind: 'custom',
      owner: {accountId: row.owner_account_id, handle: ownerRow ? `@${ownerRow.handle}` : null},
      lastChangedAt: row.updated_at.toISOString(),
      combination: 'any-rule',
      rules: definition.rules.map((rule, index) => ({index, rule, description: ruleDescription(rule)})),
      sources: null,
      filters: customFeedFilters(definition),
      alwaysExcluded: [
        'non-public-posts',
        'deleted-posts',
        'module-announcement-posts',
        'blocked-or-muted-authors',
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
