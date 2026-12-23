import type {ModulaDb} from '../../database/client.js'
import {toCursorPage} from '../../transport/pagination.js'
import {AuditRepository} from '../audit/repository.js'
import {PostRepository} from '../posts/repository.js'
import {ProfileRepository} from './repository.js'

/**
 * Find 1004: see my identity with public eyes, without impersonation.
 *
 * The one design rule is that there is no second visibility evaluator
 * here. A preview computed by its own rules drifts from the real reads
 * and then gives false assurance, which is worse than no preview. So
 * this calls the exact reads a signed-out visitor gets --
 * ProfileRepository.getByActorId(actor, null), the same canView and
 * DTO assembly behind GET /v1/profiles/:handle, and
 * PostRepository.listForHandle(handle, ..., null), the same query
 * behind GET /v1/profiles/:handle/posts -- and returns what they
 * return, bannered as a preview. If a field is in the anonymous DTO
 * today it is in the preview today, even when that is unwelcome news;
 * when the real read changes, the preview changes with it, in the
 * same commit, because it is the real read.
 *
 * Boundaries, stated in the response as well as here:
 * - Viewer class, never a person. Only 'anonymous' exists; there is
 *   no parameter naming a handle, an actor or a session, so this can
 *   never be pointed at somebody else or used to borrow their eyes.
 *   Other classes (a follower, a team member) are reported
 *   unavailable rather than approximated: approximating them would
 *   need exactly the second evaluator this refuses to build.
 * - Owner only. The identity previewed is the session's own actor;
 *   the route takes no target at all. Every preview is audited
 *   (viewer class and whether anything was visible, never content).
 * - Scope is the identity page and its posts. Search, embeds,
 *   followers/following, replies and likes lists apply their own
 *   read-time checks and are named as not previewed, so nobody reads
 *   "nothing here" as "nothing anywhere".
 * - Read only, no-store at the route. The only write is the audit row
 *   (and whatever tab materialisation the real profile read itself
 *   already performs for any visitor).
 * - Focus appears only when the anonymous DTO carries it, which is
 *   only when the identity itself is public. A private identity
 *   previews as nothing at all: no identity, no posts, no counts.
 *
 * Explanations name the stored setting beside each visible piece and
 * the place it is changed. They are derived from the owner's own row
 * and from presence in the anonymous DTO -- never from an assumption
 * about what the DTO ought to contain.
 */

export type PublicPreviewExplanation = {
  item: 'identity' | 'posts' | 'links' | 'location' | 'website' | 'focus' | 'likes' | 'tabs'
  visible: boolean
  /** The owner's stored setting that governs this, verbatim. */
  setting: string | null
  /** Where the owner changes it. A surface name, not a promise a client has built it. */
  changeAt: string
}

export class PublicIdentityPreviewService {
  private readonly profiles: ProfileRepository
  private readonly posts: PostRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.profiles = new ProfileRepository(db)
    this.posts = new PostRepository(db, publicApiUrl)
  }

  async preview(actorId: string, accountId: string | null, options: {limit: number; cursor: string | null; requestId?: string}) {
    const own = await this.db.selectFrom('profiles').selectAll()
      .where('actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!own) throw Object.assign(new Error('Identity not found'), {code: 'NOT_FOUND'})

    // The real signed-out reads, viewer null. Nothing below re-decides
    // visibility; it only labels what these returned.
    const identity = await this.profiles.getByActorId(actorId, null)
    const postRows = identity ? await this.posts.listForHandle(own.handle, options.limit, options.cursor, null) ?? [] : []
    const posts = toCursorPage(postRows, options.limit, item => `${item.createdAt}|${item.id}`)

    await new AuditRepository(this.db).append(
      'identity.public-preview',
      {viewerClass: 'anonymous', visible: Boolean(identity)},
      {type: 'profile', id: own.id, actorId},
      {accountId, requestId: options.requestId ?? null},
    )

    const explanations: PublicPreviewExplanation[] = [
      {item: 'identity', visible: Boolean(identity), setting: own.visibility, changeAt: 'identity visibility'},
      // listForHandle is public-audience only, for every viewer
      // including the owner, so the setting that governs a post here
      // is the audience chosen on that post.
      {item: 'posts', visible: posts.items.length > 0, setting: identity ? 'public audience posts only' : own.visibility, changeAt: 'audience on each post'},
      {item: 'links', visible: Boolean(identity?.links.length), setting: identity ? 'public links only' : null, changeAt: 'visibility on each link'},
      {item: 'location', visible: Boolean(identity?.location), setting: own.location_visibility, changeAt: 'location visibility'},
      {item: 'website', visible: Boolean(identity?.website), setting: own.website_visibility, changeAt: 'website visibility'},
      {item: 'focus', visible: Boolean(identity?.focusStatus), setting: own.visibility, changeAt: 'identity visibility'},
      {item: 'likes', visible: Boolean(identity?.likes), setting: own.public_likes ? 'public' : 'private', changeAt: 'public likes'},
      {item: 'tabs', visible: Boolean(identity?.tabs?.length), setting: identity ? 'tabs that are not hidden' : null, changeAt: 'identity tabs'},
    ]

    return {
      preview: true as const,
      readOnly: true as const,
      viewerClass: 'anonymous' as const,
      visible: Boolean(identity),
      identity,
      posts,
      explanations,
      scope: {
        previewed: ['identity page', 'identity posts'],
        // Real surfaces with their own read-time checks. Naming them
        // is the honesty: an empty preview is not a promise about
        // these.
        notPreviewed: ['search', 'embeds', 'followers', 'following', 'replies', 'likes list', 'stories', 'communities'],
        unavailableViewerClasses: ['non-connected account', 'follower', 'team member'],
      },
    }
  }
}
