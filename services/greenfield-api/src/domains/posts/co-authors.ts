import type {
  ArticleAuthorIdentityDto,
  ArticleCoAuthorDto,
  ArticleCoAuthorInvitationDto,
  ArticleCoAuthorStatus,
} from '@modula/api-contracts'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'

type CoAuthorRow = Database['greenfield_article_co_authors']

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/**
 * Article co-authoring (A-S6, migration 204).
 *
 * The owner of an article post invites co-authors by handle; the invitee
 * accepts or declines; the owner can remove a co-author and a co-author
 * can remove themselves. Only the owner invites or removes others.
 *
 * An ACCEPTED co-author can edit the article through the existing
 * PATCH /v1/posts/:postId/article path (PostArticleService checks
 * isAcceptedCoAuthor). PUBLISH RULE: only the owner can publish, change
 * the audience or delete the article post — those paths stay author-only
 * in PostWriteService and co-authorship grants no access to them.
 *
 * Repeat-invite rules: inviting someone already invited or already
 * accepted is a CONFLICT; re-inviting someone who declined moves their
 * row back to 'invited'. Removal deletes the row, so a removed
 * co-author can be invited again from scratch.
 */
export const MAX_ARTICLE_CO_AUTHORS = 10

export class ArticleCoAuthorService {
  constructor(private readonly db: ModulaDb) {}

  /** Edit-rights check used by PostArticleService.updateArticle. */
  async isAcceptedCoAuthor(postId: string, actorId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('greenfield_article_co_authors')
      .select('status')
      .where('post_id', '=', postId)
      .where('co_author_actor_id', '=', actorId)
      .executeTakeFirst()
    return row?.status === 'accepted'
  }

  /** Accepted co-authors for one article, in acceptance order — the byline. */
  async acceptedByline(postId: string): Promise<ArticleAuthorIdentityDto[]> {
    const rows = await this.db
      .selectFrom('greenfield_article_co_authors')
      .selectAll()
      .where('post_id', '=', postId)
      .where('status', '=', 'accepted')
      .orderBy('responded_at', 'asc')
      .orderBy('created_at', 'asc')
      .execute()
    const identities = await this.identities(rows.map(row => row.co_author_actor_id))
    return rows.flatMap(row => {
      const identity = identities.get(row.co_author_actor_id)
      return identity ? [identity] : []
    })
  }

  /** Batched bylines for a page of article posts (feed/profile hydration). */
  async acceptedBylines(postIds: string[]): Promise<Map<string, ArticleAuthorIdentityDto[]>> {
    const result = new Map<string, ArticleAuthorIdentityDto[]>()
    if (postIds.length === 0) return result
    const rows = await this.db
      .selectFrom('greenfield_article_co_authors')
      .selectAll()
      .where('post_id', 'in', postIds)
      .where('status', '=', 'accepted')
      .orderBy('responded_at', 'asc')
      .orderBy('created_at', 'asc')
      .execute()
    const identities = await this.identities([...new Set(rows.map(row => row.co_author_actor_id))])
    for (const row of rows) {
      const identity = identities.get(row.co_author_actor_id)
      if (!identity) continue
      result.set(row.post_id, [...(result.get(row.post_id) ?? []), identity])
    }
    return result
  }

  /**
   * The co-author list for one article. The owner and anyone holding a
   * row on the article see every row (invited/accepted/declined); any
   * other viewer sees the accepted byline only — pending and declined
   * invitees are never exposed publicly.
   */
  async listForPost(viewerActorId: string | null, postId: string): Promise<ArticleCoAuthorDto[]> {
    const post = await this.articlePost(postId)
    const rows = await this.db
      .selectFrom('greenfield_article_co_authors')
      .selectAll()
      .where('post_id', '=', postId)
      .orderBy('created_at', 'asc')
      .execute()
    const isParticipant = viewerActorId !== null
      && (post.author_actor_id === viewerActorId || rows.some(row => row.co_author_actor_id === viewerActorId))
    const visible = isParticipant ? rows : rows.filter(row => row.status === 'accepted')
    const identities = await this.identities(visible.map(row => row.co_author_actor_id))
    return visible.flatMap(row => {
      const identity = identities.get(row.co_author_actor_id)
      return identity ? [this.toDto(row, identity)] : []
    })
  }

  /** The caller's pending invitations, newest first. */
  async listMyInvitations(actorId: string): Promise<ArticleCoAuthorInvitationDto[]> {
    const rows = await this.db
      .selectFrom('greenfield_article_co_authors as coauthor')
      .innerJoin('posts', 'posts.id', 'coauthor.post_id')
      .innerJoin('greenfield_post_articles as article', 'article.post_id', 'coauthor.post_id')
      .select([
        'coauthor.post_id as post_id',
        'coauthor.created_at as invited_at',
        'posts.author_actor_id as owner_actor_id',
        'article.title as article_title',
      ])
      .where('coauthor.co_author_actor_id', '=', actorId)
      .where('coauthor.status', '=', 'invited')
      .where('posts.deleted_at', 'is', null)
      .orderBy('coauthor.created_at', 'desc')
      .execute()
    const identities = await this.identities(rows.map(row => row.owner_actor_id))
    return rows.flatMap(row => {
      const owner = identities.get(row.owner_actor_id)
      return owner
        ? [{postId: row.post_id, articleTitle: row.article_title, owner, invitedAt: row.invited_at.toISOString()}]
        : []
    })
  }

  async invite(
    actorId: string,
    postId: string,
    input: {handle?: unknown},
  ): Promise<ArticleCoAuthorDto> {
    const post = await this.articlePost(postId)
    if (post.author_actor_id !== actorId) {
      throw domainError('FORBIDDEN', 'Only the article owner can invite co-authors')
    }
    const handle = typeof input?.handle === 'string' ? input.handle.trim().replace(/^@/, '') : ''
    if (!handle) throw domainError('VALIDATION_FAILED', 'A co-author handle is required')
    const invitee = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'handle', 'display_name', 'avatar_url'])
      .where(sql`lower(handle)`, '=', handle.toLowerCase())
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!invitee) throw domainError('NOT_FOUND', 'No profile exists for that handle')
    if (invitee.actor_id === post.author_actor_id) {
      throw domainError('VALIDATION_FAILED', 'The article owner is already its author')
    }
    const now = new Date()
    return this.db.transaction().execute(async trx => {
      // A new invitation has no row to lock. Serialize the count and
      // insert on the parent, including concurrent invites to different people.
      const owner = await trx.selectFrom('posts').select('author_actor_id')
        .where('id', '=', postId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (owner?.author_actor_id !== actorId) throw domainError('NOT_FOUND', 'Article not found')
      const existing = await trx
        .selectFrom('greenfield_article_co_authors')
        .selectAll()
        .where('post_id', '=', postId)
        .where('co_author_actor_id', '=', invitee.actor_id)
        .forUpdate()
        .executeTakeFirst()
      if (existing?.status === 'invited') throw domainError('CONFLICT', 'That person has already been invited')
      if (existing?.status === 'accepted') throw domainError('CONFLICT', 'That person is already a co-author')
      const counted = await trx
        .selectFrom('greenfield_article_co_authors')
        .select(({fn}) => fn.countAll<number>().as('count'))
        .where('post_id', '=', postId)
        .where('status', 'in', ['invited', 'accepted'])
        .executeTakeFirstOrThrow()
      if (Number(counted.count) >= MAX_ARTICLE_CO_AUTHORS) {
        throw domainError('CONFLICT', `An article can have at most ${MAX_ARTICLE_CO_AUTHORS} co-authors`)
      }
      if (existing) {
        // Re-inviting someone who declined revives the same row.
        const updated = await trx
          .updateTable('greenfield_article_co_authors')
          .set({status: 'invited', invited_by_actor_id: actorId, responded_at: null, updated_at: now})
          .where('post_id', '=', postId)
          .where('co_author_actor_id', '=', invitee.actor_id)
          .returningAll()
          .executeTakeFirstOrThrow()
        return this.toDto(updated, this.identityOf(invitee))
      }
      const inserted = await trx
        .insertInto('greenfield_article_co_authors')
        .values({
          post_id: postId,
          co_author_actor_id: invitee.actor_id,
          invited_by_actor_id: actorId,
          status: 'invited',
          created_at: now,
          updated_at: now,
          responded_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      return this.toDto(inserted, this.identityOf(invitee))
    })
  }

  /** The invitee accepts or declines their own invitation. */
  async respond(actorId: string, postId: string, action: 'accept' | 'decline'): Promise<ArticleCoAuthorDto> {
    await this.articlePost(postId)
    const row = await this.db
      .selectFrom('greenfield_article_co_authors')
      .selectAll()
      .where('post_id', '=', postId)
      .where('co_author_actor_id', '=', actorId)
      .executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'No co-author invitation exists for this article')
    const target: ArticleCoAuthorStatus = action === 'accept' ? 'accepted' : 'declined'
    if (row.status === target) {
      const identity = (await this.identities([actorId])).get(actorId)
      if (!identity) throw domainError('NOT_FOUND', 'Co-author profile not found')
      return this.toDto(row, identity)
    }
    if (row.status !== 'invited') {
      throw domainError(
        'CONFLICT',
        action === 'accept'
          ? 'This invitation was declined; the owner must invite you again'
          : 'You are already a co-author; remove yourself to leave',
      )
    }
    const now = new Date()
    const updated = await this.db
      .updateTable('greenfield_article_co_authors')
      .set({status: target, responded_at: now, updated_at: now})
      .where('post_id', '=', postId)
      .where('co_author_actor_id', '=', actorId)
      .where('status', '=', 'invited')
      .returningAll()
      .executeTakeFirst()
    if (!updated) throw domainError('CONFLICT', 'The invitation changed while responding; try again')
    const identity = (await this.identities([actorId])).get(actorId)
    if (!identity) throw domainError('NOT_FOUND', 'Co-author profile not found')
    return this.toDto(updated, identity)
  }

  /**
   * Remove a co-author row. The owner can remove anyone; anyone else can
   * only remove themselves. Removal deletes the row, so edit rights and
   * the byline entry end immediately.
   */
  async remove(actorId: string, postId: string, targetActorId: string): Promise<void> {
    const post = await this.articlePost(postId)
    if (post.author_actor_id !== actorId && targetActorId !== actorId) {
      throw domainError('FORBIDDEN', 'Only the article owner can remove a co-author')
    }
    const deleted = await this.db
      .deleteFrom('greenfield_article_co_authors')
      .where('post_id', '=', postId)
      .where('co_author_actor_id', '=', targetActorId)
      .executeTakeFirst()
    if (Number(deleted.numDeletedRows ?? 0) !== 1) {
      throw domainError('NOT_FOUND', 'That person is not a co-author of this article')
    }
  }

  private async articlePost(postId: string): Promise<Database['posts']> {
    const post = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', postId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!post) throw domainError('NOT_FOUND', 'Post not found')
    if (post.kind !== 'article') {
      throw domainError('VALIDATION_FAILED', 'Only article posts have co-authors')
    }
    return post
  }

  private identityOf(profile: {actor_id: string; handle: string; display_name: string; avatar_url: string | null}): ArticleAuthorIdentityDto {
    return {
      actorId: profile.actor_id,
      handle: profile.handle,
      displayName: profile.display_name,
      avatarUrl: profile.avatar_url ?? undefined,
    }
  }

  private async identities(actorIds: string[]): Promise<Map<string, ArticleAuthorIdentityDto>> {
    const ids = [...new Set(actorIds.filter(Boolean))]
    const map = new Map<string, ArticleAuthorIdentityDto>()
    if (ids.length === 0) return map
    const rows = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'handle', 'display_name', 'avatar_url'])
      .where('actor_id', 'in', ids)
      .where('deleted_at', 'is', null)
      .execute()
    for (const row of rows) map.set(row.actor_id, this.identityOf(row))
    return map
  }

  private toDto(row: CoAuthorRow, identity: ArticleAuthorIdentityDto): ArticleCoAuthorDto {
    return {
      ...identity,
      postId: row.post_id,
      status: row.status,
      invitedByActorId: row.invited_by_actor_id,
      invitedAt: row.created_at.toISOString(),
      respondedAt: row.responded_at ? row.responded_at.toISOString() : null,
    }
  }
}
