export type NotificationType = 'follow' | 'like' | 'repost' | 'reply' | 'mention' | 'module_event' | 'admin_announcement' | 'live'

export type NotificationBundleStyle = 'individual' | 'focus' | 'digest'
export type NotificationCategory = 'social' | 'module' | 'AI' | 'connector' | 'automation' | 'security' | 'system' | 'DIMON' | 'marketplace'
export type NotificationChannel = 'in-app' | 'email' | 'web-push'
export type NotificationFrequency = 'immediate' | 'hourly' | 'daily' | 'weekly' | 'manual'

export type QuietHoursPreferences = {
  enabled: boolean
  start?: string
  end?: string
  timezone?: string
}

export type NotificationActorDto = {
  id: string
  actorId: string
  handle: string
  displayName: string
  avatarUrl?: string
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
  createdAt: string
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
