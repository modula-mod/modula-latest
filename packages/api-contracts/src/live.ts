/**
 * P1 LIVE streaming contracts (server/p1-live-streaming, migration 141).
 *
 * A live stream is an ephemeral realtime session, not a post and not a
 * Reel: scheduled -> live -> ended (or scheduled -> cancelled). The media
 * plane is a self-hosted LiveKit SFU; the API mints short-lived LiveKit
 * access tokens and never accepts one from a client. Gifts are NOT here —
 * POST /v1/live/streams/:id/gifts belongs to P2.
 */

export type LiveStreamStatus = 'scheduled' | 'live' | 'ended' | 'cancelled'

export type LiveChatMode = 'open' | 'slow' | 'followers' | 'off'

export type LiveHostDto = {
  actorId: string
  handle: string
  displayName: string
  avatarUrl: string | null
}

export type LiveStreamDto = {
  id: string
  host: LiveHostDto
  title: string
  status: LiveStreamStatus
  /** Only 'public' in v1; Close Friends Live comes later. */
  audience: 'public'
  scheduledFor: string | null
  startedAt: string | null
  endedAt: string | null
  /** Approximate by design: derived from recent heartbeats, never exact. */
  viewerCount: number
  peakViewers: number
  chatMode: LiveChatMode
  recordingUrl: string | null
  /** Set once the replay is published as a Reel (P7); null until then. */
  replayReelId: string | null
  createdAt: string
  updatedAt: string
  /** Viewer-relative context on the detail route; absent on list items. */
  isHost?: boolean
  isModerator?: boolean
  isMuted?: boolean
  isBanned?: boolean
}

export type LiveCapabilitiesDto = {
  enabled: boolean
  /** Minutes; the worker ends streams past this (4h, IG parity). */
  maxDurationMinutes: number
  /** Co-host cap (v1: host + 3 guests, IG parity). Co-hosts are v2. */
  maxCoHosts: number
  /** Follower threshold to go live (TikTok/IG norm: 1,000). */
  minFollowers: number
  /** Minimum age to go live. */
  minAge: number
  /** Per-room viewer cap (SFU fan-out bound; measured before raising). */
  maxViewers: number
  ingestModes: Array<'livekit'>
  /** LiveKit server URL (wss://…) or null when unconfigured. */
  livekitUrl: string | null
}

export type LiveTokenDto = {
  /** Short-lived LiveKit access token (HS256, minted server-side). */
  token: string
  url: string
  room: string
  identity: string
  role: 'publisher' | 'subscriber'
  expiresAt: string
}

export type LiveChatMessageDto = {
  id: string
  streamId: string
  actor: LiveHostDto
  body: string
  createdAt: string
}

export type LiveViewerDto = {
  actorId: string
  handle: string
  displayName: string
  avatarUrl: string | null
  isFollower: boolean
  joinedAt: string
}

export type LiveReactionTotalDto = {
  emoji: string
  count: number
}

export type LiveModeratorDto = {
  actorId: string
  handle: string
  displayName: string
  avatarUrl: string | null
  grantedBy: string
  grantedAt: string
}
