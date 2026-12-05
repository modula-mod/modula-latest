/**
 * Pure audio-room policy (P5, X Spaces model). No I/O here so every rule
 * can be unit tested exhaustively.
 *
 * Speaking seats: host + co-hosts + speakers share 13 seats (X model).
 * Listeners are unlimited. A room is scheduled (optionally, up to 30 days
 * out) or created live, runs at most 4 hours (parity with the P1 live
 * decision), then ends. Recording is metadata-first: the API brackets a
 * recording and stores the uploaded object's key, never the audio bytes.
 */

/** Speaking seats shared by host + co-hosts + speakers (X Spaces: 13). */
export const AUDIO_ROOM_MAX_SPEAKERS = 13
/** Co-host seats (Threads Live Chats parity: 3). */
export const AUDIO_ROOM_MAX_CO_HOSTS = 3
export const AUDIO_ROOM_TITLE_MAX_LENGTH = 140
export const AUDIO_ROOM_DESCRIPTION_MAX_LENGTH = 500
/** A room may run at most 4 hours, like a P1 live stream. */
export const AUDIO_ROOM_MAX_DURATION_MS = 4 * 60 * 60 * 1000
/** Scheduling horizon: a room may be scheduled at most 30 days ahead. */
export const AUDIO_ROOM_MAX_SCHEDULE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000
/** A room that never starts is swept as stale after 24 hours past its slot. */
export const AUDIO_ROOM_SCHEDULED_STALE_MS = 24 * 60 * 60 * 1000
/** TURN media-credential requests per participant per rolling hour. */
export const AUDIO_ROOM_CREDENTIALS_PER_HOUR = 6
/** Reaction kinds a listener can send (free reactions; paid gifts are P2). */
export const AUDIO_ROOM_REACTION_KINDS = ['love', 'applause', 'fire', 'celebrate', 'thumbs_up', 'laugh'] as const
export type AudioRoomReactionKind = (typeof AUDIO_ROOM_REACTION_KINDS)[number]

export type AudioRoomStatus = 'scheduled' | 'live' | 'ended' | 'cancelled'
export type AudioRoomRole = 'host' | 'co_host' | 'speaker' | 'listener'
export type AudioRoomParticipantState = 'joined' | 'left' | 'removed'
export type AudioRoomInviteRole = 'co_host' | 'speaker'
export type AudioRoomInviteStatus = 'pending' | 'accepted' | 'declined' | 'revoked'
export type AudioRoomRecordingStatus = 'recording' | 'ready' | 'failed'

export const AUDIO_ROOM_TRANSITIONS: Readonly<Record<AudioRoomStatus, readonly AudioRoomStatus[]>> = {
  scheduled: ['live', 'cancelled'],
  live: ['ended'],
  ended: [],
  cancelled: [],
}

export function canTransition(from: AudioRoomStatus, to: AudioRoomStatus): boolean {
  return AUDIO_ROOM_TRANSITIONS[from].includes(to)
}

export function isTerminalRoomStatus(status: AudioRoomStatus): boolean {
  return status === 'ended' || status === 'cancelled'
}

export function isSpeakingRole(role: AudioRoomRole): boolean {
  return role === 'host' || role === 'co_host' || role === 'speaker'
}

export function isReactionKind(value: unknown): value is AudioRoomReactionKind {
  return typeof value === 'string' && (AUDIO_ROOM_REACTION_KINDS as readonly string[]).includes(value)
}

export function validateRoomTitle(value: unknown): string {
  if (typeof value !== 'string') throw new Error('title must be text')
  const title = value.normalize('NFKC').trim()
  if (!title || title.length > AUDIO_ROOM_TITLE_MAX_LENGTH) {
    throw new Error('title must contain 1-140 characters')
  }
  return title
}

export function validateRoomDescription(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw new Error('description must be text')
  const description = value.normalize('NFKC').trim()
  if (!description || description.length > AUDIO_ROOM_DESCRIPTION_MAX_LENGTH) {
    throw new Error('description must contain 1-500 characters')
  }
  return description
}

/** Parses an optional scheduledAt: must be in the future and within 30 days. */
export function parseScheduledAt(value: unknown, now = new Date()): Date | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw new Error('scheduledAt must be an ISO date-time')
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw new Error('scheduledAt must be an ISO date-time')
  if (parsed.getTime() <= now.getTime()) throw new Error('scheduledAt must be in the future')
  if (parsed.getTime() > now.getTime() + AUDIO_ROOM_MAX_SCHEDULE_AHEAD_MS) {
    throw new Error('scheduledAt must be within 30 days')
  }
  return parsed
}

export function validateClipRange(startMs: unknown, endMs: unknown, durationMs: number | null): {startMs: number; endMs: number} {
  if (typeof startMs !== 'number' || !Number.isInteger(startMs) || startMs < 0) {
    throw new Error('startMs must be a non-negative integer')
  }
  if (typeof endMs !== 'number' || !Number.isInteger(endMs) || endMs <= startMs) {
    throw new Error('endMs must be an integer greater than startMs')
  }
  if (durationMs !== null && endMs > durationMs) throw new Error('endMs must not exceed the recording duration')
  return {startMs, endMs}
}
