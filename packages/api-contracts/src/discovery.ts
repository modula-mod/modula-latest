import type {ModulaProfileDto} from './profiles.js'
import type {PostMediaDto, SocialPostDto} from './posts.js'

export type TrendingTopicDto = {
  id: string
  label: string
  postCount: number
  /** Decayed ranking score; higher trends first. */
  score?: number
  /** What the score measures: 'engagement' until real post-view data exists, then 'views'. */
  rankBasis?: 'engagement' | 'views'
}

export type FeaturedModuleDto = Record<string, unknown>

export type ReelItemDto = {
  id: string
  author: ModulaProfileDto
  caption: string
  source: string
  colour: string
  liked: boolean
  likeCount: number
  replyCount: number
  /** Reels are a presentation of canonical video posts, not a second post domain. */
  post?: SocialPostDto
  /** Present only while an active Trial Reel is running on this reel (P7). */
  trial?: {status: 'trial', endsAt: string}
  /**
   * Present when this reel is a Duet / Stitch / Remix of another reel (P7)
   * AND that source is still a public, undeleted post (find 427: a deleted
   * or no-longer-public source stops being named, so provenance never
   * leaks a post its creator withdrew). Stitch carries the exact reused
   * window so a client can link back to the original at that timestamp.
   */
  remixOf?: {
    sourceReelId: string
    kind: 'duet' | 'stitch' | 'remix'
    clipStartMs?: number
    clipEndMs?: number
  }
  /**
   * Reserved for P1 LIVE replays-as-Reels: the live stream this reel
   * replays (the stream carries replay_reel_id; P1 sets this field when
   * it publishes a replay as a reel). Absent until P1 lands.
   */
  replayOfLiveStreamId?: string
}

export type DiscoverResultDto = {
  suggestedProfiles: ModulaProfileDto[]
  trendingTopics: TrendingTopicDto[]
  featuredModules: FeaturedModuleDto[]
  media: PostMediaDto[]
  reels: ReelItemDto[]
}

/** "Your Algorithm" topic preference (P10): more / less / muted. */
export type TopicPreference = 'more' | 'less' | 'muted'

export type AlgorithmTopicControlDto = {
  tag: string
  preference: TopicPreference
  updatedAt: string
}

export type RelatedTagDto = {
  tag: string
  uses: number
}

/** Hashtag metadata for GET /v1/hashtags/:tag (P10). */
export type HashtagTimelineDto = {
  tag: string
  /** All-time count of public, non-deleted posts carrying the tag. */
  postCount: number
  followerCount: number
  followed: boolean
  relatedTags: RelatedTagDto[]
}

export type ExploreGridMediaDto = {
  id: string
  kind: 'image' | 'video'
  url?: string
  colour?: string
  aspectRatio?: number
  altText?: string
}

/** One Explore grid cell (P10): the post plus its first ready media block. */
export type ExploreGridCellDto = {
  kind: 'post'
  id: string
  media: ExploreGridMediaDto | null
  post: SocialPostDto
}

export type TopicFeedKind = 'hashtag' | 'local'

/**
 * Find 415: related posts for after a thread truly ends. Opt-in and
 * off by default; `enabled: false` carries no items and says nothing
 * about the source post. The basis names the whole mechanism - shared
 * hashtags inside a bounded newest-first candidate window, ordered by
 * shared-tag count then newest, no ads and no opaque score - so a
 * client label can be exactly as wide as the truth.
 */
export type RelatedPostsDto = {
  enabled: boolean
  sourcePostId: string
  basis: {
    kind: 'shared-hashtags'
    scope: 'public-feed-posts'
    candidateWindow: number
    ordering: 'shared-tag-count-then-newest'
    ads: false
  }
  items: Array<{
    post: SocialPostDto
    reasons: Array<{kind: 'shared-hashtags'; tags: string[]}>
  }>
}

/**
 * Find 855, honest slice: an identity's frequent public hashtags.
 * `chosen` is false because no chosen-topic store exists yet; these
 * are derived, never presented as subjects the person picked.
 * `postCount` counts distinct public, non-deleted posts only.
 */
export type IdentityTopicsDto = {
  handle: string
  basis: {kind: 'frequent-public-hashtags'; chosen: false; scope: 'public-non-deleted-posts'}
  items: Array<{
    tag: string
    /** Most recent casing the identity used, so #ModulaNative stays readable. */
    displayTag: string
    postCount: number
    lastUsedAt: string
  }>
}

/** One curated topic feed (P10): STEM / Local and later additions. */
export type TopicFeedDto = {
  slug: string
  title: string
  description: string
  icon: string | null
  kind: TopicFeedKind
  tags: string[]
  /** Local feeds need a location on the viewer's profile to resolve. */
  requiresLocation: boolean
  sortOrder: number
}
