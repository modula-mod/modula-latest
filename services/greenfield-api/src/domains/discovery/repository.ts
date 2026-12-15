import type {ActivityItemDto, DiscoverResultDto, ReelItemDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {ProfileRepository} from '../profiles/repository.js'
import {PostRepository} from '../posts/repository.js'
import {publicIdentitiesForActors} from '../../premium/badges.js'
import {authorIsNotTestAccount} from './test-accounts.js'

export class DiscoveryRepository {
  private readonly profiles: ProfileRepository
  constructor(private readonly db: ModulaDb, private readonly publicApiUrl = '') {
    this.profiles = new ProfileRepository(db)
  }

  async getDiscover(viewerActorId: string | null = null): Promise<DiscoverResultDto> {
    const excluded = await this.excludedActorIds(viewerActorId)
    // Discover intentionally omits raw identity claims. Older Native builds
    // treated the mere presence of a claim as verification; only the
    // server-authoritative publicIdentity/isVerified fields may drive a mark.
    const suggestedProfiles = (await this.profiles.listPublic(viewerActorId, excluded)).map(profile => ({...profile, identityClaims: []}))
    // Trending topics are served in the worker-computed ranking order
    // (decayed engagement score, then post count as the tiebreak) —
    // not in raw post-count order. The shape is unchanged.
    const trendingTopics = await this.db
      .selectFrom('trending_topics')
      .selectAll()
      .where('deleted_at', 'is', null)
      .orderBy('score', 'desc')
      .orderBy('post_count', 'desc')
      .execute()
    const featuredModules = await this.db
      .selectFrom('featured_modules')
      .selectAll()
      .where('deleted_at', 'is', null)
      .orderBy('sort_order', 'asc')
      .execute()
    const reels = await this.listReels(viewerActorId, excluded)
    let mediaQuery = this.db
      .selectFrom('post_media')
      .innerJoin('posts', 'posts.id', 'post_media.post_id')
      .selectAll('post_media')
      .where('post_media.deleted_at', 'is', null)
      .where('posts.deleted_at', 'is', null)
      .where('posts.audience', '=', 'public')
      .where(authorIsNotTestAccount('posts.author_actor_id'))
      .orderBy('posts.created_at', 'desc')
      .limit(24)
    if (excluded.length) mediaQuery = mediaQuery.where('posts.author_actor_id', 'not in', excluded)
    const media = await mediaQuery.execute()
    return {
      suggestedProfiles,
      trendingTopics: trendingTopics.map(t => ({
        id: t.id,
        label: t.label,
        postCount: t.post_count,
        score: t.score,
        rankBasis: t.rank_basis,
      })),
      featuredModules: featuredModules.map(m => m.payload as Record<string, unknown>),
      media: media.map(item => ({
        id: item.id,
        kind: 'image' as const,
        ...(item.url ? {url: item.url} : {}),
        ...(item.alt_text ? {altText: item.alt_text} : {}),
        ...(item.colour ? {colour: item.colour} : {}),
        ...(item.aspect_ratio ? {aspectRatio: Number(item.aspect_ratio)} : {}),
        ...(item.title ? {title: item.title} : {}),
      })),
      reels,
    }
  }

  /**
   * Latest public video posts (Reels). Without opts this is the historical
   * /v1/reels shape (up to 30, no paging). With {limit, cursor} it pages
   * chronologically on createdAt|id - the same scheme listHome uses - for
   * the video built-in feed (FeedService). The cursor is applied to the
   * candidate rows before hydration, so a page boundary never skips a reel.
   */
  async listReels(
    viewerActorId: string | null = null,
    suppliedExcluded?: string[],
    opts?: {limit?: number; cursor?: string | null; followingOnly?: boolean},
  ): Promise<ReelItemDto[]> {
    // Following scope with no viewer can never match anyone: empty list.
    if (opts?.followingOnly && !viewerActorId) return []
    const excluded = suppliedExcluded ?? await this.excludedActorIds(viewerActorId)
    const limit = opts?.limit ?? 30
    const cursor = opts?.cursor ?? null
    // Only limit/cursor opts switch to the paging (limit+1) shape; a
    // followingOnly-only call keeps the historical up-to-30 shape.
    const paging = opts?.limit !== undefined || opts?.cursor !== undefined
    let query = this.db
      .selectFrom('posts as p')
      .select(['p.id', 'p.author_actor_id', 'p.created_at'])
      .where('p.deleted_at', 'is', null)
      .where('p.audience', '=', 'public')
      .where(authorIsNotTestAccount('p.author_actor_id'))
      .where(({exists, selectFrom}) => exists(selectFrom('post_content as c')
        .innerJoin('attachments as a', 'a.attachment_id', 'c.attachment_id')
        .select('c.content_id').whereRef('c.post_id', '=', 'p.id')
        .where('c.content_type', '=', 'video').where('a.status', '=', 'ready')))
      .orderBy('p.created_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(paging ? limit + 1 : limit)
    if (cursor) {
      const [createdAt, id] = cursor.split('|')
      if (!createdAt || !id) throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      query = query.where(({eb, or, and}) =>
        or([
          eb('p.created_at', '<', new Date(createdAt)),
          and([eb('p.created_at', '=', new Date(createdAt)), eb('p.id', '<', id)]),
        ]),
      )
    }
    if (opts?.followingOnly && viewerActorId) {
      query = query.where('p.author_actor_id', 'in', (eb) =>
        eb
          .selectFrom('follows')
          .select('followed_actor_id')
          .where('follower_actor_id', '=', viewerActorId)
          .where('deleted_at', 'is', null),
      )
    }
    if (excluded.length) query = query.where('p.author_actor_id', 'not in', excluded)
    const fetched = await query.execute()
    // P7 Trial Reels: an active trial reel is visible to its author and to
    // non-followers, never to a viewer who follows the author. Only the
    // trial reel itself is hidden - never the author's other reels.
    const hiddenReels = await this.trialHiddenReelIds(viewerActorId)
    const rows = hiddenReels.size === 0 ? fetched : fetched.filter(row => !hiddenReels.has(row.id))
    await publicIdentitiesForActors(this.db, rows.map(row => row.author_actor_id))
    const posts = new PostRepository(this.db, this.publicApiUrl)
    const out: ReelItemDto[] = []
    for (const row of rows) {
      const post = await posts.getById(row.id, viewerActorId)
      if (!post || !post.content?.some(block => block.type === 'video' && block.attachment.status === 'ready')) continue
      out.push({
        id: post.id,
        author: post.author,
        caption: post.text ?? '',
        source: 'video-post',
        colour: post.glowColour ?? '#111111',
        liked: post.liked,
        likeCount: post.likeCount,
        replyCount: post.replyCount,
        post,
      })
    }
    await this.annotateReels(out)
    // With paging opts the caller pages with limit+1 (like listHome);
    // otherwise this stays the historical up-to-30 shape.
    return out.slice(0, paging ? limit + 1 : limit)
  }

  /**
   * GF native endpoints: one reel by id. A reel is retrievable here only when it
   * would appear in listReels for the same viewer (public, not deleted, has a
   * ready video attachment, author not blocked/muted by or blocking the viewer,
   * and readable under the post.read policy). Anything else is null (404).
   */
  async getReel(reelId: string, viewerActorId: string | null = null): Promise<ReelItemDto | null> {
    const row = await this.db
      .selectFrom('posts as p')
      .select(['p.id', 'p.author_actor_id'])
      .where('p.id', '=', reelId)
      .where('p.deleted_at', 'is', null)
      .where('p.audience', '=', 'public')
      .where(authorIsNotTestAccount('p.author_actor_id'))
      .where(({exists, selectFrom}) => exists(selectFrom('post_content as c')
        .innerJoin('attachments as a', 'a.attachment_id', 'c.attachment_id')
        .select('c.content_id').whereRef('c.post_id', '=', 'p.id')
        .where('c.content_type', '=', 'video').where('a.status', '=', 'ready')))
      .executeTakeFirst()
    if (!row) return null
    const excluded = await this.excludedActorIds(viewerActorId)
    if (excluded.includes(row.author_actor_id)) return null
    // P7 Trial Reels: hidden from viewers who follow the author, when
    // this reel itself is the active trial reel.
    if ((await this.trialHiddenReelIds(viewerActorId)).has(row.id)) return null
    await publicIdentitiesForActors(this.db, [row.author_actor_id])
    const post = await new PostRepository(this.db, this.publicApiUrl).getById(row.id, viewerActorId)
    if (!post || !post.content?.some(block => block.type === 'video' && block.attachment.status === 'ready')) return null
    const reel: ReelItemDto = {
      id: post.id,
      author: post.author,
      caption: post.text ?? '',
      source: 'video-post',
      colour: post.glowColour ?? '#111111',
      liked: post.liked,
      likeCount: post.likeCount,
      replyCount: post.replyCount,
      post,
    }
    await this.annotateReels([reel])
    return reel
  }

  /**
   * P7 Trial Reels: ids of active trial reels whose author the viewer
   * follows. An active trial is status 'trial' with trial_ends_at in the
   * future; expired trials stop hiding without a worker flip. The author
   * themself is never hidden from their own trial, and a trial hides only
   * its own reel - never the author's other reels.
   */
  private async trialHiddenReelIds(viewerActorId: string | null): Promise<Set<string>> {
    if (!viewerActorId) return new Set()
    const trials = await this.db.selectFrom('greenfield_reel_trials as t')
      .innerJoin('posts as p', 'p.id', 't.reel_id')
      .select(['t.reel_id as reel_id', 'p.author_actor_id as author_actor_id'])
      .where('t.status', '=', 'trial').where('t.trial_ends_at', '>', new Date()).execute()
    if (trials.length === 0) return new Set()
    const byAuthor = new Map<string, string[]>()
    for (const trial of trials) {
      if (trial.author_actor_id === viewerActorId) continue
      const ids = byAuthor.get(trial.author_actor_id) ?? []
      ids.push(trial.reel_id)
      byAuthor.set(trial.author_actor_id, ids)
    }
    if (byAuthor.size === 0) return new Set()
    const followed = await this.db.selectFrom('follows').select('followed_actor_id')
      .where('follower_actor_id', '=', viewerActorId).where('followed_actor_id', 'in', [...byAuthor.keys()])
      .where('deleted_at', 'is', null).execute()
    const hidden = new Set<string>()
    for (const row of followed) {
      for (const reelId of byAuthor.get(row.followed_actor_id) ?? []) hidden.add(reelId)
    }
    return hidden
  }

  /**
   * P7: attach active-trial state and remix lineage to hydrated reels.
   * trial is present only while the trial runs; remixOf only when the
   * reel is a Duet / Stitch / Remix of another reel.
   */
  private async annotateReels(items: ReelItemDto[]): Promise<void> {
    if (items.length === 0) return
    const ids = items.map(item => item.id)
    const [trials, remixes] = await Promise.all([
      this.db.selectFrom('greenfield_reel_trials').select(['reel_id', 'trial_ends_at'])
        .where('reel_id', 'in', ids).where('status', '=', 'trial')
        .where('trial_ends_at', '>', new Date()).execute(),
      // Find 427 deletion/privacy cascade at read: provenance is only
      // named while the source itself is still public and undeleted.
      // The remix post is the remixer's own upload and is not silently
      // deleted here; the source creator can remove the link outright
      // (DELETE remixes/:id), and withdrawing the source stops this DTO
      // pointing anyone at it.
      this.db.selectFrom('greenfield_reel_remixes as r')
        .innerJoin('posts as source', 'source.id', 'r.source_reel_id')
        .select(['r.remix_reel_id as remix_reel_id', 'r.source_reel_id as source_reel_id', 'r.kind as kind', 'r.clip_start_ms as clip_start_ms', 'r.clip_end_ms as clip_end_ms'])
        .where('r.remix_reel_id', 'in', ids).where('r.deleted_at', 'is', null)
        .where('source.deleted_at', 'is', null).where('source.audience', '=', 'public').execute(),
    ])
    const byId = new Map(items.map(item => [item.id, item]))
    for (const trial of trials) {
      const item = byId.get(trial.reel_id)
      if (item) item.trial = {status: 'trial', endsAt: trial.trial_ends_at.toISOString()}
    }
    for (const remix of remixes) {
      const item = byId.get(remix.remix_reel_id)
      if (item) item.remixOf = {
        sourceReelId: remix.source_reel_id, kind: remix.kind,
        ...(remix.clip_start_ms !== null && remix.clip_end_ms !== null
          ? {clipStartMs: remix.clip_start_ms, clipEndMs: remix.clip_end_ms} : {}),
      }
    }
  }

  async listActivity(viewerActorId: string | null = null): Promise<ActivityItemDto[]> {
    const excluded = await this.excludedActorIds(viewerActorId)
    let query = this.db
      .selectFrom('activity_items')
      .selectAll()
      .where('deleted_at', 'is', null)
      .orderBy('occurred_at', 'desc')
    if (excluded.length) query = query.where(({eb, or}) => or([eb('actor_id', 'is', null), eb('actor_id', 'not in', excluded)]))
    const rows = await query.execute()
    const out: ActivityItemDto[] = []
    for (const row of rows) {
      const actor = row.actor_id ? await this.profiles.getByActorId(row.actor_id, viewerActorId) : undefined
      out.push({
        id: row.id,
        group: row.group_key,
        type: row.type as ActivityItemDto['type'],
        actor: actor ?? undefined,
        icon: row.icon ?? undefined,
        description: row.description,
        timestamp: row.occurred_at.toISOString(),
        preview: row.preview ?? undefined,
        actionLabel: row.action_label ?? undefined,
      })
    }
    return out
  }

  private async excludedActorIds(viewerActorId: string | null): Promise<string[]> {
    if (!viewerActorId) return []
    const [blocked, muted] = await Promise.all([
      this.profiles.blockedActorIds(viewerActorId),
      this.db.selectFrom('mutes').select('muted_actor_id').where('muter_actor_id', '=', viewerActorId).where('deleted_at', 'is', null).execute(),
    ])
    return [...new Set([...blocked, ...muted.map(row => row.muted_actor_id)])]
  }
}
