export type NotificationType = 'follow' | 'like' | 'repost' | 'reply' | 'mention' | 'module_event' | 'admin_announcement' | 'live' | 'channel' | 'fallback'

/** Explicit tiers (migration 185). always_interrupt exists only by the recipient's own rule; Focus/quiet hours/iOS still apply. */
export type NotificationPriorityTier = 'always_interrupt' | 'interrupt' | 'standard' | 'digest' | 'held'

export type NotificationBundleStyle = 'individual' | 'focus' | 'digest'
export type NotificationCategory = 'social' | 'module' | 'AI' | 'connector' | 'automation' | 'security' | 'system' | 'DIMON' | 'marketplace'
export type NotificationChannel = 'in-app' | 'email' | 'web-push'
export type NotificationFrequency = 'immediate' | 'hourly' | 'daily' | 'weekly' | 'manual'

export type QuietHoursPreferences = {
  enabled: boolean
  start?: string
  end?: string
  timezone?: string
  /**
   * Manual activation (Focus Do Not Disturb, tab-bar S2a): an active-now
   * form of the same canonical window, stored on the push-preferences row.
   * On writes, `manualActive` sets/clears it and `manualUntil` is the
   * optional end instant (ISO 8601; null = until turned off). On reads,
   * `manualActive` is the *effective* manual state (stored flag and not
   * expired), `activeNow` is true while either the manual form or the
   * scheduled window is in effect, and `effectiveEndsAt` is when the
   * currently active form ends (null when inactive, or when the manual
   * form runs until turned off).
   */
  manualActive?: boolean
  manualUntil?: string | null
  activeNow?: boolean
  effectiveEndsAt?: string | null
}

export type NotificationActorDto = {
  id: string
  actorId: string
  handle: string
  displayName: string
  avatarUrl?: string
}

/**
 * Find 449 — fallback version 1. A client that sends `supportedTypes` on
 * GET /v1/notifications declares the types it renders natively and implicit
 * support for this card; every other type arrives as `type: 'fallback'`
 * with only these fields. The original body, actor, resource and stored
 * deep link are never forwarded, `deepLink` is a stable post route or
 * null, and `actions` is always empty — a fallback never fakes an action
 * the client cannot perform. No `supportedTypes` keeps the legacy shape.
 */
export type NotificationFallbackDto = {
  version: 1
  /** The row's real type token, or 'unknown' when it is not a clean token. */
  originalType: string
  locale: 'en-GB' | 'ro'
  title: string
  body: string
  deepLink: string | null
  actions: []
}

/**
 * Find 450 — one summary for viral attention. Reactions on a post are a
 * single notification row, so read state is per group; `actorCount` is
 * recomputed from the canonical reactions (minus blocks, mutes and the
 * recipient) on every read, and `actorsPath` serves the expandable,
 * cursor-paginated actor list. Replies and mentions never group.
 */
export type NotificationGroupDto = {
  key: string
  kind: 'reactions'
  subject: {type: 'post'; id: string}
  actorCount: number
  expandable: true
  actorsPath: string
}

export type NotificationGroupActorDto = {
  reactionId: string
  reactionType: string
  reactedAt: string
  actor: NotificationActorDto
}

export type NotificationDto = {
  id: string
  type: NotificationType
  category?: NotificationCategory
  channels?: NotificationChannel[]
  dedupeKey?: string
  aggregateCount?: number
  actor?: NotificationActorDto
  actorId?: string
  resourceType?: string
  resourceId?: string
  body: string
  title?: string
  deepLink?: string
  readAt?: string | null
  /** Recorded at insert; absent only on rows that predate migration 185. */
  priorityTier?: NotificationPriorityTier
  priorityReason?: string
  digestDueAt?: string
  /** Present only when `type` is 'fallback' (find 449). */
  fallback?: NotificationFallbackDto
  /** Present only on grouped reaction summaries (find 450). */
  group?: NotificationGroupDto
  /** Find 488: when the recipient cleared this row (tray rows only). */
  dismissedAt?: string
  /** Find 488: this one row is snoozed until then (not a source rule). */
  snoozedUntil?: string
  createdAt: string
}

/**
 * Find 488: the recipient's own short-lived tray. Recently cleared rows
 * are kept for `retentionHours` and then deleted; turning history off
 * deletes them immediately and future dismissals are deleted at once.
 * Snoozed rows are active rows held out of the list until their time,
 * so they stay visible here either way. Blocked/muted actors are
 * re-checked at read time, exactly as in the main list.
 */
export type NotificationTrayDto = {
  historyEnabled: boolean
  retentionHours: number
  recentlyCleared: NotificationDto[]
  snoozed: NotificationDto[]
}

export type NotificationPreferencesDto = {
  followEnabled: boolean
  likeEnabled: boolean
  reactionEnabled: boolean
  repostEnabled: boolean
  quoteEnabled: boolean
  replyEnabled: boolean
  commentEnabled: boolean
  mentionEnabled: boolean
  moduleEventEnabled: boolean
  extensionEnabled: boolean
  adminAnnouncementEnabled?: boolean
  /** A followed account going live (P1). */
  liveEnabled?: boolean
  inAppEnabled?: boolean
  emailEnabled?: boolean
  webPushEnabled?: boolean
  frequency?: NotificationFrequency
  digestMode?: boolean
  quietHours?: QuietHoursPreferences
  channelPreferences?: Partial<Record<NotificationChannel, boolean>>
  categoryPreferences?: Partial<Record<NotificationCategory, boolean>>
  modulePreferences?: Record<string, {enabled?: boolean; frequency?: NotificationFrequency; channels?: NotificationChannel[]}>
  connectorFailureEnabled?: boolean
  aiCompletionEnabled?: boolean
  automationFailureEnabled?: boolean
  dimonTransactionConfirmationEnabled?: boolean
  bundleStyle: NotificationBundleStyle
  version: number
  updatedAt: string
}

export type PatchNotificationPreferencesInput = Partial<NotificationPreferencesDto>
