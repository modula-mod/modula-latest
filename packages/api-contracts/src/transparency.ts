import type {CommunityDto, CommunityRole} from './communities.js'
import type {ModulaProfileDto} from './profiles.js'

/**
 * X-audit round 2 finds 419/422/423 (original Modula adaptations).
 *
 * 419: a community's About before joining. Description, created date and
 * join/posting policy already live on CommunityDto; this adds who
 * moderates and the community-authored rules as immutable versions, so a
 * moderation action or appeal can cite the exact text in force.
 * Broadcast channels are deliberately not given rules: they are one-way
 * (followers cannot post), and their DTO already shows description,
 * owner and created date before following.
 */
export type CommunityRuleDto = {title: string; body: string}

export type CommunityRuleVersionDto = {
  version: number
  rules: CommunityRuleDto[]
  authorActorId: string
  createdAt: string
}

export type CommunityAboutDto = {
  community: CommunityDto
  /** Active owner/admins/moderators, staff first. Public communities only for non-members; private communities stay invisible to non-members. */
  moderators: Array<{actorId: string; role: CommunityRole; profile: ModulaProfileDto}>
  /** Latest rule version, or null when the community has not written rules yet (never invented generic rules). */
  currentRules: CommunityRuleVersionDto | null
  /** Every earlier version, newest first, so rule changes are visible and citable. */
  ruleHistory: CommunityRuleVersionDto[]
}

/** 422: public-search relevance feedback. Private/E2EE entity types are rejected by the server. */
export type SearchRelevanceFeedbackInput = {
  query: string
  entityType: 'post' | 'profile' | 'module' | 'module-release'
  entityId: string
  relevant: boolean
}
