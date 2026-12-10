/**
 * Live audio rooms (P5, X Spaces model) — API contracts.
 *
 * Host + co-hosts + speakers share 13 speaking seats; listeners are
 * unlimited. A room is scheduled or live, can be recorded (metadata-first:
 * the API stores the uploaded object's key, never audio bytes) and clipped
 * into replayable windows over a ready recording.
 */

export type AudioRoomStatus = 'scheduled' | 'live' | 'ended' | 'cancelled'
export type AudioRoomRole = 'host' | 'co_host' | 'speaker' | 'listener'
export type AudioRoomParticipantState = 'joined' | 'left' | 'removed'
export type AudioRoomInviteRole = 'co_host' | 'speaker'
export type AudioRoomInviteStatus = 'pending' | 'accepted' | 'declined' | 'revoked'
export type AudioRoomReactionKind = 'love' | 'applause' | 'fire' | 'celebrate' | 'thumbs_up' | 'laugh'
export type AudioRoomRecordingStatus = 'recording' | 'ready' | 'failed'

export type AudioRoomParticipantDto = {
  id: string
  handle: string
  displayName: string
  avatarUrl: string | null
  role: AudioRoomRole
  state: AudioRoomParticipantState
  handRaised: boolean
  mutedByHost: boolean
  joinedAt: string | null
  leftAt: string | null
}

export type AudioRoomDto = {
  id: string
  title: string
  description: string | null
  status: AudioRoomStatus
  host: AudioRoomParticipantDto
  coHosts: AudioRoomParticipantDto[]
  speakers: AudioRoomParticipantDto[]
  speakerCount: number
  listenerCount: number
  scheduledAt: string | null
  startedAt: string | null
  endedAt: string | null
  recordingEnabled: boolean
  /** The viewer's own role in this room, null when not a participant. */
  viewerRole: AudioRoomRole | null
  version: number
  createdAt: string
  updatedAt: string
}

export type AudioRoomInviteDto = {
  id: string
  roomId: string
  actorId: string
  invitedByActorId: string
  role: AudioRoomInviteRole
  status: AudioRoomInviteStatus
  createdAt: string
  updatedAt: string
}

export type AudioRoomReactionSummaryDto = {
  roomId: string
  totals: Record<AudioRoomReactionKind, number>
  total: number
}

export type AudioRoomRecordingDto = {
  id: string
  roomId: string
  status: AudioRoomRecordingStatus
  storageKey: string | null
  durationMs: number | null
  sizeBytes: number | null
  startedAt: string
  endedAt: string | null
  createdAt: string
  updatedAt: string
}

export type AudioRoomClipDto = {
  id: string
  recordingId: string
  roomId: string
  creatorActorId: string
  title: string
  startMs: number
  endMs: number
  storageKey: string | null
  status: 'ready' | 'processing'
  createdAt: string
  updatedAt: string
}

export type AudioRoomCapabilitiesDto = {
  enabled: boolean
  maxSpeakers: number
  maxCoHosts: number
  maxDurationMs: number
  maxScheduleAheadMs: number
  reactionKinds: AudioRoomReactionKind[]
  recording: boolean
}
