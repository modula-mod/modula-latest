import type {ArticleAuthorIdentityDto, PostArticleSeriesRefDto, PostContentDto, PostParentPreview, SocialPostDto} from '@modula/api-contracts'
import {toDto as attachmentDto} from '../attachments/service.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {sql} from 'kysely'
import {decodeRankedCursor} from './ranked-cursor.js'
import {TOPIC_LESS_DEMOTE, TOPIC_MORE_BOOST, type AlgorithmControlMap} from '../discovery/algorithm-controls.js'
import {hashtagMatchPattern} from '../discovery/hashtag-utils.js'
import {authorIsNotTestAccount} from '../discovery/test-accounts.js'
import type {CustomFeedRule} from '../feeds/custom-feeds.js'
import {GreenfieldPolicyEngine} from '../policy/index.js'
import {ProfileRepository} from '../profiles/repository.js'
import {excerptFor} from './article-content.js'
import {disclosuresFromRow} from './disclosures.js'
import {ArticleCoAuthorService} from './co-authors.js'

type PostRow = Database['posts']
type CommentRow = Database['greenfield_comments']

/** A reply (comment) projected into the post-card shape (SERVER-REQUIREMENTS §5.1). `id` is the reply (comment) id; open the thread via `parentPostId`. */
export type ProfileReplyDto = SocialPostDto & {
  parentPostId: string
  rootPostId: string
  parentPreview: PostParentPreview | null
}

/** A liked post with the time the owner liked it (SERVER-REQUIREMENTS §5.2). */
export type ProfileLikedPostDto = SocialPostDto & {likedAt: string}

/**
 * One identity shelf, several honest views (find 399). A view is a
 * server query, never a filter over whichever page a client already
 * loaded: media means a media post carrying ready image/video content
 * (or a legacy post_media photo), photos and videos name the ready
 * content type, and text is the text/long kinds. There is deliberately
 * no highlights view -- no curation or pinned-post producer exists --
 * and no livestreams view, because live streams are not posts and have
 * no VOD index here. Sort is named for what it does: recent, or most
 * liked by the stored like count. No opaque popularity score.
 */
export type IdentityPostView = 'all' | 'text' | 'media' | 'photos' | 'videos'
export type IdentityPostSort = 'recent' | 'most-liked'

export function parseIdentityPostView(value: unknown): IdentityPostView {
  if (value === undefined) return 'all'
  if (value === 'all' || value === 'text' || value === 'media' || value === 'photos' || value === 'videos') return value
  throw Object.assign(new Error('Invalid identity post view'), {code: 'VALIDATION_FAILED'})
}

export function parseIdentityPostSort(value: unknown): IdentityPostSort {
  if (value === undefined) return 'recent'
  if (value === 'recent' || value === 'most-liked') return value
  throw Object.assign(new Error('Invalid identity post sort'), {code: 'VALIDATION_FAILED'})
}

/**
 * ranking-v1 score SQL, shared by listHomeForYou and listCustomFeed:
 * deterministic engagement + recency against a frozen reference time.
 * A fresh fragment per call — the same SQL text and the same bound ref,
 * with no shared parameter node across select/orderBy/where.
 */
const rankingV1ScoreSql = (referenceTime: Date) => sql<number>`(
  (like_count * 2) + (reply_count * 3) + (repost_count * 4) + (reaction_count * 2)
  + greatest(0, 48 - (extract(epoch from (${referenceTime}::timestamptz - created_at)) / 3600.0))
)`

export class PostRepository {
  private readonly profiles: ProfileRepository
  private readonly policies: GreenfieldPolicyEngine

  constructor(private readonly db: ModulaDb, private readonly publicApiUrl = '') {
    this.profiles = new ProfileRepository(db)
    this.policies = new GreenfieldPolicyEngine(db)
  }

  async getById(postId: string, viewerActorId: string | null = null): Promise<SocialPostDto | null> {
    const row = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) return null
    const decision = await this.policies.evaluateAndAudit({
      actorId: viewerActorId,
      action: 'post.read',
      resource: {type: 'post', id: postId, ownerActorId: row.author_actor_id, visibility: row.audience},
    })
    if (!decision.allowed) return null
    try {
      return await this.hydrate(row, viewerActorId)
    } catch (error: any) {
      if (error?.code === 'NOT_FOUND' || String(error?.message || '').startsWith('Missing author')) return null
      throw error
    }
  }

  async getByIdForAuthor(postId: string, authorActorId: string): Promise<SocialPostDto | null> {
    const row = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', postId)
      .where('author_actor_id', '=', authorActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) return null
    return this.hydrate(row, authorActorId)
  }

  /**
   * Home feed modes (N3C / ranking-v1):
   * - following: posts authored by accounts the viewer follows (requires viewerActorId; empty otherwise)
   * - forYou: public posts scored deterministically (no ML):
   *     score = like*2 + reply*3 + repost*4 + reaction*2 + max(0, 48 - ageHours)
   *   Ranked cursors are v2 frozen-reference cursors (see ranked-cursor.ts);
   *   legacy `score|createdAt|id` cursors still decode. Chronological modes
   *   page on createdAt|id.
   * - modules: posts with feed=modules (module updates / announcements), reverse chronological
   * Visibility/blocks/mutes are enforced by the route (audience=public + excludedActorIds).
   * `options.rankedReferenceTime` is the frozen instant the caller captured
   * when the ranked pagination session started (page 1); a v2 cursor's
   * stored ref overrides it on later pages.
   */
  async listHome(mode: string, limit: number, cursor: string | null, excludedActorIds: string[] = [], viewerActorId: string | null = null, options: {rankedReferenceTime?: Date} = {}): Promise<SocialPostDto[]> {
    if (mode === 'following' && !viewerActorId) {
      return []
    }

    if (mode === 'forYou') {
      return this.listHomeForYou(limit, cursor, excludedActorIds, viewerActorId, options.rankedReferenceTime)
    }

    let query = this.db
      .selectFrom('posts')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)

    if (mode === 'modules') {
      query = query.where('feed', '=', 'modules')
    } else if (mode === 'following' && viewerActorId) {
      query = query.where('author_actor_id', 'in', (eb) =>
        eb
          .selectFrom('follows')
          .select('followed_actor_id')
          .where('follower_actor_id', '=', viewerActorId)
          .where('deleted_at', 'is', null),
      )
    }

    if (excludedActorIds.length > 0) query = query.where('author_actor_id', 'not in', excludedActorIds)
    if (cursor) {
      const [createdAt, id] = cursor.split('|')
      if (!createdAt || !id) throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      query = query.where(({eb, or, and}) =>
        or([
          eb('created_at', '<', new Date(createdAt)),
          and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
        ]),
      )
    }
    const rows = await query.execute()
    return this.hydrateMany(rows, viewerActorId)
  }

  private async listHomeForYou(
    limit: number,
    cursor: string | null,
    excludedActorIds: string[],
    viewerActorId: string | null,
    rankedReferenceTime?: Date,
  ): Promise<SocialPostDto[]> {
    // ranking-v1: deterministic engagement + recency; not ML / not personalized.
    // Scores are computed against a FROZEN reference time — the ref stored
    // in a v2 cursor, or the reference time the caller captured when the
    // pagination session started (page 1). The old `now()` here drifted
    // against the JS cursor score between pages and could make a post near
    // the boundary vanish; see ranked-cursor.ts.
    const decoded = decodeRankedCursor(cursor)
    const ref = decoded?.kind === 'ranked' ? decoded.ref : (rankedReferenceTime ?? new Date())
    const scoreSql = rankingV1ScoreSql

    let query = this.db
      .selectFrom('posts')
      .selectAll()
      .select(scoreSql(ref).as('ranking_score'))
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .where('feed', 'in', ['forYou', 'following'])
      .orderBy(scoreSql(ref), 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)

    if (excludedActorIds.length > 0) query = query.where('author_actor_id', 'not in', excludedActorIds)

    if (cursor) {
      if (decoded?.kind === 'ranked') {
        const {score, createdAt, id} = decoded
        // Scores compare with a small tolerance: the JS cursor score
        // uses the DTO's millisecond createdAt while SQL scores use
        // the microsecond created_at, so the two can differ by up to
        // ~3e-7 (1 ms of recency decay) plus float rounding. Without the
        // band the boundary post's SQL score can land a hair below its
        // cursor score and reappear on the next page (or loop there at
        // limit=1). Within the band the (createdAt, id) tiebreak decides,
        // exactly as for a true score tie, so the boundary post itself
        // (same createdAt and id) is always excluded. A post below the
        // boundary could in principle be mis-tiebroken if its engagement
        // and age cancelled to within ~4 ms of age — an integer engagement
        // step (>= 2) cancelled by an age difference to 3.6 ms — which no
        // real pagination approaches; exact equality instead duplicated
        // the boundary on every page turn.
        const SCORE_EPSILON = 1e-6
        query = query.where(({eb, or, and}) =>
          or([
            eb(scoreSql(ref), '<', score - SCORE_EPSILON),
            and([
              eb(scoreSql(ref), '>=', score - SCORE_EPSILON),
              eb(scoreSql(ref), '<=', score + SCORE_EPSILON),
              or([
                eb('created_at', '<', new Date(createdAt)),
                and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
              ]),
            ]),
          ]),
        )
      } else if (decoded?.kind === 'chrono') {
        const {createdAt, id} = decoded
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', new Date(createdAt)),
            and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      }
    }

    const rows = await query.execute()
    return this.hydrateMany(rows, viewerActorId)
  }

  /**
   * Custom-feed collect (P3, migration 136): public posts matching ANY of
   * the feed's rules, newest-first (`chrono`) or by the for-you
   * ranking-v1 score. The rules were validated and normalized by the feed
   * service (custom-feeds.ts) before they reach here.
   *
   * Rule SQL (OR-ed; a post enters when any branch matches):
   * - profiles: author_actor_id IN (actorIds).
   * - following: author in the viewer's follows; with no viewer this
   *   branch matches nothing, so a following-only feed is empty signed-out.
   * - hashtags/topics: the post text carries `#<tag>` — the same token the
   *   search indexers and trending extract (`extractHashtags`): start of
   *   text or whitespace, then `#tag`, then a non-tag character or end of
   *   text, case-insensitive. A tag never matches a longer tag
   *   (`#photo` does not match `#photography`).
   * - keywords: case-insensitive substring in the post text (ILIKE with
   *   `%`, `_`, `\` escaped).
   *
   * Announcement posts (`feed = 'modules'`) are excluded, exactly as
   * listHomeForYou excludes them — the modules built-in owns those.
   * The ranked branch reuses listHomeForYou's score SQL, frozen-ref and
   * cursor protocol (including the SCORE_EPSILON band); the chrono branch
   * pages on createdAt|id like listHome. Invalid cursors are
   * VALIDATION_FAILED, as in listHome.
   */
  async listCustomFeed(
    rules: CustomFeedRule[],
    limit: number,
    cursor: string | null,
    excludedActorIds: string[] = [],
    viewerActorId: string | null = null,
    options: {ranked: boolean; rankedReferenceTime?: Date} = {ranked: false},
  ): Promise<SocialPostDto[]> {
    const ranked = options.ranked
    const decoded = ranked ? decodeRankedCursor(cursor) : null
    const ref = decoded?.kind === 'ranked' ? decoded.ref : (options.rankedReferenceTime ?? new Date())
    const scoreSql = rankingV1ScoreSql

    let query = this.db
      .selectFrom('posts')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .where('feed', 'in', ['forYou', 'following'])
      .limit(limit + 1)

    if (ranked) {
      query = query
        .select(scoreSql(ref).as('ranking_score'))
        .orderBy(scoreSql(ref), 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
    } else {
      query = query.orderBy('created_at', 'desc').orderBy('id', 'desc')
    }

    if (excludedActorIds.length > 0) query = query.where('author_actor_id', 'not in', excludedActorIds)

    const conditions: Array<(eb: any) => any> = []
    const profileRuleIds = rules
      .filter((rule): rule is {type: 'profiles'; actorIds: string[]} => rule.type === 'profiles')
      .flatMap(rule => rule.actorIds)
    if (profileRuleIds.length > 0) {
      // Id-space healing: `profiles` rules are meant to carry ACTOR ids
      // (posts.author_actor_id), but clients built before the profile DTO
      // carried actorId stored PROFILE ids (profile-<accountId> -- the
      // only id the profile payload exposed), so those feeds matched
      // nobody and rendered empty. Resolve every listed id through the
      // profiles table -- matching either the profile id or the actor
      // id -- and match on the union of the listed ids and the resolved
      // actor ids: stored feeds heal with no data migration, and feeds
      // that already carry actor ids behave exactly as before.
      const requestedIds = [...new Set(profileRuleIds)]
      const profileRows = await this.db
        .selectFrom('profiles')
        .select('actor_id')
        .where(eb => eb.or([eb('id', 'in', requestedIds), eb('actor_id', 'in', requestedIds)]))
        .execute()
      const matchIds = new Set(requestedIds)
      for (const row of profileRows) matchIds.add(row.actor_id)
      conditions.push(eb => eb('author_actor_id', 'in', [...matchIds]))
    }
    if (rules.some(rule => rule.type === 'following') && viewerActorId) {
      conditions.push(eb =>
        eb('author_actor_id', 'in', (sub: any) =>
          sub
            .selectFrom('follows')
            .select('followed_actor_id')
            .where('follower_actor_id', '=', viewerActorId)
            .where('deleted_at', 'is', null),
        ),
      )
    }
    const tags = rules
      .filter((rule): rule is {type: 'hashtags'; tags: string[]} | {type: 'topics'; topics: string[]} =>
        rule.type === 'hashtags' || rule.type === 'topics',
      )
      .flatMap(rule => (rule.type === 'hashtags' ? rule.tags : rule.topics))
    if (tags.length > 0) {
      // Tags are validated to [letters/numbers/_/-]{1,80}, so the only
      // regex metacharacter they can carry is `-` (safe outside a class).
      const alternation = [...new Set(tags)].join('|')
      const pattern = `(^|[[:space:]])#(${alternation})([^[:alnum:]_-]|$)`
      conditions.push(eb => eb('text', '~*', pattern))
    }
    const terms = rules
      .filter((rule): rule is {type: 'keywords'; terms: string[]} => rule.type === 'keywords')
      .flatMap(rule => rule.terms)
    for (const term of [...new Set(terms)]) {
      const escaped = term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
      conditions.push(eb => eb('text', 'ilike', `%${escaped}%`))
    }
    if (conditions.length === 0) return []
    query = query.where(eb => eb.or(conditions.map(condition => condition(eb))))

    if (cursor) {
      if (ranked && decoded?.kind === 'ranked') {
        const {score, createdAt, id} = decoded
        const SCORE_EPSILON = 1e-6
        query = query.where(({eb, or, and}) =>
          or([
            eb(scoreSql(ref), '<', score - SCORE_EPSILON),
            and([
              eb(scoreSql(ref), '>=', score - SCORE_EPSILON),
              eb(scoreSql(ref), '<=', score + SCORE_EPSILON),
              or([
                eb('created_at', '<', new Date(createdAt)),
                and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
              ]),
            ]),
          ]),
        )
      } else if (ranked && decoded?.kind === 'chrono') {
        const {createdAt, id} = decoded
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', new Date(createdAt)),
            and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      } else if (!ranked) {
        const [createdAt, id] = cursor.split('|')
        if (!createdAt || !id || Number.isNaN(new Date(createdAt).getTime())) {
          throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
        }
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', new Date(createdAt)),
            and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      }
    }

    const rows = await query.execute()
    return this.hydrateMany(rows, viewerActorId)
  }

  /**
   * Explore grid collect (P10, migration 142): public posts with a ready
   * image or video attachment (the same ready-media rule listReels uses
   * for video), scored by ranking-v1 against a frozen reference time and
   * adjusted by the viewer's "Your Algorithm" topic controls — muted tags
   * excluded, `more` x1.5, `less` x0.25 (see algorithm-controls.ts; the
   * SQL CASE below and the JS mirror exploreMultiplierForText must stay
   * identical). The ranked cursor protocol is listHomeForYou's, including
   * the SCORE_EPSILON band, with the control-adjusted score in place of
   * the plain ranking-v1 score. Chrono cursors decode as `chrono`
   * (listCustomFeed accepts the same fallback) and page on createdAt|id.
   */
  async listExplore(
    limit: number,
    cursor: string | null,
    excludedActorIds: string[] = [],
    viewerActorId: string | null = null,
    controls: AlgorithmControlMap = {more: [], less: [], muted: []},
    rankedReferenceTime?: Date,
  ): Promise<SocialPostDto[]> {
    const decoded = decodeRankedCursor(cursor)
    const ref = decoded?.kind === 'ranked' ? decoded.ref : (rankedReferenceTime ?? new Date())
    const morePattern = controls.more.length > 0 ? hashtagMatchPattern(controls.more) : null
    const lessPattern = controls.less.length > 0 ? hashtagMatchPattern(controls.less) : null
    // A fresh multiplier fragment per call — the same rule as
    // rankingV1ScoreSql: no shared parameter node across select/orderBy/where.
    const multiplierSql = () => {
      if (morePattern && lessPattern) {
        return sql<number>`(CASE WHEN "posts"."text" ~* ${morePattern} THEN ${TOPIC_MORE_BOOST} WHEN "posts"."text" ~* ${lessPattern} THEN ${TOPIC_LESS_DEMOTE} ELSE 1.0 END)`
      }
      if (morePattern) {
        return sql<number>`(CASE WHEN "posts"."text" ~* ${morePattern} THEN ${TOPIC_MORE_BOOST} ELSE 1.0 END)`
      }
      if (lessPattern) {
        return sql<number>`(CASE WHEN "posts"."text" ~* ${lessPattern} THEN ${TOPIC_LESS_DEMOTE} ELSE 1.0 END)`
      }
      return sql<number>`1.0`
    }
    const adjustedScoreSql = (referenceTime: Date) =>
      sql<number>`(${rankingV1ScoreSql(referenceTime)} * ${multiplierSql()})`

    let query = this.db
      .selectFrom('posts')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .where('feed', 'in', ['forYou', 'following'])
      .where(({exists, selectFrom}) => exists(selectFrom('post_content as c')
        .innerJoin('attachments as a', 'a.attachment_id', 'c.attachment_id')
        .select('c.content_id').whereRef('c.post_id', '=', 'posts.id')
        .where('c.content_type', 'in', ['image', 'video']).where('a.status', '=', 'ready')))
      .where(authorIsNotTestAccount('posts.author_actor_id'))
      .orderBy(adjustedScoreSql(ref), 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)

    if (excludedActorIds.length > 0) query = query.where('author_actor_id', 'not in', excludedActorIds)
    if (controls.muted.length > 0) {
      query = query.where(eb => eb('text', '!~*', hashtagMatchPattern(controls.muted)))
    }

    if (cursor) {
      if (decoded?.kind === 'ranked') {
        const {score, createdAt, id} = decoded
        const SCORE_EPSILON = 1e-6
        query = query.where(({eb, or, and}) =>
          or([
            eb(adjustedScoreSql(ref), '<', score - SCORE_EPSILON),
            and([
              eb(adjustedScoreSql(ref), '>=', score - SCORE_EPSILON),
              eb(adjustedScoreSql(ref), '<=', score + SCORE_EPSILON),
              or([
                eb('created_at', '<', new Date(createdAt)),
                and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
              ]),
            ]),
          ]),
        )
      } else if (decoded?.kind === 'chrono') {
        const {createdAt, id} = decoded
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', new Date(createdAt)),
            and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      }
    }

    const rows = await query.execute()
    return this.hydrateMany(rows, viewerActorId)
  }

  /**
   * Local topic-feed collect (P10, migration 142): public posts by authors
   * whose public profile location matches the viewer's location label
   * (case-insensitive, trimmed). Only authors with a `public` location
   * visibility match — a followers- or private-visibility location never
   * places a post in anyone's Local feed. Ranking and cursors mirror
   * listCustomFeed exactly.
   */
  async listLocalFeed(
    locationLabel: string,
    limit: number,
    cursor: string | null,
    excludedActorIds: string[] = [],
    viewerActorId: string | null = null,
    options: {ranked: boolean; rankedReferenceTime?: Date} = {ranked: false},
  ): Promise<SocialPostDto[]> {
    const normalized = locationLabel.trim().toLowerCase()
    if (!normalized) return []
    const ranked = options.ranked
    const decoded = ranked ? decodeRankedCursor(cursor) : null
    const ref = decoded?.kind === 'ranked' ? decoded.ref : (options.rankedReferenceTime ?? new Date())
    const scoreSql = rankingV1ScoreSql

    let query = this.db
      .selectFrom('posts')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .where('feed', 'in', ['forYou', 'following'])
      .where('author_actor_id', 'in', (sub: any) =>
        sub
          .selectFrom('profiles')
          .select('actor_id')
          .where('deleted_at', 'is', null)
          .where('location_visibility', '=', 'public')
          .where(sql`lower(btrim(location_label)) = ${normalized}`),
      )
      .limit(limit + 1)

    if (ranked) {
      query = query
        .select(scoreSql(ref).as('ranking_score'))
        .orderBy(scoreSql(ref), 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
    } else {
      query = query.orderBy('created_at', 'desc').orderBy('id', 'desc')
    }

    if (excludedActorIds.length > 0) query = query.where('author_actor_id', 'not in', excludedActorIds)

    if (cursor) {
      if (ranked && decoded?.kind === 'ranked') {
        const {score, createdAt, id} = decoded
        const SCORE_EPSILON = 1e-6
        query = query.where(({eb, or, and}) =>
          or([
            eb(scoreSql(ref), '<', score - SCORE_EPSILON),
            and([
              eb(scoreSql(ref), '>=', score - SCORE_EPSILON),
              eb(scoreSql(ref), '<=', score + SCORE_EPSILON),
              or([
                eb('created_at', '<', new Date(createdAt)),
                and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
              ]),
            ]),
          ]),
        )
      } else if (ranked && decoded?.kind === 'chrono') {
        const {createdAt, id} = decoded
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', new Date(createdAt)),
            and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      } else if (!ranked) {
        const [createdAt, id] = cursor.split('|')
        if (!createdAt || !id || Number.isNaN(new Date(createdAt).getTime())) {
          throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
        }
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', new Date(createdAt)),
            and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      }
    }

    const rows = await query.execute()
    return this.hydrateMany(rows, viewerActorId)
  }

  async listForHandle(
    handle: string,
    limit: number,
    cursor: string | null,
    viewerActorId: string | null = null,
    options: {view?: IdentityPostView; sort?: IdentityPostSort} = {},
  ): Promise<SocialPostDto[] | null> {
    // `getByHandle` already returns null when the viewer and author block each
    // other in either direction, so a blocked author's posts are unreachable here.
    const profile = await this.profiles.getByHandle(handle, viewerActorId)
    if (!profile) return null
    const actor = await this.db
      .selectFrom('profiles')
      .select('actor_id')
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()
    const view = options.view ?? 'all'
    const sort = options.sort ?? 'recent'
    let query = this.db
      .selectFrom('posts')
      .selectAll()
      .where('author_actor_id', '=', actor.actor_id)
      .where('deleted_at', 'is', null)
      .where('audience', '=', 'public')
      .limit(limit + 1)
    if (view === 'text') {
      query = query.where('kind', 'in', ['text', 'long'])
    } else if (view !== 'all') {
      // Kind media as well as the content: hydrate only carries
      // content on a media post, so anything else would list a post
      // whose picture or video the card cannot show.
      query = query.where('kind', '=', 'media')
      if (view === 'videos') {
        query = query.where(sql<boolean>`exists (select 1 from post_content c inner join attachments a on a.attachment_id = c.attachment_id where c.post_id = posts.id and c.content_type = 'video' and a.status = 'ready')`)
      } else if (view === 'photos') {
        query = query.where(sql<boolean>`(exists (select 1 from post_content c inner join attachments a on a.attachment_id = c.attachment_id where c.post_id = posts.id and c.content_type = 'image' and a.status = 'ready') or exists (select 1 from post_media m where m.post_id = posts.id and m.deleted_at is null))`)
      } else {
        query = query.where(sql<boolean>`(exists (select 1 from post_content c inner join attachments a on a.attachment_id = c.attachment_id where c.post_id = posts.id and c.content_type in ('image', 'video') and a.status = 'ready') or exists (select 1 from post_media m where m.post_id = posts.id and m.deleted_at is null))`)
      }
    }
    if (sort === 'most-liked') query = query.orderBy('like_count', 'desc')
    query = query.orderBy('created_at', 'desc').orderBy('id', 'desc')
    if (cursor) {
      const parts = cursor.split('|')
      const invalid = () => { throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'}) }
      if (sort === 'most-liked') {
        // The cursor carries every ordering key, so a tie on likes
        // pages on time and id instead of repeating or skipping.
        if (parts.length !== 3) invalid()
        const likes = Number(parts[0])
        const createdAt = parts[1]!
        const id = parts[2]!
        if (!Number.isInteger(likes) || likes < 0 || !id || Number.isNaN(new Date(createdAt).getTime())) invalid()
        query = query.where(({eb, or, and}) =>
          or([
            eb('like_count', '<', likes),
            and([eb('like_count', '=', likes), eb('created_at', '<', new Date(createdAt))]),
            and([eb('like_count', '=', likes), eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      } else {
        if (parts.length !== 2) invalid()
        const [createdAt, id] = parts as [string, string]
        if (!createdAt || !id || Number.isNaN(new Date(createdAt).getTime())) invalid()
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', new Date(createdAt)),
            and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)]),
          ]),
        )
      }
    }
    const rows = await query.execute()
    return Promise.all(rows.map(row => this.hydrate(row, viewerActorId)))
  }

  /**
   * A-S2: articles carrying one author-supplied tag, newest first — the
   * browse surface behind GET /v1/articles?tag=. Public articles only,
   * like every other listing in this repository (profile posts, custom
   * feeds): a listing never widens an article's audience, so
   * followers-only / only-me articles appear here for nobody, the
   * author included — they stay reachable through the article read and
   * series reads, where the post read policy decides per viewer.
   */
  async listArticlesByTag(
    tag: string,
    limit: number,
    cursor: string | null,
    viewerActorId: string | null = null,
  ): Promise<SocialPostDto[]> {
    let query = this.db
      .selectFrom('posts')
      .innerJoin('greenfield_post_article_tags as articleTag', 'articleTag.post_id', 'posts.id')
      .selectAll('posts')
      .where('articleTag.tag', '=', tag)
      .where('posts.kind', '=', 'article')
      .where('posts.audience', '=', 'public')
      .where('posts.deleted_at', 'is', null)
      .orderBy('posts.created_at', 'desc')
      .orderBy('posts.id', 'desc')
      .limit(limit + 1)
    if (cursor) {
      const parts = cursor.split('|')
      const [createdAt, id] = parts as [string, string]
      if (parts.length !== 2 || !createdAt || !id || Number.isNaN(new Date(createdAt).getTime())) {
        throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      }
      query = query.where(({eb, or, and}) =>
        or([
          eb('posts.created_at', '<', new Date(createdAt)),
          and([eb('posts.created_at', '=', new Date(createdAt)), eb('posts.id', '<', id)]),
        ]),
      )
    }
    const rows = await query.execute()
    return this.hydrateMany(rows, viewerActorId)
  }

  /**
   * Profile Replies (SERVER-REQUIREMENTS §5.1): the author's comments,
   * newest first, projected into the post-card shape the profile shelf
   * already renders. Replies live only as comments — `posts` has no
   * parent/reply column, so no new table or column is introduced.
   *
   * Visibility: the profile must be viewable (blocks/private → null, the
   * route answers 404, same as the posts feed). Each reply is kept only
   * when the viewer may list comments on its parent post (the same
   * `comment.list` policy as GET /v1/posts/:id/comments, which covers
   * blocks and post audience) and the parent author is not blocked or
   * muted by the viewer. A reply whose parent post cannot be opened is
   * skipped, never leaked with a redacted preview. The parent post's
   * `reply_permission` is a write-time gate (it decides who may reply);
   * reads follow `comment.list`, exactly like the comments endpoint.
   * Comment media is not projected (text-only cards); that is a known
   * limitation, recorded in the PR report.
   */
  async listRepliesForHandle(
    handle: string,
    limit: number,
    cursor: string | null,
    viewerActorId: string | null = null,
  ): Promise<ProfileReplyDto[] | null> {
    const profile = await this.profiles.getByHandle(handle, viewerActorId)
    if (!profile) return null
    const actor = await this.db
      .selectFrom('profiles')
      .select('actor_id')
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()
    const excluded = viewerActorId ? await this.excludedActorIds(viewerActorId) : []
    const excludedSet = new Set(excluded)
    const start = this.parseCreatedAtCursor(cursor, 'comment')
    const visible: ProfileReplyDto[] = []
    // Policy filtering happens after the query, so scan in bounded batches
    // until the page is full (or the author's replies run out) instead of
    // trusting a single limit+1 fetch that filtering could empty.
    const parentCache = new Map<string, {row: PostRow; allowed: boolean} | null>()
    let batchCursor = start
    for (let batch = 0; batch < 6 && visible.length <= limit; batch += 1) {
      let query = this.db
        .selectFrom('greenfield_comments')
        .selectAll()
        .where('author_actor_id', '=', actor.actor_id)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .orderBy('comment_id', 'desc')
        .limit(50)
      if (batchCursor) {
        const cursor = batchCursor
        query = query.where(({eb, or, and}) =>
          or([
            eb('created_at', '<', cursor.createdAt),
            and([eb('created_at', '=', cursor.createdAt), eb('comment_id', '<', cursor.id)]),
          ]),
        )
      }
      const rows = await query.execute()
      if (rows.length === 0) break
      batchCursor = {createdAt: rows[rows.length - 1]!.created_at, id: rows[rows.length - 1]!.comment_id}
      const projected = await this.projectReplies(rows, profile, viewerActorId, excludedSet, parentCache)
      visible.push(...projected)
      if (rows.length < 50) break
    }
    return visible.slice(0, limit + 1)
  }

  /**
   * Profile Likes (SERVER-REQUIREMENTS §5.2): posts the owner liked
   * (`greenfield_reactions` with `reaction_type = 'like'`, the same rows
   * the POST /v1/posts/:id/like write path maintains — no second source
   * of truth), newest first by the time they were liked.
   *
   * Returns `'private'` when the owner has not opted in and the viewer is
   * not the owner; the route answers 404, indistinguishable from an
   * unknown handle. Liked posts the viewer cannot read (private, blocked,
   * deleted, or by a blocked/muted author) are skipped.
   */
  async listLikedForHandle(
    handle: string,
    limit: number,
    cursor: string | null,
    viewerActorId: string | null = null,
  ): Promise<ProfileLikedPostDto[] | 'private' | null> {
    const profile = await this.profiles.getByHandle(handle, viewerActorId)
    if (!profile) return null
    const actor = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'public_likes'])
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()
    const isSelf = viewerActorId === actor.actor_id
    if (!isSelf && !actor.public_likes) return 'private'
    const excluded = viewerActorId ? await this.excludedActorIds(viewerActorId) : []
    const excludedSet = new Set(excluded)
    const start = this.parseCreatedAtCursor(cursor, 'like')
    const visible: ProfileLikedPostDto[] = []
    let batchCursor = start
    for (let batch = 0; batch < 6 && visible.length <= limit; batch += 1) {
      let query = this.db
        .selectFrom('greenfield_reactions')
        .innerJoin('posts', 'posts.id', 'greenfield_reactions.post_id')
        .select(['greenfield_reactions.post_id as post_id', 'greenfield_reactions.created_at as liked_at', 'posts.author_actor_id as author_actor_id'])
        .where('greenfield_reactions.actor_id', '=', actor.actor_id)
        .where('greenfield_reactions.reaction_type', '=', 'like')
        .where('posts.deleted_at', 'is', null)
        .orderBy('greenfield_reactions.created_at', 'desc')
        .orderBy('greenfield_reactions.post_id', 'desc')
        .limit(50)
      if (batchCursor) {
        const cursor = batchCursor
        query = query.where(({eb, or, and}) =>
          or([
            eb('greenfield_reactions.created_at', '<', cursor.createdAt),
            and([
              eb('greenfield_reactions.created_at', '=', cursor.createdAt),
              eb('greenfield_reactions.post_id', '<', cursor.id),
            ]),
          ]),
        )
      }
      const rows = await query.execute()
      if (rows.length === 0) break
      batchCursor = {createdAt: rows[rows.length - 1]!.liked_at, id: rows[rows.length - 1]!.post_id}
      for (const row of rows) {
        if (visible.length > limit) break
        if (excludedSet.has(row.author_actor_id)) continue
        const post = await this.getById(row.post_id, viewerActorId)
        if (!post) continue
        visible.push({...post, likedAt: row.liked_at.toISOString()})
      }
      if (rows.length < 50) break
    }
    return visible.slice(0, limit + 1)
  }

  /** Actors the viewer blocked, was blocked by, or muted — same set the comments service excludes from lists. */
  private async excludedActorIds(viewerActorId: string): Promise<string[]> {
    const [blocks, mutes] = await Promise.all([
      this.db.selectFrom('blocks').select(['blocker_actor_id', 'blocked_actor_id']).where('deleted_at', 'is', null).where(({eb, or}) => or([eb('blocker_actor_id', '=', viewerActorId), eb('blocked_actor_id', '=', viewerActorId)])).execute(),
      this.db.selectFrom('mutes').select('muted_actor_id').where('muter_actor_id', '=', viewerActorId).where('deleted_at', 'is', null).execute(),
    ])
    return [...new Set([...blocks.map(row => row.blocker_actor_id === viewerActorId ? row.blocked_actor_id : row.blocker_actor_id), ...mutes.map(row => row.muted_actor_id)])]
  }

  private parseCreatedAtCursor(cursor: string | null, kind: 'comment' | 'like'): {createdAt: Date; id: string} | null {
    if (!cursor) return null
    const [createdAtRaw, id] = cursor.split('|')
    const createdAt = createdAtRaw ? new Date(createdAtRaw) : null
    if (!createdAt || Number.isNaN(createdAt.getTime()) || !id) {
      throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
    }
    return {createdAt, id}
  }

  private async projectReplies(
    rows: CommentRow[],
    ownerProfile: Awaited<ReturnType<ProfileRepository['getByHandle']>>,
    viewerActorId: string | null,
    excludedSet: Set<string>,
    parentCache: Map<string, {row: PostRow; allowed: boolean} | null>,
  ): Promise<ProfileReplyDto[]> {
    if (!ownerProfile || rows.length === 0) return []
    const postIds = [...new Set(rows.map(row => row.post_id))]
    const uncached = postIds.filter(id => !parentCache.has(id))
    if (uncached.length > 0) {
      const postRows = await this.db.selectFrom('posts').selectAll().where('id', 'in', uncached).where('deleted_at', 'is', null).execute()
      const byId = new Map(postRows.map(row => [row.id, row]))
      for (const postId of uncached) {
        const postRow = byId.get(postId)
        if (!postRow) {
          parentCache.set(postId, null)
          continue
        }
        if (excludedSet.has(postRow.author_actor_id)) {
          parentCache.set(postId, {row: postRow, allowed: false})
          continue
        }
        const decision = await this.policies.evaluateAndAudit({
          actorId: viewerActorId,
          action: 'comment.list',
          resource: {type: 'post', id: postId, ownerActorId: postRow.author_actor_id, visibility: postRow.audience},
        })
        parentCache.set(postId, {row: postRow, allowed: decision.allowed})
      }
    }
    const visiblePosts = postIds.flatMap(id => {
      const entry = parentCache.get(id)
      return entry?.allowed ? [entry.row] : []
    })
    if (visiblePosts.length === 0) return []
    const visiblePostIds = new Set(visiblePosts.map(row => row.id))
    const authorRows = await this.db.selectFrom('profiles').select(['id', 'actor_id', 'handle', 'display_name', 'avatar_url'])
      .where('actor_id', 'in', [...new Set(visiblePosts.map(row => row.author_actor_id))]).where('deleted_at', 'is', null).execute()
    const authorByActor = new Map(authorRows.map(row => [row.actor_id, row]))
    const commentIds = rows.map(row => row.comment_id)
    const reactionRows = await this.db.selectFrom('greenfield_comment_reactions').select(['comment_id', 'reaction_type', 'actor_id'])
      .where('comment_id', 'in', commentIds).execute()
    const postById = new Map(visiblePosts.map(row => [row.id, row]))
    const items: ProfileReplyDto[] = []
    for (const row of rows) {
      const parent = postById.get(row.post_id)
      if (!parent || !visiblePostIds.has(row.post_id)) continue
      const parentAuthor = authorByActor.get(parent.author_actor_id)
      if (!parentAuthor) continue
      let viewerReaction: string | null = null
      let likeCount = 0
      let reactionCount = 0
      for (const reaction of reactionRows) {
        if (reaction.comment_id !== row.comment_id) continue
        reactionCount += 1
        if (reaction.reaction_type === 'like') likeCount += 1
        if (viewerActorId && reaction.actor_id === viewerActorId) viewerReaction = reaction.reaction_type
      }
      items.push({
        id: row.comment_id,
        author: ownerProfile,
        createdAt: row.created_at.toISOString(),
        feed: parent.feed,
        kind: 'text',
        text: row.text,
        liked: viewerReaction === 'like',
        viewerReaction: viewerReaction as ProfileReplyDto['viewerReaction'],
        reactionCount,
        saved: false,
        reposted: false,
        likeCount,
        replyCount: row.reply_count,
        repostCount: 0,
        quoteCount: 0,
        audience: parent.audience,
        replyPermission: parent.reply_permission,
        version: row.version,
        parentPostId: row.post_id,
        rootPostId: row.post_id,
        parentPreview: {
          id: parent.id,
          text: (parent.text ?? '').slice(0, 500),
          author: {
            id: parentAuthor.id,
            handle: parentAuthor.handle,
            displayName: parentAuthor.display_name,
            avatarUrl: parentAuthor.avatar_url ?? undefined,
          },
        },
      })
    }
    return items
  }

  async listForCommunity(
    communityId: string,
    limit: number,
    cursor: string | null,
    viewerActorId: string | null,
  ): Promise<Array<{row: PostRow; post: SocialPostDto}>> {
    let query = this.db
      .selectFrom('posts')
      .selectAll()
      .where('community_id', '=', communityId)
      .where('community_moderation_state', '=', 'visible')
      .where('deleted_at', 'is', null)
      .orderBy(sql`community_featured_at desc nulls last`)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)
    if (cursor) {
      const [featuredAtRaw, createdAtRaw, id] = cursor.split('|')
      if (!featuredAtRaw || !createdAtRaw || !id) {
        throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      }
      const featuredAt = featuredAtRaw === '-' ? null : new Date(featuredAtRaw)
      const createdAt = new Date(createdAtRaw)
      if ((featuredAt && Number.isNaN(featuredAt.getTime())) || Number.isNaN(createdAt.getTime())) {
        throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      }
      query = query.where(({eb, or, and}) => featuredAt
        ? or([
            eb('community_featured_at', 'is', null),
            eb('community_featured_at', '<', featuredAt),
            and([eb('community_featured_at', '=', featuredAt), eb('created_at', '<', createdAt)]),
            and([
              eb('community_featured_at', '=', featuredAt),
              eb('created_at', '=', createdAt),
              eb('id', '<', id),
            ]),
          ])
        : or([
            and([eb('community_featured_at', 'is', null), eb('created_at', '<', createdAt)]),
            and([
              eb('community_featured_at', 'is', null),
              eb('created_at', '=', createdAt),
              eb('id', '<', id),
            ]),
          ]))
    }
    const rows = await query.execute()
    const posts = await this.hydrateMany(rows, viewerActorId)
    const byId = new Map(posts.map(post => [post.id, post]))
    return rows.flatMap(row => {
      const post = byId.get(row.id)
      return post ? [{row, post}] : []
    })
  }

  
  /**
   * A page of posts in a fixed number of queries. The sequential code
   * this replaced measured 22 queries per signed-in post (44 for 2, 220
   * for 10, 440 for a full 20-post page, on a 10-connection pool); a
   * common page now costs the same however many posts or distinct
   * authors it holds, which the council equivalence suite asserts.
   * Per-item work remains only where semantics require it: one
   * evaluateAndAudit per quoted post (denied decisions still write their
   * audit row, in input order), built-in tab materialisation for an
   * author missing built-ins, and page-owner verification inside the
   * company-pages helpers. Rows with a missing or blocked author are
   * skipped so one bad seed cannot 500 the feed, in input order.
   */
  private async hydrateMany(rows: PostRow[], viewerActorId: string | null): Promise<SocialPostDto[]> {
    const hydrated = await this.hydrateRows(rows, viewerActorId, 0)
    return hydrated.flatMap(entry => ('post' in entry ? [entry.post] : []))
  }

  private async hydrate(row: PostRow, viewerActorId: string | null = null, depth = 0): Promise<SocialPostDto> {
    const [entry] = await this.hydrateRows([row], viewerActorId, depth)
    if (!entry || !('post' in entry)) {
      throw Object.assign(new Error(`Missing author for post ${entry?.missingAuthorPostId ?? row.id}`), {code: 'NOT_FOUND'})
    }
    return entry.post
  }

  /**
   * The one hydration path for a single post, a feed page and a quoted
   * post alike, aligned with the input rows. An entry is a DTO, or the
   * id of the post whose author is missing or blocked (the row itself,
   * or its quoted post) so the single-post caller can throw exactly the
   * NOT_FOUND the sequential code threw.
   */
  private async hydrateRows(
    rows: PostRow[],
    viewerActorId: string | null,
    depth: number,
  ): Promise<Array<{post: SocialPostDto} | {missingAuthorPostId: string}>> {
    if (rows.length === 0) return []
    const authors = await this.profiles.getAuthorsForReadablePosts(rows.map(row => row.author_actor_id), viewerActorId)
    const readable = rows.filter(row => authors.has(row.author_actor_id))
    if (readable.length === 0) return rows.map(row => ({missingAuthorPostId: row.id}))
    const postIds = [...new Set(readable.map(row => row.id))]
    const articleIds = [...new Set(readable.filter(row => row.kind === 'article').map(row => row.id))]

    const [mediaRows, richRows, reactionRows, saveRows, repostRows, quoteLinks, articleRows] = await Promise.all([
      this.db.selectFrom('post_media').selectAll()
        .where('post_id', 'in', postIds).where('deleted_at', 'is', null)
        .orderBy('sort_order', 'asc').execute(),
      this.db
        .selectFrom('post_content as content')
        .innerJoin('attachments as attachment', 'attachment.attachment_id', 'content.attachment_id')
        .select([
          'content.post_id', 'content.content_id', 'content.content_type', 'content.sort_order', 'content.caption',
          'attachment.attachment_id', 'attachment.kind', 'attachment.mime_type', 'attachment.original_filename',
          'attachment.byte_size', 'attachment.checksum', 'attachment.status', 'attachment.width', 'attachment.height',
          'attachment.duration_seconds', 'attachment.page_count', 'attachment.preview_key', 'attachment.thumbnail_key', 'attachment.metadata',
        ])
        .where('content.post_id', 'in', postIds)
        .orderBy('content.sort_order', 'asc')
        .execute(),
      viewerActorId
        ? this.db.selectFrom('greenfield_reactions').select(['post_id', 'reaction_type']).where('actor_id', '=', viewerActorId).where('post_id', 'in', postIds).execute()
        : Promise.resolve([]),
      viewerActorId
        ? this.db.selectFrom('post_saves').select('post_id').where('actor_id', '=', viewerActorId).where('post_id', 'in', postIds).where('deleted_at', 'is', null).execute()
        : Promise.resolve([]),
      viewerActorId
        ? this.db.selectFrom('post_reposts').select('post_id').where('actor_id', '=', viewerActorId).where('post_id', 'in', postIds).where('deleted_at', 'is', null).execute()
        : Promise.resolve([]),
      depth === 0
        ? this.db.selectFrom('greenfield_quote_posts').select(['post_id', 'quoted_post_id']).where('post_id', 'in', postIds).execute()
        : Promise.resolve([]),
      articleIds.length > 0
        ? this.db.selectFrom('greenfield_post_articles').selectAll().where('post_id', 'in', articleIds).execute()
        : Promise.resolve([]),
    ])

    const headerIds = [...new Set(articleRows.map(row => row.header_image_attachment_id).filter((x): x is string => Boolean(x)))]
    const headerRows = headerIds.length > 0
      ? await this.db.selectFrom('attachments').selectAll().where('attachment_id', 'in', headerIds).execute()
      : []
    const headerById = new Map(headerRows.map(row => [row.attachment_id, row]))
    const articleByPost = new Map(articleRows.map(row => [row.post_id, row]))
    // A-S6: accepted co-author bylines for the page's article posts,
    // batched like the article rows above.
    const coAuthorsByPost = articleIds.length > 0
      ? await new ArticleCoAuthorService(this.db).acceptedBylines(articleIds)
      : new Map<string, ArticleAuthorIdentityDto[]>()

    // A-S2 (migration 197): article tags + series memberships ride the
    // same batched hydration. Series refs here carry membership +
    // position only; prev/next navigation is computed per-viewer on the
    // full article read (PostArticleService), never in a list payload.
    const [tagRows, seriesMembershipRows] = await Promise.all([
      articleIds.length > 0
        ? this.db.selectFrom('greenfield_post_article_tags').select(['post_id', 'tag']).where('post_id', 'in', articleIds).orderBy('tag', 'asc').execute()
        : Promise.resolve([]),
      articleIds.length > 0
        ? this.db
            .selectFrom('greenfield_article_series_items as item')
            .innerJoin('greenfield_article_series as series', 'series.series_id', 'item.series_id')
            .select(['item.post_id', 'series.series_id', 'series.title', 'item.position', 'series.created_at as series_created_at'])
            .where('item.post_id', 'in', articleIds)
            .where('series.deleted_at', 'is', null)
            .execute()
        : Promise.resolve([]),
    ])
    const tagsByPost = new Map<string, string[]>()
    for (const tagRow of tagRows) tagsByPost.set(tagRow.post_id, [...(tagsByPost.get(tagRow.post_id) ?? []), tagRow.tag])
    const seriesByPost = new Map<string, PostArticleSeriesRefDto[]>()
    const membershipsByPost = new Map<string, typeof seriesMembershipRows>()
    for (const membership of seriesMembershipRows) {
      membershipsByPost.set(membership.post_id, [...(membershipsByPost.get(membership.post_id) ?? []), membership])
    }
    for (const [postId, memberships] of membershipsByPost) {
      seriesByPost.set(postId, memberships
        .sort((a, b) => a.series_created_at.getTime() - b.series_created_at.getTime() || a.series_id.localeCompare(b.series_id))
        .map(membership => ({seriesId: membership.series_id, title: membership.title, position: membership.position})))
    }

    // Quotes: the links and quoted rows are batched, but the read policy
    // is still evaluated (and audited) once per quoting row, in input
    // order, and only for rows whose own author is readable, exactly as
    // the sequential code reached it. Allowed quoted posts then go
    // through this same hydration at depth + 1.
    const linkByPost = new Map(quoteLinks.map(row => [row.post_id, row.quoted_post_id]))
    const quotedIds = [...new Set(quoteLinks.map(row => row.quoted_post_id))]
    const quotedRows = quotedIds.length > 0
      ? await this.db.selectFrom('posts').selectAll().where('id', 'in', quotedIds).where('deleted_at', 'is', null).execute()
      : []
    const quotedById = new Map(quotedRows.map(row => [row.id, row]))
    type QuoteState = {quotedPost: SocialPostDto | null | undefined} | {missingAuthorPostId: string}
    const quoteByIndex = new Map<number, QuoteState>()
    const allowed: Array<{index: number; row: PostRow}> = []
    for (const [index, row] of rows.entries()) {
      if (!authors.has(row.author_actor_id) || depth !== 0) continue
      const quotedId = linkByPost.get(row.id)
      if (!quotedId) continue
      const quotedRow = quotedById.get(quotedId)
      if (!quotedRow) {
        quoteByIndex.set(index, {quotedPost: null})
        continue
      }
      const decision = await this.policies.evaluateAndAudit({
        actorId: viewerActorId,
        action: 'post.read',
        resource: {
          type: 'post',
          id: quotedRow.id,
          ownerActorId: quotedRow.author_actor_id,
          visibility: quotedRow.audience,
        },
      })
      if (decision.allowed) allowed.push({index, row: quotedRow})
      else quoteByIndex.set(index, {quotedPost: null})
    }
    const hydratedQuoted = await this.hydrateRows(allowed.map(entry => entry.row), viewerActorId, depth + 1)
    for (const [position, entry] of allowed.entries()) {
      const quoted = hydratedQuoted[position]!
      quoteByIndex.set(entry.index, 'post' in quoted ? {quotedPost: quoted.post} : quoted)
    }

    const mediaByPost = new Map<string, typeof mediaRows>()
    for (const item of mediaRows) mediaByPost.set(item.post_id, [...(mediaByPost.get(item.post_id) ?? []), item])
    const contentByPost = new Map<string, PostContentDto[]>()
    for (const item of richRows) {
      const content: PostContentDto = {
        id: item.content_id, type: item.content_type, order: item.sort_order,
        caption: item.caption ?? undefined,
        attachment: attachmentDto(item, this.publicApiUrl),
      }
      contentByPost.set(item.post_id, [...(contentByPost.get(item.post_id) ?? []), content])
    }
    const reactionByPost = new Map(reactionRows.map(row => [row.post_id, row.reaction_type]))
    const savedPosts = new Set(saveRows.map(row => row.post_id))
    const repostedPosts = new Set(repostRows.map(row => row.post_id))

    return rows.map((row, index) => {
      const author = authors.get(row.author_actor_id)
      if (!author) return {missingAuthorPostId: row.id}
      const quote = quoteByIndex.get(index)
      if (quote && 'missingAuthorPostId' in quote) return quote
      const article = articleByPost.get(row.id)
      const header = article?.header_image_attachment_id ? headerById.get(article.header_image_attachment_id) : undefined
      return {
        post: this.assemblePost(row, {
          author,
          media: mediaByPost.get(row.id) ?? [],
          content: contentByPost.get(row.id) ?? [],
          viewerReaction: reactionByPost.get(row.id) ?? null,
          saved: savedPosts.has(row.id),
          reposted: repostedPosts.has(row.id),
          quotedPost: quote?.quotedPost,
          article,
          articleCoAuthors: coAuthorsByPost.get(row.id) ?? [],
          headerImageUrl: header ? attachmentDto(header, this.publicApiUrl).originalURL : undefined,
          tags: tagsByPost.get(row.id) ?? [],
          seriesRefs: seriesByPost.get(row.id) ?? [],
        }),
      }
    })
  }

  /** The one post DTO assembly: every hydration path above ends here. */
  private assemblePost(row: PostRow, parts: {
    author: Awaited<ReturnType<ProfileRepository['getAuthorForReadablePost']>> & {}
    media: Array<Database['post_media']>
    content: PostContentDto[]
    viewerReaction: Database['greenfield_reactions']['reaction_type'] | null
    saved: boolean
    reposted: boolean
    quotedPost: SocialPostDto | null | undefined
    article: Database['greenfield_post_articles'] | undefined
    articleCoAuthors: ArticleAuthorIdentityDto[]
    headerImageUrl: string | undefined
    tags: string[]
    seriesRefs: PostArticleSeriesRefDto[]
  }): SocialPostDto {
    const {author, media, content, viewerReaction, saved, reposted, quotedPost, article, articleCoAuthors, headerImageUrl, tags, seriesRefs} = parts
    const base = {
      id: row.id,
      author,
      createdAt: row.created_at.toISOString(),
      feed: row.feed,
      text: row.text ?? undefined,
      liked: viewerReaction === 'like',
      viewerReaction,
      reactionCount: row.reaction_count,
      saved,
      reposted,
      likeCount: row.like_count,
      replyCount: row.reply_count,
      repostCount: row.repost_count,
      quoteCount: row.quote_count,
      audience: row.audience,
      replyPermission: row.reply_permission,
      disclosures: disclosuresFromRow(row),
      version: row.version,
      edited: (row.edit_count ?? 0) > 0,
      editedAt: row.edited_at ? row.edited_at.toISOString() : null,
      editCount: row.edit_count ?? 0,
      ...(quotedPost !== undefined ? {quotedPost} : {}),
    }

    if (row.kind === 'media') {
      return {
        ...base,
        kind: 'media',
        glowColour: row.glow_colour ?? '#369CAA',
        media: media.map(item => ({
          id: item.id,
          kind: 'image' as const,
          url: item.url ?? undefined,
          title: item.title ?? undefined,
          colour: item.colour ?? undefined,
          aspectRatio: item.aspect_ratio ? Number(item.aspect_ratio) : undefined,
          altText: item.alt_text ?? undefined,
        })),
        content,
      }
    }
    if (row.kind === 'link') {
      return {
        ...base,
        kind: 'link',
        link: {
          domain: row.link_domain ?? 'modula.digital',
          title: row.link_title ?? 'Link',
          description: row.link_description ?? '',
          image: row.link_image ?? undefined,
        },
      }
    }
    if (row.kind === 'module') {
      return {
        ...base,
        kind: 'module',
        module: {
          name: row.module_name ?? 'Module',
          actionLabel: row.module_action_label ?? 'Open',
          status: row.module_status ?? 'Preview',
        },
      }
    }
    // P12 long post (Threads Snippets model): same card as a text post,
    // the 10,000-character text, flagged so the client can expand it.
    if (row.kind === 'long') {
      return {...base, kind: 'long', text: row.text ?? ''}
    }
    // P12 article (X Articles model): the feed/profile card carries the
    // summary only — title, header image, excerpt, reading time. The
    // full body is behind GET /v1/posts/:postId/article, and `text` is
    // the same excerpt so existing clients degrade to a card.
    if (row.kind === 'article') {
      if (!article) {
        return {...base, kind: 'article', text: excerptFor(row.text ?? '')}
      }
      return {
        ...base,
        kind: 'article',
        text: excerptFor(article.body_text),
        article: {
          title: article.title,
          ...(article.subtitle ? {subtitle: article.subtitle} : {}),
          headerImageUrl,
          excerpt: excerptFor(article.body_text),
          readingTimeMinutes: article.reading_time_minutes,
          wordCount: article.word_count,
          tags,
          ...(seriesRefs.length > 0 ? {series: seriesRefs} : {}),
          coAuthors: articleCoAuthors,
        },
      }
    }
    return {...base, kind: 'text', text: row.text ?? ''}
  }
}
