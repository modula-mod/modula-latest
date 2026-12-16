/**
 * Thoughts: one short-lived, text-first personal thought per identity.
 *
 * A thought is its own domain. It is not a story (no required image or
 * video and no fixed 24-hour life), not a Focus/presence status, and not
 * a profile field. The server is the authority for the feeling catalogue,
 * durations, audiences and capability flags below.
 *
 * Music is deliberately absent from the write and read shapes: there is
 * no licensed music catalogue behind this API, so capabilities report
 * `music.enabled: false` instead of accepting a track the server cannot
 * honestly provide.
 */

export const THOUGHT_FEELING_IDS = [
  'calm',
  'happy',
  'grateful',
  'excited',
  'hopeful',
  'focused',
  'creative',
  'playful',
  'thoughtful',
  'quiet',
  'tired',
  'celebrating',
] as const

export type ThoughtFeelingId = (typeof THOUGHT_FEELING_IDS)[number]

export const THOUGHT_AUDIENCES = ['public', 'followers', 'close', 'private'] as const
export type ThoughtAudience = (typeof THOUGHT_AUDIENCES)[number]

export const THOUGHT_DURATIONS_SECONDS = [14_400, 86_400, 259_200] as const
export type ThoughtDurationSeconds = (typeof THOUGHT_DURATIONS_SECONDS)[number]

export const THOUGHT_TEXT_MAX_GRAPHEMES = 60
export const THOUGHT_EMOJI_MAX = 3
export const THOUGHT_DEFAULT_DURATION_SECONDS: ThoughtDurationSeconds = 86_400

export type ThoughtGif = {
  provider: 'giphy'
  id: string
  url: string
  previewUrl: string | null
  width: number | null
  height: number | null
  title: string | null
}

export type ThoughtOwnerDto = {
  actorId: string
  profileId: string
  handle: string
  displayName: string
  avatarUrl: string | null
}

export type ThoughtDto = {
  thoughtId: string
  owner: ThoughtOwnerDto
  text: string | null
  feelingId: ThoughtFeelingId | null
  emojis: string[]
  gif: ThoughtGif | null
  audience: ThoughtAudience
  createdAt: string
  editedAt: string | null
  expiresAt: string
  version: number
  isOwner: boolean
  /** The viewer's own reaction emoji, or null. */
  viewerReaction: string | null
  /** Reaction totals are owner-only; every other viewer receives null. */
  reactionCount: number | null
}

export type ThoughtCapabilities = {
  version: 1
  enabled: true
  textMaxGraphemes: 60
  emojiMax: 3
  durationsSeconds: ThoughtDurationSeconds[]
  defaultDurationSeconds: ThoughtDurationSeconds
  audiences: ThoughtAudience[]
  feelingIds: ThoughtFeelingId[]
  gif: {enabled: boolean; provider: 'giphy'}
  reactions: {enabled: true}
  replies: {enabled: boolean}
  music: {enabled: false}
}

/** Create or replace the caller's one live thought. */
export type PutThoughtInput = {
  text?: string | null
  feelingId?: ThoughtFeelingId | null
  emojis?: string[] | null
  gif?: ThoughtGif | null
  audience: ThoughtAudience
  durationSeconds?: ThoughtDurationSeconds
}

/**
 * Edit the current thought in place. An omitted field is preserved; an
 * explicit null clears text, feelingId, emojis or gif. Expiry moves only
 * when durationSeconds is sent.
 */
export type PatchThoughtInput = {
  thoughtId: string
  expectedVersion: number
  text?: string | null
  feelingId?: ThoughtFeelingId | null
  emojis?: string[] | null
  gif?: ThoughtGif | null
  audience?: ThoughtAudience
  durationSeconds?: ThoughtDurationSeconds
}

export type ThoughtReactionDto = ThoughtOwnerDto & {
  emoji: string
  reactedAt: string
}

export type ThoughtReplyInput = {
  text: string
  idempotencyKey: string
}

export type ThoughtReplyResult = {
  conversationId: string
  messageId: string
  created: boolean
  conversationCreated: boolean
}

/**
 * Context carried by a direct message sent as a thought reply. It holds
 * identifiers and times only, never a content snapshot: after the thought
 * expires, is deleted or becomes inaccessible, the message cannot leak
 * what it said.
 */
export type ThoughtMessageContext = {
  type: 'thought'
  thoughtId: string
  ownerActorId: string
  createdAt: string
  expiresAt: string
}
