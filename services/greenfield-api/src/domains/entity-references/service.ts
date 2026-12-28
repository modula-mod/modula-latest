import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {GreenfieldPolicyEngine} from '../policy/index.js'

/**
 * Finds 680 / 681 / 696, server slice only.
 *
 * 680 (a deliberate NFC tap previews a real public thing before acting)
 * and 681 (a drag preview says what is moving; a drop target says what
 * it accepts) both need the same missing server piece: a typed entity
 * reference (kind + stable id, never private content) re-authorised at
 * the moment it is used, because a tag or a drag session can outlive the
 * visibility the client last saw. 696 needs a bounded value to carry its
 * range, unit and freshness, or not be presented as bounded at all.
 *
 * Scope, honestly: the kinds that already have a real server home and a
 * real destination today — posts, communities and community events, with
 * drop targets that exist (an owned saved-post collection, and saved
 * items). No identity preview (that surface is owned elsewhere), no Hub
 * product, board, composer or Holding Shelf target, and no client NFC,
 * drag or gauge UI in this slice. A target only ever claims to accept
 * what its existing write path accepts: collections and saved items take
 * posts here, and a collection additionally requires the post to be
 * currently saved, exactly as SavedCollectionService.addItem does.
 *
 * Privacy rules, all re-checked per request:
 *  - Tap preview is public-only: a public-audience post (still through
 *    the policy engine, so blocks and private authors apply), a public
 *    community (discoverable or not — a tap is a direct link, the same
 *    rule CommunityService.get uses), or an event of a public community.
 *  - Drag re-check is viewer-scoped: a post the viewer may read, or a
 *    community/event that is public or that the viewer is an active
 *    member of.
 *  - A community post hidden or removed by moderation, or in a community
 *    the viewer may not see, is not available.
 *  - Previews carry no post text, no event description, and never an
 *    event location name or meeting link (those stay member-only in the
 *    communities domain; a compact preview does not need them at all).
 *  - Missing and not-visible are indistinguishable: 404 for a preview,
 *    `not_available` with no preview in a drop check.
 *
 * 696: `boundedMeasure` is present only for an event with a real
 * capacity, and then carries the authoritative going count, the full
 * range, the unit and when it was read. An event without capacity, a
 * member count and a post count are unbounded and get no measure, so a
 * client can never draw a decorative ring around them from this payload.
 */

export const ENTITY_REFERENCE_KINDS = ['post', 'community', 'communityEvent'] as const
export type EntityReferenceKind = (typeof ENTITY_REFERENCE_KINDS)[number]

export const DROP_CHECK_MAX_ITEMS = 20

export type BoundedMeasure = {
  value: number
  minimum: number
  maximum: number
  unit: string
  asOf: string
}

export type EntityPreview = {
  kind: EntityReferenceKind
  id: string
  title: string
  subtitle: string | null
  /** Only for community events. */
  startsAt?: string
  endsAt?: string
  status?: 'scheduled' | 'cancelled'
  locationType?: 'online' | 'inPerson' | 'tba'
  communityId?: string
  boundedMeasure: BoundedMeasure | null
}

export type DropCheckTarget =
  | {kind: 'collection'; id: string}
  | {kind: 'saved'}

export type DropCheckItem = {
  kind: EntityReferenceKind
  id: string
  accepted: boolean
  reason: 'not_available' | 'unsupported_kind' | 'post_not_saved' | null
  preview: EntityPreview | null
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export function isEntityReferenceKind(value: unknown): value is EntityReferenceKind {
  return value === 'post' || value === 'community' || value === 'communityEvent'
}

type Mode = 'publicPreview' | 'viewer'

export class EntityReferenceService {
  private readonly policies: GreenfieldPolicyEngine

  constructor(private readonly db: ModulaDb) {
    this.policies = new GreenfieldPolicyEngine(db)
  }

  /** Find 680: preview one public reference before acting on it. */
  async preview(actorId: string, kind: EntityReferenceKind, id: string): Promise<EntityPreview> {
    if (!isEntityReferenceKind(kind)) fail('VALIDATION_FAILED', 'Unknown entity kind')
    const preview = await this.resolve(actorId, kind, id, 'publicPreview')
    if (!preview) fail('NOT_FOUND', 'Entity not found')
    return preview
  }

  /**
   * Find 681: re-authorise every dragged reference against one real
   * target. Read-only — accepting here performs no save or collection
   * write; the existing write paths still decide when the drop lands.
   */
  async dropCheck(
    actorId: string,
    items: {kind: EntityReferenceKind; id: string}[],
    target: DropCheckTarget,
  ): Promise<{target: {kind: string; id: string | null; accepts: EntityReferenceKind[]}; items: DropCheckItem[]; acceptedCount: number}> {
    if (!Array.isArray(items) || items.length === 0 || items.length > DROP_CHECK_MAX_ITEMS) {
      fail('VALIDATION_FAILED', `items must contain 1-${DROP_CHECK_MAX_ITEMS} references`)
    }
    if (target?.kind !== 'collection' && target?.kind !== 'saved') {
      fail('VALIDATION_FAILED', 'Unknown drop target')
    }
    if (target.kind === 'collection') {
      const owned = await this.db.selectFrom('greenfield_saved_collections').select('collection_id')
        .where('collection_id', '=', target.id).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (!owned) fail('NOT_FOUND', 'Collection not found')
    }
    const seen = new Set<string>()
    const unique = items.filter(item => {
      if (!isEntityReferenceKind(item?.kind) || typeof item?.id !== 'string' || !item.id) {
        fail('VALIDATION_FAILED', 'Each item needs a known kind and an id')
      }
      const key = `${item.kind}:${item.id}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

    const checked: DropCheckItem[] = []
    for (const item of unique) {
      const preview = await this.resolve(actorId, item.kind, item.id, 'viewer')
      if (!preview) {
        checked.push({kind: item.kind, id: item.id, accepted: false, reason: 'not_available', preview: null})
        continue
      }
      if (item.kind !== 'post') {
        checked.push({kind: item.kind, id: item.id, accepted: false, reason: 'unsupported_kind', preview})
        continue
      }
      if (target.kind === 'collection') {
        const save = await this.db.selectFrom('post_saves').select('id')
          .where('actor_id', '=', actorId).where('post_id', '=', item.id)
          .where('deleted_at', 'is', null).executeTakeFirst()
        if (!save) {
          checked.push({kind: item.kind, id: item.id, accepted: false, reason: 'post_not_saved', preview})
          continue
        }
      }
      checked.push({kind: item.kind, id: item.id, accepted: true, reason: null, preview})
    }
    return {
      target: {kind: target.kind, id: target.kind === 'collection' ? target.id : null, accepts: ['post']},
      items: checked,
      acceptedCount: checked.filter(item => item.accepted).length,
    }
  }

  private async resolve(actorId: string, kind: EntityReferenceKind, id: string, mode: Mode): Promise<EntityPreview | null> {
    if (kind === 'post') return this.postPreview(actorId, id, mode)
    if (kind === 'community') return this.communityPreview(actorId, id, mode)
    return this.eventPreview(actorId, id, mode)
  }

  /** Public, or (viewer mode only) an active membership. */
  private async communityVisible(actorId: string, communityId: string, mode: Mode) {
    const community = await this.db.selectFrom('greenfield_communities').selectAll()
      .where('community_id', '=', communityId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!community) return null
    if (community.visibility === 'public') return community
    if (mode === 'publicPreview') return null
    const membership = await this.db.selectFrom('greenfield_community_memberships').select('status')
      .where('community_id', '=', communityId).where('actor_id', '=', actorId).executeTakeFirst()
    return membership?.status === 'active' ? community : null
  }

  private async postPreview(actorId: string, id: string, mode: Mode): Promise<EntityPreview | null> {
    const post = await this.db.selectFrom('posts')
      .select(['id', 'author_actor_id', 'audience', 'community_id', 'community_moderation_state', 'created_at'])
      .where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst()
    if (!post) return null
    if (mode === 'publicPreview' && post.audience !== 'public') return null
    if (post.community_moderation_state === 'hidden' || post.community_moderation_state === 'removed') return null
    if (post.community_id && !(await this.communityVisible(actorId, post.community_id, mode))) return null
    const decision = await this.policies.evaluateAndAudit({
      actorId,
      action: 'post.read',
      resource: {type: 'post', id, ownerActorId: post.author_actor_id, visibility: post.audience},
    })
    if (!decision.allowed) return null
    const author = await this.db.selectFrom('profiles').select(['display_name', 'handle'])
      .where('actor_id', '=', post.author_actor_id).executeTakeFirst()
    return {
      kind: 'post',
      id: post.id,
      title: author ? `Post by ${author.display_name}` : 'Post',
      subtitle: author ? `@${author.handle}` : null,
      boundedMeasure: null,
    }
  }

  private async communityPreview(actorId: string, id: string, mode: Mode): Promise<EntityPreview | null> {
    const community = await this.communityVisible(actorId, id, mode)
    if (!community) return null
    return {
      kind: 'community',
      id: community.community_id,
      title: community.name,
      subtitle: community.category,
      boundedMeasure: null,
    }
  }

  private async eventPreview(actorId: string, id: string, mode: Mode): Promise<EntityPreview | null> {
    const event = await this.db.selectFrom('greenfield_community_events').selectAll()
      .where('event_id', '=', id).where('deleted_at', 'is', null).executeTakeFirst()
    if (!event) return null
    const community = await this.communityVisible(actorId, event.community_id, mode)
    if (!community) return null
    let boundedMeasure: BoundedMeasure | null = null
    if (event.capacity !== null) {
      const asOf = new Date()
      const going = await this.db.selectFrom('greenfield_community_event_responses')
        .select(sql<number>`count(*)::int`.as('count'))
        .where('event_id', '=', id).where('response', '=', 'going').executeTakeFirstOrThrow()
      boundedMeasure = {
        value: Number(going.count),
        minimum: 0,
        maximum: event.capacity,
        unit: 'people going',
        asOf: asOf.toISOString(),
      }
    }
    return {
      kind: 'communityEvent',
      id: event.event_id,
      title: event.title,
      subtitle: community.name,
      startsAt: event.starts_at.toISOString(),
      endsAt: event.ends_at.toISOString(),
      status: event.status,
      locationType: event.location_type,
      communityId: event.community_id,
      boundedMeasure,
    }
  }
}
