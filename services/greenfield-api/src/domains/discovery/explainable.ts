import {sql} from 'kysely'
import type {IdentityTopicsDto, RelatedPostsDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {resolveAppPreferences} from '../../settings-v2/preferences.js'
import {ModerationRepository} from '../moderation/repository.js'
import {PostRepository} from '../posts/repository.js'
import {ProfileRepository} from '../profiles/repository.js'
import {extractHashtags} from '../search/serializers/post.js'
import {AlgorithmControlsService} from './algorithm-controls.js'
import {authorIsNotTestAccount} from './test-accounts.js'

/**
 * Explainable discovery (finds 415 and 855), derived from rows that
 * already exist. No new table, no recommendation score nobody can
 * inspect, and no claim wider than the query that ran.
 *
 * Related posts are opt-in through the synced
 * `discovery.relatedPosts` app preference (default off). When it is
 * on, candidates are the newest public feed posts sharing a hashtag
 * with a source post the viewer may already read, read through
 * PostRepository.listCustomFeed so exact hashtag tokens, blocks and
 * mutes keep their existing meaning. A topic the viewer muted in
 * Your Algorithm never produces a related post; test accounts,
 * community-hidden or removed posts, and posts inside a non-public
 * community are dropped after the fetch, and the only ordering
 * is shared-tag count, then newest. The bounded candidate window is
 * named in the response: this is not a search of all history.
 *
 * Identity topics are frequent public hashtags, not chosen subjects:
 * no chosen-topic store exists yet, so the response says
 * `chosen: false`. Counts are distinct public, non-deleted,
 * not-community-hidden posts by that identity, which is never more
 * than the identity shelf can show, and an identity the viewer may
 * not see is indistinguishable from an unknown handle.
 */

export const RELATED_CANDIDATE_WINDOW = 100

const RELATED_BASIS = {
  kind: 'shared-hashtags',
  scope: 'public-feed-posts',
  candidateWindow: RELATED_CANDIDATE_WINDOW,
  ordering: 'shared-tag-count-then-newest',
  ads: false,
} as const

export class ExplainableDiscoveryService {
  private readonly posts: PostRepository
  private readonly profiles: ProfileRepository
  private readonly moderation: ModerationRepository
  private readonly controls: AlgorithmControlsService

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
    this.profiles = new ProfileRepository(db)
    this.moderation = new ModerationRepository(db)
    this.controls = new AlgorithmControlsService(db)
  }

  /**
   * Null only when related posts are enabled and the source post is
   * missing or unreadable by this viewer, so the route can answer one
   * 404 for both. While the preference is off nothing about the post
   * is read at all.
   */
  async relatedPosts(
    postId: string,
    viewerActorId: string,
    accountId: string,
    limit: number,
  ): Promise<RelatedPostsDto | null> {
    const preferenceRow = await this.db
      .selectFrom('greenfield_account_app_preferences')
      .select('preferences')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (resolveAppPreferences(preferenceRow?.preferences)['discovery.relatedPosts'] !== true) {
      return {enabled: false, sourcePostId: postId, basis: RELATED_BASIS, items: []}
    }

    // Permission first, through the ordinary post read: audience and
    // blocks decide before any tag of the source is used.
    const source = await this.posts.getById(postId, viewerActorId)
    if (!source) return null
    const sourceRow = await this.db
      .selectFrom('posts')
      .select(['id', 'text'])
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!sourceRow) return null

    const controlMap = await this.controls.getControlMap(accountId)
    const mutedTags = new Set(controlMap.muted)
    const sourceTags = extractHashtags(sourceRow.text).filter(tag => !mutedTags.has(tag))
    if (sourceTags.length === 0) {
      return {enabled: true, sourcePostId: postId, basis: RELATED_BASIS, items: []}
    }

    const [blocked, muted] = await Promise.all([
      this.moderation.blockedSet(viewerActorId),
      this.moderation.mutedSet(viewerActorId),
    ])
    const excluded = [...new Set([...blocked, ...muted])]
    // listCustomFeed fetches limit + 1 for cursor pages; the named
    // window is the window actually considered, so trim before use.
    const candidates = (
      await this.posts.listCustomFeed(
        [{type: 'hashtags', tags: sourceTags}],
        RELATED_CANDIDATE_WINDOW,
        null,
        excluded,
        viewerActorId,
      )
    ).slice(0, RELATED_CANDIDATE_WINDOW)
    if (candidates.length === 0) {
      return {enabled: true, sourcePostId: postId, basis: RELATED_BASIS, items: []}
    }

    // The DTO text of an article is an excerpt, so shared tags are
    // counted on the stored text of these already-public candidates,
    // rechecked live for deletion, audience and community moderation.
    const rows = await this.db
      .selectFrom('posts')
      .select(['id', 'text', 'created_at', 'community_moderation_state'])
      .where('id', 'in', candidates.map(candidate => candidate.id))
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .where(authorIsNotTestAccount('posts.author_actor_id'))
      .where(sql<boolean>`(posts.community_id IS NULL OR EXISTS (
        SELECT 1 FROM greenfield_communities c
        WHERE c.community_id = posts.community_id AND c.deleted_at IS NULL AND c.visibility = 'public'
      ))`)
      .execute()
    const rowById = new Map(rows.map(row => [row.id, row]))
    const sourceTagSet = new Set(sourceTags)

    const ranked = candidates.flatMap(candidate => {
      if (candidate.id === postId) return []
      const row = rowById.get(candidate.id)
      if (!row || (row.community_moderation_state !== null && row.community_moderation_state !== 'visible')) return []
      const tags = extractHashtags(row.text)
      if (tags.some(tag => mutedTags.has(tag))) return []
      const sharedTags = tags.filter(tag => sourceTagSet.has(tag))
      if (sharedTags.length === 0) return []
      return [{post: candidate, sharedTags, createdAt: row.created_at}]
    })
    ranked.sort(
      (a, b) =>
        b.sharedTags.length - a.sharedTags.length ||
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.post.id < b.post.id ? 1 : -1),
    )

    return {
      enabled: true,
      sourcePostId: postId,
      basis: RELATED_BASIS,
      items: ranked.slice(0, limit).map(item => ({
        post: item.post,
        reasons: [{kind: 'shared-hashtags' as const, tags: item.sharedTags}],
      })),
    }
  }

  async identityTopics(handle: string, viewerActorId: string | null, limit: number): Promise<IdentityTopicsDto | null> {
    const profile = await this.profiles.getByHandle(handle, viewerActorId)
    if (!profile) return null
    const actor = await this.db
      .selectFrom('profiles')
      .select('actor_id')
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()
    // The same token shape extractHashtags uses: start of text or
    // whitespace, then 1..80 letters, numbers, underscores or hyphens.
    // A tag repeated in one post counts once; the display casing is
    // the most recent post's, so #ModulaNative stays readable.
    const result = await sql<{tag: string; display_tag: string; post_count: number; last_used_at: Date}>`
      WITH tokens AS (
        SELECT p.id, p.created_at, lower(m[2]) AS tag, m[2] AS raw
        FROM posts p,
          regexp_matches(coalesce(p.text, ''), '(^|[[:space:]])#([[:alnum:]_-]{1,80})', 'g') AS m
        WHERE p.author_actor_id = ${actor.actor_id}
          AND p.deleted_at IS NULL
          AND p.audience = 'public'
          AND (p.community_moderation_state IS NULL OR p.community_moderation_state = 'visible')
          AND (p.community_id IS NULL OR EXISTS (
            SELECT 1 FROM greenfield_communities c
            WHERE c.community_id = p.community_id AND c.deleted_at IS NULL AND c.visibility = 'public'
          ))
      )
      SELECT tag,
        (array_agg(raw ORDER BY created_at DESC, id DESC))[1] AS display_tag,
        count(DISTINCT id)::int AS post_count,
        max(created_at) AS last_used_at
      FROM tokens
      GROUP BY tag
      ORDER BY post_count DESC, last_used_at DESC, tag ASC
      LIMIT ${limit}`.execute(this.db)
    return {
      handle: profile.handle,
      basis: {kind: 'frequent-public-hashtags', chosen: false, scope: 'public-non-deleted-posts'},
      items: result.rows.map(row => ({
        tag: row.tag,
        displayTag: row.display_tag,
        postCount: Number(row.post_count),
        lastUsedAt: new Date(row.last_used_at).toISOString(),
      })),
    }
  }
}
