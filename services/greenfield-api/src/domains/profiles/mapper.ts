import type {Selectable} from 'kysely'
import type {ModulaProfileDto, ProfileLink, ProfileVisibility} from '@modula/api-contracts'
import type {Database} from '../../database/types.js'

type ProfileRow = Selectable<Database['profiles']>
type LinkRow = Database['profile_links']

function mapLink(row: LinkRow): ProfileLink {
  return {
    id: row.id,
    label: row.label,
    url: row.url,
    domain: row.domain,
    visibility: row.visibility as ProfileVisibility,
  }
}

/**
 * Who is looking, for the fields that carry their own visibility. The
 * default is a stranger: a caller that does not say gets public fields
 * only, never everything.
 */
export type ProfileFieldViewer = {isSelf: boolean; viewerFollows: boolean}

/**
 * One visibility-bearing field, judged the same way the repository judges
 * the identity itself (canView): public for anyone, followers/teams for a
 * follower, private for the owner alone. Unknown values fail closed.
 */
export function profileFieldVisible(visibility: string | null | undefined, viewer: ProfileFieldViewer): boolean {
  if (viewer.isSelf) return true
  if (visibility === 'public') return true
  if (visibility === 'followers' || visibility === 'teams') return viewer.viewerFollows
  return false
}

export function mapProfile(
  row: ProfileRow,
  links: LinkRow[],
  counts: {followers: number; following: number; posts: number; liveStreamId?: string | null},
  viewer: ProfileFieldViewer = {isSelf: false, viewerFollows: false},
): ModulaProfileDto {
  // Location and website used to ride in every payload whatever visibility
  // the owner chose, leaving clients to withhold the display. The payload
  // itself is the boundary now: a field the viewer may not see is absent,
  // in the identity read and in every post-author projection alike.
  const website =
    row.website_url && row.website_label && row.website_domain && row.website_visibility && profileFieldVisible(row.website_visibility, viewer)
      ? {
          id: `link-website-${row.id}`,
          label: row.website_label,
          url: row.website_url,
          domain: row.website_domain,
          visibility: row.website_visibility as ProfileVisibility,
        }
      : undefined

  return {
    id: row.id,
    actorId: row.actor_id,
    handle: row.handle,
    displayName: row.display_name,
    kind: row.kind,
    avatarUri: row.avatar_url ?? undefined,
    coverUri: row.cover_url ?? undefined,
    coverColour: row.cover_colour ?? undefined,
    bio: row.bio,
    pronouns: row.pronouns ?? undefined,
    location:
      row.location_label && row.location_visibility && profileFieldVisible(row.location_visibility, viewer)
        ? {label: row.location_label, visibility: row.location_visibility as ProfileVisibility}
        : undefined,
    website,
    followerCount: counts.followers,
    followingCount: counts.following,
    moduleCount: row.module_count,
    postCount: counts.posts,
    joinedAt: row.joined_at.toISOString(),
    focusStatus: {
      id: row.focus_status_id,
      label: row.focus_status_label,
      message: row.focus_status_message,
      updatedAt: row.focus_status_updated_at.toISOString(),
    },
    identityClaims: Array.isArray(row.identity_claims)
      ? (row.identity_claims as Array<Record<string, unknown>>)
      : [],
    // The repository already narrows the links query; this is the same rule
    // at the boundary, so a widened query can never leak a private link.
    links: links.filter(link => profileFieldVisible(link.visibility, viewer)).map(mapLink),
    featuredModuleIds: Array.isArray(row.featured_module_ids) ? row.featured_module_ids : [],
    visibility: row.visibility as ProfileVisibility,
    isFollowing: false,
    followsViewer: false,
    version: row.version,
    liveStreamId: counts.liveStreamId ?? null,
  }
}
