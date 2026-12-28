import {sql} from 'kysely'
import {canonicalHandle, handleInvalidReason} from '../../accounts/handle.js'
import type {ParsedSearchRequest, SearchActorContext} from './contracts.js'

/**
 * Find 406: advanced social search filters, and the read-time truth
 * check every search now runs.
 *
 * Two things live here, deliberately together:
 *
 * 1. Parsing. Strict, like the rest of the search parser: a filter the
 *    server cannot read exactly is a validation error, never a silent
 *    fall-back to an unfiltered search. Caps are small on purpose --
 *    this is a person narrowing their own search, not a query language
 *    for scraping an identity.
 * 2. SQL. The index is a projection, so it can be stale: a post made
 *    private, an identity made followers-only, a community post hidden
 *    by a moderator, a block made a minute ago. The per-row policy check
 *    in the service dropped some of those from the page, but the
 *    per-type totals were counted before it, so a blocked or newly
 *    private post still announced itself as a number. The predicates
 *    below run in the shared page-and-totals query, against the live
 *    posts, profiles, blocks, follows and community rows, so the page
 *    and the count can no longer disagree about what the viewer may see.
 *    Engagement minimums read the live post row for the same reason:
 *    a count copied into the index would be a lie within the hour.
 */

export const SEARCH_POST_KINDS = ['text', 'media', 'link', 'module', 'long', 'article'] as const
export type SearchPostKind = (typeof SEARCH_POST_KINDS)[number]

export type AdvancedSearchFilters = {
  exactPhrase?: string
  excludeWords: string[]
  authorHandles: string[]
  mentionedHandles: string[]
  hasMedia?: boolean
  hasLink?: boolean
  minLikes?: number
  minReplies?: number
  minReposts?: number
  postKinds: SearchPostKind[]
}

const MAX_WORDS = 10
const MAX_HANDLES = 10
const MAX_ENGAGEMENT = 1_000_000
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u

function invalid(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED', searchCode: 'SEARCH_FILTER_NOT_ALLOWED'})
}

function values(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const raw = Array.isArray(value) ? value : [value]
  return raw.flatMap(item => String(item).split(',')).map(item => item.trim()).filter(Boolean)
}

function cleanText(value: string, field: string, max: number): string {
  const text = value.normalize('NFKC').replace(/\s+/gu, ' ').trim()
  if (!text || text.length > max || CONTROL_CHARACTER_PATTERN.test(text)) {
    throw invalid(`Invalid ${field}`)
  }
  return text
}

function handles(value: unknown, field: string): string[] {
  const result = [...new Set(values(value).map(item => canonicalHandle(item.replace(/^@/, ''))))]
  if (result.length > MAX_HANDLES) throw invalid(`Too many ${field}`)
  for (const handle of result) {
    if (handleInvalidReason(handle) !== null) throw invalid(`Invalid handle in ${field}`)
  }
  return result
}

function strictBoolean(value: unknown, field: string): boolean | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === true || raw === 'true') return true
  if (raw === false || raw === 'false') return false
  throw invalid(`${field} must be true or false`)
}

function engagement(value: unknown, field: string): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined || raw === null || raw === '') return undefined
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ENGAGEMENT) {
    throw invalid(`${field} must be a whole number between 1 and ${MAX_ENGAGEMENT}`)
  }
  return parsed
}

export function parseAdvancedSearchFilters(raw: Record<string, unknown>): AdvancedSearchFilters {
  const exactRaw = typeof raw.exactPhrase === 'string' ? raw.exactPhrase : Array.isArray(raw.exactPhrase) && typeof raw.exactPhrase[0] === 'string' ? raw.exactPhrase[0] : undefined
  const excludeWords = [...new Set(values(raw.excludeWords).map(word => cleanText(word, 'excludeWords', 80).toLowerCase()))]
  if (excludeWords.length > MAX_WORDS) throw invalid('Too many excludeWords')
  const postKinds = [...new Set(values(raw.postKinds))]
  for (const kind of postKinds) {
    if (!(SEARCH_POST_KINDS as readonly string[]).includes(kind)) throw invalid('Unsupported post kind')
  }
  return {
    exactPhrase: exactRaw?.trim() ? cleanText(exactRaw, 'exactPhrase', 200) : undefined,
    excludeWords,
    authorHandles: handles(raw.authorHandles, 'authorHandles'),
    mentionedHandles: handles(raw.mentionedHandles, 'mentionedHandles'),
    hasMedia: strictBoolean(raw.hasMedia, 'hasMedia'),
    hasLink: strictBoolean(raw.hasLink, 'hasLink'),
    minLikes: engagement(raw.minLikes, 'minLikes'),
    minReplies: engagement(raw.minReplies, 'minReplies'),
    minReposts: engagement(raw.minReposts, 'minReposts'),
    postKinds: postKinds as SearchPostKind[],
  }
}

export function advancedFiltersForPersistence(input: AdvancedSearchFilters): Record<string, unknown> {
  return {
    exactPhrase: input.exactPhrase,
    excludeWords: input.excludeWords,
    authorHandles: input.authorHandles,
    mentionedHandles: input.mentionedHandles,
    hasMedia: input.hasMedia,
    hasLink: input.hasLink,
    minLikes: input.minLikes,
    minReplies: input.minReplies,
    minReposts: input.minReposts,
    postKinds: input.postKinds,
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, match => `\\${match}`)
}

/** The indexed text of a document, as one lower-case string. */
const documentText = sql`lower(coalesce(search_documents.title, '') || ' ' || coalesce(search_documents.summary, '') || ' ' || coalesce(search_documents.body, ''))`

/**
 * Whether the viewer may read a post audience right now: public, their
 * own account's (a secondary identity's private post is still theirs),
 * or followers-only while they really follow the author.
 */
function audienceReadable(actor: SearchActorContext) {
  return sql`(
    live_post.audience = 'public'
    OR (${actor.actorId}::text IS NOT NULL AND live_post.author_actor_id = ${actor.actorId})
    OR (
      ${actor.accountId}::text IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM actors AS author_actor
        WHERE author_actor.id = live_post.author_actor_id
          AND author_actor.account_id = ${actor.accountId}
      )
    )
    OR (
      live_post.audience = 'followers'
      AND ${actor.actorId}::text IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM follows
        WHERE follows.follower_actor_id = ${actor.actorId}
          AND follows.followed_actor_id = live_post.author_actor_id
          AND follows.deleted_at IS NULL
      )
    )
  )`
}

/**
 * Read-time truth for social documents, shared by the page and the
 * totals. A document whose live row is gone from the tables entirely is
 * left to the index and the per-row policy check, as before; a row that
 * exists and says deleted, hidden, private to this viewer, or inside a
 * private community the viewer is not in, wins over the index every
 * time. Blocks work in both directions, as they do everywhere else.
 */
export function liveSocialPredicates(actor: SearchActorContext) {
  return sql`
    NOT EXISTS (
      SELECT 1 FROM blocks
      WHERE blocks.deleted_at IS NULL
        AND ${actor.actorId}::text IS NOT NULL
        AND search_documents.owner_id IS NOT NULL
        AND (
          (blocks.blocker_actor_id = ${actor.actorId} AND blocks.blocked_actor_id = search_documents.owner_id)
          OR (blocks.blocker_actor_id = search_documents.owner_id AND blocks.blocked_actor_id = ${actor.actorId})
        )
    )
    AND (
      search_documents.entity_type <> 'post'
      OR NOT EXISTS (
        SELECT 1 FROM posts AS live_post
        WHERE live_post.id = search_documents.entity_id
          AND (
            live_post.deleted_at IS NOT NULL
            OR live_post.community_moderation_state IN ('hidden', 'removed')
            OR NOT ${audienceReadable(actor)}
            OR EXISTS (
              SELECT 1 FROM greenfield_communities AS live_community
              WHERE live_community.community_id = live_post.community_id
                AND live_community.deleted_at IS NULL
                AND live_community.visibility <> 'public'
                AND NOT EXISTS (
                  SELECT 1 FROM greenfield_community_memberships AS live_membership
                  WHERE live_membership.community_id = live_community.community_id
                    AND live_membership.actor_id = ${actor.actorId}
                    AND live_membership.status = 'active'
                )
            )
          )
      )
    )
    AND (
      search_documents.entity_type <> 'profile'
      OR NOT EXISTS (
        SELECT 1 FROM profiles AS live_profile
        WHERE live_profile.actor_id = search_documents.owner_id
          AND (
            live_profile.deleted_at IS NOT NULL
            OR NOT (
              live_profile.visibility = 'public'
              OR (${actor.actorId}::text IS NOT NULL AND live_profile.actor_id = ${actor.actorId})
              OR (
                ${actor.accountId}::text IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM actors AS profile_actor
                  WHERE profile_actor.id = live_profile.actor_id
                    AND profile_actor.account_id = ${actor.accountId}
                )
              )
              OR (
                live_profile.visibility IN ('followers', 'teams')
                AND ${actor.actorId}::text IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM follows
                  WHERE follows.follower_actor_id = ${actor.actorId}
                    AND follows.followed_actor_id = live_profile.actor_id
                    AND follows.deleted_at IS NULL
                )
              )
            )
          )
      )
    )
  `
}

/** The find 406 filters themselves. Absent filters cost one true predicate each. */
export function advancedSearchPredicates(input: ParsedSearchRequest) {
  const postOnly =
    input.mentionedHandles.length > 0 ||
    input.hasMedia !== undefined ||
    input.hasLink !== undefined ||
    input.minLikes !== undefined ||
    input.minReplies !== undefined ||
    input.minReposts !== undefined ||
    input.postKinds.length > 0
  const exactPattern = input.exactPhrase ? `%${escapeLike(input.exactPhrase.toLowerCase())}%` : null
  const excludePatterns = input.excludeWords.map(word => `%${escapeLike(word)}%`)
  // Never an empty array parameter: the length predicate beside each one
  // is what switches it off, and a placeholder keeps the type obvious.
  const orPlaceholder = (values: string[]) => (values.length > 0 ? values : ['__no_filter__'])
  return sql`
    (${exactPattern}::text IS NULL OR ${documentText} LIKE ${exactPattern})
    AND (${excludePatterns.length === 0} OR NOT (${documentText} LIKE ANY(${orPlaceholder(excludePatterns)}::text[])))
    AND (
      ${input.authorHandles.length === 0}
      OR EXISTS (
        SELECT 1 FROM profiles AS author_profile
        WHERE author_profile.actor_id = search_documents.owner_id
          AND author_profile.deleted_at IS NULL
          AND lower(author_profile.handle) = ANY(${orPlaceholder(input.authorHandles)}::text[])
      )
    )
    AND (
      ${!postOnly}
      OR (
        search_documents.entity_type = 'post'
        AND EXISTS (
          SELECT 1 FROM posts AS live_post
          WHERE live_post.id = search_documents.entity_id
            AND live_post.deleted_at IS NULL
            AND (${input.postKinds.length === 0} OR live_post.kind = ANY(${orPlaceholder(input.postKinds)}::text[]))
            AND (${input.minLikes ?? null}::int IS NULL OR live_post.like_count >= ${input.minLikes ?? null})
            AND (${input.minReplies ?? null}::int IS NULL OR live_post.reply_count >= ${input.minReplies ?? null})
            AND (${input.minReposts ?? null}::int IS NULL OR live_post.repost_count >= ${input.minReposts ?? null})
            AND (
              ${input.hasLink === undefined}
              OR (live_post.link_domain IS NOT NULL) = ${input.hasLink ?? false}
            )
            AND (
              ${input.hasMedia === undefined}
              OR (EXISTS (
                SELECT 1 FROM post_media
                WHERE post_media.post_id = live_post.id AND post_media.deleted_at IS NULL
              )) = ${input.hasMedia ?? false}
            )
            AND (
              ${input.mentionedHandles.length === 0}
              OR EXISTS (
                SELECT 1 FROM greenfield_mentions AS mention
                INNER JOIN profiles AS mentioned_profile
                  ON mentioned_profile.actor_id = mention.mentioned_actor_id
                WHERE mention.source_type = 'post'
                  AND mention.source_id = live_post.id
                  AND mentioned_profile.deleted_at IS NULL
                  AND lower(mentioned_profile.handle) = ANY(${orPlaceholder(input.mentionedHandles)}::text[])
              )
            )
        )
      )
    )
  `
}
