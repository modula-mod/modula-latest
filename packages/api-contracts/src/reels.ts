import type {ReelItemDto} from './discovery.js'

export type {ReelItemDto} from './discovery.js'

/**
 * P7 Reels completion (migration 145) DTOs.
 *
 * A Reel is a public video post (DiscoveryRepository listReels/getReel);
 * these DTOs are the completion layer on top of it: remixes
 * (Duet / Stitch / Remix), Series, templates, Trial Reels and retention
 * metrics. Replay-as-Reel is a P1 LIVE concern: when P1 publishes a live
 * replay as a reel it sets ReelItemDto.source to 'live-replay' and
 * replayOfLiveStreamId to the stream id; nothing here owns live tables.
 */

export type ReelRemixKind = 'duet' | 'stitch' | 'remix'
export type ReelRemixLayout = 'side-by-side' | 'react' | 'full'

export type ReelRemixDto = {
  id: string
  sourceReelId: string
  remixReelId: string
  kind: ReelRemixKind
  /** Duet: 'side-by-side' (default) or 'react'; Remix: 'full'; Stitch: 'full'. */
  layout: ReelRemixLayout
  /** Stitch only: reused clip window of the source, in milliseconds. */
  clipStartMs: number | null
  clipEndMs: number | null
  createdByActorId: string
  createdAt: string
  /** The remix reel itself, when it is still a visible public video post. */
  reel?: ReelItemDto
}

export type ReelRemixSettingsDto = {
  reelId: string
  allowDuet: boolean
  allowStitch: boolean
  allowRemix: boolean
  /** Null when no settings row exists yet (all allowed by default). */
  updatedAt: string | null
}

export type ReelSeriesDto = {
  id: string
  ownerActorId: string
  title: string
  description: string | null
  /** Reel ids in episode order. */
  reelIds: string[]
  /** The episodes hydrated as reels, in the same order. */
  items: ReelItemDto[]
  createdAt: string
  updatedAt: string
}

export type ReelTemplateDto = {
  id: string
  ownerActorId: string
  title: string
  description: string | null
  clipCount: number
  /** Per-clip durations in milliseconds; length equals clipCount, each 500-60000ms. */
  clipDurationsMs: number[]
  /** Native client shape: number of clips (same as clipCount). */
  slotCount: number
  /** Native client shape: total template duration in whole seconds (sum of clipDurationsMs). */
  suggestedDurationSeconds: number
  aspectRatio: '9:16' | '16:9' | '1:1' | '4:5'
  isPublic: boolean
  useCount: number
  createdAt: string
  updatedAt: string
}

export type ReelTrialStatus = 'trial' | 'promoted' | 'discarded'

export type ReelTrialDto = {
  reelId: string
  authorActorId: string
  status: ReelTrialStatus
  trialStartedAt: string
  trialEndsAt: string
  promotedAt: string | null
  discardedAt: string | null
  /** Retention snapshot for the trial so far (0 when no views yet). */
  views: number
  uniqueViewers: number
  avgWatchMs: number
  completionRate: number
  /** The trial reel itself, when it is still a visible public video post. */
  reel?: ReelItemDto
}

export type ReelRetentionBucketDto = {
  fromPct: number
  toPct: number
  /** Fraction of views whose watch ratio reached fromPct (0-1). */
  retainedPct: number
}

export type ReelRetentionDto = {
  reelId: string
  views: number
  /** Distinct signed-in viewers; anonymous views count in views, not here. */
  uniqueViewers: number
  avgWatchMs: number
  /** Fraction of views watched to the end (0-1). */
  completionRate: number
  retentionCurve: ReelRetentionBucketDto[]
}

export type ReelViewDto = {
  reelId: string
  watchMs: number
  durationMs: number
  completed: boolean
  recordedAt: string
}
