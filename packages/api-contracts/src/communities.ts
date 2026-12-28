import type {ModulaProfileDto} from './profiles.js'
import type {CreatePostContentInput, CreatePostMediaInput, SocialPostDto} from './posts.js'

export type CommunityVisibility = 'public' | 'private'
export type CommunityMembershipPolicy = 'open' | 'approval'
export type CommunityPostingPolicy = 'members' | 'moderators'
export type CommunityRole = 'owner' | 'admin' | 'moderator' | 'member' | 'restricted'
export type CommunityMembershipStatus = 'active' | 'pending' | 'banned' | 'left'
export type CommunityViewerMembership = 'none' | 'pending' | 'active' | 'banned'

export type CommunityArtworkDto = {
  iconAttachmentId: string | null
  iconUrl: string | null
  coverAttachmentId: string | null
  coverUrl: string | null
}

export type CommunitySummaryDto = {
  id: string
  slug: string
  name: string
  description: string
  category: string
  visibility: CommunityVisibility
  discoverable: boolean
  featured: boolean
  memberCount: number
  membership: CommunityViewerMembership
  viewerRole: CommunityRole | null
  recentActivityAt: string
  artwork: CommunityArtworkDto
  version: number
}

export type CommunityDto = CommunitySummaryDto & {
  ownerActorId: string
  membershipPolicy: CommunityMembershipPolicy
  postingPolicy: CommunityPostingPolicy
  createdAt: string
  updatedAt: string
}

export type CommunityMemberDto = {
  communityId: string
  actorId: string
  role: CommunityRole
  status: CommunityMembershipStatus
  joinedAt: string | null
  profile: ModulaProfileDto
}

export type CommunitySettingsDto = {
  communityId: string
  canManage: boolean
  membershipPolicy: CommunityMembershipPolicy
  postingPolicy: CommunityPostingPolicy
  inviteLinksEnabled: boolean
  allowAttachments: boolean
  reactionsEnabled: boolean
  featuredPostsEnabled: boolean
  blockedWords: string[] | null
  notificationPreferences: {
    notifyMentions: boolean
    weeklyDigest: boolean
    eventReminders: boolean
  }
  version: number
  updatedAt: string
}

export type CommunityPostDto = {
  communityId: string
  moderationState: 'visible' | 'hidden' | 'removed'
  featuredAt: string | null
  post: SocialPostDto
}

export type CreateCommunityPostInput = {
  text: string
  media?: CreatePostMediaInput[]
  content?: CreatePostContentInput[]
  idempotencyKey?: string
}

export type CommunityPostPreflightIssue = {
  code: 'membership-required' | 'posting-restricted' | 'empty-post' | 'text-too-long' | 'attachments-disabled' | 'too-many-attachments' | 'blocked-word'
  field: 'membership' | 'text' | 'attachments'
  message: string
}

/**
 * Find 839: composer guidance evaluated by the server against the same
 * community rules post creation enforces, without storing the draft.
 * A clean preflight is not a promise: creation re-evaluates everything,
 * and settingsVersion names the rules that were checked.
 */
export type CommunityPostPreflightDto = {
  communityId: string
  canPost: boolean
  issues: CommunityPostPreflightIssue[]
  settingsVersion: number
  draftStored: false
}

export type CommunityEventResponse = 'going' | 'interested'
export type CommunityEventStatus = 'scheduled' | 'cancelled'
export type CommunityEventLocationType = 'online' | 'inPerson' | 'tba'

export type CommunityEventDto = {
  id: string
  communityId: string
  creatorActorId: string
  title: string
  description: string
  startsAt: string
  endsAt: string
  timezone: string
  location: {
    type: CommunityEventLocationType
    name: string | null
    onlineUrl: string | null
  }
  coverAttachmentId: string | null
  coverUrl: string | null
  capacity: number | null
  status: CommunityEventStatus
  goingCount: number
  interestedCount: number
  viewerResponse: CommunityEventResponse | null
  version: number
  createdAt: string
  updatedAt: string
}

export type CommunityPollResultsVisibility = 'always' | 'afterVote' | 'afterClose'
export type CommunityPollStatus = 'open' | 'cancelled'

export type CommunityPollOptionDto = {
  id: string
  position: number
  text: string
  voteCount: number | null
}

export type CommunityPollDto = {
  id: string
  communityId: string
  creatorActorId: string
  question: string
  options: CommunityPollOptionDto[]
  closesAt: string
  allowVoteChanges: boolean
  resultsVisibility: CommunityPollResultsVisibility
  status: CommunityPollStatus
  closed: boolean
  viewerOptionId: string | null
  totalVotes: number | null
  version: number
  createdAt: string
  updatedAt: string
}

/**
 * Find 512 — a structure-only community blueprint, previewed before use.
 * This is a live, version-pinned read of the one community the caller
 * already owns or administers, not a saved or shareable template: no
 * template record, link, revocation or cross-account use exists, and the
 * DTO says so. Modula communities have no channels or custom roles in the
 * schema, so the structure is exactly the category, visibility, policies
 * and settings that do exist. Blocked words are counted, never listed in
 * the preview, and are copied only when creation asks for them explicitly.
 * Members, bans, posts, events, polls, files, artwork and secrets are
 * never part of a blueprint.
 */
export type CommunityBlueprintWarning =
  | 'public_visibility'
  | 'open_membership'
  | 'invite_links_enabled'
  | 'members_can_post'

export type CommunityBlueprintDto = {
  sourceCommunityId: string
  sourceVersion: number
  settingsVersion: number
  structure: {
    category: string
    visibility: CommunityVisibility
    discoverable: boolean
    membershipPolicy: CommunityMembershipPolicy
    postingPolicy: CommunityPostingPolicy
    inviteLinksEnabled: boolean
    allowAttachments: boolean
    reactionsEnabled: boolean
    featuredPostsEnabled: boolean
    blockedWordCount: number
  }
  warnings: CommunityBlueprintWarning[]
  excluded: Array<'members' | 'bans' | 'posts' | 'events' | 'polls' | 'files' | 'artwork' | 'secrets'>
  unavailable: {
    savedTemplates: true
    templateLinks: true
    revocation: true
    channelsAndCustomRoles: true
  }
}

/**
 * Find 677 — the organiser's door list for one real community event.
 * Only active, unrestricted members who responded "going" appear, with
 * the minimum needed to recognise them at the door (actor id, handle,
 * display name, when they responded); interested members, people who
 * left or were banned, contact details and the event location are not
 * in it. `validUntil` is the event end, so an offline copy has an
 * honest expiry. There is no check-in, QR, device authorisation or
 * reconciliation storage yet, and `checkIn.available` says so rather
 * than implying attendance was recorded.
 */
export type CommunityEventDoorListDto = {
  communityId: string
  eventId: string
  eventStatus: CommunityEventStatus
  startsAt: string
  endsAt: string
  timezone: string
  capacity: number | null
  goingCount: number
  generatedAt: string
  validUntil: string
  attendees: Array<{
    actorId: string
    handle: string
    displayName: string
    respondedAt: string
  }>
  nextCursor: string | null
  checkIn: {available: false; reason: 'no_check_in_storage'}
}
