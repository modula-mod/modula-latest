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
  moderators: Array<{actorId: string; role: CommunityRole; identity: ModulaProfileDto}>
  /** Latest rule version, or null when the community has not written rules yet (never invented generic rules). */
  currentRules: CommunityRuleVersionDto | null
  /** The latest earlier versions (bounded at 20), newest first, so rule changes are visible. Every version stays stored; About is not the archive. */
  ruleHistory: CommunityRuleVersionDto[]
  /** True when older rule versions exist beyond the bounded history. */
  ruleHistoryHasMore: boolean
}

/** 422: public-search relevance feedback, primary-identity only. The server verifies an active public search document for the entity (private, followers-only, E2EE and unknown ids are refused), caps new judgements at 20 per UTC day from a count-only ledger that clearing does not erase, and re-ranks the giver's relevance-sorted page by at most two places for any row. */
export type SearchRelevanceFeedbackInput = {
  query: string
  entityType: 'post' | 'profile' | 'module' | 'module-release'
  entityId: string
  relevant: boolean
}
