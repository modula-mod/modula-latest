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
  /** Present when this reel is a Duet / Stitch / Remix of another reel (P7). */
  remixOf?: {sourceReelId: string, kind: 'duet' | 'stitch' | 'remix'}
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
