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
}

export type DiscoverResultDto = {
  suggestedProfiles: ModulaProfileDto[]
  trendingTopics: TrendingTopicDto[]
  featuredModules: FeaturedModuleDto[]
  media: PostMediaDto[]
  reels: ReelItemDto[]
}
