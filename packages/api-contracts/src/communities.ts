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

/**
 * One pending request to join an approval-policy community, as its
 * owners, administrators and moderators see it. The requester is the
 * minimal identity projection the follow-request queue already uses
 * (handle, display name, avatar): asking to join is what puts an
 * identity in this queue, and no wider identity fields are exposed.
 * `requestedAt` is when the current request was made, so a renewed
 * request after a decline carries its own time, not the first one.
 */
export type CommunityMembershipRequestDto = {
  communityId: string
  actorId: string
  requestedAt: string
  version: number
  requester: {
    handle: string
    displayName: string
    avatarUri: string | null
  }
}

export type CommunityMembershipRequestDecision = 'approved' | 'declined'

/**
 * A decision on the exact request the queue showed: `expectedVersion`
 * is that queue item's `version`, and it is required. Asking,
 * withdrawing or leaving, deciding, and even changing notification
 * preferences each move the membership version on by one, so a decision
 * settles only a request still pending at `expectedVersion`, and the
 * settled membership carries `expectedVersion + 1`. Replaying the same
 * decision returns that state unchanged, with no second audit or
 * event, only while the membership is still at `expectedVersion + 1`
 * in the decided status and that exact transition is the recorded
 * decision. Anything else is a conflict, never a guess: a renewed
 * request (so a stale or retried decline can never settle the new
 * ask), a withdrawal, a ban, the opposite decision, a membership that
 * was already active or left without that recorded decision, and a
 * membership that has moved on since it was decided. Reload the queue
 * and decide what is actually there. A missing or deleted requester
 * is not found, exactly as the queue hides them.
 */
export type CommunityMembershipRequestDecisionInput = {
  decision: CommunityMembershipRequestDecision
  expectedVersion: number
}

/**
 * The membership a decision leaves behind. Approval makes the
 * requester an active member; a decline returns them to not being a
 * member, and they may ask again. `version` is the decided request's
 * version plus one; see the decision input for when a replay returns
 * this same state and when it conflicts instead.
 */
export type CommunityMembershipRequestDecisionDto = {
  communityId: string
  actorId: string
  decision: CommunityMembershipRequestDecision
  status: 'active' | 'left'
  role: CommunityRole
  joinedAt: string | null
  version: number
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
