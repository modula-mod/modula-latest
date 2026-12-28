import type {SocialPostDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {ModerationRepository} from '../moderation/repository.js'
import {PostRepository} from '../posts/repository.js'
import {extractHashtags} from '../search/serializers/post.js'
import {hashtagMatchPattern} from './hashtag-utils.js'
import {authorIsNotTestAccount} from './test-accounts.js'

/**
 * Related only after the thread truly ends (find 415).
 *
 * One read-only rail a client may show, clearly separated, after a post's
 * replies. The chronological comments are untouched: this service never
 * reads or reorders them, and there are no ads here (candidates are posts,
 * nothing else).
 *
 * The ranking is deliberately small enough to explain in full. A post is
 * related only when it shares at least one hashtag the author actually
 * wrote on the source post; every item names those shared tags as its
 * reason. There is no engagement score, no follower graph, no reading
 * history and no opaque model, so a person can always see why a post is
 * in the rail. Candidates are the most recent CANDIDATE_WINDOW public
 * social posts matching any used tag, ranked by shared-tag count, then
 * newest first, then id -- the window is returned in the response so the
 * bound is disclosed rather than implied to be all of modula.
 *
 * Visibility: the source must first pass PostRepository.getById, the exact
 * policy behind GET /v1/posts/:postId, so an unreadable post is a plain
 * NOT_FOUND and its tags never seed a rail. Candidates are public,
 * non-community posts only (a community post's own membership and
 * moderation rules are never bypassed for a recommendation), with the
 * viewer's blocked and muted authors and test accounts excluded in SQL,
 * before the window limit. Each surviving post is hydrated through
 * getById again, so the read policy is re-checked at presentation time
 * and a post deleted or made private in between simply drops out.
 *
 * A source with no hashtags gets an empty rail with that stated plainly,
 * never a backfill of popular posts dressed up as related.
 */

export const RELATED_CANDIDATE_WINDOW = 200
export const RELATED_MAX_TAGS = 10
export const RELATED_DEFAULT_LIMIT = 5
export const RELATED_MAX_LIMIT = 10

export type RelatedPostItem = {
  post: SocialPostDto
  /** The whole reason this post is here: tags written on both posts. */
  sharedHashtags: string[]
}

export type RelatedPostsResult = {
  postId: string
  items: RelatedPostItem[]
  basis: {
    kind: 'shared_hashtags'
    /** Source tags actually used, in text order, capped at RELATED_MAX_TAGS. */
    tagsUsed: string[]
    candidateWindow: number
    ranking: 'shared_tag_count_then_newest'
    /** Present only when the rail is empty for a stated reason. */
    emptyReason?: 'source_has_no_hashtags' | 'no_related_public_posts'
  }
}

export function parseRelatedLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return RELATED_DEFAULT_LIMIT
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isInteger(value) || value < 1 || value > RELATED_MAX_LIMIT) {
    throw moduleError('VALIDATION_FAILED', `limit must be an integer between 1 and ${RELATED_MAX_LIMIT}`)
  }
  return value
}

/** Tags written on both posts, in source-tag order. Pure, for tests. */
export function sharedHashtags(sourceTags: string[], candidateText: string | null | undefined): string[] {
  const candidate = new Set(extractHashtags(candidateText))
  return sourceTags.filter(tag => candidate.has(tag))
}

export class RelatedPostsService {
  private readonly posts: PostRepository
  private readonly moderation: ModerationRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
    this.moderation = new ModerationRepository(db)
  }

  async listRelated(postId: string, viewerActorId: string | null, limit: number): Promise<RelatedPostsResult> {
    // Authorise the source exactly as the single-post read does first;
    // only then look at its stored text (an article DTO carries an
    // excerpt, so the tags must come from the row the viewer may read).
    const source = await this.posts.getById(postId, viewerActorId)
    if (!source) throw moduleError('NOT_FOUND', 'Post not found')
    const row = await this.db
      .selectFrom('posts')
      .select(['id', 'text'])
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', 'Post not found')

    const tagsUsed = extractHashtags(row.text).slice(0, RELATED_MAX_TAGS)
    const basis = {
      kind: 'shared_hashtags' as const,
      tagsUsed,
      candidateWindow: RELATED_CANDIDATE_WINDOW,
      ranking: 'shared_tag_count_then_newest' as const,
    }
    if (tagsUsed.length === 0) {
      return {postId, items: [], basis: {...basis, emptyReason: 'source_has_no_hashtags'}}
    }

    const [blocked, muted] = await Promise.all([
      this.moderation.blockedSet(viewerActorId),
      this.moderation.mutedSet(viewerActorId),
    ])
    const excluded = [...new Set([...blocked, ...muted])]

    let query = this.db
      .selectFrom('posts')
      .select(['id', 'text', 'created_at'])
      .where('id', '!=', postId)
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .where('feed', 'in', ['forYou', 'following'])
      .where('community_id', 'is', null)
      .where('text', '~*', hashtagMatchPattern(tagsUsed))
      .where(authorIsNotTestAccount('posts.author_actor_id'))
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(RELATED_CANDIDATE_WINDOW)
    if (excluded.length > 0) query = query.where('author_actor_id', 'not in', excluded)
    const candidates = await query.execute()

    // The SQL token match and the JS extractor must agree before a tag is
    // claimed as a reason, so shared tags are recomputed from the text.
    const ranked = candidates
      .map(candidate => ({candidate, shared: sharedHashtags(tagsUsed, candidate.text)}))
      .filter(entry => entry.shared.length > 0)
      .sort((a, b) =>
        b.shared.length - a.shared.length
        || b.candidate.created_at.getTime() - a.candidate.created_at.getTime()
        || (a.candidate.id < b.candidate.id ? 1 : a.candidate.id > b.candidate.id ? -1 : 0))

    const items: RelatedPostItem[] = []
    for (const entry of ranked) {
      if (items.length >= limit) break
      const post = await this.posts.getById(entry.candidate.id, viewerActorId)
      if (!post) continue
      items.push({post, sharedHashtags: entry.shared})
    }
    return {
      postId,
      items,
      basis: items.length === 0 ? {...basis, emptyReason: 'no_related_public_posts'} : basis,
    }
  }
}
