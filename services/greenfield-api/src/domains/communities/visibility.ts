import {sql} from 'kysely'

/**
 * The canonical community LIST visibility rule, shared by every surface
 * that lists communities (CommunityService.list and the page-owned
 * communities section) so the boundary cannot drift between them.
 *
 * A list row is visible when the community is public AND discoverable, or
 * when the viewer holds an ACTIVE membership of it. That deliberately
 * excludes, for everyone else:
 *   - private communities (pending / banned / left memberships grant
 *     nothing), and
 *   - public but non-discoverable communities, which are reachable by
 *     direct link only (CommunityService.get) and must never surface in
 *     a list someone else controls.
 *
 * Query contract: the communities table is aliased `community` and the
 * viewer's own membership row is LEFT JOINed as `membership` (joined on
 * community_id and the viewer's actor_id), exactly as CommunityService.list
 * builds it. Callers still apply their own deleted_at and scoping filters.
 *
 * This is a leaf module on purpose: company-pages cannot import
 * communities/service.ts (it reaches company-pages again through
 * profiles/repository), so the predicate lives where both can use it.
 */
export function communityListVisibility() {
  return sql<boolean>`((community.visibility = 'public' AND community.discoverable = true) OR membership.status = 'active')`
}
