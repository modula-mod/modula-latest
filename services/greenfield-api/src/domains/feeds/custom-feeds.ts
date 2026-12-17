import {randomUUID} from 'node:crypto'
import type {FeedFilter} from '@modula/greenfield-module-manifest'
import {moduleError} from '../../modules/module-errors.js'

/**
 * User-created custom feeds ("Feed Builder", P3 — FEATURES.md §12).
 *
 * A custom feed is a stored definition over public posts. Rules are OR-ed:
 * a post enters the feed when ANY rule matches. Ranking is `chrono`
 * (newest first) or `ranking-v1` (the for-you algorithmic score — the same
 * deterministic engagement + recency score listHomeForYou uses, see
 * ../posts/ranked-cursor.ts). `ranking-v2` is phase 2 and is NOT accepted
 * here; function ranking is built-in-only and is NOT accepted either.
 *
 * Rule semantics (all against public, non-deleted posts; `feed = 'modules'`
 * announcement posts are excluded, exactly as for-you excludes them):
 * - profiles: posts authored by one of the listed actor ids.
 * - following: posts by accounts the VIEWER follows — viewer-scoped, so
 *   the same feed resolves differently per viewer; anonymous viewers see
 *   nothing from this rule.
 * - hashtags: posts carrying any of the tags (`#<tag>` in the text).
 * - topics: a topic IS a hashtag in Modula — trending topics are computed
 *   from hashtags extracted from post text (worker trending/compute.ts) —
 *   so a topic rule matches posts carrying `#<topic>`. There is no
 *   separate topic store to match against.
 * - keywords: posts whose text contains any term (case-insensitive
 *   substring).
 *
 * Blocks/mutes are always enforced upstream by the resolver (the same
 * excludedActorIds sets the home feed uses); the stored filters never
 * carry `excludeBlockedMuted` — it is not a user choice. `languages` is
 * NOT supported: SocialPostDto carries no language, so a language filter
 * could never be evaluated and must not silently pretend to filter.
 *
 * The definition is stored as JSONB in `greenfield_custom_feeds`
 * (migration 136), always in normalized form (tags/topics lowercased and
 * deduped, keywords trimmed, ranking defaulted). The service writes the
 * top-level `ranking` column from the same validated definition.
 */

export type CustomFeedRule =
  | {type: 'profiles'; actorIds: string[]}
  | {type: 'following'}
  | {type: 'hashtags'; tags: string[]}
  | {type: 'topics'; topics: string[]}
  | {type: 'keywords'; terms: string[]}

export type CustomFeedRanking = 'chrono' | 'ranking-v1'

export type CustomFeedFilters = {
  mediaOnly?: boolean
  minLikeCount?: number
  maxAgeHours?: number
  excludeAuthors?: string[]
}

export type CustomFeedDefinition = {
  rules: CustomFeedRule[]
  ranking: CustomFeedRanking
  filters?: CustomFeedFilters
  /**
   * Find 89, exclusive slice only: when true, the identities named by
   * this feed's `profiles` rules are removed from the OWNER's Home
   * following and for-you feeds (they stay in this feed). Only ever
   * stored when true, and only with at least one `profiles` rule --
   * there are no members to remove otherwise. This is not a private
   * list and carries no reply policy: custom feeds are shareable, and
   * posts have no parent post, so replies never enter these feeds.
   * The flag itself is owner-only in DTOs (see the feed service).
   */
  exclusive?: boolean
}

/** Stored row shape (see database/types.ts `greenfield_custom_feeds`). */
export type CustomFeedRow = {
  id: string
  owner_account_id: string
  title: string
  description: string
  icon: string | null
  definition: unknown
  ranking: string
  created_at: Date
  updated_at: Date
}

/**
 * Full custom-feed DTO (GET /v1/feeds/:feedId, POST /v1/feeds).
 * `kind` is the MyFeedDto-compatible kind derived from the definition
 * (see deriveCustomFeedKind): the Home switcher renders MyFeedDto, which
 * only knows the built-in kinds.
 */
export type CustomFeedDto = {
  id: string
  title: string
  description: string
  icon: string | null
  kind: 'algorithmic' | 'topic' | 'following'
  ranking: CustomFeedRanking
  definition: CustomFeedDefinition
  ownerAccountId: string
  ownerHandle: string | null
  likeCount: number
  liked: boolean
  followerCount: number
  followed: boolean
  pinned: boolean
  installed: true
  createdAt: string
  updatedAt: string
}

export const MAX_CUSTOM_FEEDS_PER_ACCOUNT = 20
export const MAX_CUSTOM_FEED_RULES = 20
export const MAX_CUSTOM_FEED_RULE_ENTRIES = 20
export const MAX_CUSTOM_FEED_TITLE_LENGTH = 80
export const MAX_CUSTOM_FEED_DESCRIPTION_LENGTH = 280
/** Unique profile ids one exclusive feed may remove from Home (bounded NOT IN). */
export const MAX_EXCLUSIVE_FEED_MEMBERS = 500

const TAG_PATTERN = /^[\p{L}\p{N}_-]{1,80}$/u
const ACTOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

function invalid(message: string): Error {
  return moduleError('VALIDATION_FAILED', message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`Unknown field in ${what}: ${key}`)
  }
}

function boundedStringArray(value: unknown, what: string, maxEntries: number): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxEntries) {
    throw invalid(`${what} must be an array of 1..${maxEntries} entries`)
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 200) {
      throw invalid(`${what} entries must be non-empty strings of at most 200 characters`)
    }
  }
  return [...(value as string[])]
}

function normalizeTag(raw: string, what: string): string {
  const tag = raw.startsWith('#') ? raw.slice(1) : raw
  if (!TAG_PATTERN.test(tag)) {
    throw invalid(`${what} must be 1..80 letters, numbers, underscores or hyphens (without #)`)
  }
  return tag.toLowerCase()
}

function normalizeTags(value: unknown, what: string): string[] {
  const entries = boundedStringArray(value, what, MAX_CUSTOM_FEED_RULE_ENTRIES)
  const normalized = entries.map(entry => normalizeTag(entry.trim(), what))
  const deduped = [...new Set(normalized)]
  if (deduped.length === 0) throw invalid(`${what} must contain at least one tag`)
  return deduped
}

function validateRule(raw: unknown, index: number): CustomFeedRule {
  const what = `definition.rules[${index}]`
  if (!isRecord(raw)) throw invalid(`${what} must be an object`)
  const type = raw.type
  if (type === 'profiles') {
    rejectUnknownKeys(raw, ['type', 'actorIds'], what)
    const actorIds = boundedStringArray(raw.actorIds, `${what}.actorIds`, 100)
    for (const actorId of actorIds) {
      if (!ACTOR_ID_PATTERN.test(actorId)) throw invalid(`${what}.actorIds entries must be actor ids`)
    }
    return {type: 'profiles', actorIds: [...new Set(actorIds)]}
  }
  if (type === 'following') {
    rejectUnknownKeys(raw, ['type'], what)
    return {type: 'following'}
  }
  if (type === 'hashtags') {
    rejectUnknownKeys(raw, ['type', 'tags'], what)
    return {type: 'hashtags', tags: normalizeTags(raw.tags, `${what}.tags`)}
  }
  if (type === 'topics') {
    rejectUnknownKeys(raw, ['type', 'topics'], what)
    return {type: 'topics', topics: normalizeTags(raw.topics, `${what}.topics`)}
  }
  if (type === 'keywords') {
    rejectUnknownKeys(raw, ['type', 'terms'], what)
    const terms = boundedStringArray(raw.terms, `${what}.terms`, MAX_CUSTOM_FEED_RULE_ENTRIES)
    const normalized = [...new Set(terms.map(term => term.trim()).filter(term => term.length > 0))]
    if (normalized.length === 0) throw invalid(`${what}.terms must contain at least one non-empty term`)
    for (const term of normalized) {
      if (term.length > 100) throw invalid(`${what}.terms entries must be at most 100 characters`)
    }
    return {type: 'keywords', terms: normalized}
  }
  throw invalid(`${what}.type must be one of profiles, following, hashtags, topics, keywords`)
}

function validateFilters(raw: unknown): CustomFeedFilters | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw invalid('definition.filters must be an object')
  rejectUnknownKeys(raw, ['mediaOnly', 'minLikeCount', 'maxAgeHours', 'excludeAuthors'], 'definition.filters')
  const filters: CustomFeedFilters = {}
  if (raw.mediaOnly !== undefined) {
    if (typeof raw.mediaOnly !== 'boolean') throw invalid('definition.filters.mediaOnly must be boolean')
    filters.mediaOnly = raw.mediaOnly
  }
  if (raw.minLikeCount !== undefined) {
    if (!Number.isInteger(raw.minLikeCount) || (raw.minLikeCount as number) < 0 || (raw.minLikeCount as number) > 1_000_000) {
      throw invalid('definition.filters.minLikeCount must be an integer between 0 and 1000000')
    }
    filters.minLikeCount = raw.minLikeCount as number
  }
  if (raw.maxAgeHours !== undefined) {
    if (typeof raw.maxAgeHours !== 'number' || !Number.isFinite(raw.maxAgeHours) || raw.maxAgeHours <= 0 || raw.maxAgeHours > 8760) {
      throw invalid('definition.filters.maxAgeHours must be a number greater than 0 and at most 8760')
    }
    filters.maxAgeHours = raw.maxAgeHours
  }
  if (raw.excludeAuthors !== undefined) {
    filters.excludeAuthors = boundedStringArray(raw.excludeAuthors, 'definition.filters.excludeAuthors', 100)
    for (const authorId of filters.excludeAuthors) {
      if (!ACTOR_ID_PATTERN.test(authorId)) throw invalid('definition.filters.excludeAuthors entries must be actor ids')
    }
  }
  return Object.keys(filters).length > 0 ? filters : undefined
}

/**
 * Validate an untrusted definition (request body or a stored row) and
 * return its normalized form. Unknown fields are rejected — a definition
 * that carries a field the resolver ignores would silently promise
 * behaviour it does not have.
 */
export function validateCustomFeedDefinition(raw: unknown): CustomFeedDefinition {
  if (!isRecord(raw)) throw invalid('definition must be an object')
  rejectUnknownKeys(raw, ['rules', 'ranking', 'filters', 'exclusive'], 'definition')
  if (!Array.isArray(raw.rules) || raw.rules.length < 1 || raw.rules.length > MAX_CUSTOM_FEED_RULES) {
    throw invalid(`definition.rules must be an array of 1..${MAX_CUSTOM_FEED_RULES} rules`)
  }
  const rules = raw.rules.map((rule, index) => validateRule(rule, index))
  let ranking: CustomFeedRanking = 'chrono'
  if (raw.ranking !== undefined) {
    if (raw.ranking !== 'chrono' && raw.ranking !== 'ranking-v1') {
      throw invalid('definition.ranking must be chrono or ranking-v1')
    }
    ranking = raw.ranking
  }
  const filters = validateFilters(raw.filters)
  if (raw.exclusive !== undefined && typeof raw.exclusive !== 'boolean') {
    throw invalid('definition.exclusive must be boolean')
  }
  const definition: CustomFeedDefinition = filters ? {rules, ranking, filters} : {rules, ranking}
  if (raw.exclusive === true) {
    const members = customFeedProfileIds(definition)
    if (members.length === 0) {
      throw invalid('definition.exclusive requires at least one profiles rule')
    }
    if (members.length > MAX_EXCLUSIVE_FEED_MEMBERS) {
      throw invalid(`definition.exclusive allows at most ${MAX_EXCLUSIVE_FEED_MEMBERS} profile ids`)
    }
    definition.exclusive = true
  }
  return definition
}

/** Unique ids named by a definition's `profiles` rules, in first-seen order. */
export function customFeedProfileIds(definition: CustomFeedDefinition): string[] {
  return [...new Set(
    definition.rules
      .filter((rule): rule is {type: 'profiles'; actorIds: string[]} => rule.type === 'profiles')
      .flatMap(rule => rule.actorIds),
  )]
}

/** Validate the create/update title + description + icon fields. */
export function validateCustomFeedMeta(raw: unknown): {title: string; description: string; icon: string | null} {
  if (!isRecord(raw)) throw invalid('Feed fields must be an object')
  const title = raw.title
  if (typeof title !== 'string' || title.trim().length < 1 || title.trim().length > MAX_CUSTOM_FEED_TITLE_LENGTH) {
    throw invalid(`title must be 1..${MAX_CUSTOM_FEED_TITLE_LENGTH} characters`)
  }
  let description = ''
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.trim().length > MAX_CUSTOM_FEED_DESCRIPTION_LENGTH) {
      throw invalid(`description must be at most ${MAX_CUSTOM_FEED_DESCRIPTION_LENGTH} characters`)
    }
    description = raw.description.trim()
  }
  let icon: string | null = null
  if (raw.icon !== undefined && raw.icon !== null) {
    if (typeof raw.icon !== 'string' || raw.icon.trim().length < 1 || raw.icon.trim().length > 200) {
      throw invalid('icon must be a non-empty string of at most 200 characters')
    }
    icon = raw.icon.trim()
  }
  return {title: title.trim(), description, icon}
}

/**
 * The MyFeedDto-compatible kind for a custom feed: ranking-v1 feeds are
 * algorithmic; profile/following feeds are following; hashtag/topic/
 * keyword feeds are topic. A feed with mixed rules takes the first match
 * in that order — ranking first, then profiles/following, then topic.
 */
export function deriveCustomFeedKind(definition: CustomFeedDefinition): CustomFeedDto['kind'] {
  if (definition.ranking === 'ranking-v1') return 'algorithmic'
  if (definition.rules.some(rule => rule.type === 'profiles' || rule.type === 'following')) return 'following'
  return 'topic'
}

/** The manifest-shaped filters the resolver evaluates for this definition. */
export function customFeedFilters(definition: CustomFeedDefinition): FeedFilter {
  return {excludeBlockedMuted: true, ...(definition.filters ?? {})}
}

/** New custom-feed id. Plain UUID: built-in feed ids are slugs, so a UUID can never collide with one. */
export function newCustomFeedId(): string {
  return randomUUID()
}
