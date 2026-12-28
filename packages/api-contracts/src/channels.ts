import type {PostPollOptionDto, PostPollResultsVisibility, PostPollStatus} from './posts.js'

/**
 * Broadcast channels (P4, migration 143). IG Broadcast Channels model:
 * a one-to-many creator channel. The owner posts announcements (text /
 * photo / video / voice-note messages, plus polls); followers react and
 * vote but cannot reply — there is no reply endpoint by design.
 *
 * Channel polls reuse the P6 post-poll shape (PostPollDto): 2-4 options
 * of at most 25 characters, open 5 minutes to 7 days, one vote per
 * actor, changeable when allowVoteChanges. A channel poll is attached to
 * a message (messageId), not a post.
 *
 * Acting identity: owner-side writes and reads accept X-Acting-Actor
 * (the post/comment resolver). Content (messages, polls) is the owner
 * or any live page Admin/Editor; creating a channel or editing its
 * metadata is the owner or an Admin; deleting the channel is the owning
 * account only. DTOs are unchanged — ownerActorId / authorActorId /
 * creatorActorId simply name the acting actor, and ownerHandle is that
 * identity's handle. Following, reacting and voting are
 * primary-identity actions: a non-primary X-Acting-Actor there is a
 * FORBIDDEN, never a silent primary write.
 */

/** Reaction types are the shared GREENFIELD_REACTION_TYPES set. */
export type BroadcastChannelReactionType =
  | 'like'
  | 'love'
  | 'laugh'
  | 'fire'
  | 'celebrate'
  | 'insightful'
  | 'support'
  | 'curious'

export type BroadcastChannelDto = {
  id: string
  title: string
  description: string
  icon: string | null
  ownerActorId: string
  ownerHandle: string | null
  followerCount: number
  messageCount: number
  followed: boolean
  owned: boolean
  /**
   * The viewer's per-channel notification preference (migration 193),
   * present only when the viewer follows the channel; null for
   * non-followers, the owner and anonymous viewers, so clients can render
   * the level/mute state without an extra call.
   */
  notificationPreference: BroadcastChannelNotificationPreference | null
  version: number
  createdAt: string
  updatedAt: string
}

/**
 * Per-follower channel notification preference (migration 193, stored on
 * the follows row). `level` decides which announcements notify:
 * 'all' — every announcement; 'highlights' — only pinned, poll or media
 * (photo/video/voice) announcements, never plain text; 'none' — never.
 * `muted` is the channel mute state: it suppresses ALL notifications
 * while set, whatever the level, and unmuting restores the level — which
 * is why mute is a separate flag and not folded into level 'none'.
 */
export type BroadcastChannelNotificationLevel = 'all' | 'highlights' | 'none'

export type BroadcastChannelNotificationPreference = {
  channelId: string
  level: BroadcastChannelNotificationLevel
  muted: boolean
}

export type BroadcastChannelFollowState = {
  channelId: string
  followed: boolean
  followerCount: number
  /** The viewer's notification preference when following; null when not following. */
  notificationPreference: BroadcastChannelNotificationPreference | null
}

export type BroadcastChannelMediaDto = {
  kind: 'photo' | 'video' | 'voice'
  url: string
  mimeType: string | null
  durationSeconds: number | null
}

/**
 * A channel poll. `messageId` is the message the poll is attached to;
 * `question` is null unless the owner supplied one (at most 200
 * characters). Vote counts are null while the results are hidden from
 * the viewer (resultsVisibility / closed rules) — same as PostPollDto.
 */
export type BroadcastChannelPollDto = {
  id: string
  channelId: string
  messageId: string
  creatorActorId: string
  question: string | null
  options: PostPollOptionDto[]
  closesAt: string
  allowVoteChanges: boolean
  resultsVisibility: PostPollResultsVisibility
  status: PostPollStatus
  closed: boolean
  viewerOptionId: string | null
  totalVotes: number | null
  version: number
  createdAt: string
  updatedAt: string
}

export type BroadcastChannelReactionSummary = {
  total: number
  viewerReaction: BroadcastChannelReactionType | null
  byType: Partial<Record<BroadcastChannelReactionType, number>>
}

/**
 * A channel message. `kind` is 'poll' when a poll is attached (derived,
 * not stored — the stored kind is the media kind). `text` is the message
 * text for a text message, or an optional caption for a media message.
 * `reactions` is the summary for the message; `poll` is null unless a
 * poll is attached. `viewCount` is the announcement view count
 * (migration 192): owner-only — it is populated only when the viewer is
 * the message author (the channel owner) and is null for every other
 * reader, the channel-poll totalVotes hiding precedent. The native UI
 * shows the count to the owner only, and the API enforces that here.
 * `pinnedAt` is the pin timestamp (migration 191) or
 * null: at most one announcement per channel is pinned, pinning another
 * announcement replaces the pin, and the message list returns the
 * pinned announcement first, then the rest newest-first. Pin and unpin
 * are owner manage actions:
 * POST / DELETE /v1/channels/:channelId/messages/:messageId/pin.
 */
export type BroadcastChannelMessageDto = {
  id: string
  channelId: string
  authorActorId: string
  kind: 'text' | 'photo' | 'video' | 'voice' | 'poll'
  text: string | null
  media: BroadcastChannelMediaDto | null
  poll: BroadcastChannelPollDto | null
  reactions: BroadcastChannelReactionSummary
  viewCount: number | null
  pinnedAt: string | null
  version: number
  createdAt: string
  updatedAt: string
}

/**
 * The result of recording a view of a channel announcement
 * (POST /v1/channels/:channelId/messages/:messageId/view, migration
 * 192). Views follow the story-views dedupe (migration 028): one count
 * per viewer — `counted` is true only when this call recorded the
 * viewer's first view; repeat views are idempotent and never
 * double-count. Only authenticated viewers are recorded; anonymous
 * reads of a public channel do not move the count. `viewCount` follows
 * the message DTO rule: populated only for the message author (the
 * channel owner), otherwise null.
 */
export type BroadcastChannelMessageViewState = {
  channelId: string
  messageId: string
  viewed: boolean
  counted: boolean
  viewCount: number | null
}
