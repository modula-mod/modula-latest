import type {LiveChatMode, LiveStreamStatus} from '../../database/types.js'

/**
 * Pure live policy: the state machine, eligibility, rate limits, chat rules
 * and reaction rules. No I/O here so every rule can be unit tested
 * exhaustively (same shape as domains/calls/policy.ts).
 *
 * Decisions (P1 programme, Andrei's go-ahead): self-hosted LiveKit SFU
 * ingest, 18+ to go live, 1,000-follower threshold, 4h max duration, free
 * reactions first (gifts settle through P2's ledger, not here).
 */

// ---- lifecycle ------------------------------------------------------------

/** The canonical transition table. Terminal states have no exits. */
export const LIVE_TRANSITIONS: Readonly<Record<LiveStreamStatus, readonly LiveStreamStatus[]>> = {
  scheduled: ['live', 'cancelled'],
  live: ['ended'],
  ended: [],
  cancelled: [],
}

export const TERMINAL_LIVE_STATES: readonly LiveStreamStatus[] = ['ended', 'cancelled']

export function isLiveTerminal(state: LiveStreamStatus): boolean {
  return TERMINAL_LIVE_STATES.includes(state)
}

export function canLiveTransition(from: LiveStreamStatus, to: LiveStreamStatus): boolean {
  return LIVE_TRANSITIONS[from].includes(to)
}

// ---- eligibility ----------------------------------------------------------

/** Minimum age to go live (TikTok/IG norm). Configurable; default 18. */
export const LIVE_MIN_AGE_DEFAULT = 18
/** Follower threshold to go live (TikTok/IG norm). Configurable; default 1,000. */
export const LIVE_MIN_FOLLOWERS_DEFAULT = 1000
/** Maximum live duration in minutes (IG parity). The worker ends over-long streams. */
export const LIVE_MAX_DURATION_MINUTES_DEFAULT = 240
/** Per-room viewer cap (SFU fan-out bound; measured before raising). */
export const LIVE_MAX_VIEWERS_DEFAULT = 500
/** Co-host cap (host + 3 guests, IG parity). Co-hosts are v2 — reserved, not built. */
export const LIVE_MAX_COHOSTS = 3

/**
 * Strict YYYY-MM-DD birthdate. Returns the date at UTC midnight, or null
 * when the value is not a real calendar date, is in the future, or is
 * impossibly old (> 120 years). A leap-day birthdate (Feb 29) is valid.
 */
export function parseBirthdate(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  const now = new Date()
  if (date.getTime() > now.getTime()) return null
  if (year < now.getUTCFullYear() - 120) return null
  return date
}

/**
 * A DATE column arrives from node-pg as local midnight, so `toISOString()`
 * (and the UTC getters) shift it by the server's DST offset — a June
 * birthdate read on a Europe/London host comes back as May 31 23:00Z.
 * Recover the stored calendar day at UTC midnight before comparing it
 * or feeding it to isAdult. Use at every DATE-column read boundary.
 */
export function utcDateFromDbDate(value: Date): Date {
  return new Date(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()))
}

/**
 * True when the birthdate makes the actor at least `minAge` at `now`.
 * The birthday itself counts: someone born 2008-12-04 is 18 on 2026-12-04.
 */
export function isAdult(birthdate: Date, now: Date, minAge: number): boolean {
  const birthdayThisYear = Date.UTC(now.getUTCFullYear(), birthdate.getUTCMonth(), birthdate.getUTCDate())
  const hadBirthday = now.getTime() >= birthdayThisYear
  const age = now.getUTCFullYear() - birthdate.getUTCFullYear() - (hadBirthday ? 0 : 1)
  return age >= minAge
}

// ---- rate limits (calls pattern: counts of recent rows, no extra tables) --

/** Max stream creates per account per rolling hour/day. */
export const LIVE_CREATE_PER_HOUR = 5
export const LIVE_CREATE_PER_DAY = 20
/** Max go-lives per account per rolling hour/day (bounds SFU cost). */
export const LIVE_GOLIVE_PER_HOUR = 5
export const LIVE_GOLIVE_PER_DAY = 20
// Token mints have no ledger in v1 (one HS256 sign per request; the global
// API rate limit applies). The publisher side is bounded by the go-live
// limits above; a mint budget lands with the token ledger if abuse shows up.

// ---- chat -----------------------------------------------------------------

/** Chat message bounds (text only in v1). */
export const LIVE_CHAT_MIN_LENGTH = 1
export const LIVE_CHAT_MAX_LENGTH = 500
/** Minimum gap between two chat messages from one viewer (2 s). */
export const LIVE_CHAT_MIN_INTERVAL_MS = 2_000
/** Slow mode: minimum gap between two chat messages from one viewer (10 s). */
export const LIVE_CHAT_SLOW_MODE_MS = 10_000
/** Chat history is readable while live and this long after the stream ends. */
export const LIVE_CHAT_RETENTION_AFTER_END_MS = 24 * 60 * 60_000
/** Max keywords on one stream's blocklist. */
export const LIVE_KEYWORD_FILTERS_MAX = 50
export const LIVE_KEYWORD_MAX_LENGTH = 64
/** Default timed-mute length (minutes); a mute never exceeds a day. */
export const LIVE_MUTE_DEFAULT_MINUTES = 10
export const LIVE_MUTE_MAX_MINUTES = 24 * 60
/** Stream title bounds. */
export const LIVE_TITLE_MIN_LENGTH = 1
export const LIVE_TITLE_MAX_LENGTH = 140
/** A scheduled stream must start at least this far in the future, and at most 90 days out (IG parity). */
export const LIVE_SCHEDULE_MIN_LEAD_MS = 60_000
export const LIVE_SCHEDULE_MAX_LEAD_MS = 90 * 24 * 60 * 60_000
/** A scheduled stream whose host never arrives is auto-cancelled this long after its time. */
export const LIVE_SCHEDULE_AUTO_CANCEL_MS = 15 * 60_000

/** Case-insensitive substring match against the host's keyword blocklist. */
export function matchesKeywordFilter(body: string, keywords: readonly string[]): string | null {
  const lower = body.toLowerCase()
  for (const keyword of keywords) {
    const needle = keyword.trim().toLowerCase()
    if (needle && lower.includes(needle)) return keyword
  }
  return null
}

/** Whether the sender may chat in this mode. `isFollower` is the sender following the host. */
export function mayChatInMode(mode: LiveChatMode, isHostOrMod: boolean, isFollower: boolean): boolean {
  if (isHostOrMod) return true
  if (mode === 'off') return false
  if (mode === 'followers') return isFollower
  return true
}

// ---- viewers --------------------------------------------------------------

/** Heartbeat cadence the client uses (30 s); a viewer counts while their last heartbeat is this fresh. */
export const LIVE_HEARTBEAT_MS = 30_000
export const LIVE_VIEWER_STALE_MS = 60_000
/** Minimum gap between two accepted heartbeats from one viewer (5 s). */
export const LIVE_HEARTBEAT_MIN_INTERVAL_MS = 5_000
/** Sampled viewer list size (never a full list at scale). */
export const LIVE_VIEWERS_SAMPLE = 20

// ---- reactions ------------------------------------------------------------

/** Free reactions (v1). Paid gifts land with P2; the gift endpoint is NOT in v1. */
export const LIVE_REACTION_EMOJIS = ['❤️', '🔥', '👏', '😂', '😮', '😢', '🎉'] as const
export type LiveReactionEmoji = (typeof LIVE_REACTION_EMOJIS)[number]

export function isAllowedReaction(emoji: unknown): emoji is LiveReactionEmoji {
  return typeof emoji === 'string' && (LIVE_REACTION_EMOJIS as readonly string[]).includes(emoji)
}

/** Minimum gap between two reactions from one viewer (500 ms). */
export const LIVE_REACTION_MIN_INTERVAL_MS = 500
/** Reactions aggregate into one burst event per second per stream+emoji. */
export const LIVE_REACTION_BURST_WINDOW_MS = 1_000

// ---- tokens ---------------------------------------------------------------

/** LiveKit access-token lifetime (matches the max stream duration). */
export const LIVE_TOKEN_TTL_MS = 4 * 60 * 60_000

/** LiveKit room name for a stream. The room is created on first join. */
export function roomNameFor(streamId: string): string {
  return `live-${streamId}`
}
