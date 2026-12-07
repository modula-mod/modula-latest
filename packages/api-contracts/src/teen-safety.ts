/**
 * P17 Teen Accounts + Family Centre (TikTok Family Pairing / IG Teen
 * Accounts model). Policy values live in AppConfig.teenSafety; these
 * DTOs carry the policy's *effects*, never the date of birth itself.
 */

export type TeenAgeGroup = 'adult' | 'teen' | 'young-teen' | 'unknown'

/** Identity only — the Family Centre shows who someone is, not their full profile stats. */
export type FamilyProfileDto = {
  actorId: string
  handle: string
  displayName: string
  avatarUrl: string | null
}

/** Messaging rule in force for a teen. `followed-only`: DMs only from accounts the teen follows (plus linked parents). `parents-only`: DMs only from linked parents. `off`: no DMs at all. */
export type TeenMessagingMode = 'followed-only' | 'parents-only' | 'off'

export type TeenSafetyCapabilitiesDto = {
  enabled: boolean
  teenAge: number
  youngTeenAge: number
  defaultDailyScreenTimeMinutes: number
  quietHours: {start: number; end: number}
  maxParentsPerTeen: number
  /** What a linked parent can see in the Family Centre summary. */
  parentCanSee: string[]
  /** What a linked parent can never see. DM content is never exposed. */
  parentCannotSee: string[]
}

export type TeenAgeDto = {
  ageGroup: TeenAgeGroup
  dateOfBirthSet: boolean
  /** The owner's own date of birth (YYYY-MM-DD), returned only to the owner. Never present for anyone else. */
  dateOfBirth?: string | null
}

export type TeenSafetySettingsDto = {
  actorId: string
  ageGroup: TeenAgeGroup
  /** Effective daily screen-time limit in minutes (parent-set value, else the config default). */
  dailyScreenTimeMinutes: number
  /** True when a linked parent manages these limits (last writer was a parent). */
  limitsSetByParent: boolean
  quietHoursEnabled: boolean
  quietHoursStart: number
  quietHoursEnd: number
  quietHoursTimeZone: string | null
  /** True right now, in the teen's timezone when set, else UTC. */
  quietHoursActiveNow: boolean
  messagingMode: TeenMessagingMode
  sensitiveContentLimited: boolean
  downloadsEnabled: boolean
  allowPublicProfile: boolean
  allowPublicProfileGrantedByActorId: string | null
  updatedAt: string
}

export type UpdateTeenSafetySettingsInput = {
  dailyScreenTimeMinutes?: number | null
  quietHoursEnabled?: boolean
  quietHoursStart?: number
  quietHoursEnd?: number
  quietHoursTimeZone?: string | null
  messagingMode?: TeenMessagingMode
  sensitiveContentLimited?: boolean
  downloadsEnabled?: boolean
}

export type FamilyLinkStatus = 'pending' | 'active' | 'declined' | 'revoked'

export type FamilyLinkDto = {
  id: string
  parent: FamilyProfileDto
  teen: FamilyProfileDto
  status: FamilyLinkStatus
  requestedBy: 'parent' | 'teen'
  /** True when the parent's date of birth on file proves they are 18+. False when the parent has no date of birth on file — the link is still usable, but the teen is told the parent's age is unverified. */
  parentAgeVerified: boolean
  createdAt: string
  decidedAt: string | null
  revokedAt: string | null
}

export type FamilyChildDto = {
  teen: FamilyProfileDto
  ageGroup: TeenAgeGroup
  linkId: string
  linkedSince: string
  settings: TeenSafetySettingsDto
}

/** Parent activity summary for one linked teen. Deliberately contains no DM content: no conversations, no messages, no message counts. */
export type FamilyChildSummaryDto = {
  teen: FamilyProfileDto
  ageGroup: TeenAgeGroup
  screenTime: {
    todayMinutes: number
    weekMinutes: number
    dailyLimitMinutes: number
    quietHours: {enabled: boolean; start: number; end: number; timeZone: string | null; activeNow: boolean}
  }
  follows: {
    followingCount: number
    followersCount: number
    recentFollows: {handle: string; displayName: string; followedAt: string}[]
  }
  reports: {
    /** Reports the teen filed themselves. */
    filedByTeen: {count: number; recent: FamilySummaryReport[]}
    /** Reports filed against the teen's profile or content. */
    filedAgainstTeen: {count: number; recent: FamilySummaryReport[]}
    /** Reports a linked parent filed on the teen's behalf. */
    filedOnBehalf: {count: number; recent: FamilySummaryReport[]}
  }
  settings: TeenSafetySettingsDto
}

export type FamilySummaryReport = {
  id: string
  targetType: string
  category: string
  status: string
  createdAt: string
}

export type UpdateChildLimitsInput = {
  dailyScreenTimeMinutes?: number | null
  quietHoursEnabled?: boolean
  quietHoursStart?: number
  quietHoursEnd?: number
  quietHoursTimeZone?: string | null
  messagingMode?: TeenMessagingMode
  sensitiveContentLimited?: boolean
  downloadsEnabled?: boolean
}
