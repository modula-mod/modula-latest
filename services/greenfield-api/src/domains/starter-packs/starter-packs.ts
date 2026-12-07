import {randomUUID} from 'node:crypto'
import type {ModulaProfileDto} from '@modula/api-contracts'
import {moduleError} from '../../modules/module-errors.js'
import type {FeedDetailDto} from '../feeds/service.js'

/**
 * Shareable starter packs ("Onboarding" module, P11 — FEATURES.md §12).
 *
 * Bluesky/X model: a pack is a shareable list of up to 150 accounts plus
 * up to 3 custom feeds (P3). A new user taps once
 * (POST /v1/starter-packs/:packId/follow) and follows everyone in the
 * pack plus the feeds in it. GET /v1/starter-packs/:packId is the
 * shared-link target (auth-optional preview, like GET /v1/feeds/:feedId);
 * `shareUrl` is that URL under the public API origin, which is also what
 * a native QR code encodes.
 *
 * Members are actor ids — the same ids custom-feed `profiles` rules carry
 * (see ../feeds/custom-feeds.ts). They are format-checked at write time
 * only: an id may name an account that is deleted, private, or blocking
 * by resolve time, so resolve reports it as unavailable instead of
 * failing the whole pack, and follow-all skips it with a per-member
 * status. Feeds, by contrast, must be existing custom feeds at write
 * time (the service checks greenfield_custom_feeds); a built-in feed id
 * is rejected as unknown, and the FK cascades when a feed is deleted.
 *
 * Applying a pack is not undone by deleting it: the follows it created
 * are ordinary follows afterwards. There is no unfollow-all endpoint —
 * unfollowing people en masse is destructive and Bluesky's model has no
 * equivalent either.
 */

/** One member as the pack preview shows it. */
export type StarterPackMemberDto = {
  actorId: string
  /** The member's profile for this viewer; null when unavailable (deleted, or not visible to the viewer). */
  profile: ModulaProfileDto | null
  /** False when the member row exists but no profile can be shown to this viewer. */
  available: boolean
  /** The viewer already follows this member. */
  followed: boolean
  /** The viewer has a pending follow request to this member (private account). */
  pending: boolean
}

/** Full pack DTO (GET /v1/starter-packs/:packId, POST /v1/starter-packs). */
export type StarterPackDto = {
  id: string
  title: string
  description: string
  icon: string | null
  ownerAccountId: string
  ownerHandle: string | null
  members: StarterPackMemberDto[]
  feeds: FeedDetailDto[]
  memberCount: number
  feedCount: number
  /** How many accounts applied this pack (one-tap follow). */
  followerCount: number
  /** Whether the viewer applied this pack. */
  followed: boolean
  /** The shared-link target; also what a native QR code encodes. */
  shareUrl: string
  createdAt: string
  updatedAt: string
}

/** Light pack DTO for GET /v1/starter-packs (my packs) — counts, no member profiles. */
export type StarterPackSummaryDto = {
  id: string
  title: string
  description: string
  icon: string | null
  ownerAccountId: string
  ownerHandle: string | null
  memberCount: number
  feedCount: number
  followerCount: number
  followed: boolean
  shareUrl: string
  createdAt: string
  updatedAt: string
}

export type StarterPackMemberStatus =
  | 'followed'
  | 'pending'
  | 'already-following'
  | 'skipped-self'
  | 'skipped-blocked'
  | 'skipped-not-found'

export type StarterPackFollowMemberResult = {
  actorId: string
  handle: string | null
  status: StarterPackMemberStatus
}

export type StarterPackFollowFeedResult = {
  feedId: string
  title: string | null
  status: 'followed' | 'already-following'
}

/** POST /v1/starter-packs/:packId/follow result: one outcome per member and per feed. */
export type StarterPackFollowResult = {
  packId: string
  followed: true
  followerCount: number
  members: StarterPackFollowMemberResult[]
  feeds: StarterPackFollowFeedResult[]
  summary: {
    followed: number
    pending: number
    alreadyFollowing: number
    skipped: number
    feedsFollowed: number
    feedsAlreadyFollowing: number
  }
}

export const MAX_STARTER_PACKS_PER_ACCOUNT = 20
export const MAX_STARTER_PACK_MEMBERS = 150
export const MAX_STARTER_PACK_FEEDS = 3
export const MAX_STARTER_PACK_TITLE_LENGTH = 80
export const MAX_STARTER_PACK_DESCRIPTION_LENGTH = 280

/** Same actor-id shape custom feeds accept (see ../feeds/custom-feeds.ts). */
const ACTOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

function invalid(message: string): Error {
  return moduleError('VALIDATION_FAILED', message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Validate the create/update title + description + icon fields (same limits as custom feeds). */
export function validateStarterPackMeta(raw: unknown): {title: string; description: string; icon: string | null} {
  if (!isRecord(raw)) throw invalid('Pack fields must be an object')
  const title = raw.title
  if (typeof title !== 'string' || title.trim().length < 1 || title.trim().length > MAX_STARTER_PACK_TITLE_LENGTH) {
    throw invalid(`title must be 1..${MAX_STARTER_PACK_TITLE_LENGTH} characters`)
  }
  let description = ''
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.trim().length > MAX_STARTER_PACK_DESCRIPTION_LENGTH) {
      throw invalid(`description must be at most ${MAX_STARTER_PACK_DESCRIPTION_LENGTH} characters`)
    }
    description = raw.description.trim()
  }
  let icon: string | null = null
  if (raw.icon !== undefined && raw.icon !== null) {
    if (typeof raw.icon !== 'string' || raw.icon.trim().length < 1 || raw.icon.trim().length > 200) {
      throw invalid('icon must be a non-empty string of at most 200 characters')
    }
    icon = raw.icon.trim()
  }
  return {title: title.trim(), description, icon}
}

/**
 * Validate the member list: 1..150 actor ids, deduped in pack order.
 * Existence is NOT checked here — an id may name an account that is
 * deleted or private by resolve time (see the module docstring).
 */
export function validateStarterPackMembers(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STARTER_PACK_MEMBERS) {
    throw invalid(`members must be an array of 1..${MAX_STARTER_PACK_MEMBERS} actor ids`)
  }
  for (const entry of raw) {
    if (typeof entry !== 'string' || !ACTOR_ID_PATTERN.test(entry)) {
      throw invalid('members entries must be actor ids')
    }
  }
  return [...new Set(raw as string[])]
}

/**
 * Validate the feed list: 0..3 custom-feed ids, deduped in pack order.
 * Existence is checked by the service (feeds must be custom feeds).
 */
export function validateStarterPackFeeds(raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > MAX_STARTER_PACK_FEEDS) {
    throw invalid(`feeds must be an array of at most ${MAX_STARTER_PACK_FEEDS} feed ids`)
  }
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 200) {
      throw invalid('feeds entries must be non-empty strings of at most 200 characters')
    }
  }
  return [...new Set(raw as string[])]
}

/** New starter-pack id. Plain UUID: pack ids never collide with feed slugs or built-in ids. */
export function newStarterPackId(): string {
  return randomUUID()
}
