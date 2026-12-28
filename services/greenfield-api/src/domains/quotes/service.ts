import {randomUUID} from 'node:crypto'
import {AuditRepository} from '../audit/repository.js'
import {OutboxRepository} from '../outbox/repository.js'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {GreenfieldPolicyEngine} from '../policy/index.js'
import {PostRepository} from '../posts/repository.js'
import type {SocialPostDto} from '@modula/api-contracts'

export class QuoteService {
  private readonly policies: GreenfieldPolicyEngine
  private readonly posts: PostRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.policies = new GreenfieldPolicyEngine(db)
    this.posts = new PostRepository(db, publicApiUrl)
  }

  async createQuote(actorId: string, quotedPostId: string, commentary: string, audience: 'public' | 'followers' | 'private' = 'public') {
    const quoted = await this.getQuotedPreview(actorId, quotedPostId)
    if (!quoted) throw Object.assign(new Error('Quoted post unavailable'), {code: 'NOT_FOUND'})
    const text = commentary.trim()
    if (text.length > 5000) throw Object.assign(new Error('Commentary too long'), {code: 'VALIDATION_FAILED'})
    const id = randomUUID(), now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('posts').values({id, author_actor_id: actorId, kind: 'text', text, feed: 'following', audience, reply_permission: 'everyone', disclosure_ai_made: false, disclosure_paid_partnership: false, idempotency_key: null, link_domain: null, link_title: null, link_description: null, link_image: null, module_name: null, module_action_label: null, module_status: null, glow_colour: null, like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0, edited_at: null, edit_count: 0, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
      await trx.insertInto('greenfield_quote_posts').values({post_id: id, quoted_post_id: quotedPostId, commentary: text, created_at: now}).execute()
      await trx.updateTable('posts').set({quote_count: sql<number>`quote_count + 1`, updated_at: now}).where('id', '=', quotedPostId).execute()
      if (quoted.author_actor_id !== actorId) {
        await new OutboxRepository(trx).enqueue(trx, {
          eventType: 'notification.quote',
          aggregateType: 'post',
          aggregateId: id,
          payload: {
            actorId,
            recipientActorId: quoted.author_actor_id,
            resourceType: 'post',
            resourceId: quotedPostId,
          },
        })
      }
      await new AuditRepository(trx).append('quote.created', {quotedPostId}, {type: 'post', id, actorId})
    })
    return {postId: id, quotedPostId}
  }
  async getQuotedPreview(viewerActorId: string | null, postId: string) {
    const post = await this.db.selectFrom('posts').selectAll().where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!post) return null
    const decision = await this.policies.evaluateAndAudit({
      actorId: viewerActorId,
      action: 'post.quote',
      resource: {type: 'post', id: postId, ownerActorId: post.author_actor_id, visibility: post.audience},
    })
    if (!decision.allowed) return null
    return post
  }
  /**
   * Find 210a: the real Quotes list for a post, newest first, over the
   * migration-006 greenfield_quote_posts_quoted_idx index. No detach state
   * exists yet (that needs schema); this is read-only.
   *
   * The route requires authentication; viewerActorId is always a real
   * signed-in actor. Visibility, in order: the original must exist, not be deleted, not be
   * community-hidden/removed, and pass post.read for this viewer — every
   * failure is the same NOT_FOUND response (not a timing guarantee), so
   * the list never confirms a private, blocked or hidden post exists.
   * Each quoting post is then dropped if deleted, community-hidden/removed,
   * or by an author the viewer blocked, was blocked by, or muted — the
   * excluded authors are filtered in SQL, so a blocked/muted run costs no
   * scan at all — and hydrated only through PostRepository.getById, which
   * re-checks post.read (audience, blocks, community membership) before
   * returning anything. Invisible quotes are skipped, never redacted
   * placeholders.
   *
   * quoteCount is the stored counter and can honestly exceed the visible
   * list (private/blocked/hidden quotes still happened); clients must not
   * present the list length as the total. Work per request is bounded like
   * profile replies/likes (6 batches of 50 candidate rows, plus at most a
   * one-row probe): policy-invisible candidates can still consume batches,
   * so when the cap is hit with candidates remaining the page may be short
   * or empty and hasMore stays true with a frontier cursor at the last
   * scanned row — never a faked end of list. Clients must follow that
   * cursor even on a short or empty page.
   */
  async listQuotes(viewerActorId: string, postId: string, limit: number, cursor: string | null) {
    const original = await this.db.selectFrom('posts')
      .select(['id', 'author_actor_id', 'audience', 'quote_count', 'community_moderation_state'])
      .where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!original || (original.community_moderation_state !== null && original.community_moderation_state !== 'visible')) {
      throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    }
    const decision = await this.policies.evaluateAndAudit({
      actorId: viewerActorId,
      action: 'post.read',
      resource: {type: 'post', id: postId, ownerActorId: original.author_actor_id, visibility: original.audience},
    })
    if (!decision.allowed) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})

    const excluded = await this.excludedActorIds(viewerActorId)
    // One candidate query for batches and the cap probe, so the SQL
    // exclusion (blocked/muted authors never reach memory) and the cursor
    // tie-break cannot drift between them.
    const candidateQuery = (at: {createdAt: Date; id: string} | null, rowLimit: number) => {
      let query = this.db.selectFrom('greenfield_quote_posts')
        .innerJoin('posts', 'posts.id', 'greenfield_quote_posts.post_id')
        .select(['greenfield_quote_posts.post_id as post_id', 'greenfield_quote_posts.created_at as quoted_at'])
        .where('greenfield_quote_posts.quoted_post_id', '=', postId)
        .where('posts.deleted_at', 'is', null)
        .where(({eb, or}) => or([
          eb('posts.community_moderation_state', 'is', null),
          eb('posts.community_moderation_state', '=', 'visible'),
        ]))
        .orderBy('greenfield_quote_posts.created_at', 'desc')
        .orderBy('greenfield_quote_posts.post_id', 'desc')
        .limit(rowLimit)
      if (excluded.length > 0) {
        query = query.where('posts.author_actor_id', 'not in', excluded)
      }
      if (at) {
        query = query.where(({eb, or, and}) => or([
          eb('greenfield_quote_posts.created_at', '<', at.createdAt),
          and([
            eb('greenfield_quote_posts.created_at', '=', at.createdAt),
            eb('greenfield_quote_posts.post_id', '<', at.id),
          ]),
        ]))
      }
      return query
    }
    let batchCursor = decodeQuoteCursor(cursor)
    let frontier: {createdAt: Date; id: string} | null = null
    let exhausted = false
    const visible: Array<{post: SocialPostDto; createdAt: Date; id: string}> = []
    // Same bound as profile replies/likes: at most 6 batches of 50.
    for (let batch = 0; batch < 6 && visible.length <= limit; batch += 1) {
      const rows = await candidateQuery(batchCursor, 50).execute()
      if (rows.length === 0) {
        exhausted = true
        break
      }
      batchCursor = {createdAt: rows[rows.length - 1]!.quoted_at, id: rows[rows.length - 1]!.post_id}
      frontier = batchCursor
      for (const row of rows) {
        if (visible.length > limit) break
        const post = await this.posts.getById(row.post_id, viewerActorId)
        if (!post) continue
        visible.push({post, createdAt: row.quoted_at, id: row.post_id})
      }
      if (rows.length < 50) {
        exhausted = true
        break
      }
    }
    if (visible.length > limit) {
      const page = visible.slice(0, limit)
      const last = page[page.length - 1]!
      return {
        items: page.map(entry => entry.post),
        hasMore: true,
        nextCursor: `${last.createdAt.toISOString()}|${last.id}`,
        quoteCount: original.quote_count,
      }
    }
    // Cap hit without exhausting the candidates: one bounded probe decides
    // whether anything remains past the frontier (exactly 300 scanned with
    // nothing behind them is a real end; anything behind them is hasMore
    // true even when this page is short or empty).
    const remaining = !exhausted && frontier
      ? await candidateQuery(frontier, 1).executeTakeFirst()
      : undefined
    return {
      items: visible.map(entry => entry.post),
      hasMore: remaining !== undefined,
      nextCursor: remaining !== undefined && frontier ? `${frontier.createdAt.toISOString()}|${frontier.id}` : null,
      quoteCount: original.quote_count,
    }
  }

  /** Actors the viewer blocked, was blocked by, or muted — same set profile likes/comments exclude. */
  private async excludedActorIds(viewerActorId: string): Promise<string[]> {
    const [blocks, mutes] = await Promise.all([
      this.db.selectFrom('blocks').select(['blocker_actor_id', 'blocked_actor_id']).where('deleted_at', 'is', null).where(({eb, or}) => or([eb('blocker_actor_id', '=', viewerActorId), eb('blocked_actor_id', '=', viewerActorId)])).execute(),
      this.db.selectFrom('mutes').select('muted_actor_id').where('muter_actor_id', '=', viewerActorId).where('deleted_at', 'is', null).execute(),
    ])
    return [...new Set([...blocks.map(row => row.blocker_actor_id === viewerActorId ? row.blocked_actor_id : row.blocker_actor_id), ...mutes.map(row => row.muted_actor_id)])]
  }
}

function decodeQuoteCursor(cursor: string | null): {createdAt: Date; id: string} | null {
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  const createdAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || Number.isNaN(createdAt.valueOf()) || !id) {
    throw Object.assign(new Error('Invalid quotes cursor'), {code: 'VALIDATION_FAILED'})
  }
  return {createdAt, id}
}
