import type {Generated} from 'kysely'

export type ActorKind = 'person' | 'team' | 'organisation' | 'service'
export type ProfileKind = 'person' | 'creator' | 'professional' | 'organisation' | 'team'
export type ProfileVisibility = 'public' | 'followers' | 'teams' | 'private'
export type PostKind = 'text' | 'media' | 'link' | 'module' | 'long' | 'article'
export type FeedMode = 'following' | 'forYou' | 'modules'
export type Audience = 'public' | 'followers' | 'private'
export type ReplyPermission = 'everyone' | 'followers' | 'mentioned' | 'none'
export type AttachmentKind = 'image' | 'video' | 'audio' | 'pdf' | 'document' | 'unknown'
export type AttachmentStatus = 'created' | 'uploading' | 'uploaded' | 'processing' | 'ready' | 'failed' | 'expired' | 'rejected'
export type CommunityVisibility = 'public' | 'private'
export type CommunityMembershipPolicy = 'open' | 'approval'
export type CommunityPostingPolicy = 'members' | 'moderators'
export type CommunityRole = 'owner' | 'admin' | 'moderator' | 'member' | 'restricted'
export type CommunityMembershipStatus = 'active' | 'pending' | 'banned' | 'left'
export type PostDraftState = 'editing' | 'published'
export type InMailDraftState = 'editing' | 'sent'
export type GoalStatus = 'active' | 'completed' | 'archived'
export type StoryDraftState = 'editing' | 'published'

export type SessionStatus = 'active' | 'expired' | 'revoked' | 'suspended'
export type AuthenticationMethodType = 'passkey' | 'password' | 'email_otp' | 'totp' | 'recovery_code' | 'apple' | 'oidc'
export type AuthenticationMethodState = 'pending' | 'active' | 'disabled' | 'revoked'
export type AuthenticationStrength = 'low' | 'medium' | 'strong' | 'phishing_resistant' | 'recovery'
export type AuthenticationChallengePurpose =
  | 'email_verification'
  | 'email_login'
  | 'password_reset'
  | 'email_change'
  | 'contact_email_change'
  | 'passkey_registration'
  | 'passkey_authentication'
  | 'totp_enrollment'
  | 'step_up'
  | 'account_recovery'
  | 'apple_authentication'
  | 'apple_linking'
export type AuthenticationChallengeState = 'pending' | 'verified' | 'consumed' | 'expired' | 'superseded' | 'locked'
export type AuthenticationChallengeResult = 'succeeded' | 'failed' | 'expired' | 'replayed' | 'rate_limited' | 'locked'
export type AuthenticationDeliveryChannel = 'email' | 'authenticator' | 'webauthn' | 'recovery' | 'internal' | 'external'
export type SecurityEventSeverity = 'info' | 'notice' | 'warning' | 'critical'
export type NotificationType = 'follow' | 'like' | 'repost' | 'reply' | 'mention' | 'module_event' | 'admin_announcement'
export type FollowRequestStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED'
export type ReportTargetType = 'profile' | 'post' | 'comment' | 'story' | 'message' | 'module_review' | 'live-stream' | 'profile_media' | 'thought' | 'other'
export type ReportCategory = 'spam' | 'harassment' | 'impersonation' | 'illegal-content' | 'privacy' | 'other'
export type ReportStatus = 'open' | 'reviewing' | 'resolved' | 'dismissed'
export type DeveloperProgrammeState = 'NOT_ENROLLED' | 'PENDING' | 'ACTIVE' | 'PAST_DUE' | 'SUSPENDED' | 'TERMINATED'
export type DeveloperProductKind = 'module' | 'addon' | 'plugin' | 'function' | 'tool' | 'widget' | 'connector' | 'backend-service' | 'backend-engine' | 'game-module' | 'service' | 'engine' | 'game' | 'integration' | 'theme' | 'panel' | 'extension'
export type DeveloperProductVisibility = 'PRIVATE' | 'INTERNAL' | 'UNLISTED' | 'BETA' | 'PUBLIC'
export type DeveloperReleaseChannel = 'DEVELOPMENT' | 'INTERNAL' | 'ALPHA' | 'BETA' | 'RC' | 'STABLE'
export type DeveloperReviewState = 'DRAFT' | 'SUBMITTED' | 'AUTOMATED_REVIEW' | 'MANUAL_REVIEW' | 'CHANGES_REQUIRED' | 'APPROVED' | 'REJECTED' | 'PUBLISHED' | 'SUSPENDED' | 'REMOVED'
export type BackgroundJobStatus = 'QUEUED' | 'LEASED' | 'RUNNING' | 'RETRYING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'DEAD_LETTER'
export type BackgroundJobOwnerType = 'platform' | 'account' | 'organisation' | 'product' | 'installation'
export type BackgroundJobDispatchMode = 'GREENFIELD_WORKER' | 'SERVICE_PULL' | 'PUBLISHER_RELEASE_RUNNER'
export type EventProducerKind = 'platform' | 'product' | 'service' | 'connector' | 'user'
export type GreenfieldEngineExecutionMode = 'IN_PROCESS' | 'SERVICE_FABRIC' | 'CONTRACT_ONLY'
export type GreenfieldEngineRuntimeStatus = 'READY' | 'CONTRACT_ONLY' | 'DISABLED' | 'QUARANTINED'
export type GreenfieldEngineCapabilityAvailability = 'READY' | 'PROVIDER_REQUIRED' | 'CONTRACT_ONLY'
export type MailJobStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'retrying' | 'dead-letter'
export type MailFailureCategory = 'temporary' | 'permanent' | 'authentication' | 'rate-limit' | 'DNS' | 'TLS' | 'invalid-recipient'
export type MailIdentityState = 'pending' | 'queued' | 'provisioning' | 'active' | 'suspended' | 'released' | 'failed' | 'adoption_required'
export type MailIdentityRequestType = 'provision' | 'adopt' | 'suspend' | 'resume' | 'forward' | 'release'
export type MailIdentityRequestState = 'queued' | 'leased' | 'completed' | 'failed' | 'cancelled'
export type MailboxCredentialKind = 'imap_smtp_password'
export type EventVisibility = 'public' | 'account' | 'actor' | 'internal' | 'restricted'
export type EventDataClassification = 'public' | 'internal' | 'private' | 'sensitive' | 'restricted'
export type PolicyDecisionCode =
  | 'ALLOWED'
  | 'RESOURCE_NOT_VISIBLE'
  | 'MODULE_NOT_ENABLED'
  | 'MODULE_PERMISSION_MISSING'
  | 'AI_CONTEXT_NOT_ALLOWED'
  | 'CONNECTION_NOT_HEALTHY'
  | 'REAUTHENTICATION_REQUIRED'
  | 'TRANSACTION_CONFIRMATION_REQUIRED'
  | 'DIMON_INACTIVE'
  | 'ADMIN_ROLE_REQUIRED'
  | 'FORBIDDEN'
export type NotificationCategory = 'social' | 'module' | 'AI' | 'connector' | 'automation' | 'security' | 'system' | 'DIMON' | 'marketplace'
export type NotificationChannel = 'in-app' | 'email' | 'web-push'
export type NotificationFrequency = 'immediate' | 'hourly' | 'daily' | 'weekly' | 'manual'
export type GreenfieldEventDeliveryTargetType =
  | 'notification'
  | 'search-index'
  | 'ai-index'
  | 'analytics'
  | 'automation'
  | 'dimon-anchor'
  | 'connector-sync'
  | 'background-job'
  | 'internal-subscriber'
export type GreenfieldEventDeliveryStatus =
  | 'pending'
  | 'leased'
  | 'processing'
  | 'completed'
  | 'retrying'
  | 'dead_lettered'
  | 'cancelled'
export type GreenfieldSearchEntityType = 'post' | 'profile' | 'module' | 'module-release' | 'note' | 'vault-folder' | 'module-record'
export type GreenfieldSearchVisibility = 'public' | 'followers' | 'private' | 'account' | 'system'
export type GreenfieldSearchDocumentStatus = 'active' | 'deleted' | 'hidden' | 'quarantined' | 'unavailable'
export type GreenfieldSearchReindexMode = 'single-entity' | 'entity-type' | 'account-scope' | 'full-index'
export type GreenfieldSearchReindexState = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'
export type GreenfieldModuleReleaseState =
  | 'draft'
  | 'pendingReview'
  | 'verified'
  | 'published'
  | 'quarantined'
  | 'revoked'
  | 'superseded'
export type GreenfieldPublisherStatus = 'pending' | 'verified' | 'suspended' | 'revoked'
export type GreenfieldModuleTrustLevel = 'firstParty' | 'verifiedPublisher' | 'reviewedCommunity' | 'untrustedManifest'
export type GreenfieldModuleLicenseStatus = 'firstParty' | 'verified' | 'declared' | 'founderOverride' | 'unknown' | 'denied'
export type GreenfieldMonetisationMode = 'free' | 'ads' | 'premium' | 'ads+premium'
export type GreenfieldModuleViewKind = 'collection' | 'detail' | 'form' | 'dashboard' | 'settings' | 'emptyState'
export type GreenfieldModuleActionKind =
  | 'route.open'
  | 'record.create'
  | 'record.update'
  | 'record.delete'
  | 'record.restore'
  | 'record.purge'
  | 'record.query'
  | 'function.invoke'
  | 'settings.update'
  | 'share'
  | 'dismiss'
export type GreenfieldModuleActionEventKind =
  | GreenfieldModuleActionKind
  | 'record.read'
  | 'service.invoke'
  | 'extension.invoke'
  | 'capability.invoke'
export type GreenfieldModuleRuntimeRegistrationStatus = 'declared' | 'registered' | 'disabled' | 'quarantined' | 'revoked'
export type GreenfieldModuleRuntimeVisibility = 'private' | 'teams' | 'followers' | 'public' | 'system'
export type GreenfieldModuleRetentionPolicy = 'keepOnUninstall' | 'deleteOnUninstall' | 'exportRequired'
export type GreenfieldModuleDataRetentionChoice = 'keepData' | 'exportThenDelete' | 'deleteData'
export type GreenfieldModuleDependencyRelation = 'requires' | 'optional' | 'recommended' | 'conflicts' | 'replaces' | 'provides'
export type GreenfieldModulePermissionState = 'requested' | 'granted' | 'denied' | 'revoked' | 'unsupported' | 'requires-platform' | 'requires-reauthorisation'
export type GreenfieldModuleCapabilityProviderKind = 'host' | 'module' | 'connector' | 'ai-provider' | 'storage' | 'service' | 'api'
export type GreenfieldModuleCapabilityHealthState = 'healthy' | 'degraded' | 'unavailable' | 'configuration-required' | 'disabled' | 'quarantined'
export type GreenfieldModuleRegistrationStatus2 = 'registered' | 'disabled' | 'quarantined' | 'removed'
export type GreenfieldModuleLifecycleTransactionAction = 'install' | 'enable' | 'disable' | 'update' | 'uninstall' | 'repair' | 'quarantine' | 'unquarantine'
export type GreenfieldModuleLifecycleTransactionStatus = 'planned' | 'running' | 'completed' | 'failed' | 'rolled-back' | 'cancelled'
export type GreenfieldModuleLifecycleStageStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'rolled-back'
export type GreenfieldModuleRuntimeStorageKind = 'records' | 'settings' | 'cache' | 'temporary' | 'object-storage' | 'attachments' | 'secrets' | 'history'
export type GreenfieldModuleStorageAllocationStatus = 'allocated' | 'disabled' | 'quarantined' | 'released'
export type GreenfieldDataStorageMode = 'greenfield-records' | 'dedicated-postgres' | 'object-storage' | 'external-service'
export type GreenfieldDataEncryptionClassification = 'public' | 'internal' | 'private' | 'sensitive' | 'restricted'
export type GreenfieldDataResourceState = 'ACTIVE' | 'DISABLED' | 'QUARANTINED' | 'EXPORT_PENDING' | 'DELETE_PENDING' | 'RETAINED' | 'DELETED'
export type GreenfieldDataStorageBindingState = 'PROVISIONING' | 'ACTIVE' | 'DEGRADED' | 'RETIRED'
export type GreenfieldDataSchemaCompatibility = 'BACKWARD' | 'FORWARD' | 'FULL' | 'BREAKING' | 'UNSPECIFIED'
export type GreenfieldDataSchemaState = 'DECLARED' | 'ACTIVE' | 'SUPERSEDED' | 'REVOKED'
export type GreenfieldDataMigrationState = 'PLANNED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'ROLLED_BACK'
export type GreenfieldDataRetentionMode = 'RETAIN' | 'DELETE_ON_UNINSTALL' | 'ARCHIVE_ON_UNINSTALL' | 'TTL' | 'LEGAL_HOLD'
export type GreenfieldDataBackupResponsibility = 'GREENFIELD' | 'PRODUCT_SERVICE' | 'EXTERNAL_PROVIDER' | 'NOT_APPLICABLE'
export type GreenfieldDataBackupMode = 'MANAGED' | 'DECLARED' | 'EXTERNAL' | 'NONE'
export type GreenfieldModuleSecretStatus = 'active' | 'rotated' | 'revoked' | 'deleted'
export type GreenfieldModuleJobRegistrationStatus = 'registered' | 'paused' | 'disabled' | 'quarantined' | 'removed'
export type GreenfieldModuleUiContributionSurface = 'board' | 'profile-tabs' | 'settings' | 'composer-tools' | 'context-menu' | 'search-provider' | 'module-route' | 'widget'
export type GreenfieldModuleServiceInvocationStatus = 'accepted' | 'completed' | 'failed' | 'denied' | 'timed-out'
export type GreenfieldExtensionProductKind = 'module' | 'addon' | 'plugin' | 'function' | 'tool' | 'widget' | 'connector' | 'service' | 'engine' | 'game' | 'integration' | 'theme' | 'panel' | 'extension'
export type GreenfieldExtensionContributionKind = 'view.section' | 'toolbar.action' | 'editor.command' | 'editor.attachment' | 'menu.item' | 'contextMenu.item' | 'settings.section' | 'home.section' | 'widget' | 'record.decorator' | 'search.provider' | 'composer.tool' | 'background.action'
export type GreenfieldExtensionRuntimeState = 'NOT_INSTALLED' | 'RESOLVING' | 'INSTALLING' | 'INSTALLED' | 'ENABLING' | 'ENABLED' | 'DISABLING' | 'DISABLED' | 'UNINSTALLING' | 'UPDATE_AVAILABLE' | 'UPDATING' | 'INCOMPATIBLE' | 'QUARANTINED' | 'FAILED'
export type GreenfieldExtensionContributionStatus = 'registered' | 'enabled' | 'disabled' | 'incompatible' | 'failed' | 'quarantined' | 'removed'
export type GreenfieldExtensionGrantState = 'requested' | 'granted' | 'denied' | 'revoked' | 'requires-reauthorisation'
export type GreenfieldExtensionJobStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'RETRYING' | 'CANCELLED'
export type ModuleBackendMode = 'greenfield-managed' | 'module-managed' | 'hybrid' | 'frontend-only'
export type ModuleBackendLifecycleState = 'unconfigured' | 'discovering' | 'verifying' | 'available' | 'degraded' | 'unreachable' | 'incompatible' | 'revoked' | 'quarantined' | 'disabled'
export type ModuleBackendVerificationStatus = 'not-required' | 'pending' | 'verified' | 'failed' | 'quarantined'
export type ModuleBackendHealthComponent = 'discovery' | 'identity' | 'tls' | 'protocol' | 'authentication' | 'api' | 'database' | 'queue' | 'events' | 'webhooks' | 'search' | 'storage' | 'gateway'
export type ModuleBackendHealthStatus = 'healthy' | 'degraded' | 'unreachable' | 'incompatible' | 'quarantined' | 'disabled'
export type ModuleBackendCircuitState = 'closed' | 'open' | 'half-open'
export type ModuleBackendCapabilityProvider = 'greenfield' | 'module-backend' | 'external-connector' | 'local'
export type ModuleBackendEventDirection = 'greenfield-to-backend' | 'backend-to-greenfield'
export type ModuleBackendDeliveryStatus = 'pending' | 'accepted' | 'duplicate' | 'rejected' | 'failed' | 'dead_lettered'
export type ModuleBackendWebhookDirection = 'incoming' | 'outgoing'
export type ModuleBackendFailureType = 'discovery' | 'identity' | 'tls' | 'protocol' | 'authentication' | 'gateway' | 'event' | 'webhook' | 'health' | 'network-policy' | 'schema' | 'circuit-breaker'
export type GreenfieldAIProviderKind = 'openai' | 'anthropic' | 'google' | 'ollama' | 'lm-studio' | 'azure-openai' | 'local' | 'future'
export type GreenfieldAIProviderStatus = 'available' | 'unconfigured' | 'disabled' | 'degraded' | 'retired'
export type GreenfieldAIProviderConfigurationMode = 'disabled' | 'platform-managed' | 'customer-managed' | 'local' | 'development-mock' | 'server-managed' | 'account-managed' | 'local-runtime' | 'future'
export type GreenfieldAIModelAvailability = 'available' | 'unavailable' | 'coming-soon'
export type GreenfieldAIModelLifecycleStatus = 'active' | 'preview' | 'deprecated' | 'retired'
export type GreenfieldAIPromptLifecycleStatus = 'draft' | 'active' | 'deprecated' | 'retired'
export type GreenfieldAIRequestStatus = 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'denied'
export type GreenfieldAIToolSideEffect = 'none' | 'internal-write' | 'external-write' | 'financial' | 'destructive'
export type GreenfieldAIToolConfirmation = 'none' | 'user' | 'reauthentication' | 'operator'
export type GreenfieldAIToolRunStatus = 'validated' | 'confirmation_required' | 'completed' | 'failed' | 'denied'
export type GreenfieldAIToolConfirmationStatus = 'not-required' | 'required' | 'confirmed' | 'denied'
export type GreenfieldAIStreamStatus = 'open' | 'reconnecting' | 'completed' | 'cancelled' | 'failed'
export type IntelligenceMissionStatus = 'draft' | 'planning' | 'awaiting_verification' | 'awaiting_authorization' | 'awaiting_approval' | 'running' | 'completed' | 'failed' | 'cancelled' | 'blocked'
export type IntelligenceApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'
export type IntelligenceExecutionStatus = 'pending' | 'running' | 'completed' | 'failed' | 'blocked'
export type IntelligenceRisk = 'read_only' | 'write_reversible' | 'write_irreversible' | 'external_side_effect' | 'privileged' | 'financial' | 'unknown'
export type AIProviderCredentialScopeType = 'platform' | 'organisation' | 'account' | 'development'
export type AIProviderCredentialStatus = 'active' | 'unverified' | 'verification_failed' | 'rotated' | 'revoked'
export type AIExecutionStatus = 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'denied'
export type AIExecutionAttemptStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
export type AIProviderHealthState = 'healthy' | 'degraded' | 'rate-limited' | 'authentication-failed' | 'unavailable' | 'disabled' | 'unknown'
export type AIProviderHealthComponent = 'configuration' | 'credentials' | 'network' | 'model-discovery' | 'execution' | 'streaming' | 'structured-output'
export type AICircuitState = 'closed' | 'open' | 'half-open'
export type AIUsageLimitScope = 'platform' | 'organisation' | 'account' | 'module' | 'installation' | 'provider' | 'model'
export type AIUsageLimitKind = 'requests-per-minute' | 'concurrent-executions' | 'daily-input-units' | 'daily-output-units' | 'estimated-spend' | 'single-request-size'
export type AIQuotaUnit = 'request' | 'execution' | 'input-token' | 'output-token' | 'context-byte' | 'minor-currency-unit'
export type GreenfieldDistributionModel = 'free' | 'included' | 'internal' | 'futurePaid' | 'futureSubscription'
export type GreenfieldRuntimeSessionKind =
  | 'module'
  | 'connector-operation'
  | 'ai-conversation'
  | 'ai-tool-run'
  | 'automation-run'
export type GreenfieldRuntimeSessionState =
  | 'creating'
  | 'resolving'
  | 'preparing'
  | 'ready'
  | 'starting'
  | 'active'
  | 'suspending'
  | 'suspended'
  | 'resuming'
  | 'stopping'
  | 'terminated'
  | 'failed'
  | 'recovering'
export type GreenfieldRuntimeCompatibility = 'compatible' | 'degraded' | 'blocked'
export type GreenfieldRuntimeLaunchPermission = 'allowed' | 'degraded-only' | 'denied'
export type GreenfieldConnectorProviderType = 'first-party' | 'trusted-provider' | 'generic' | 'metadata-only'
export type GreenfieldConnectorAuthorisationMethod = 'oauth2' | 'api-key' | 'personal-access-token' | 'signed-webhook' | 'none'
export type GreenfieldConnectorConfigurationState = 'configured' | 'not-configured' | 'invalid'
export type GreenfieldConnectorAvailabilityStatus = 'available' | 'unavailable' | 'coming-later'
export type GreenfieldConnectorHealthStatus = 'not-checked' | 'healthy' | 'degraded' | 'unhealthy' | 'unavailable'
export type GreenfieldConnectionState = 'available' | 'authorising' | 'connected' | 'refreshing' | 'degraded' | 'expired' | 'revoked' | 'disabled' | 'failed' | 'disconnected'
export type GreenfieldConnectionPermissionState = 'requested' | 'granted' | 'denied' | 'revoked'
export type GreenfieldConnectionSyncStatus = 'idle' | 'queued' | 'syncing' | 'succeeded' | 'failed'
export type GreenfieldConnectorOAuthStateStatus = 'created' | 'authorising' | 'consumed' | 'expired' | 'cancelled' | 'failed'
export type AtprotoConnectionStatus =
  | 'pending'
  | 'connected'
  | 'refreshRequired'
  | 'revoked'
  | 'disconnected'
  | 'error'
export type AtprotoClientKind = 'web' | 'native'
export type AtprotoPublicationMode = 'modulaOnly' | 'askEveryTime' | 'crossPostPublic'
export type AtprotoPublicationStatus =
  | 'pending'
  | 'publishing'
  | 'published'
  | 'updating'
  | 'deleting'
  | 'deleted'
  | 'failed'
  | 'revoked'

export type CallState = 'ringing' | 'connecting' | 'active' | 'reconnecting' | 'declined' | 'cancelled' | 'missed' | 'ended' | 'failed'
export type CallTerminalReason =
  | 'user_action' | 'declined' | 'cancelled' | 'no_answer' | 'negotiation_timeout' | 'reconnect_timeout'
  | 'policy_revoked' | 'blocked' | 'media_failed' | 'busy' | 'unavailable'
export type CallEventType =
  | 'started' | 'accepted' | 'declined' | 'cancelled' | 'missed' | 'ended' | 'failed'
  | 'media_connected' | 'media_disconnected' | 'reconnected'

/** P1 LIVE streaming (migration 141): scheduled -> live -> ended; scheduled -> cancelled. Terminal states have no exits. */
export type LiveStreamStatus = 'scheduled' | 'live' | 'ended' | 'cancelled'
export type LiveChatMode = 'open' | 'slow' | 'followers' | 'off'
export type LiveCohostStatus = 'invited' | 'accepted' | 'removed'

export interface Database {
  schema_metadata: {
    key: string
    value: string
    updated_at: Date
  }
  actors: {
    id: string
    account_id: string | null
    kind: ActorKind
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  profiles: {
    id: string
    actor_id: string
    handle: string
    display_name: string
    kind: ProfileKind
    bio: string
    avatar_url: string | null
    cover_url: string | null
    cover_colour: string | null
    pronouns: string | null
    location_label: string | null
    location_visibility: ProfileVisibility | null
    website_label: string | null
    website_url: string | null
    website_domain: string | null
    website_visibility: ProfileVisibility | null
    focus_status_id: string
    focus_status_label: string
    focus_status_message: string
    focus_status_updated_at: Date
    visibility: ProfileVisibility
    public_likes: Generated<boolean>
    module_count: number
    featured_module_ids: string[]
    identity_claims: unknown
    joined_at: Date
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_public_identity_settings: {
    actor_id: string
    indexing_opt_in: boolean
    created_at: Date
    updated_at: Date
  }
  greenfield_identity_embed_tokens: {
    id: string
    actor_id: string
    token_hash: string
    scope: string
    allowed_origins: string[]
    expires_at: Date
    revoked_at: Date | null
    created_at: Date
  }
  profile_links: {
    id: string
    profile_id: string
    label: string
    url: string
    domain: string
    visibility: ProfileVisibility
    sort_order: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  posts: {
    id: string
    author_actor_id: string
    kind: PostKind
    text: string | null
    feed: FeedMode
    audience: Audience
    reply_permission: ReplyPermission
    disclosure_ai_made: boolean
    disclosure_paid_partnership: boolean
    idempotency_key: string | null
    link_domain: string | null
    link_title: string | null
    link_description: string | null
    link_image: string | null
    module_name: string | null
    module_action_label: string | null
    module_status: string | null
    glow_colour: string | null
    like_count: number
    reaction_count: number
    quote_count: number
    reply_count: number
    repost_count: number
    community_id: string | null
    community_moderation_state: 'visible' | 'hidden' | 'removed' | null
    community_featured_at: Date | null
    edited_at: Date | null
    edit_count: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  post_media: {
    id: string
    post_id: string
    kind: 'image'
    url: string | null
    title: string | null
    colour: string | null
    aspect_ratio: string | null
    alt_text: string | null
    sort_order: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  attachments: {
    attachment_id: string
    owner_account_id: string
    kind: AttachmentKind
    mime_type: string
    original_filename: string
    byte_size: string
    checksum: string | null
    storage_key: string | null
    storage_provider: string
    status: AttachmentStatus
    width: number | null
    height: number | null
    duration_seconds: number | null
    page_count: number | null
    thumbnail_key: string | null
    preview_key: string | null
    metadata: unknown
    attached_at: Date | null
    created_at: Date
    updated_at: Date
  }
  attachment_upload_sessions: {
    upload_id: string
    attachment_id: string
    owner_account_id: string
    expected_byte_size: string
    expected_mime_type: string
    expected_checksum: string | null
    state: 'created' | 'uploading' | 'completed' | 'failed' | 'expired'
    expires_at: Date
    completed_at: Date | null
    created_at: Date
    updated_at: Date
  }
  profile_media: {
    profile_id: string
    kind: 'avatar' | 'cover'
    attachment_id: string
    created_at: Date
    updated_at: Date
  }
  greenfield_profile_media_items: {
    item_id: string
    profile_id: string
    kind: 'avatar' | 'cover'
    attachment_id: string
    alt_text: string | null
    created_at: Date
    deleted_at: Date | null
  }
  greenfield_profile_media_reactions: {
    item_id: string
    actor_id: string
    reaction_type: 'like' | 'love' | 'celebrate' | 'insightful' | 'support' | 'funny'
    created_at: Date
    updated_at: Date
  }
  greenfield_profile_media_comments: {
    comment_id: string
    item_id: string
    author_actor_id: string
    text: string
    created_at: Date
    deleted_at: Date | null
  }
  post_content: {
    content_id: string
    post_id: string
    content_type: 'image' | 'video' | 'audio' | 'pdf' | 'document'
    attachment_id: string
    sort_order: number
    caption: string | null
    created_at: Date
  }
  follows: {
    id: string
    follower_actor_id: string
    followed_actor_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  follow_requests: {
    request_id: string
    requester_actor_id: string
    target_actor_id: string
    status: FollowRequestStatus
    created_at: Date
    updated_at: Date
    resolved_at: Date | null
    version: number
  }
  introductions: {
    id: string
    introducer_actor_id: string
    party_a_actor_id: string
    party_b_actor_id: string
    note: string | null
    state: 'pending' | 'connected' | 'closed' | 'expired' | 'cancelled'
    party_a_decision: 'pending' | 'accepted' | 'declined'
    party_b_decision: 'pending' | 'accepted' | 'declined'
    expires_at: Date
    resolved_at: Date | null
    created_at: Date
    updated_at: Date
  }
  post_likes: {
    id: string
    actor_id: string
    post_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  post_saves: {
    id: string
    actor_id: string
    post_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  post_reposts: {
    id: string
    actor_id: string
    post_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  idempotency_keys: {
    id: string
    actor_id: string
    key: string
    request_hash: string
    response_status: number | null
    response_body: unknown | null
    created_at: Date
    updated_at: Date
    expires_at: Date
  }
  audit_events: {
    id: string
    audit_id: string
    event_type: string
    account_id: string | null
    actor_id: string | null
    action: string
    resource_type: string | null
    resource_id: string | null
    result: 'succeeded' | 'denied' | 'failed' | 'cancelled'
    request_id: string | null
    correlation_id: string | null
    ip_classification: 'unknown' | 'local' | 'private' | 'public' | 'trusted-proxy'
    user_agent_classification: 'unknown' | 'browser' | 'mobile' | 'service' | 'bot' | 'cli'
    metadata_schema_version: number
    metadata: unknown
    created_at: Date
  }
  greenfield_policy_decision_audit: {
    decision_id: string
    actor_id: string | null
    account_id: string | null
    action: string
    capability: string | null
    resource_type: string | null
    resource_id: string | null
    resource_owner_actor_id: string | null
    module_id: string | null
    connection_id: string | null
    allowed: boolean
    code: PolicyDecisionCode
    obligations: unknown
    audit_required: boolean
    risk_classification: string | null
    request_id: string | null
    correlation_id: string | null
    context: unknown
    created_at: Date
  }
  outbox_events: {
    id: string
    event_type: string
    aggregate_type: string
    aggregate_id: string
    payload: unknown
    created_at: Date
    published_at: Date | null
    attempt_count: number
    last_error: string | null
  }
  greenfield_domain_events: {
    event_id: string
    event_type: string
    event_version: string
    aggregate_type: string
    aggregate_id: string
    aggregate_version: number | null
    account_id: string | null
    actor_id: string | null
    producer_kind: EventProducerKind
    producer_id: string
    product_id: string | null
    installation_id: string | null
    release_id: string | null
    trace_id: string
    request_id: string
    correlation_id: string
    causation_id: string | null
    idempotency_key: string | null
    visibility: EventVisibility
    classification: EventDataClassification
    payload: unknown
    metadata: unknown
    occurred_at: Date
    recorded_at: Date
  }
  greenfield_event_schema_registry: {
    event_type: string
    event_version: string
    owner: string
    aggregate_type: string
    json_schema: unknown
    compatibility_policy: string
    retention_policy: string
    data_classification: EventDataClassification
    permitted_subscribers: unknown
    replay_policy: 'safe-idempotent' | 'guarded-idempotent' | 'manual-approval-required' | 'not-replayable'
    lifecycle_state: 'active' | 'deprecated' | 'retired'
    created_at: Date
    updated_at: Date
  }
  greenfield_event_subscriptions: {
    subscription_id: string
    event_type: string
    subscriber_id: string
    target_type: GreenfieldEventDeliveryTargetType
    target_key: string
    filters: unknown
    enabled: boolean
    permitted_visibility: EventVisibility[]
    permitted_classifications: EventDataClassification[]
    subscriber_timeout_ms: number
    max_concurrency: number
    created_at: Date
    updated_at: Date
  }
  greenfield_event_deliveries: {
    delivery_id: string
    event_id: string
    subscriber_id: string
    target_type: GreenfieldEventDeliveryTargetType
    target_key: string
    status: GreenfieldEventDeliveryStatus
    payload: unknown
    available_at: Date
    lease_owner: string | null
    lease_expires_at: Date | null
    attempt_count: number
    maximum_attempts: number
    failure_code: string | null
    failure_message: string | null
    delivered_at: Date | null
    created_at: Date
    updated_at: Date
  }
  greenfield_event_inbox: {
    subscriber_id: string
    event_id: string
    processing_state: 'received' | 'processing' | 'completed' | 'failed' | 'skipped'
    first_received_at: Date
    last_attempted_at: Date | null
    completed_at: Date | null
    attempt_count: number
    failure_code: string | null
  }
  greenfield_event_replay_requests: {
    replay_id: string
    mode: 'event' | 'event_type' | 'date_range' | 'aggregate' | 'dead_letters'
    requested_by_actor_id: string | null
    reason: string
    request_id: string
    correlation_id: string
    selector: unknown
    dry_run: boolean
    state: 'planned' | 'running' | 'completed' | 'cancelled' | 'failed'
    planned_count: number
    replayed_count: number
    failure_code: string | null
    created_at: Date
    updated_at: Date
    completed_at: Date | null
  }
  search_documents: {
    document_id: string
    schema_version: '1.0.0'
    entity_type: GreenfieldSearchEntityType
    entity_id: string
    source_version: number
    account_id: string | null
    owner_id: string | null
    title: string | null
    body: string | null
    summary: string | null
    keywords: string[]
    tags: string[]
    visibility: GreenfieldSearchVisibility
    status: GreenfieldSearchDocumentStatus
    language: string | null
    metadata: unknown
    created_at: Date
    updated_at: Date
    indexed_at: Date
    search_vector: unknown
  }
  search_projection_state: {
    projector_id: string
    entity_type: GreenfieldSearchEntityType
    last_event_id: string | null
    last_processed_at: Date | null
    last_success_at: Date | null
    last_failure_at: Date | null
    last_failure_code: string | null
    processed_count: number
    failed_count: number
    lag_seconds: number
  }
  search_projection_failures: {
    failure_id: string
    projector_id: string
    event_id: string
    entity_type: GreenfieldSearchEntityType
    entity_id: string
    failure_code: string
    attempt_count: number
    first_failed_at: Date
    last_failed_at: Date
    resolved_at: Date | null
    sanitised_details: unknown
  }
  saved_searches: {
    saved_search_id: string
    account_id: string
    name: string
    query: string
    filters: unknown
    created_at: Date
    updated_at: Date
  }
  recent_searches: {
    recent_search_id: string
    account_id: string
    query: string
    normalized_query: string
    filters: unknown
    searched_at: Date
    created_at: Date
  }
  search_query_metrics: {
    request_id: string
    account_id: string | null
    actor_id: string | null
    entity_types: string[]
    took_ms: number
    result_count: number
    created_at: Date
  }
  search_reindex_requests: {
    reindex_id: string
    mode: GreenfieldSearchReindexMode
    entity_type: GreenfieldSearchEntityType | null
    entity_id: string | null
    account_id: string | null
    dry_run: boolean
    reason: string
    requested_by_actor_id: string | null
    request_id: string
    correlation_id: string
    state: GreenfieldSearchReindexState
    processed_count: number
    failure_code: string | null
    cancellation_requested_at: Date | null
    created_at: Date
    updated_at: Date
    completed_at: Date | null
  }
  activity_items: {
    id: string
    group_key: string
    type: string
    actor_id: string | null
    icon: string | null
    description: string
    preview: string | null
    action_label: string | null
    occurred_at: Date
    created_at: Date
    deleted_at: Date | null
  }
  reels: {
    id: string
    author_actor_id: string
    caption: string
    source: string
    colour: string
    like_count: number
    reply_count: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  trending_topics: {
    id: string
    label: string
    post_count: number
    score: number
    rank_basis: 'engagement' | 'views'
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  featured_modules: {
    id: string
    payload: unknown
    sort_order: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }

  // --- Phase 6 ---

  sessions: {
    id: string
    actor_id: string
    status: SessionStatus
    token_hash: string
    created_at: Date
    expires_at: Date
    last_seen_at: Date
    revoked_at: Date | null
    updated_at: Date
    version: number
  }
  session_capabilities: {
    id: string
    session_id: string
    capability: string
    granted_at: Date
    revoked_at: Date | null
    created_at: Date
    updated_at: Date
  }
  notifications: {
    id: string
    recipient_actor_id: string
    actor_id: string | null
    type: NotificationType
    category: NotificationCategory
    channels: unknown
    dedupe_key: string | null
    aggregate_count: number
    aggregate_window_started_at: Date | null
    last_aggregated_at: Date | null
    resource_type: string | null
    resource_id: string | null
    body: string
    title: string | null
    deep_link: string | null
    read_at: Date | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
    priority_tier: 'always_interrupt' | 'interrupt' | 'standard' | 'digest' | 'held' | null
    priority_reason: string | null
    priority_scope: string | null
    digest_due_at: Date | null
    digest_bundled_at: Date | null
    dismissed_at: Generated<Date | null>
    snoozed_until: Generated<Date | null>
  }
  notification_tray_preferences: {
    recipient_actor_id: string
    history_enabled: boolean
    updated_at: Date
  }
  push_device_tokens: {
    id: string
    account_id: string
    actor_id: string
    token: string
    platform: 'ios'
    environment: 'development' | 'production'
    bundle_id: string
    app_version: string | null
    device_name: string | null
    locale: string | null
    timezone: string | null
    created_at: Date
    updated_at: Date
    last_seen_at: Date
    disabled_at: Date | null
    disabled_reason: string | null
  }
  push_notification_preferences: {
    actor_id: string
    push_enabled: boolean
    likes_enabled: boolean
    comments_enabled: boolean
    replies_enabled: boolean
    mentions_enabled: boolean
    follows_enabled: boolean
    messages_enabled: boolean
    stories_enabled: boolean
    moliboo_care_enabled: boolean
    gubic_invites_enabled: boolean
    live_enabled: boolean
    quiet_hours_enabled: boolean
    quiet_hours_start: string
    quiet_hours_end: string
    quiet_hours_manual_active: boolean
    quiet_hours_manual_until: Date | null
    timezone: string
    version: number
    created_at: Date
    updated_at: Date
  }
  push_deliveries: {
    id: string
    recipient_actor_id: string
    notification_id: string | null
    category: string
    actor_id: string | null
    title: string | null
    body: string
    deep_link: string | null
    thread_id: string | null
    data: unknown
    admin_send_id: string | null
    status: 'queued' | 'sending' | 'sent' | 'suppressed' | 'failed' | 'dead_letter'
    attempts: number
    next_attempt_at: Date
    lease_expires_at: Date | null
    last_error: string | null
    sent_count: number
    created_at: Date
    updated_at: Date
  }
  web_push_subscriptions: {
    id: string
    account_id: string
    actor_id: string
    endpoint: string
    p256dh: string
    auth: string
    user_agent: string | null
    created_at: Date
    updated_at: Date
    last_used_at: Date | null
    disabled_at: Date | null
    disabled_reason: string | null
  }
  push_admin_sends: {
    id: string
    sender_actor_id: string
    sender_account_id: string
    sender_handle: string
    title: string
    body: string
    deep_link: string | null
    audience_type: 'all' | 'accounts'
    audience: unknown
    audience_count: number
    enqueued_count: number
    skipped_count: number
    content_hash: string
    created_at: Date
  }
  notification_rules: {
    key: string
    name: string
    description: string
    enabled: boolean
    config: unknown
    created_at: Date
    updated_at: Date
  }
  notification_rule_fires: {
    id: string
    rule_key: string
    account_id: string
    actor_id: string
    channel: 'web' | 'apns' | 'both'
    title: string
    body: string
    deep_link: string | null
    delivery_id: string
    fired_at: Date
    created_at: Date
  }
  notification_preferences: {
    id: string
    actor_id: string
    follow_enabled: boolean
    like_enabled: boolean
    reaction_enabled: boolean
    repost_enabled: boolean
    quote_enabled: boolean
    reply_enabled: boolean
    comment_enabled: boolean
    mention_enabled: boolean
    module_event_enabled: boolean
    extension_enabled: boolean
    admin_announcement_enabled: boolean
    live_enabled: boolean
    in_app_enabled: boolean
    email_enabled: boolean
    web_push_enabled: boolean
    frequency: NotificationFrequency
    digest_mode: boolean
    quiet_hours: unknown
    channel_preferences: unknown
    category_preferences: unknown
    module_preferences: unknown
    connector_failure_enabled: boolean
    ai_completion_enabled: boolean
    automation_failure_enabled: boolean
    dimon_transaction_confirmation_enabled: boolean
    bundle_style: 'individual' | 'focus' | 'digest'
    created_at: Date
    updated_at: Date
    version: number
  }
  blocks: {
    id: string
    blocker_actor_id: string
    blocked_actor_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  mutes: {
    id: string
    muter_actor_id: string
    muted_actor_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  reports: {
    id: string
    reporter_actor_id: string
    target_type: ReportTargetType
    target_id: string
    category: ReportCategory
    details: string
    status: ReportStatus
    evidence_refs: unknown
    reviewed_by_actor_id: string | null
    reviewed_at: Date | null
    resolution: string | null
    on_behalf_of_actor_id: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  moderation_actions: {
    id: string
    report_id: string | null
    actor_id: string | null
    action_type: string
    metadata: unknown
    created_at: Date
    updated_at: Date
  }
  greenfield_post_shares: {
    share_id: string
    actor_id: string
    post_id: string
    channel: 'copy-link' | 'native' | 'direct' | 'external'
    idempotency_key: string | null
    created_at: Date
  }
  background_jobs: {
    id: string
    job_type: string
    payload: unknown
    status: BackgroundJobStatus
    priority: number
    available_at: Date
    lease_owner: string | null
    lease_expires_at: Date | null
    attempt_count: number
    maximum_attempts: number
    last_error: string | null
    created_at: Date
    updated_at: Date
    completed_at: Date | null
    owner_type: Generated<BackgroundJobOwnerType>
    owner_id: Generated<string>
    owner_account_id: Generated<string | null>
    product_id: Generated<string | null>
    installation_id: Generated<string | null>
    release_id: Generated<string | null>
    action: string
    service_id: Generated<string>
    dispatch_mode: Generated<BackgroundJobDispatchMode>
    timeout_ms: Generated<number>
    idempotency_key: Generated<string | null>
    trace_id: string
    started_at: Generated<Date | null>
    finished_at: Generated<Date | null>
    result_reference: Generated<string | null>
    error_class: Generated<string | null>
    error_code: Generated<string | null>
  }
  greenfield_mail_jobs: {
    mail_job_id: string
    template_id: string
    recipient_account_id: string | null
    recipient_address: string
    recipient_hash: string
    recipient_domain: string
    recipient_safe: string
    locale: string
    variables: unknown
    subject: string
    text_body: string
    html_body: string
    status: MailJobStatus
    attempt_count: number
    maximum_attempts: number
    provider_message_id: string | null
    failure_category: MailFailureCategory | null
    failure_message: string | null
    correlation_id: string | null
    sender_account_id: Generated<string | null>
    sender_mail_identity_id: Generated<string | null>
    inmail_conversation_id: Generated<string | null>
    inmail_message_id: Generated<string | null>
    available_at: Date
    queued_at: Date
    sending_at: Date | null
    sent_at: Date | null
    failed_at: Date | null
    dead_lettered_at: Date | null
    created_at: Date
    updated_at: Date
  }
  greenfield_mail_messages: {
    message_id: string
    mail_identity_id: string
    direction: 'inbound' | 'outbound'
    rfc822_message_id: string | null
    in_reply_to: string | null
    references_header: string | null
    thread_root_message_id: string | null
    from_address: string
    from_display_name: string | null
    to_addresses: Generated<string[]>
    cc_addresses: Generated<string[]>
    subject_raw: string | null
    text_body_full: string | null
    html_body_sanitized: string | null
    has_attachments: Generated<boolean>
    imap_uidvalidity: number | null
    imap_uid: number | null
    imap_folder: Generated<string>
    received_at: Date | null
    created_at: Generated<Date>
  }
  greenfield_mail_sync_state: {
    mail_identity_id: string
    uidvalidity: number | null
    last_uid: number | null
    last_polled_at: Date | null
    last_success_at: Date | null
    consecutive_failures: Generated<number>
    last_error_code: string | null
    last_error_message: string | null
    updated_at: Generated<Date>
  }
  greenfield_newsroom_editions: {
    edition_id: string
    kind: 'morning-paper' | 'week-in-review' | 'announcement' | 'module-release-note'
    status: 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled'
    author_account_id: string
    module_id: string | null
    headline: string
    subject: string
    standfirst: string | null
    blocks: unknown
    audience: 'digest-readers' | 'everyone' | 'test-group' | 'module-installers'
    scheduled_for: Date | null
    test_sent_at: Date | null
    sent_at: Date | null
    review_status: 'pending' | 'approved' | 'rejected'
    review_note: string | null
    reviewed_by_account_id: string | null
    reviewed_at: Date | null
    created_at: Generated<Date>
    updated_at: Generated<Date>
  }
  greenfield_newsroom_sends: {
    edition_id: string
    recipient_account_id: string
    mail_job_id: string | null
    inmail_conversation_id: string | null
    status: Generated<'claimed' | 'queued' | 'sent' | 'failed'>
    created_at: Generated<Date>
  }
  job_failures: {
    id: string
    job_id: string
    job_type: string
    payload: unknown
    error_code: string
    error_message: string
    permanent: boolean
    payload_fingerprint: string
    error_class: string | null
    created_at: Date
  }
  atproto_connections: {
    id: string
    actor_id: string
    did: string
    handle: string
    pds_url: string
    status: AtprotoConnectionStatus
    granted_scopes: string[]
    connected_at: Date | null
    refreshed_at: Date | null
    disconnected_at: Date | null
    last_error_code: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  atproto_oauth_states: {
    id: string
    state: string
    actor_id: string
    session_id: string
    client_kind: AtprotoClientKind
    return_route: string
    request_scope: string
    created_at: Date
    expires_at: Date
    consumed_at: Date | null
    updated_at: Date
  }
  atproto_oauth_sessions: {
    id: string
    connection_id: string
    encrypted_session: Buffer
    encryption_key_version: number
    created_at: Date
    updated_at: Date
    revoked_at: Date | null
  }
  atproto_publication_preferences: {
    id: string
    actor_id: string
    enabled: boolean
    default_mode: AtprotoPublicationMode
    publish_profile_extension: boolean
    publish_module_metadata: boolean
    created_at: Date
    updated_at: Date
    version: number
  }
  atproto_publications: {
    id: string
    connection_id: string
    local_record_type: string
    local_record_id: string
    collection: string
    rkey: string | null
    at_uri: string | null
    cid: string | null
    status: AtprotoPublicationStatus
    attempt_count: number
    published_at: Date | null
    deleted_at: Date | null
    last_error_code: string | null
    next_retry_at: Date | null
    created_at: Date
    updated_at: Date
    version: number
  }
  atproto_records: {
    did: string
    collection: string
    rkey: string
    uri: string
    cid: string
    record_json: unknown
    indexed_at: Date
    deleted_at: Date | null
    source_cursor: string | null
    created_at: Date
    updated_at: Date
  }
  atproto_sync_checkpoints: {
    source: string
    cursor: string
    updated_at: Date
    last_success_at: Date | null
  }
  atproto_dead_letters: {
    id: string
    source: string
    payload: unknown
    error_code: string
    error_message: string
    created_at: Date
    resolved_at: Date | null
  }
  operational_controls: {
    key: string
    value: unknown
    updated_at: Date
    updated_by: string | null
  }
  greenfield_worker_heartbeats: {worker_id: string; release_sha: string | null; started_at: Date; last_seen_at: Date}
  greenfield_support_cases: {case_id: string; reference: string; account_id: string; category: 'help' | 'bug' | 'account' | 'privacy' | 'safety' | 'feedback'; subject: string; message: string; diagnostics: unknown | null; state: 'OPEN' | 'ANSWERED' | 'CLOSED'; idempotency_key: string; mail_job_id: string | null; created_at: Date; updated_at: Date}
  greenfield_account_app_preferences: {account_id: string; preferences: unknown; version: number; updated_at: Date}
  greenfield_digest_deliveries: {account_id: string; digest_kind: 'weekly' | 'morning'; period_key: string; outcome: 'queued' | 'quiet' | 'no-email'; mail_job_id: string | null; summary: unknown; created_at: Date}
  greenfield_creator_ledger_entries: {entry_id: string; account_id: string; entry_kind: 'earning' | 'payout' | 'refund' | 'fee' | 'adjustment'; amount_minor: string | number; currency: string; description: string; source: string; source_reference: string | null; occurred_at: Date; created_at: Date}
  greenfield_creator_profiles: {account_id: string; enabled: boolean; stripe_account_id: string | null; created_at: Date; updated_at: Date}
  greenfield_creator_gift_catalogue: {gift_id: string; code: string; name: string; price_minor: string | number; currency: string; sort_order: number; active: boolean; created_at: Date}
  greenfield_creator_subscriptions: {subscription_id: string; fan_account_id: string; creator_account_id: string; tier_id: string; status: 'pending_payment' | 'active' | 'cancelling' | 'cancelled' | 'past_due'; provider: string; provider_reference: string | null; provider_customer_reference: string | null; provider_price_reference: string | null; current_period_start: Date | null; current_period_end: Date | null; cancel_at_period_end: boolean; created_at: Date; updated_at: Date}
  greenfield_creator_tips: {tip_id: string; sender_account_id: string; creator_account_id: string; amount_minor: string | number; currency: string; message: string | null; status: 'pending_payment' | 'settled' | 'failed' | 'refunded'; provider: string; provider_reference: string | null; created_at: Date; updated_at: Date}
  greenfield_creator_gifts: {gift_id: string; sender_account_id: string; creator_account_id: string; catalogue_gift_id: string; target_kind: 'post' | 'live_stream'; target_id: string; quantity: number; amount_minor: string | number; currency: string; status: 'pending_payment' | 'settled' | 'failed' | 'refunded'; provider: string; provider_reference: string | null; created_at: Date; updated_at: Date}
  greenfield_creator_payouts: {payout_id: string; account_id: string; amount_minor: string | number; currency: string; state: 'requested' | 'processing' | 'paid' | 'failed'; provider: string; provider_reference: string | null; requested_at: Date; completed_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_ad_fills: {fill_id: string; module_id: string; release_id: string; publisher_id: string; slot_id: string; format: 'banner' | 'interstitial' | 'rewarded'; campaign_id: string; creative: unknown; value_impression_minor: string | number; value_click_minor: string | number; account_id: string; expires_at: Date; created_at: Date}
  greenfield_ad_reports: {report_id: string; fill_id: string; module_id: string; slot_id: string; event: 'impression' | 'click'; account_id: string; gross_minor: string | number; currency: string; settlement_status: 'settled' | 'skipped'; settlement_reason: string | null; earning_minor: string | number; publisher_account_id: string | null; reported_at: Date; created_at: Date}
  greenfield_creator_post_views: {view_id: string; post_id: string; viewer_actor_id: string; viewed_date: Date; created_at: Date}
  greenfield_creator_profile_views: {view_id: string; profile_id: string; viewer_actor_id: string; viewed_date: Date; created_at: Date}
  greenfield_commerce_invoices: {invoice_id: string; account_id: string; invoice_number: string; state: 'open' | 'paid' | 'void' | 'refunded'; description: string; total_minor: string | number; currency: string; provider: string; provider_reference: string | null; issued_at: Date; paid_at: Date | null; created_at: Date}
  greenfield_accounts: {account_id: string; principal_id: Generated<string | null>; principal_tombstoned_at: Generated<Date | null>; primary_handle: string; status: 'pendingVerification' | 'active' | 'suspended' | 'deactivated' | 'deleted'; is_test_account: Generated<boolean>; date_of_birth: Date | null; created_at: Date; updated_at: Date}
  greenfield_family_links: {id: string; parent_actor_id: string; teen_actor_id: string; status: 'pending' | 'active' | 'declined' | 'revoked'; requested_by: 'parent' | 'teen'; parent_age_verified: boolean; created_at: Date; updated_at: Date; decided_at: Date | null; revoked_at: Date | null; deleted_at: Date | null; version: number}
  greenfield_teen_safety_settings: {actor_id: string; daily_screen_time_minutes: number | null; quiet_hours_enabled: boolean; quiet_hours_start: number; quiet_hours_end: number; quiet_hours_time_zone: string | null; messaging_mode: 'followed-only' | 'parents-only' | 'off'; sensitive_content_limited: boolean; downloads_enabled: boolean; allow_public_profile: boolean; allow_public_profile_granted_by_actor_id: string | null; allow_public_profile_granted_at: Date | null; limits_set_by_parent: boolean; created_at: Date; updated_at: Date; version: number}
  greenfield_teen_daily_activity: {actor_id: string; day: Date; active_minutes: number; last_heartbeat_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_handles: {handle: string; account_id: string; status: 'active' | 'released' | 'reserved'; created_at: Date; released_at: Date | null; hold_until: Date | null}
  greenfield_blocked_handles: {handle: string; category: 'abuse' | 'fraud' | 'impersonation' | 'legal'; source: string; created_by: string | null; created_at: Date}
  greenfield_handle_watchlist: {account_id: string; handle: string; created_at: Date}
  greenfield_handle_history: {history_id: string; account_id: string; handle: string; action: string; created_at: Date}
  greenfield_reserved_handles: {handle: string; reason: string; created_at: Date}
  greenfield_reserved_identifiers: {identifier: string; registry_version: string; applies_to: string[]; reason: string; created_at: Date}
  greenfield_auth_identities: {identity_id: string; account_id: string; kind: 'email' | 'passkey' | 'oidc'; identifier: string; verified_at: Date | null; metadata: unknown; created_at: Date; updated_at: Date}
  greenfield_mail_identities: {mail_identity_id: string; account_id: string; contact_identity_id: string | null; local_part: string; domain: string; address: string; state: MailIdentityState; provider: string | null; provider_reference: string | null; forwarding_enabled: boolean; forwarding_destination: string | null; forwarding_destination_hash: string | null; keep_local_copy: boolean; quota_bytes: number | null; storage_used_bytes: number | null; retry_count: number; last_error_code: string | null; last_error_message: string | null; adopted_at: Date | null; provisioned_at: Date | null; activated_at: Date | null; suspended_at: Date | null; resumed_at: Date | null; released_at: Date | null; failed_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_mail_identity_requests: {request_id: string; mail_identity_id: string; account_id: string; request_type: MailIdentityRequestType; state: MailIdentityRequestState; idempotency_key: string; provider: string; payload: unknown; requested_by_account_id: string | null; service_actor: string | null; operator_intent: boolean; attempt_count: number; maximum_attempts: number; last_error_code: string | null; last_error_message: string | null; created_at: Date; updated_at: Date; completed_at: Date | null; failed_at: Date | null}
  greenfield_mailbox_credentials: {credential_id: string; mail_identity_id: string; account_id: string; credential_kind: MailboxCredentialKind; secret_hash: string; encrypted_secret: Buffer | null; encryption_key_version: string | null; created_at: Date; rotated_at: Date | null; revoked_at: Date | null}
  greenfield_mail_identity_events: {event_id: string; mail_identity_id: string | null; account_id: string | null; event_type: string; actor_account_id: string | null; service_actor: string | null; metadata: unknown; created_at: Date}
  greenfield_password_credentials: {account_id: string; password_hash: string; params: unknown; updated_at: Date}
  greenfield_authentication_methods: {method_id: string; account_id: string; method_type: AuthenticationMethodType; display_label: string | null; state: AuthenticationMethodState; strength: AuthenticationStrength; verified_at: Date | null; last_used_at: Date | null; created_at: Date; updated_at: Date; revoked_at: Date | null; metadata: unknown}
  greenfield_auth_challenges: {challenge_id: string; purpose: AuthenticationChallengePurpose; account_id: string | null; method_id: string | null; subject_identifier: string | null; target_hash: string | null; challenge_hash: string; verifier_hash: string | null; verifier_hint: string | null; delivery_channel: AuthenticationDeliveryChannel | null; state: AuthenticationChallengeState; attempt_limit: number; attempt_count: number; rate_limit_key: string | null; expires_at: Date; verified_at: Date | null; consumed_at: Date | null; superseded_at: Date | null; last_attempt_at: Date | null; created_at: Date; metadata: unknown}
  greenfield_auth_challenge_attempts: {attempt_id: string; challenge_id: string | null; account_id: string | null; purpose: string; result: AuthenticationChallengeResult; failure_code: string | null; created_at: Date; metadata: unknown}
  greenfield_auth_rate_limits: {rate_limit_key: string; purpose: string; window_started_at: Date; attempt_count: number; blocked_until: Date | null; updated_at: Date}
  greenfield_passkeys: {passkey_id: string; account_id: string; credential_id: string; public_key: Buffer; counter: number; transports: unknown; created_at: Date; last_used_at: Date | null; method_id: string | null; algorithm: string | null; backup_eligible: boolean | null; backup_state: boolean | null; label: string | null; revoked_at: Date | null}
  greenfield_totp_credentials: {totp_id: string; method_id: string; account_id: string; secret_ciphertext: string; secret_key_id: string; algorithm: string; digits: number; period_seconds: number; state: AuthenticationMethodState; confirmed_at: Date | null; last_used_at: Date | null; created_at: Date; updated_at: Date; revoked_at: Date | null; metadata: unknown}
  greenfield_recovery_code_sets: {set_id: string; method_id: string; account_id: string; state: 'active' | 'invalidated' | 'exhausted' | 'revoked'; generated_at: Date; invalidated_at: Date | null; created_at: Date}
  greenfield_recovery_codes: {code_id: string; set_id: string; account_id: string; code_hash: string; used_at: Date | null; created_at: Date}
  greenfield_external_identities: {external_identity_id: string; method_id: string; account_id: string; provider: 'apple' | 'oidc'; provider_subject: string; provider_issuer: string | null; email: string | null; email_verified: boolean | null; linked_at: Date; last_used_at: Date | null; revoked_at: Date | null; metadata: unknown}
  greenfield_security_events: {event_id: string; account_id: string; session_id: string | null; event_type: string; method_type: AuthenticationMethodType | null; method_id: string | null; severity: SecurityEventSeverity; ip_hash: string | null; user_agent: string | null; metadata: unknown; created_at: Date}
  greenfield_email_verifications: {verification_id: string; account_id: string; token_hash: string; expires_at: Date; consumed_at: Date | null; created_at: Date}
  greenfield_recovery_tokens: {token_id: string; account_id: string; token_hash: string; expires_at: Date; consumed_at: Date | null; created_at: Date}
  greenfield_sessions: {session_id: string; account_id: string; status: 'active' | 'revoked' | 'expired'; family_id: string; created_at: Date; expires_at: Date; revoked_at: Date | null; last_seen_at: Date; user_agent: string | null; ip_hash: string | null; recent_authentication_at: Date | null; authentication_strength: AuthenticationStrength; authentication_method_id: string | null; client_name: string | null; platform: string | null}
  greenfield_session_tokens: {token_id: string; session_id: string; kind: 'access' | 'refresh'; token_hash: string; family_id: string; expires_at: Date; rotated_at: Date | null; reused_at: Date | null; revoked_at: Date | null; created_at: Date}
  greenfield_session_events: {event_id: string; session_id: string | null; account_id: string; event_type: string; metadata: unknown; created_at: Date}
  greenfield_repositories: {repository_id: string; account_id: string; name: string; head_hash: string | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_collections: {collection_id: string; repository_id: string; name: string; schema_id: string; created_at: Date}
  greenfield_records: {record_id: string; repository_id: string; collection: string; schema_id: string; schema_version: number; visibility: 'public' | 'followers' | 'teams' | 'private' | 'system'; data: unknown; revision: number; created_at: Date; updated_at: Date; deleted_at: Date | null}
  greenfield_record_events: {event_id: string; record_id: string; repository_id: string; operation: string; revision: number; previous_hash: string | null; event_hash: string; payload_hash: string; created_at: Date}
  greenfield_checkpoints: {checkpoint_id: string; repository_id: string; head_hash: string; revision: number; signature: string; public_key: string; created_at: Date}
  greenfield_schemas: {schema_id: string; owner: string; status: string; created_at: Date; updated_at: Date}
  greenfield_schema_versions: {schema_version_id: string; schema_id: string; version: number; definition: unknown; visibility_allowance: unknown; validation_limits: unknown; created_at: Date}
  greenfield_extensions: {extension_id: string; slug: string; publisher_account_id: string | null; status: string; created_at: Date; updated_at: Date}
  greenfield_extension_versions: {extension_version_id: string; extension_id: string; version: string; manifest: unknown; status: string; created_at: Date}
  greenfield_extension_installations: {installation_id: string; extension_version_id: string; account_id: string; status: string; config: unknown; legacy_duplicate_allowed: Generated<boolean>; update_policy: Generated<'automaticStable' | 'followChannel' | 'lockedVersion' | 'manual'>; release_channel: Generated<'stable' | 'beta' | 'rc' | 'dev'>; locked_version: string | null; created_at: Date; updated_at: Date}
  greenfield_account_default_providers: {account_id: string; capability_role: string; provider_product_id: string; provider_installation_id: string; selected_by_account_id: string; selected_at: Date; updated_at: Date}
  greenfield_extension_capabilities: {capability_id: string; installation_id: string; capability: string; granted_at: Date; revoked_at: Date | null}
  greenfield_functions: {function_id: string; extension_version_id: string | null; name: string; kind: 'remoteHttp' | 'background' | 'native'; config: unknown; timeout_ms: number; created_at: Date}
  greenfield_tools: {tool_id: string; slug: string; display_name: string; availability: string; manifest: unknown; created_at: Date; updated_at: Date}
  greenfield_plugins: {plugin_id: string; extension_version_id: string | null; manifest: unknown; created_at: Date}
  greenfield_connectors: {connector_id: string; extension_version_id: string | null; manifest: unknown; created_at: Date}
  greenfield_widgets: {widget_id: string; extension_version_id: string | null; manifest: unknown; created_at: Date}
  greenfield_bridges: {bridge_id: string; slug: string; status: string; config: unknown; created_at: Date}
  greenfield_repository_exports: {export_id: string; repository_id: string; status: string; location: string | null; created_at: Date; expires_at: Date | null}
  greenfield_reactions: {reaction_id: string; actor_id: string; post_id: string; reaction_type: 'like' | 'love' | 'laugh' | 'fire' | 'celebrate' | 'insightful' | 'support' | 'curious'; created_at: Date; updated_at: Date}
  greenfield_link_previews: {url_hash: string; url: string; status: 'ok' | 'failed'; preview: unknown; fetched_at: Date}
  greenfield_comments: {comment_id: string; post_id: string; author_actor_id: string; parent_comment_id: string | null; root_comment_id: string | null; text: string; depth: number; reply_count: number; version: number; created_at: Date; updated_at: Date; deleted_at: Date | null; deletion_kind: 'user' | 'moderation' | null; media?: unknown; pinned_at?: Date | null; quoted_comment_id?: string | null}
  greenfield_comment_poll_votes: {comment_id: string; actor_id: string; option_index: number; created_at: Date}
  greenfield_link_blocklist: {domain: string; reason: string; created_at: Date}
  greenfield_comment_reactions: {reaction_id: string; actor_id: string; comment_id: string; reaction_type: 'like' | 'love' | 'laugh' | 'fire' | 'celebrate' | 'insightful' | 'support' | 'curious'; created_at: Date; updated_at: Date}
  greenfield_quote_posts: {post_id: string; quoted_post_id: string; commentary: string; created_at: Date}
  greenfield_mentions: {mention_id: string; source_type: 'post' | 'comment'; source_id: string; mentioned_account_id: string; mentioned_actor_id: string | null; handle_at_mention: string; created_at: Date}
  greenfield_notification_batches: {batch_id: string; recipient_actor_id: string; kind: string; subject_type: string; subject_id: string; batch_key: string; actor_ids: unknown; count: number; preview_text: string | null; created_at: Date; updated_at: Date}
  greenfield_notification_delivery: {delivery_id: string; notification_id: string | null; batch_id: string | null; channel: 'inApp'; status: string; created_at: Date}
  greenfield_appearance_preferences: {account_id: string; mode: 'system' | 'light' | 'dim' | 'dark' | 'oled'; variant: 'standard' | 'forest' | 'ocean' | 'plum' | 'espresso' | 'spaceGray'; surface: 'native' | 'solid' | 'glass' | 'glay' | 'minimalSpatial' | 'skeuomorphic' | 'neomorphic'; accent_id: string; custom_accent: string | null; text_scale: number; bold_text: boolean; reduce_motion: boolean; reduce_transparency: boolean; increase_contrast: boolean; version: number; updated_at: Date}
  greenfield_board_layouts: {account_id: string; board_widget_ids: unknown; version: number; updated_at: Date}
  greenfield_mascot_progress: {account_id: string; progress: unknown; version: number; updated_at: Date}
  greenfield_profile_assemblies: {profile_id: string; owner_account_id: string; name: string; visibility: 'private' | 'public'; origin: 'created' | 'imported' | 'fork'; source_handle: string | null; source_name: string | null; identity: unknown; assembly: unknown; settings: unknown; version: number; created_at: Date; updated_at: Date; deleted_at: Date | null}
  greenfield_active_assembly_profile: {account_id: string; profile_id: string; updated_at: Date}
  greenfield_extension_catalogue: {extension_id: string; slug: string; kind: string; name: string; description: string; version: string; publisher: string; trust: string; permissions: unknown; compatibility: unknown; manifest: unknown; catalogue_status: string; executable: boolean; distribution_model: GreenfieldDistributionModel; entitlement_id: string | null; created_at: Date; updated_at: Date}
  greenfield_catalogue_delistings: {delisting_id: string; extension_id: string; reason: string; delisted_by_account_id: string; delisted_at: Date; relist_reason: string | null; relisted_by_account_id: string | null; relisted_at: Date | null}
  greenfield_extension_lifecycle_events: {event_id: string; account_id: string; extension_id: string; event: string; from_status: string | null; to_status: string | null; detail: unknown; created_at: Date}
  greenfield_extension_failures: {failure_id: string; account_id: string; extension_id: string; installation_id: string | null; code: string; message: string; retryable: boolean; created_at: Date}
  greenfield_function_jobs: {job_id: string; account_id: string; function_id: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired'; input: unknown; output: unknown | null; error_message: string | null; created_at: Date; started_at: Date | null; completed_at: Date | null; expires_at: Date}
  greenfield_publishers: {publisher_id: string; display_name: string; website: string | null; status: GreenfieldPublisherStatus; trust_level: GreenfieldModuleTrustLevel; created_at: Date; updated_at: Date; verified_at: Date | null; suspended_at: Date | null; revoked_at: Date | null}
  greenfield_publisher_namespaces: {namespace: string; publisher_id: string; verification_method: string; verification_evidence: unknown; verified_at: Date | null; revoked_at: Date | null; created_at: Date}
  greenfield_module_versions: {module_version_id: string; extension_version_id: string; module_id: string; version: string; publisher_id: string; manifest: unknown; status: GreenfieldModuleReleaseState; created_at: Date; updated_at: Date}
  greenfield_module_releases: {release_id: string; module_version_id: string; extension_id: string; extension_version_id: string; module_id: string; version: string; publisher_id: string; release_state: GreenfieldModuleReleaseState; release_channel: Generated<'stable' | 'beta' | 'rc' | 'dev'>; source_repository: string; source_commit: string; manifest_path: string; manifest_sha256: string; release_sha256: string | null; signature_key_id: string | null; signature: string | null; compatibility: unknown; license_status: GreenfieldModuleLicenseStatus; trust_level: GreenfieldModuleTrustLevel; product_kind: GreenfieldExtensionProductKind; monetisation_mode: GreenfieldMonetisationMode; monetisation_json: unknown; extension_product: unknown; published_at: Date | null; quarantined_at: Date | null; revoked_at: Date | null; superseded_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_module_update_feed_reads: {account_id: string; release_id: string; read_at: Generated<Date>}
  greenfield_feed_pins: {account_id: string; feed_id: string; module_id: string | null; position: number; pinned_at: Generated<Date>}
  greenfield_feed_likes: {actor_id: string; feed_id: string; liked_at: Generated<Date>}
  greenfield_custom_feeds: {id: string; owner_account_id: string; title: string; description: string; icon: string | null; definition: unknown; ranking: string; created_at: Date; updated_at: Date}
  greenfield_custom_feed_follows: {feed_id: string; follower_account_id: string; followed_at: Generated<Date>}
  greenfield_topic_feeds: {slug: string; title: string; description: string; icon: string | null; kind: 'hashtag' | 'local'; tags: string[]; sort_order: number; enabled: boolean; created_at: Generated<Date>; updated_at: Generated<Date>; deleted_at: Date | null}
  greenfield_hashtag_follows: {account_id: string; tag: string; created_at: Generated<Date>}
  greenfield_algorithm_topic_controls: {account_id: string; tag: string; preference: 'more' | 'less' | 'muted'; updated_at: Generated<Date>}
  greenfield_topic_rests: {account_id: string; tag: string; rests_until: Date; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_author_content_quiet: {viewer_actor_id: string; author_actor_id: string; content_type: 'reposts'; created_at: Generated<Date>}
  greenfield_starter_packs: {id: string; owner_account_id: string; title: string; description: string; icon: string | null; created_at: Date; updated_at: Date}
  greenfield_starter_pack_members: {pack_id: string; member_actor_id: string; position: number}
  greenfield_starter_pack_feeds: {pack_id: string; feed_id: string; position: number}
  greenfield_starter_pack_follows: {pack_id: string; follower_account_id: string; followed_at: Generated<Date>}
  greenfield_year_recaps: {recap_id: string; account_id: string; year: number; payload: unknown; card_count: number; complete: boolean; share_token: string | null; share_created_at: Date | null; generated_at: Date; updated_at: Date}
  greenfield_bots: {bot_id: string; owner_account_id: string; actor_id: string; handle: string; display_name: string; description: string; token_hash: string; webhook_url: string | null; webhook_signing_secret: string | null; commands: unknown; linked_mini_app_ids: unknown; status: string; created_at: Date; updated_at: Date}
  greenfield_mini_apps: {mini_app_id: string; version: string; publisher_account_id: string; owner_bot_id: string | null; forge_draft_id: string | null; kind: string; package_hash: string | null; signature: string | null; signature_key_id: string | null; manifest: unknown; surfaces: unknown; status: string; category: string; title: string; description: string; icon_url: string | null; install_count: number; created_at: Date; updated_at: Date}
  greenfield_mini_app_installs: {install_id: string; account_id: string; mini_app_id: string; version: string; installed_at: Date; uninstalled_at: Date | null}
  greenfield_bot_events: {event_id: string; bot_id: string; event_type: string; conversation_id: string | null; actor_id: string | null; message_id: string | null; payload: unknown; webhook_status: string | null; created_at: Date}
  greenfield_bot_message_keyboards: {message_id: string; bot_id: string; keyboard: unknown; created_at: Date}
  greenfield_news_items: {news_item_id: string; source_id: string; guid: string; title: string; description: string; url: string; image_url: string | null; published_at: Date; fetched_at: Generated<Date>; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_module_ratings: {rating_id: string; module_id: string; account_id: string; rating: number; created_at: Date; updated_at: Date}
  greenfield_module_reviews: {review_id: string; account_id: string; module_id: string; version: string; rating: number; review_text: string | null; hidden_at: Date | null; hidden_by_account_id: string | null; hidden_reason: string | null; created_at: Date; updated_at: Date}
  greenfield_module_sources: {source_id: string; release_id: string; provider: 'github'; repository: string; repository_id: string | null; default_branch: string | null; commit: string; manifest_path: string; release_tag: string | null; release_asset_name: string | null; fetched_at: Date; etag: string | null}
  greenfield_module_dependencies: {dependency_id: string; release_id: string; module_id: string; dependency_module_id: string; version_range: string; optional: boolean; reason: string | null; created_at: Date}
  greenfield_module_permissions: {permission_id: string; release_id: string; permission: string; reason: string; risk: 'low' | 'medium' | 'high' | 'restricted'; requested_at: Date}
  greenfield_module_permission_reviews: {review_id: string; installation_id: string | null; release_id: string; account_id: string; granted_permissions: unknown; denied_permissions: unknown; high_risk_increase: boolean; idempotency_key: string; reviewed_at: Date}
  greenfield_module_install_plans: {plan_id: string; account_id: string; release_id: string; installation_id: string | null; requested_version: string; resolved_dependencies: unknown; permission_decision: unknown; status: 'created' | 'queued' | 'claimed' | 'completed' | 'failed' | 'cancelled'; idempotency_key: string; install_descriptor: unknown | null; install_descriptor_sha256: string | null; created_at: Date; updated_at: Date}
  greenfield_module_contributions: {contribution_id: string; release_id: string; module_id: string; contribution_type: 'route' | 'profileTab' | 'boardSurface' | 'setting' | 'schema' | 'tool' | 'function' | 'interModuleAction' | 'widget' | 'plugin' | 'connector' | 'job' | 'event' | 'feed' | 'newsroom' | 'browserExtension' | 'composerPanel' | 'effect'; contribution_key: string; manifest: unknown; execution_required: boolean; registration_status: 'declared' | 'registered' | 'disabled' | 'quarantined' | 'revoked'; created_at: Date; updated_at: Date}
  greenfield_module_contribution_states: {account_id: string; module_id: string; contribution_key: string; enabled: boolean; created_at: Date; updated_at: Date}
  greenfield_module_license_evidence: {evidence_id: string; release_id: string; evidence_type: 'rootLicense' | 'packageMetadata' | 'readmeDeclaration' | 'registryMetadata' | 'maintainerStatement' | 'founderOverride' | 'firstPartyPolicy'; summary: string; source_path: string | null; checksum: string | null; created_at: Date}
  greenfield_module_release_integrity: {integrity_id: string; release_id: string; manifest_sha256: string; release_sha256: string | null; schema_sha256: unknown; settings_schema_sha256: string | null; source_commit: string; verified_at: Date | null; mismatch_at: Date | null}
  greenfield_module_release_signatures: {signature_id: string; release_id: string; signature_key_id: string; signature: string; algorithm: string; verified_at: Date | null; revoked_at: Date | null; statement: unknown | null; statement_sha256: string | null; verification_state: 'pending' | 'verified' | 'invalid' | 'unknownKey' | 'revokedKey' | null; verification_detail: string | null; public_key_fingerprint: string | null; observed_at: Date | null}
  greenfield_nodus_model_releases: {id: string; platform: string; version: string; release_number: number; status: 'draft' | 'published' | 'superseded' | 'deprecated'; descriptor: unknown; manifest_sha256: string; origin_url: string; published_at: Date | null; supersedes_version: string | null; created_by: string | null; created_at: Date; updated_at: Date}
  greenfield_nodus_model_release_signatures: {signature_id: string; release_id: string; signature_key_id: string; signature: string; algorithm: string; statement: unknown; statement_sha256: string; verification_state: 'pending' | 'verified' | 'invalid' | 'unknownKey' | 'revokedKey'; verification_detail: string | null; public_key_fingerprint: string | null; observed_at: Date; created_at: Date}
  greenfield_publisher_signing_keys: {key_id: string; publisher_id: string; algorithm: 'Ed25519'; public_key_pem: string; fingerprint: string; state: 'ACTIVE' | 'ROTATED' | 'REVOKED'; valid_from: Date; valid_until: Date | null; rotated_at: Date | null; rotated_to_key_id: string | null; revoked_at: Date | null; revocation_reason: string | null; registered_by_account_id: string | null; created_at: Date; updated_at: Date}
  greenfield_publisher_signing_key_events: {event_id: string; key_id: string; publisher_id: string; event_type: 'registered' | 'rotated' | 'revoked'; related_key_id: string | null; reason: string | null; actor_account_id: string | null; created_at: Date}
  greenfield_module_installation_settings: {settings_id: string; installation_id: string; module_id: string; scope: 'account' | 'installation' | 'team'; schema_version: number; values: unknown; secret_refs: unknown; version: number; updated_by: string | null; updated_at: Date}
  greenfield_module_settings_versions: {settings_version_id: string; settings_id: string; version: number; values: unknown; secret_refs: unknown; changed_by: string | null; created_at: Date}
  greenfield_module_sync_sources: {sync_source_id: string; provider: 'github'; repository: string; enabled: boolean; config: unknown; created_at: Date; updated_at: Date}
  greenfield_module_sync_runs: {sync_run_id: string; sync_source_id: string | null; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; started_at: Date | null; completed_at: Date | null; summary: unknown; created_at: Date}
  greenfield_module_sync_failures: {sync_failure_id: string; sync_run_id: string | null; repository: string | null; code: string; message: string; retryable: boolean; created_at: Date}
  greenfield_module_quarantines: {quarantine_id: string; release_id: string; reason: string; policy_action: 'warn' | 'disableExecutableContributions' | 'block'; created_by: string | null; created_by_database_role: Generated<string | null>; created_at: Date; lifted_at: Date | null; lifted_by_account_id: Generated<string | null>; lifted_by_database_role: Generated<string | null>; lift_reason: Generated<string | null>}
  greenfield_module_quarantine_events: {event_id: string; quarantine_id: string; release_id: string; event_type: 'recorded' | 'lifted'; actor_account_id: string | null; actor_database_role: string; reason: string; restored_release_state: 'pendingReview' | 'verified' | 'published' | null; database_transaction_id: string; created_at: Date}
  greenfield_module_revocations: {revocation_id: string; scope: 'release' | 'module' | 'publisher' | 'signingKey'; target_id: string; publisher_id: Generated<string | null>; reason: string; created_by: string | null; created_by_database_role: Generated<string | null>; created_at: Date}
  greenfield_module_views: {view_id: string; release_id: string; module_id: string; view_key: string; view_kind: GreenfieldModuleViewKind; collection: string | null; title: string; declaration: unknown; required_capabilities: unknown; registration_status: GreenfieldModuleRuntimeRegistrationStatus; created_at: Date; updated_at: Date}
  greenfield_module_actions: {action_row_id: string; release_id: string; module_id: string; action_id: string; action_kind: GreenfieldModuleActionKind; capability: string; declaration: unknown; registration_status: GreenfieldModuleRuntimeRegistrationStatus; created_at: Date; updated_at: Date}
  greenfield_module_record_collections: {collection_id: string; release_id: string; module_id: string; collection: string; schema_ref: string; default_visibility: GreenfieldModuleRuntimeVisibility; fields: unknown; searchable_fields: unknown; filterable_fields: unknown; sortable_fields: unknown; folder_field: string | null; reference_fields: unknown; schema_definition: unknown; retention_policy: GreenfieldModuleRetentionPolicy; registration_status: GreenfieldModuleRuntimeRegistrationStatus; created_at: Date; updated_at: Date}
  greenfield_module_records: {record_id: string; account_id: string; module_id: string; installation_id: string | null; collection: string; schema_ref: string; visibility: GreenfieldModuleRuntimeVisibility; data: unknown; search_text: string; folder_ref: string | null; source_uri: string | null; retained_after_uninstall: boolean; revision: number; created_at: Date; updated_at: Date; deleted_at: Date | null}
  greenfield_module_record_events: {event_id: string; record_id: string; account_id: string; module_id: string; collection: string; operation: 'create' | 'update' | 'delete' | 'restore' | 'move' | 'purge'; revision: number; previous_hash: string | null; event_hash: string; payload_hash: string; metadata: unknown; created_at: Date}
  greenfield_module_record_versions: {version_id: string; record_id: string; account_id: string; module_id: string; collection: string; revision: number; next_revision: number; data_snapshot: unknown; payload_hash: string; change_source: 'update' | 'restore' | 'import' | 'delete' | 'ai-assisted'; metadata: unknown; created_at: Date}
  greenfield_module_record_revisions: {revision_id: string; account_id: string; installation_id: string | null; module_id: string; record_type: string; record_id: string; revision: number; base_revision: number | null; operation: 'create' | 'update' | 'delete' | 'restore' | 'import'; mutation_id: string | null; actor_id: string | null; data_snapshot: unknown; visibility: GreenfieldModuleRuntimeVisibility; deleted: boolean; payload_hash: string; created_at: Date}
  greenfield_module_record_mutations: {mutation_row_id: string; account_id: string; installation_id: string; module_id: string; mutation_id: string; operation: 'create' | 'update' | 'delete' | 'restore'; record_type: string; record_id: string; payload_hash: string; status: 'pending' | 'completed'; result: unknown | null; created_at: Date; completed_at: Date | null}
  greenfield_module_record_references: {reference_id: string; account_id: string; source_installation_id: string | null; source_module_id: string; source_record_type: string; source_record_id: string; source_revision: number; field_path: string; ordinal: number; target_module_id: string; target_record_type: string; target_record_id: string; created_at: Date}
  greenfield_module_record_media_bindings: {binding_id: string; record_owner_account_id: string; module_id: string; record_type: string; record_id: string; asset_id: string; asset_owner_account_id: string; source_installation_id: string | null; field_path: string | null; role: string | null; order_index: number; caption: string | null; media_type: string | null; filename: string; size: string; content_type: string; created_at: Date; updated_at: Date}
  greenfield_module_record_shares: {share_id: string; owner_account_id: string; recipient_account_id: string; source_installation_id: string | null; module_id: string; record_type: string; record_id: string; permission: 'read' | 'edit'; mutation_id: string; payload_hash: string; created_at: Date; updated_at: Date; expires_at: Date | null; revoked_at: Date | null; visibility_lost_at: Date | null}
  greenfield_module_record_changes: {change_sequence: Generated<string>; account_id: string; installation_id: string | null; owner_account_id: Generated<string | null>; module_id: string; record_type: string; record_id: string; revision: number; operation: 'create' | 'update' | 'delete' | 'restore' | 'import' | 'purge' | 'bind' | 'unbind' | 'reorder' | 'metadata' | 'share' | 'permission' | 'revoke' | 'visibility-lost'; change_kind: Generated<'record' | 'media' | 'sharing' | 'visibility'>; details: Generated<unknown>; deleted: boolean; created_at: Date}
  greenfield_module_action_events: {event_id: string; account_id: string; module_id: string; action_id: string; action_kind: GreenfieldModuleActionEventKind; idempotency_key: string | null; status: 'validated' | 'completed' | 'failed' | 'queued' | 'cancelled'; input_hash: string; result: unknown; error_code: string | null; created_at: Date}
  greenfield_module_export_jobs: {export_id: string; account_id: string; module_id: string; installation_id: string | null; format: 'json' | 'markdown' | 'plain-text' | 'zip'; state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; manifest: unknown; record_count: number; output_ref: string | null; failure_code: string | null; created_by: string | null; created_at: Date; updated_at: Date; completed_at: Date | null}
  greenfield_module_data_retention: {retention_id: string; account_id: string; module_id: string; installation_id: string | null; choice: GreenfieldModuleDataRetentionChoice; record_count: number; export_id: string | null; completed_at: Date | null; created_at: Date}
  greenfield_module_resolved_dependencies: {resolution_id: string; plan_id: string | null; installation_id: string | null; account_id: string; release_id: string; module_id: string; relation: GreenfieldModuleDependencyRelation; target_module_id: string | null; provided_contract: string | null; requested_range: string; resolved_module_id: string | null; resolved_version: string | null; installed: boolean; satisfied: boolean; blocking: boolean; degraded: boolean; reason: string | null; created_at: Date; updated_at: Date}
  greenfield_module_permission_states: {permission_state_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; permission: string; state: GreenfieldModulePermissionState; required: boolean; risk: 'low' | 'medium' | 'high' | 'critical' | 'restricted'; policy_mode: 'observe' | 'warn' | 'require-confirmation' | 'block'; reason: string; granted_at: Date | null; denied_at: Date | null; revoked_at: Date | null; updated_at: Date}
  greenfield_module_capability_registry: {capability_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; capability: string; provider_kind: GreenfieldModuleCapabilityProviderKind; provider_module_id: string | null; provider_installation_id: string | null; state: GreenfieldModulePermissionState; required: boolean; health_state: GreenfieldModuleCapabilityHealthState; declaration: unknown; reason: string | null; created_at: Date; updated_at: Date}
  greenfield_module_service_registrations: {service_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; service_id: string; service_kind: string; version: string; contract_ref: string; permissions: unknown; capabilities: unknown; input_schema_ref: string | null; output_schema_ref: string | null; status: GreenfieldModuleRegistrationStatus2; health_state: GreenfieldModuleCapabilityHealthState; timeout_ms: number; rate_limit_per_minute: number; invocation_depth_limit: number; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_api_registrations: {api_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; api_id: string; method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string; input_schema_ref: string | null; output_schema_ref: string | null; permissions: unknown; side_effects: 'none' | 'read' | 'write' | 'destructive' | 'external' | 'financial'; idempotent: boolean; status: GreenfieldModuleRegistrationStatus2; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_hook_registrations: {hook_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; hook_id: string; hook: string; phase: 'before' | 'after'; target: string; order_index: number; timeout_ms: number; failure_policy: 'observe' | 'warn' | 'require-confirmation' | 'block'; status: GreenfieldModuleRegistrationStatus2; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_lifecycle_transactions: {transaction_id: string; installation_id: string | null; account_id: string; release_id: string | null; module_id: string; action: GreenfieldModuleLifecycleTransactionAction; status: GreenfieldModuleLifecycleTransactionStatus; idempotency_key: string | null; rollback_policy: string; data_retention_choice: GreenfieldModuleDataRetentionChoice | null; metadata: unknown; started_at: Date; completed_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_module_lifecycle_stages: {stage_id: string; transaction_id: string; stage: string; order_index: number; status: GreenfieldModuleLifecycleStageStatus; failure_code: string | null; metadata: unknown; started_at: Date | null; completed_at: Date | null; created_at: Date}
  greenfield_module_storage_allocations: {allocation_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; storage_key: string; storage_kind: GreenfieldModuleRuntimeStorageKind; scope: 'account' | 'installation'; quota_bytes: number | null; retention_policy: string; encrypted: boolean; export_supported: boolean; deletion_supported: boolean; status: GreenfieldModuleStorageAllocationStatus; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_data_resources: {resource_id: string; resource_key: string; owner_account_id: string; product_id: string; installation_id: string; release_id: string; schema_id: string; schema_version: string; primary_storage_mode: GreenfieldDataStorageMode; backend_service_id: string | null; export_handler: string; delete_handler: string; encryption_classification: GreenfieldDataEncryptionClassification; lifecycle_state: GreenfieldDataResourceState; idempotency_key: string; created_at: Date; updated_at: Date; deleted_at: Date | null}
  greenfield_data_resource_owners: {owner_binding_id: string; resource_id: string; account_id: string; owner_role: 'primary' | 'shared' | 'controller'; provenance: string; created_at: Date; released_at: Date | null}
  greenfield_data_storage_bindings: {binding_id: string; resource_id: string; storage_mode: GreenfieldDataStorageMode; service_id: string | null; locator_ref: string; credential_ref: string | null; encryption_classification: GreenfieldDataEncryptionClassification; state: GreenfieldDataStorageBindingState; metadata: unknown; created_at: Date; updated_at: Date; retired_at: Date | null}
  greenfield_data_schema_versions: {schema_version_id: string; resource_id: string; schema_id: string; version: string; definition_sha256: string | null; compatibility: GreenfieldDataSchemaCompatibility; release_id: string; state: GreenfieldDataSchemaState; declared_at: Date; activated_at: Date | null; superseded_at: Date | null}
  greenfield_data_migration_history: {migration_history_id: string; resource_id: string; migration_id: string; from_version: string; to_version: string; migration_sha256: string; reversible: boolean; state: GreenfieldDataMigrationState; attempt: number; audit_ref: string; error_class: string | null; started_at: Date | null; finished_at: Date | null; created_at: Date}
  greenfield_data_retention_policies: {retention_policy_id: string; resource_id: string; mode: GreenfieldDataRetentionMode; ttl_days: number | null; legal_hold: boolean; policy_version: string; metadata: unknown; created_at: Date; updated_at: Date}
  greenfield_data_backup_policies: {backup_policy_id: string; resource_id: string; responsibility: GreenfieldDataBackupResponsibility; mode: GreenfieldDataBackupMode; schedule_ref: string | null; recovery_point_objective_seconds: number | null; recovery_time_objective_seconds: number | null; last_backup_ref: string | null; last_backup_at: Date | null; last_restore_test_at: Date | null; metadata: unknown; created_at: Date; updated_at: Date}
  greenfield_module_secret_refs: {secret_ref: string; installation_id: string; account_id: string; module_id: string; secret_key: string; encrypted_value: Buffer; nonce: Buffer; auth_tag: Buffer; key_version: string; status: GreenfieldModuleSecretStatus; redacted_descriptor: unknown; created_at: Date; updated_at: Date}
  greenfield_module_job_registrations: {job_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; job_key: string; job_kind: string; function_id: string | null; schedule: string | null; retry_policy: unknown; paused: boolean; status: GreenfieldModuleJobRegistrationStatus; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_ui_contribution_registrations: {ui_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; contribution_key: string; surface: GreenfieldModuleUiContributionSurface; status: GreenfieldModuleRegistrationStatus2; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_service_invocations: {invocation_id: string; caller_installation_id: string; provider_installation_id: string; service_registration_id: string; account_id: string; caller_module_id: string; provider_module_id: string; service_id: string; idempotency_key: string; invocation_depth: number; status: GreenfieldModuleServiceInvocationStatus; input_hash: string; output_hash: string | null; policy_code: string; failure_code: string | null; latency_ms: number | null; redacted_input: unknown; redacted_output: unknown; created_at: Date; completed_at: Date | null}
  greenfield_function_implementations: {implementation_id: string; release_id: string; function_id: string; function_version: string; execution_mode: 'server' | 'remote'; handler_key: string | null; endpoint_url: string | null; reviewed: boolean; enabled: boolean; network_allowed: boolean; created_at: Date; updated_at: Date}
  greenfield_function_invocations: {invocation_id: string; account_id: string; installation_id: string; release_id: string; module_id: string; function_id: string; function_version: string; execution_mode: 'host' | 'server' | 'remote' | 'community'; request_identity: string; status: 'created' | 'dispatched' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'host_unavailable' | 'module_unloaded'; success: boolean | null; latency_ms: number | null; error_code: string | null; created_at: Date; completed_at: Date | null}
  greenfield_function_mutations: {mutation_row_id: string; account_id: string; installation_id: string; function_id: string; function_version: string; mutation_id: string; payload_hash: string; status: 'pending' | 'completed'; result: unknown | null; created_at: Date; completed_at: Date | null}
  greenfield_host_function_executors: {executor_id: string; account_id: string; installation_id: string; release_id: string; capabilities: unknown; status: 'available' | 'unavailable'; expires_at: Date; created_at: Date; updated_at: Date}
  greenfield_host_function_requests: {request_id: string; invocation_id: string; executor_id: string | null; account_id: string; installation_id: string; release_id: string; module_id: string; function_id: string; function_version: string; state: 'created' | 'dispatched' | 'completed' | 'cancelled' | 'timed_out' | 'host_unavailable' | 'module_unloaded'; input_payload: unknown; output_payload: unknown | null; output_hash: string | null; deadline_at: Date; created_at: Date; updated_at: Date; completed_at: Date | null}
  greenfield_module_runtime_credentials: {credential_id: string; credential_hash: string; account_id: string; installation_id: string; release_id: string; module_id: string; expires_at: Date; revoked_at: Date | null; created_at: Date}
  greenfield_inter_module_action_requests: {request_id: string; account_id: string; source_installation_id: string; source_module_id: string; target_installation_id: string; target_module_id: string; target_release_id: string; action_id: string; action_version: string; mutation_id: string; payload_hash: string; status: 'pending' | 'completed' | 'failed'; result: unknown | null; latency_ms: number | null; created_at: Date; completed_at: Date | null}
  greenfield_extension_targets: {target_id: string; release_id: string; product_id: string; product_kind: GreenfieldExtensionProductKind; target_product_id: string; version_range: string; required_capabilities: unknown; required_extension_points: unknown; created_at: Date}
  greenfield_extension_points: {extension_point_id: string; release_id: string; product_id: string; point_key: string; title: string; contribution_kinds: unknown; required_capability: string | null; platforms: unknown; max_contributions: number; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_extension_installation_edges: {edge_id: string; account_id: string; source_installation_id: string; source_product_id: string; target_installation_id: string; target_product_id: string; relation: 'targets' | 'requires' | 'optional' | 'recommended'; version_range: string; resolved_version: string; state: 'resolved' | 'enabled' | 'disabled' | 'incompatible' | 'removed'; blocking: boolean; created_at: Date; updated_at: Date}
  greenfield_extension_contribution_registrations: {contribution_registration_id: string; account_id: string; installation_id: string; release_id: string; extension_product_id: string; target_product_id: string; target_installation_id: string | null; contribution_id: string; contribution_kind: GreenfieldExtensionContributionKind; extension_point: string; contract_id: string; required_capability: string | null; platforms: unknown; requires_online: boolean; priority: number; status: GreenfieldExtensionContributionStatus; last_error_code: string | null; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_extension_capability_grants: {grant_id: string; account_id: string; consumer_installation_id: string; consumer_product_id: string; target_installation_id: string; target_product_id: string; capability: string; state: GreenfieldExtensionGrantState; scope_type: 'installation' | 'resource' | 'action'; scope_ref: string | null; approved_by_account_id: string | null; approved_at: Date | null; revoked_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_extension_service_assertions: {assertion_id: string; jti: string; account_id: string; consumer_installation_id: string; consumer_product_id: string; target_installation_id: string; target_product_id: string; service_id: string; action_id: string; capabilities: unknown; scope_type: 'installation' | 'resource' | 'action'; scope_ref: string | null; token_hash: string; raw_user_bearer_forwarded: false; request_id: string; issued_at: Date; expires_at: Date; consumed_at: Date | null; revoked_at: Date | null; created_at: Date}
  greenfield_extension_event_subscriptions: {subscription_id: string; account_id: string; installation_id: string; extension_product_id: string; target_product_id: string; event_type: string; event_version: number; required_capability: string; status: 'registered' | 'enabled' | 'disabled' | 'failed' | 'quarantined' | 'removed'; last_delivery_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_extension_job_executions: {execution_id: string; job_registration_id: string | null; account_id: string; owner_installation_id: string; extension_product_id: string; target_product_id: string; action_id: string; status: GreenfieldExtensionJobStatus; attempt_count: number; maximum_attempts: number; idempotency_key: string; request_id: string; failure_code: string | null; input_hash: string; redacted_metadata: unknown; available_at: Date; started_at: Date | null; completed_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_extension_entity_metadata: {metadata_id: string; account_id: string; owner_installation_id: string; extension_product_id: string; target_product_id: string; entity_type: string; entity_id: string; namespace: string; value: unknown; created_at: Date; updated_at: Date}
  greenfield_extension_runtime_projection: {installation_id: string; account_id: string; product_id: string; product_kind: GreenfieldExtensionProductKind; release_id: string; version: string; state: GreenfieldExtensionRuntimeState; health_state: 'healthy' | 'degraded' | 'unavailable' | 'configuration-required' | 'disabled' | 'quarantined' | 'failed'; last_error_code: string | null; last_error_message: string | null; projected_at: Date; updated_at: Date}
  greenfield_engine_registrations: {engine_id: string; version: string; execution_mode: GreenfieldEngineExecutionMode; runtime_status: GreenfieldEngineRuntimeStatus; package_name: string; source_repository: string; source_revision: string; trusted_platform: boolean; health: unknown; created_at: Date; updated_at: Date}
  greenfield_engine_capability_registrations: {engine_id: string; capability: string; version: number; operations: unknown; sensitive: boolean; availability: GreenfieldEngineCapabilityAvailability; created_at: Date}
  greenfield_engine_service_registrations: {engine_id: string; service_id: string; execution_mode: Exclude<GreenfieldEngineExecutionMode, 'CONTRACT_ONLY'>; audience: string; protocol_version: string; actions: unknown; required_capabilities: unknown; health_path: string; timeout_ms: number; tls_required: boolean; created_at: Date; updated_at: Date}
  greenfield_engine_job_registrations: {engine_id: string; action: string; version: number; timeout_seconds: number; maximum_attempts: number; active: boolean; created_at: Date}
  greenfield_engine_event_consumer_registrations: {engine_id: string; event_type: string; schema_version: number; active: boolean; created_at: Date}
  greenfield_engine_usage_metric_registrations: {engine_id: string; metric: string; active: boolean; created_at: Date}
  module_backend_definitions: {definition_id: string; release_id: string; module_id: string; mode: ModuleBackendMode; protocol_version: string | null; endpoint_strategy: string | null; discovery_path: string | null; health_path: string | null; backend: unknown; trust: unknown; data: unknown; deployment: unknown; network_policy: unknown; actions: unknown; created_at: Date; updated_at: Date}
  module_backend_installations: {backend_installation_id: string; installation_id: string; release_id: string; account_id: string; module_id: string; mode: ModuleBackendMode; resolved_origin: string | null; lifecycle_state: ModuleBackendLifecycleState; protocol_version: string | null; discovery: unknown; capabilities: unknown; verification_status: ModuleBackendVerificationStatus; verification_errors: unknown; last_verified_at: Date | null; last_health_at: Date | null; enabled_at: Date | null; disabled_at: Date | null; created_at: Date; updated_at: Date}
  module_backend_sessions: {session_id: string; installation_id: string; module_id: string; account_id: string; actor_id: string | null; audience: string; token_hash: string; permissions: unknown; capabilities: unknown; issued_at: Date; expires_at: Date; revoked_at: Date | null; request_id: string | null; created_at: Date}
  module_backend_health: {health_id: string; installation_id: string; module_id: string; component: ModuleBackendHealthComponent; status: ModuleBackendHealthStatus; latency_ms: number | null; failure_count: number; circuit_state: ModuleBackendCircuitState; redacted_details: unknown; checked_at: Date}
  module_backend_capabilities: {capability_id: string; installation_id: string; module_id: string; capability: string; provider: ModuleBackendCapabilityProvider; available: boolean; granted: boolean; reason: string | null; updated_at: Date}
  module_backend_event_subscriptions: {subscription_id: string; installation_id: string; module_id: string; event_type: string; direction: ModuleBackendEventDirection; allowed: boolean; signature_required: boolean; replay_window_seconds: number; created_at: Date; updated_at: Date}
  module_backend_event_deliveries: {delivery_id: string; installation_id: string; module_id: string; event_id: string; event_type: string; direction: ModuleBackendEventDirection; status: ModuleBackendDeliveryStatus; idempotency_key: string | null; payload_hash: string; failure_code: string | null; redacted_details: unknown; created_at: Date; updated_at: Date}
  module_backend_webhook_deliveries: {webhook_delivery_id: string; installation_id: string; module_id: string; webhook_id: string; event_type: string; direction: ModuleBackendWebhookDirection; status: ModuleBackendDeliveryStatus; idempotency_key: string | null; payload_hash: string; signature_valid: boolean; failure_code: string | null; redacted_details: unknown; created_at: Date; updated_at: Date}
  module_backend_failures: {failure_id: string; installation_id: string | null; release_id: string | null; module_id: string; failure_type: ModuleBackendFailureType; reason_code: string; redacted_details: unknown; occurred_at: Date}
  greenfield_ai_providers: {provider_id: string; provider_kind: GreenfieldAIProviderKind; display_name: string; status: GreenfieldAIProviderStatus; configuration_mode: GreenfieldAIProviderConfigurationMode; capabilities: unknown; metadata: unknown; created_at: Date; updated_at: Date}
  greenfield_ai_models: {model_id: string; provider_id: string; provider_kind: GreenfieldAIProviderKind; provider_model_id: string; display_name: string; capabilities: unknown; supports_streaming: boolean; supports_structured_outputs: boolean; supports_reasoning: boolean; supports_vision: boolean; supports_image_generation: boolean; supports_embeddings: boolean; supports_audio: boolean; availability: GreenfieldAIModelAvailability; lifecycle_status: GreenfieldAIModelLifecycleStatus; enabled: boolean; policy_tags: unknown; limits: unknown; created_at: Date; updated_at: Date}
  greenfield_ai_prompts: {prompt_id: string; version: string; owner: string; module_id: string | null; purpose: string; variables: unknown; output_schema: unknown; safety_policy: unknown; lifecycle_status: GreenfieldAIPromptLifecycleStatus; prompt_template: string; template_hash: string; created_at: Date; updated_at: Date}
  greenfield_ai_request_ledger: {request_id: string; requesting_module_id: string; account_id: string; actor_id: string | null; installation_id: string | null; conversation_id: string | null; correlation_id: string; provider_id: string | null; model_id: string | null; prompt_id: string | null; prompt_version: string | null; required_capabilities: unknown; policy_context: unknown; response_schema: unknown; safety_requirements: unknown; context_summary: unknown; streaming_requested: boolean; streaming_used: boolean; status: GreenfieldAIRequestStatus; timeout_ms: number; latency_ms: number | null; input_tokens: number | null; output_tokens: number | null; total_tokens: number | null; estimated_cost_microunits: number | null; retry_count: number; failure_code: string | null; started_at: Date | null; completed_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_ai_tool_declarations: {tool_id: string; module_id: string; installation_id: string | null; version: string; description: string; input_schema: unknown; output_schema: unknown; side_effects: GreenfieldAIToolSideEffect; confirmation: GreenfieldAIToolConfirmation; required_permissions: unknown; lifecycle_status: 'active' | 'disabled' | 'deprecated' | 'retired'; created_at: Date; updated_at: Date}
  greenfield_ai_tool_runs: {tool_run_id: string; request_id: string | null; tool_id: string; module_id: string; installation_id: string | null; account_id: string; actor_id: string | null; argument_hash: string; status: GreenfieldAIToolRunStatus; confirmation_status: GreenfieldAIToolConfirmationStatus; failure_code: string | null; redacted_details: unknown; created_at: Date; completed_at: Date | null}
  greenfield_ai_streams: {stream_id: string; request_id: string; account_id: string; actor_id: string | null; module_id: string; correlation_id: string; status: GreenfieldAIStreamStatus; last_sequence: number; structured_completion: unknown; usage_delta: unknown; cancellation_requested_at: Date | null; reconnect_expires_at: Date | null; created_at: Date; updated_at: Date; completed_at: Date | null}
  ai_provider_credentials: {credential_id: string; provider_id: string; scope_type: AIProviderCredentialScopeType; scope_id: string | null; encrypted_payload: Buffer; encryption_key_version: string; nonce: Buffer; authentication_tag: Buffer; status: AIProviderCredentialStatus; created_at: Date; updated_at: Date; rotated_at: Date | null; last_verified_at: Date | null; last_verification_code: string | null}
  ai_provider_runtime_state: {state_id: string; provider_id: string; model_id: string | null; circuit_state: AICircuitState; failure_count: number; success_count: number; rolling_window_started_at: Date; circuit_opened_at: Date | null; half_open_probe_count: number; last_failure_code: string | null; config: unknown; updated_at: Date}
  ai_executions: {execution_id: string; request_id: string; account_id: string; actor_id: string | null; module_id: string; installation_id: string | null; provider_id: string | null; model_id: string | null; prompt_id: string | null; prompt_version: string | null; status: AIExecutionStatus; streaming: boolean; structured_output: boolean; started_at: Date | null; completed_at: Date | null; cancelled_at: Date | null; failed_at: Date | null; failure_code: string | null; request_metadata: unknown; response_metadata: unknown; created_at: Date; updated_at: Date}
  ai_execution_attempts: {attempt_id: string; execution_id: string; provider_id: string; model_id: string; attempt_number: number; status: AIExecutionAttemptStatus; started_at: Date | null; completed_at: Date | null; latency_ms: number | null; failure_code: string | null; retryable: boolean; request_metadata: unknown; response_metadata: unknown}
  ai_stream_sessions: {stream_id: string; execution_id: string; account_id: string; actor_id: string | null; module_id: string; installation_id: string | null; cursor: string; reconnect_token_hash: string; status: GreenfieldAIStreamStatus; last_event_sequence: number; expires_at: Date; cancellation_requested_at: Date | null; created_at: Date; updated_at: Date; completed_at: Date | null}
  ai_stream_events: {event_id: string; stream_id: string; sequence: number; event_type: 'execution.started' | 'content.delta' | 'reasoning.status' | 'tool.requested' | 'usage.updated' | 'execution.completed' | 'execution.failed' | 'execution.cancelled' | 'heartbeat'; event_payload: unknown; created_at: Date; expires_at: Date}
  ai_provider_health: {health_id: string; provider_id: string; model_id: string | null; component: AIProviderHealthComponent; state: AIProviderHealthState; checked_at: Date; latency_ms: number | null; failure_code: string | null; failure_rate: number; rate_limit_state: unknown; configured_model_count: number; successful_execution_count: number; failed_execution_count: number; active_stream_count: number; diagnostics: unknown}
  ai_usage_limits: {limit_id: string; scope_type: AIUsageLimitScope; scope_id: string | null; provider_id: string | null; model_id: string | null; limit_kind: AIUsageLimitKind; unit: AIQuotaUnit; window_seconds: number; limit_value: number; enabled: boolean; metadata: unknown; created_at: Date; updated_at: Date}
  ai_quota_consumption: {consumption_id: string; limit_id: string | null; scope_type: AIUsageLimitScope; scope_id: string | null; provider_id: string | null; model_id: string | null; bucket_start: Date; bucket_end: Date; unit: AIQuotaUnit; consumed_units: number; request_count: number; currency: string | null; updated_at: Date}
  greenfield_ai_account_preferences: {account_id: string; allow_remote_cloud: boolean; default_routing_strategy: string; preferred_provider_id: string | null; monthly_budget_minor_units: number | null; created_at: Date; updated_at: Date}
  ai_product_action_executions: {product_execution_id: string; ai_execution_id: string | null; request_id: string; account_id: string; actor_id: string | null; module_id: string; installation_id: string | null; action_id: string; prompt_id: string; prompt_version: string; record_id: string; source_revision: number; application_mode: 'preview-only' | 'replace-selection' | 'replace-document' | 'insert' | 'metadata-suggestion'; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired'; application_status: 'not-applicable' | 'pending' | 'applied' | 'rejected' | 'expired'; stream_path: string | null; context_summary: unknown; request_metadata: unknown; usage_metadata: unknown; failure_code: string | null; expires_at: Date; created_at: Date; updated_at: Date; completed_at: Date | null; applied_at: Date | null}
  ai_product_action_results: {result_id: string; product_execution_id: string; result_hash: string; result_data: unknown; schema_ref: string; status: 'available' | 'applied' | 'rejected' | 'expired'; expires_at: Date; created_at: Date; applied_at: Date | null}
  ai_product_action_applications: {application_id: string; product_execution_id: string; account_id: string; module_id: string; installation_id: string | null; action_id: string; record_id: string; source_revision: number; resulting_revision: number; result_hash: string; idempotency_key: string; metadata: unknown; created_at: Date}
  greenfield_runtime_sessions: {session_id: string; session_kind: GreenfieldRuntimeSessionKind; account_id: string; module_id: string | null; installation_id: string | null; release_id: string | null; provider_ids: unknown; state: GreenfieldRuntimeSessionState; compatibility: GreenfieldRuntimeCompatibility | null; launch_permission: GreenfieldRuntimeLaunchPermission | null; resolution: unknown; reason_codes: unknown; metadata: unknown; failure_code: string | null; failure_message: string | null; created_at: Date; updated_at: Date; started_at: Date | null; terminated_at: Date | null}
  greenfield_runtime_session_events: {event_id: string; session_id: string; account_id: string; event_type: string; from_state: GreenfieldRuntimeSessionState | null; to_state: GreenfieldRuntimeSessionState | null; reason_codes: unknown; metadata: unknown; created_at: Date}
  greenfield_connector_providers: {provider_id: string; display_name: string; provider_type: GreenfieldConnectorProviderType; connector_kinds: unknown; capabilities: unknown; authorisation_method: GreenfieldConnectorAuthorisationMethod; required_configuration: unknown; configured_status: GreenfieldConnectorConfigurationState; availability_status: GreenfieldConnectorAvailabilityStatus; health_status: GreenfieldConnectorHealthStatus; icon_ref: string; privacy_summary: string; data_access_summary: string; supported_actions: unknown; sync_support: unknown; webhook_support: unknown; rate_limit_policy: unknown; adapter_trusted: boolean; operational: boolean; created_at: Date; updated_at: Date}
  greenfield_connections: {connection_id: string; account_id: string; provider_id: string; display_name: string; external_account_id: string | null; external_account_label: string | null; external_identity_metadata: unknown; state: GreenfieldConnectionState; enabled: boolean; health_status: GreenfieldConnectorHealthStatus; health_checked_at: Date | null; health_reason_code: string | null; connected_at: Date | null; last_refreshed_at: Date | null; last_used_at: Date | null; expires_at: Date | null; revoked_at: Date | null; revocation_reason: string | null; revoked_by: string | null; revocation_metadata: unknown; failure_code: string | null; last_transition_idempotency_key: string | null; created_at: Date; updated_at: Date}
  greenfield_connection_credentials: {credential_id: string; connection_id: string; key_version: string; encryption_algorithm: string; nonce: Buffer | null; auth_tag: Buffer | null; encrypted_payload: Buffer | null; encrypted_access_token: Buffer | null; encrypted_refresh_token: Buffer | null; encrypted_auxiliary_data: Buffer | null; token_type: string | null; expires_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_connection_scopes: {scope_id: string; connection_id: string; scope: string; granted_at: Date; revoked_at: Date | null}
  greenfield_connection_permissions: {permission_id: string; connection_id: string; capability: string; state: GreenfieldConnectionPermissionState; reason: string | null; granted_at: Date | null; revoked_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_connection_sync_state: {sync_state_id: string; connection_id: string; resource_kind: string; cursor_metadata: unknown; status: GreenfieldConnectionSyncStatus; last_started_at: Date | null; last_completed_at: Date | null; failure_code: string | null; created_at: Date; updated_at: Date}
  greenfield_connection_events: {event_id: string; account_id: string; provider_id: string; connection_id: string | null; event_type: string; from_state: GreenfieldConnectionState | null; to_state: GreenfieldConnectionState | null; metadata: unknown; created_at: Date}
  greenfield_connector_oauth_states: {state_id: string; account_id: string; provider_id: string; state_hash: string; status: GreenfieldConnectorOAuthStateStatus; redirect_uri: string; pkce_challenge: string | null; pkce_challenge_method: 'S256' | null; pkce_verifier_key_version: string | null; pkce_verifier_nonce: Buffer | null; pkce_verifier_auth_tag: Buffer | null; pkce_verifier_ciphertext: Buffer | null; idempotency_key: string | null; failure_code: string | null; failure_message: string | null; created_at: Date; authorising_at: Date | null; expires_at: Date; consumed_at: Date | null; cancelled_at: Date | null; failed_at: Date | null; replay_detected_at: Date | null; consume_attempt_count: number}
  greenfield_developer_profiles: {account_id: string; display_name: string; biography: string; website: string | null; status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED'; created_at: Date; updated_at: Date}
  greenfield_developer_organisations: {organisation_id: string; slug: string; display_name: string; status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED'; created_by_account_id: string; created_at: Date; updated_at: Date}
  greenfield_developer_organisation_memberships: {membership_id: string; organisation_id: string; account_id: string; role: 'OWNER' | 'ADMIN' | 'DESIGNER' | 'DEVELOPER' | 'RELEASE_MANAGER' | 'VIEWER'; state: 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'REMOVED'; invited_by_account_id: string | null; created_at: Date; updated_at: Date}
  greenfield_publisher_release_jobs: {
    job_id: string
    module_id: string
    publisher_id: string
    created_by_account_id: string
    source_repository: string
    release_tag: string
    source_commit: string | null
    version: string | null
    channel: 'stable' | 'beta' | 'rc' | 'dev' | null
    artifact_sha256: string | null
    release_id: string | null
    state: string
    cancelled_from_state: string | null
    preview: unknown
    signature: unknown
    validation: unknown
    permission_delta: unknown | null
    permission_change_acknowledged: Generated<boolean>
    approved_facts: unknown | null
    approval_sha256: string | null
    approved_at: Date | null
    approval_candidate_facts: unknown | null
    approval_candidate_sha256: string | null
    approval_candidate_at: Date | null
    approved_by_account_id: string | null
    approval_invalidated_at: Date | null
    approval_invalidated_by_account_id: string | null
    approval_invalidation_reason: string | null
    signing_request_id: string | null
    signing_grant_id: Generated<string | null>
    signing_product_epoch: Generated<number | null>
    signing_idempotency_key: string | null
    sign_requested_by_account_id: string | null
    signing_identity_id: string | null
    signing_started_at: Date | null
    signed_at: Date | null
    signing_receipt: unknown | null
    error: unknown | null
    idempotency_key: string | null
    publish_requested_by_account_id: string | null
    publish_started_at: Date | null
    publication_authorized_by_account_id: string | null
    publication_authorized_at: Date | null
    revision: Generated<number>
    created_at: Date
    updated_at: Date
    published_at: Date | null
    cancelled_at: Date | null
  }
  greenfield_publisher_release_job_logs: {log_id: Generated<number>; job_id: string; level: 'info' | 'warn' | 'error'; step: string | null; message: string; created_at: Generated<Date>}
  greenfield_publisher_online_signing_identities: {identity_id: string; publisher_id: string; signing_key_id: string; provider: 'VAULT_TRANSIT' | 'DISPOSABLE_TEST'; provider_key_ref: string; purpose: 'PUBLISHER' | 'MODULA_FIRST_PARTY'; state: 'ACTIVE' | 'SUSPENDED' | 'REVOKED'; first_party_authorized: Generated<boolean>; valid_from: Date; valid_until: Date; suspended_at: Date | null; suspension_reason: string | null; revoked_at: Date | null; revocation_reason: string | null; created_by_account_id: string | null; created_at: Date; updated_at: Date}
  greenfield_publisher_identity_registration_transitions: {transition_id: string; identity_id: string; signing_key_id: string; publisher_id: string; actor_account_id: string; actor_database_role: string; database_transaction_id: string; audit_event_id: string; evidence: unknown; occurred_at: Date}
  greenfield_publisher_signing_key_lifecycle_transitions: {transition_id: string; operation_id: string; event_id: string; event_type: 'registered' | 'rotated' | 'revoked'; key_id: string; publisher_id: string; related_key_id: string | null; identity_id: string; related_identity_id: string | null; reason: string | null; actor_account_id: string; actor_database_role: string; database_transaction_id: string; public_key_fingerprint: string | null; details: unknown; occurred_at: Date}
  greenfield_publisher_identity_lifecycle_transitions: {transition_id: string; operation_id: string; audit_event_id: string; event_type: 'identity_rotated' | 'identity_revoked'; identity_id: string; publisher_id: string; actor_account_id: string; actor_database_role: string; database_transaction_id: string; details: unknown; occurred_at: Date}
  greenfield_publisher_signing_authorizations: {authorization_id: string; publisher_id: string; product_id: string; account_id: string; state: 'ACTIVE' | 'SUSPENDED' | 'REVOKED'; first_party_authorized: Generated<boolean>; valid_from: Date; valid_until: Date | null; granted_by_account_id: string; suspended_at: Date | null; revoked_at: Date | null; reason: string | null; created_at: Date; updated_at: Date}
  greenfield_publisher_signing_grants: {grant_id: string; publisher_id: string; account_id: string; state: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'EXPIRED'; grant_kind: 'STANDARD' | 'PROBATIONARY'; first_party_authorized: boolean; valid_from: Date; valid_until: Date; closed_at: Date | null; closed_reason: string | null; suspended_at: Date | null; revoked_at: Date | null; granted_by_account_id: string; granted_by_database_role: string; reason: string; created_at: Date; updated_at: Date}
  greenfield_publisher_signing_grant_events: {event_id: string; event_type: 'signing_authorization_granted' | 'signing_authorization_renewed' | 'signing_authorization_closed' | 'signing_authorization_suspended' | 'signing_authorization_resumed' | 'signing_authorization_revoked' | 'signing_authorization_expired'; grant_id: string; prior_grant_id: string | null; publisher_id: string; account_id: string; actor_account_id: string; actor_database_role: string; database_transaction_id: string; reason: string; valid_from: Date; valid_until: Date; occurred_at: Date}
  greenfield_product_governance_requests: {request_id: string; product_id: string; action: 'ACTIVATE' | 'SUSPEND' | 'TRANSFER'; requester_account_id: string; recipient_account_id: string | null; recipient_accepted_at: Date | null; state: 'PENDING' | 'APPROVED' | 'REJECTED'; reason: string; operator_account_id: string | null; operator_database_role: string | null; created_at: Date; decided_at: Date | null}
  greenfield_product_governance_events: {event_id: string; request_id: string | null; product_id: string; event_type: string; actor_account_id: string; actor_database_role: string; reason: string; details: unknown; occurred_at: Date}
  greenfield_programme_governance_events: {event_id: string; account_id: string; state: DeveloperProgrammeState; actor_account_id: string; actor_database_role: string; reason: string; occurred_at: Date}
  greenfield_publisher_governance_events: {event_id: string; publisher_id: string; event_type: 'publisher_owner_linked' | 'namespace_verified'; subject_account_id: string | null; namespace: string | null; actor_account_id: string; actor_database_role: string; reason: string; occurred_at: Date}
  greenfield_publisher_signing_audit_events: {event_id: string; event_type: 'identity_registered' | 'identity_suspended' | 'identity_resumed' | 'identity_rotated' | 'identity_revoked' | 'publisher_trust_assigned' | 'signing_requested' | 'signing_started' | 'release_invalidated' | 'signature_created' | 'signature_verified' | 'signing_failed' | 'publication_authorized'; job_id: string | null; identity_id: string | null; publisher_id: string; module_id: string | null; actor_account_id: string | null; actor_database_role: string | null; approval_sha256: string | null; statement_sha256: string | null; receipt: unknown; details: unknown; created_at: Date}
  greenfield_release_approval_decisions: {decision_id: string; job_id: string; candidate_sha256: string; policy_id: string; evidence_reference: string; decision_source: 'GOVERNANCE_DECISION' | 'AUTOMATED_TEST_POLICY'; actor_account_id: string; actor_database_role: string; independent_human_approval_attested: Generated<boolean>; recorded_at: Generated<Date>}
  greenfield_publication_failure_events: {failure_id: string; queue_job_id: string; release_job_id: string; actor_account_id: string; actor_database_role: string; attempt_count: number; maximum_attempts: number; disposition: 'RETRYING' | 'DEAD_LETTER'; error_code: string; error_message: string; created_at: Generated<Date>}
  greenfield_registry_authority_events: {event_id: string; event_type: 'external_signature_verified' | 'external_signature_invalid' | 'registry_release_published'; release_id: string; signature_id: string | null; actor_account_id: string | null; actor_database_role: string; details: unknown; created_at: Generated<Date>}
  greenfield_publisher_owners: {publisher_owner_id: string; publisher_id: string; owner_type: 'ACCOUNT' | 'ORGANISATION' | 'IDENTITY'; account_id: string | null; organisation_id: string | null; actor_id: string | null; created_at: Date}
  greenfield_identity_transfers: {transfer_id: string; actor_id: string; from_account_id: string; to_account_id: string; state: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired'; summary: unknown; moved_summary: unknown; expires_at: Date; created_at: Date; updated_at: Date; completed_at: Date | null}
  greenfield_badge_definitions: {badge_id: string; label: string; icon: string; kind: 'granted' | 'earned'; criteria: unknown; description: string; active: boolean; created_at: Date; updated_at: Date}
  greenfield_identity_badges: {badge_row_id: string; subject_actor_id: string; badge_id: string; state: 'active' | 'revoked'; source: 'grant' | 'earned'; basis_actor_id: string | null; granted_by_account_id: string | null; evidence: unknown; awarded_at: Date; revoked_at: Date | null; revoke_reason: string | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_pages: {actor_id: string; category: 'company' | 'brand' | 'publication' | 'community' | 'creator'; about: string | null; links: unknown; hours: unknown; away_message: string | null; created_at: Date; updated_at: Date}
  greenfield_page_roles: {page_actor_id: string; person_actor_id: string; role: 'admin' | 'editor'; granted_by_account_id: string; created_at: Date}
  greenfield_page_affiliations: {affiliation_id: string; page_actor_id: string; person_actor_id: string; title: string; state: 'invited' | 'active' | 'declined' | 'revoked'; invited_by: 'page' | 'person'; person_hidden: boolean; page_hidden: boolean; created_at: Date; updated_at: Date; accepted_at: Date | null}
  greenfield_developer_agreements: {agreement_id: string; version: string; document_hash: string; effective_at: Date; superseded_at: Date | null; created_at: Date}
  greenfield_developer_agreement_acceptances: {acceptance_id: string; agreement_id: string; agreement_version: string; accepted_by_account_id: string; accepted_at: Date; document_hash: string}
  greenfield_developer_programme_memberships: {programme_membership_id: string; account_id: string | null; organisation_id: string | null; state: DeveloperProgrammeState; state_reason: string | null; started_at: Date | null; ended_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_developer_products: {product_id: string; publisher_id: string; owner_account_id: string | null; owner_organisation_id: string | null; extension_id: string | null; kind: DeveloperProductKind; display_name: string; description: string; visibility: DeveloperProductVisibility; state: 'DRAFT' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED'; signing_epoch: Generated<number>; created_at: Date; updated_at: Date}
  greenfield_developer_source_connections: {source_connection_id: string; product_id: string; provider: 'github' | 'gitlab' | 'bitbucket' | 'self-hosted-git'; repository: string; repository_id: string | null; default_branch: string; credential_ref: string | null; state: 'PENDING' | 'ACTIVE' | 'REVOKED' | 'ERROR'; signing_challenge: Generated<string>; signing_verified_at: Generated<Date | null>; signing_verified_by_account_id: Generated<string | null>; signing_verification_evidence: Generated<unknown | null>; created_by_account_id: string; created_at: Date; updated_at: Date; revoked_at: Date | null}
  greenfield_developer_builds: {build_id: string; product_id: string; source_connection_id: string | null; source_sha: string; state: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'QUARANTINED'; builder_identity: string; artifact_ref: string | null; artifact_sha256: string | null; sbom_ref: string | null; provenance_ref: string | null; created_by_account_id: string; created_at: Date; started_at: Date | null; finished_at: Date | null; request_id: string; idempotency_key: string | null; attempt_count: number; maximum_attempts: number; lease_owner: string | null; lease_expires_at: Date | null; failure_code: string | null; failure_summary: string | null; manifest_sha256: string | null; sbom_sha256: string | null; licence_inventory_ref: string | null; provenance_signature: string | null}
  greenfield_developer_releases: {developer_release_id: string; product_id: string; build_id: string; module_release_id: string | null; version: string; channel: DeveloperReleaseChannel; state: 'DRAFT' | 'CANDIDATE' | 'QUARANTINED' | 'RELEASED' | 'REVOKED' | 'SUPERSEDED'; released_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_developer_test_groups: {test_group_id: string; product_id: string; name: string; kind: 'OWNER' | 'TEAM' | 'INTERNAL' | 'ALPHA' | 'BETA' | 'NAMED'; created_by_account_id: string; created_at: Date; updated_at: Date}
  greenfield_developer_test_group_members: {test_group_id: string; account_id: string; state: 'INVITED' | 'ACTIVE' | 'REMOVED'; added_at: Date}
  greenfield_developer_release_test_groups: {developer_release_id: string; test_group_id: string; assigned_at: Date}
  greenfield_developer_review_submissions: {review_submission_id: string; product_id: string; developer_release_id: string | null; state: DeveloperReviewState; checks: unknown; submitted_by_account_id: string; reviewer_account_id: string | null; decision_reason: string | null; submitted_at: Date | null; decided_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_developer_install_codes: {install_code_id: string; product_id: string; developer_release_id: string | null; code_hash: string; created_by_account_id: string; max_uses: number; uses: number; max_accounts: number | null; expires_at: Date; revoked_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_developer_install_grants: {grant_id: string; install_code_id: string; account_id: string; source: 'code' | 'invitation'; granted_at: Date; redeemed_at: Date}
  greenfield_build_service_registrations: {service_id: string; display_name: string; public_key_pem: string; signing_key_id: string; runner_image: string; state: 'ACTIVE' | 'DISABLED' | 'QUARANTINED'; registered_by_account_id: string; registered_at: Date; updated_at: Date; last_health_at: Date | null}
  greenfield_build_provenance: {build_id: string; service_id: string; signing_key_id: string; source_repository: string; source_sha: string; builder_identity: string; build_profile: string; artifact_sha256: string; manifest_sha256: string; sbom_sha256: string; licence_inventory_sha256: string; signature: string; signature_verified: true; verified_at: Date; created_at: Date}
  greenfield_build_claim_requests: {service_id: string; request_id: string; payload_sha256: string; response: unknown; claimed_at: Date}
  greenfield_build_result_receipts: {receipt_id: string; build_id: string; service_id: string; payload_sha256: string; service_signature_verified: boolean; result_state: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'QUARANTINED'; failure_code: string | null; received_at: Date}
  greenfield_release_review_checks: {review_check_id: string; review_submission_id: string; check_kind: 'manifest' | 'permissions' | 'network' | 'backend' | 'storage' | 'dependencies' | 'provenance' | 'licence' | 'security' | 'compatibility' | 'export-delete'; state: 'PENDING' | 'PASS' | 'FAIL' | 'NOT_APPLICABLE'; evidence_ref: string | null; failure_code: string | null; checked_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_offers: {offer_id: string; product_id: string; kind: 'FREE' | 'ONE_TIME' | 'SUBSCRIPTION' | 'FREEMIUM' | 'TRIAL' | 'BUNDLE' | 'ENTERPRISE' | 'PRIVATE'; display_name: string; capabilities: unknown; commercial_terms: unknown; trial_duration_seconds: number | null; state: 'DRAFT' | 'ACTIVE' | 'RETIRED'; created_by_account_id: string; created_at: Date; updated_at: Date}
  greenfield_billing_adapter_registrations: {adapter: 'APPLE' | 'GOOGLE' | 'WEB' | 'ENTERPRISE_ADMIN'; state: 'NOT_CONFIGURED' | 'ACTIVE' | 'DEGRADED' | 'DISABLED'; service_id: string | null; configuration_ref: string | null; last_verified_at: Date | null; updated_at: Date}
  greenfield_external_billing_receipts: {receipt_id: string; adapter: 'APPLE' | 'GOOGLE' | 'WEB' | 'ENTERPRISE_ADMIN'; external_transaction_id: string; owner_account_id: string | null; owner_organisation_id: string | null; product_id: string; offer_id: string; state: 'OBSERVED' | 'VERIFIED' | 'REJECTED' | 'REVOKED'; evidence_hash: string; verified_by_service_id: string | null; observed_at: Date; created_at: Date}
  greenfield_entitlements: {entitlement_id: string; owner_type: 'ACCOUNT' | 'ORGANISATION'; owner_account_id: string | null; owner_organisation_id: string | null; product_id: string; offer_id: string; source: 'FREE' | 'TRIAL' | 'APPLE' | 'GOOGLE' | 'WEB' | 'ENTERPRISE' | 'ADMIN'; state: 'TRIAL' | 'ACTIVE' | 'GRACE' | 'PAST_DUE' | 'CANCELLED' | 'EXPIRED' | 'REVOKED'; external_receipt_id: string | null; provenance_reference: string; started_at: Date; expires_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_entitlement_capabilities: {entitlement_id: string; capability: string; created_at: Date}
  greenfield_entitlement_events: {entitlement_event_id: string; entitlement_id: string; event_type: 'GRANTED' | 'STATE_CHANGED' | 'EXPIRED' | 'REVOKED'; previous_state: string | null; state: 'TRIAL' | 'ACTIVE' | 'GRACE' | 'PAST_DUE' | 'CANCELLED' | 'EXPIRED' | 'REVOKED'; actor_type: 'ACCOUNT' | 'SERVICE' | 'SYSTEM'; actor_id: string; reason_code: string; provenance_reference: string; occurred_at: Date}
  greenfield_usage_events: {usage_event_id: string; account_id: string; organisation_id: string | null; product_id: string; installation_id: string | null; entitlement_id: string | null; capability: string; metric: 'ai.request' | 'ai.tokens' | 'storage.bytes' | 'transcription.seconds' | 'media.processing' | 'render.time' | 'function.invocation' | 'job.execution' | 'game.session'; quantity: number; unit: string; producer_service_id: string; idempotency_key: string; payload_hash: string; trace_id: string; occurred_at: Date; recorded_at: Date}
  greenfield_quota_policies: {quota_policy_id: string; scope_type: 'ACCOUNT' | 'ORGANISATION' | 'PRODUCT' | 'ENTITLEMENT' | 'CAPABILITY'; scope_id: string; metric: Database['greenfield_usage_events']['metric']; limit_quantity: number; window_seconds: number; state: 'ACTIVE' | 'DISABLED' | 'RETIRED'; created_by_account_id: string; created_at: Date; updated_at: Date}
  greenfield_quota_counters: {quota_policy_id: string; bucket_start: Date; bucket_end: Date; consumed_quantity: number; updated_at: Date}
  greenfield_account_data_requests: {data_request_id: string; account_id: string; request_type: 'EXPORT' | 'DELETE'; state: 'DISCOVERING' | 'COLLECTING' | 'READY' | 'WAITING_RETENTION' | 'DELETING' | 'COMPLETED' | 'FAILED' | 'CANCELLED'; idempotency_key: string; requested_by_account_id: string; recent_auth_strength: string | null; integrity_manifest: unknown | null; not_before: Date | null; expires_at: Date | null; failure_code: string | null; created_at: Date; updated_at: Date; completed_at: Date | null; cancelled_at: Date | null}
  greenfield_account_data_request_domains: {data_request_domain_id: string; data_request_id: string; domain_key: string; domain_kind: 'GREENFIELD_CORE' | 'GREENFIELD_RECORDS' | 'MODULE_SERVICE' | 'OBJECT_STORAGE' | 'EXTERNAL_SERVICE'; product_id: string | null; installation_id: string | null; resource_id: string | null; handler: string; state: 'PENDING' | 'CLAIMED' | 'SUCCEEDED' | 'RETAINED' | 'FAILED' | 'SKIPPED'; retention_decision: 'DELETE' | 'RETAIN_LEGAL_HOLD' | 'RETAIN_POLICY' | 'NOT_APPLICABLE' | null; claimed_by_service_id: string | null; claim_expires_at: Date | null; failure_code: string | null; created_at: Date; updated_at: Date; completed_at: Date | null}
  greenfield_account_data_artifacts: {artifact_id: string; data_request_id: string; data_request_domain_id: string; artifact_ref: string; sha256: string; media_type: string; byte_length: number; payload: unknown | null; created_at: Date; expires_at: Date | null}
  greenfield_account_deletion_tombstones: {account_id: string; data_request_id: string; retained_domains: unknown; deletion_manifest_sha256: string; completed_at: Date}
  greenfield_conversations: {
    conversation_id: string
    kind: 'direct' | 'inmail' | 'group' | 'call_room' | 'tempo'
    subject: string | null
    title: string | null
    description: string | null
    direct_key: string | null
    created_by_actor_id: string
    created_at: Date
    updated_at: Date
    last_message_at: Date
    disappearing_ttl_seconds: Generated<number | null>
    theme: Generated<string | null>
    encryption: Generated<'plaintext' | 'e2ee'>
    topics_enabled: Generated<boolean>
    tempo_expires_at: Generated<Date | null>
    tempo_warning_sent_at: Generated<Date | null>
    tempo_keep_requested_by_actor_id: Generated<string | null>
    tempo_keep_requested_at: Generated<Date | null>
  }
  greenfield_conversation_topics: {topic_id: string; conversation_id: string; name: string; icon: string | null; pinned_at: Generated<Date | null>; closed_at: Generated<Date | null>; created_by_actor_id: string; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_conversation_topic_state: {conversation_id: string; topic_id: string | null; actor_id: string; last_read_at: Date | null; notify_level: 'all' | 'mentions' | 'none' | null; updated_at: Generated<Date>}
  greenfield_conversation_members: {
    conversation_id: string
    actor_id: string
    state: 'active' | 'pending' | 'declined' | 'left' | 'removed'
    last_read_at: Date | null
    joined_at: Date
    updated_at: Date
    muted_until: Date | null
    archived_at: Date | null
    typing_at: Date | null
    role: Generated<'owner' | 'admin' | 'member'>
    added_by_actor_id: Generated<string | null>
    marked_unread_at: Generated<Date | null>
    pinned_at: Generated<Date | null>
    notify_level: Generated<'all' | 'mentions' | 'generic' | 'none'>
    inmail_folder: Generated<string>
    inmail_category: Generated<'primary' | 'social' | 'promotions' | 'updates' | 'forums' | null>
    inmail_important: Generated<boolean>
    inmail_trashed_at: Generated<Date | null>
  }
  greenfield_inmail_folders: {
    folder_id: string
    actor_id: string
    name: string
    parent_folder_id: string | null
    colour: string | null
    created_at: Date
    updated_at: Date
  }
  e2ee_device_keys: {
    device_key_id: string
    actor_id: string
    device_id: string
    identity_key_public: string
    identity_signing_public: string
    signed_prekey_id: number
    signed_prekey_public: string
    signed_prekey_signature: string
    kem_public: string | null
    kem_key_id: number | null
    kem_signature: string | null
    created_at: Date
    updated_at: Date
  }
  e2ee_one_time_prekeys: {
    device_key_id: string
    key_id: number
    public_key: string
    consumed_at: Date | null
    created_at: Date
  }
  e2ee_envelopes: {
    envelope_id: string
    conversation_id: string
    sender_actor_id: string
    recipient_actor_id: string
    sender_device_id: string
    content_type: 'message' | 'reaction' | 'receipt' | 'edit' | 'delete' | 'screenshot-alert' | 'timer-change'
    ciphertext: string
    ephemeral_public: string | null
    target_envelope_id: string | null
    disappearing_seconds: number | null
    created_at: Date
    delivered_at: Date | null
    read_at: Date | null
    expires_at: Date | null
  }
  e2ee_tombstones: {envelope_id: string; conversation_id: string; deleted_by_actor_id: string; deleted_at: Date}
  e2ee_disclosures: {
    disclosure_id: string
    reporter_actor_id: string
    reported_actor_id: string
    conversation_id: string
    disclosed_messages: unknown
    created_at: Date
  }
  greenfield_conversation_messages: {
    message_id: string
    conversation_id: string
    sender_actor_id: string | null
    sender_mail_address: Generated<string | null>
    send_status: Generated<'queued' | 'sending' | 'sent' | 'failed' | null>
    send_error: Generated<string | null>
    subject: string | null
    body: string
    created_at: Date
    reply_to_message_id: string | null
    edited_at: Date | null
    deleted_at: Date | null
    message_kind: Generated<'text' | 'voice' | 'media' | 'checklist'>
    client_message_id: Generated<string | null>
    forwarded_from_message_id: Generated<string | null>
    forwarded_from_actor_id: Generated<string | null>
    forwarded_from_sent_at: Generated<Date | null>
    expires_at: Generated<Date | null>
    topic_id: Generated<string | null>
  }
  greenfield_message_pins: {conversation_id: string; message_id: string; pinned_by_actor_id: string; pinned_at: Generated<Date>}
  greenfield_saved_messages: {actor_id: string; message_id: string; conversation_id: string; saved_at: Generated<Date>}
  greenfield_message_edits: {edit_id: string; message_id: string; previous_body: string; edited_at: Generated<Date>}
  greenfield_scheduled_messages: {
    scheduled_id: string
    conversation_id: string
    sender_actor_id: string
    body: string
    reply_to_message_id: string | null
    send_at: Date
    state: Generated<'pending' | 'sending' | 'sent' | 'failed' | 'cancelled'>
    sent_message_id: Generated<string | null>
    failure_reason: Generated<string | null>
    attempts: Generated<number>
    created_at: Generated<Date>
    updated_at: Generated<Date>
  }
  greenfield_chat_folders: {folder_id: string; actor_id: string; name: string; emoji: string | null; sort_order: Generated<number>; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_chat_folder_items: {folder_id: string; conversation_id: string; added_at: Generated<Date>}
  greenfield_quick_replies: {reply_id: string; actor_id: string; shortcut: string; body: string; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_message_reactions: {
    message_id: string
    actor_id: string
    emoji: string
    created_at: Date
  }
  greenfield_message_mentions: {
    message_id: string
    actor_id: string
    created_at: Date
  }
  greenfield_message_attachments: {
    message_id: string
    attachment_id: string
    position: number
    duration_ms: number | null
    waveform: unknown | null
    created_at: Date
  }
  greenfield_messaging_privacy: {
    actor_id: string
    read_receipts_enabled: boolean
    typing_indicators_enabled: boolean
    presence_visibility: 'contacts' | 'nobody'
    notification_preview: 'full' | 'name_only' | 'none'
    version: number
    updated_at: Date
  }
  greenfield_actor_presence: {
    actor_id: string
    last_active_at: Date
    focus_masked: boolean
    focus_idle_pinned: boolean
  }
  greenfield_calls: {
    call_id: string
    conversation_id: string
    kind: 'direct' | 'group'
    max_participants: number
    initiator_actor_id: string
    recipient_actor_id: string | null
    media_kind: 'audio' | 'video'
    state: CallState
    revision: number
    ring_deadline_at: Date
    state_deadline_at: Date | null
    accepted_at: Date | null
    connected_at: Date | null
    ended_at: Date | null
    terminal_reason: CallTerminalReason | null
    ended_by_actor_id: string | null
    accepted_session_id: string | null
    accepted_device_id: string | null
    negotiation_id: string | null
    idempotency_key: string
    created_at: Date
    updated_at: Date
  }
  greenfield_call_participants: {
    call_id: string
    actor_id: string
    role: 'initiator' | 'recipient' | 'participant'
    response: 'invited' | 'accepted' | 'declined'
    live: boolean
    selected_session_id: string | null
    selected_device_id: string | null
    media_state: 'none' | 'connected' | 'disconnected'
    media_negotiation_id: string | null
    credential_window_started_at: Date | null
    credential_window_count: number
    joined_at: Date | null
    left_at: Date | null
    updated_at: Date
  }
  greenfield_call_events: {
    event_id: string
    call_id: string
    revision: number
    event_type: CallEventType
    from_state: CallState | null
    to_state: CallState
    actor_id: string | null
    session_id: string | null
    device_id: string | null
    request_id: string | null
    idempotency_key: string | null
    reason: string | null
    metadata: unknown
    occurred_at: Date
  }
  greenfield_call_signalling_tickets: {
    ticket_id: string
    ticket_hash: string
    call_id: string
    actor_id: string
    session_id: string
    device_id: string | null
    expires_at: Date
    consumed_at: Date | null
    revoked_at: Date | null
    created_at: Date
  }
  greenfield_call_push_tokens: {
    registration_id: string
    account_id: string
    actor_id: string
    device_id: string
    token_hash: string
    token_ciphertext: Buffer
    key_version: number
    environment: 'development' | 'production'
    topic: string
    app_version: string | null
    created_at: Date
    updated_at: Date
    last_seen_at: Date
    disabled_at: Date | null
    disabled_reason: string | null
  }
  greenfield_call_device_invitations: {
    invitation_id: string
    call_id: string
    actor_id: string
    registration_id: string
    status: 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled' | 'expired'
    attempts: number
    next_attempt_at: Date
    deadline_at: Date
    leased_until: Date | null
    apns_id: string | null
    last_error: string | null
    created_at: Date
    updated_at: Date
  }
  greenfield_call_settings: {
    actor_id: string
    incoming_calls: 'accepted_directs' | 'nobody'
    allow_video: boolean
    relay_only: boolean
    version: number
    updated_at: Date
  }
  greenfield_call_ids: {
    code: string
    actor_id: string
    account_id: string
    created_at: Date
    revoked_at: Date | null
    revoked_reason: 'user_removed' | null
    released_at: Date | null
  }
  live_streams: {
    id: string
    host_actor_id: string
    title: string
    status: LiveStreamStatus
    audience: 'public'
    scheduled_for: Date | null
    started_at: Date | null
    ended_at: Date | null
    viewer_count: number
    peak_viewers: number
    chat_mode: LiveChatMode
    recording_url: string | null
    replay_reel_id: string | null
    created_at: Date
    updated_at: Date
  }
  live_chat_messages: {
    id: string
    stream_id: string
    actor_id: string
    body: string
    created_at: Date
    deleted_at: Date | null
    deleted_by: string | null
  }
  live_stream_moderators: {
    stream_id: string
    actor_id: string
    granted_by: string
    granted_at: Date
  }
  live_stream_bans: {
    stream_id: string
    actor_id: string
    banned_by: string
    reason: string | null
    expires_at: Date | null
    created_at: Date
  }
  live_stream_mutes: {
    stream_id: string
    actor_id: string
    muted_by: string
    expires_at: Date
    created_at: Date
  }
  live_stream_viewers: {
    stream_id: string
    actor_id: string
    joined_at: Date
    last_heartbeat_at: Date
  }
  live_stream_reactions: {
    stream_id: string
    emoji: string
    count: number
    updated_at: Date
  }
  live_stream_cohosts: {
    stream_id: string
    actor_id: string
    status: LiveCohostStatus
    invited_at: Date
  }
  live_stream_reminders: {
    stream_id: string
    actor_id: string
    created_at: Date
  }
  live_stream_keyword_filters: {
    stream_id: string
    keyword: string
    created_by: string
    created_at: Date
  }
  live_age_declarations: {
    actor_id: string
    birthdate: Date
    declared_at: Date
  }
  greenfield_community_rule_versions: {
    community_id: string
    version: number
    rules: unknown
    author_actor_id: string
    created_at: Date
  }
  greenfield_search_relevance_feedback: {
    actor_id: string
    query_normalised: string
    entity_type: 'post' | 'profile' | 'module' | 'module-release'
    entity_id: string
    relevant: boolean
    created_at: Date
    updated_at: Date
  }
  greenfield_search_feedback_daily_usage: {
    actor_id: string
    usage_day: string
    new_feedback_count: number
  }
  greenfield_declared_identity_labels: {
    actor_id: string
    label: 'fan' | 'parody'
    subject: string | null
    declared_at: Date
    updated_at: Date
  }
  greenfield_communities: {
    community_id: string
    slug: string
    owner_actor_id: string
    name: string
    description: string
    category: string
    visibility: CommunityVisibility
    discoverable: boolean
    featured: boolean
    membership_policy: CommunityMembershipPolicy
    posting_policy: CommunityPostingPolicy
    icon_attachment_id: string | null
    cover_attachment_id: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_community_settings: {
    community_id: string
    allow_attachments: boolean
    reactions_enabled: boolean
    featured_posts_enabled: boolean
    invite_links_enabled: boolean
    blocked_words: string[]
    version: number
    created_at: Date
    updated_at: Date
  }
  greenfield_community_memberships: {
    community_id: string
    actor_id: string
    role: CommunityRole
    status: CommunityMembershipStatus
    notify_mentions: boolean
    weekly_digest: boolean
    event_reminders: boolean
    joined_at: Date | null
    created_at: Date
    updated_at: Date
    version: number
  }
  greenfield_community_events: {
    event_id: string
    community_id: string
    creator_actor_id: string
    title: string
    description: string
    starts_at: Date
    ends_at: Date
    timezone: string
    location_type: 'online' | 'inPerson' | 'tba'
    location_name: string | null
    online_url: string | null
    cover_attachment_id: string | null
    capacity: number | null
    status: 'scheduled' | 'cancelled'
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_community_event_responses: {
    event_id: string
    actor_id: string
    response: 'going' | 'interested'
    created_at: Date
    updated_at: Date
  }
  greenfield_creator_subscription_surveys: {
    survey_id: string
    subscription_id: string
    fan_account_id: string
    creator_account_id: string
    tier_id: string
    kind: 'join' | 'leave'
    reason_code: string
    created_at: Date
  }
  greenfield_community_event_change_policies: {
    event_id: string
    self_service_enabled: boolean
    closes_hours_before: number
    updated_by_actor_id: string
    updated_at: Date
  }
  greenfield_community_event_transfers: {
    transfer_id: string
    community_id: string
    from_event_id: string
    to_event_id: string
    actor_id: string
    created_at: Date
  }
  greenfield_community_polls: {
    poll_id: string
    community_id: string
    creator_actor_id: string
    question: string
    closes_at: Date
    allow_vote_changes: boolean
    results_visibility: 'always' | 'afterVote' | 'afterClose'
    status: 'open' | 'cancelled'
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_community_poll_options: {
    poll_id: string
    option_id: string
    position: number
    text: string
  }
  greenfield_community_poll_votes: {
    poll_id: string
    option_id: string
    actor_id: string
    created_at: Date
    updated_at: Date
  }
  greenfield_post_polls: {
    poll_id: string
    post_id: string
    creator_actor_id: string
    question: string | null
    closes_at: Date
    allow_vote_changes: boolean
    results_visibility: 'always' | 'afterVote' | 'afterClose'
    status: 'open' | 'cancelled'
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_post_poll_options: {
    poll_id: string
    option_id: string
    position: number
    text: string
    image_attachment_id: string | null
    image_alt_text: string | null
  }
  greenfield_post_poll_votes: {
    poll_id: string
    option_id: string
    actor_id: string
    created_at: Date
    updated_at: Date
  }
  greenfield_broadcast_channels: {
    channel_id: string
    owner_actor_id: string
    owner_account_id: string
    title: string
    description: string
    icon: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_community_notes: {
    note_id: string
    post_id: string
    author_actor_id: string
    body: string
    sources: unknown
    status: 'needs_more_ratings' | 'helpful' | 'not_helpful'
    bridging_score: number | null
    helpful_count: number
    somewhat_helpful_count: number
    not_helpful_count: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_broadcast_channel_follows: {
    channel_id: string
    actor_id: string
    account_id: string
    created_at: Date
    notification_level: Generated<'all' | 'highlights' | 'none'>
    muted: Generated<boolean>
  }
  greenfield_broadcast_channel_messages: {
    message_id: string
    channel_id: string
    author_actor_id: string
    kind: 'text' | 'photo' | 'video' | 'voice'
    text: string | null
    media_url: string | null
    media_kind: 'photo' | 'video' | 'voice' | null
    media_mime_type: string | null
    media_duration_seconds: number | null
    pinned_at: Date | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_broadcast_channel_message_reactions: {
    message_id: string
    actor_id: string
    reaction_type: string
    created_at: Date
    updated_at: Date
  }
  greenfield_broadcast_channel_message_views: {
    message_id: string
    actor_id: string
    viewed_at: Date
  }
  greenfield_broadcast_channel_polls: {
    poll_id: string
    message_id: string
    creator_actor_id: string
    question: string | null
    closes_at: Date
    allow_vote_changes: boolean
    results_visibility: 'always' | 'afterVote' | 'afterClose'
    status: 'open' | 'cancelled'
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_broadcast_channel_poll_options: {
    poll_id: string
    option_id: string
    position: number
    text: string
  }
  greenfield_broadcast_channel_poll_votes: {
    poll_id: string
    option_id: string
    actor_id: string
    created_at: Date
    updated_at: Date
  }
  greenfield_community_note_ratings: {
    note_id: string
    actor_id: string
    rating: 'helpful' | 'somewhat_helpful' | 'not_helpful'
    created_at: Date
    updated_at: Date
  }
  greenfield_reel_settings: {
    reel_id: string
    allow_duet: boolean
    allow_stitch: boolean
    allow_remix: boolean
    updated_by_actor_id: string
    updated_at: Date
  }
  greenfield_reel_remixes: {
    id: string
    source_reel_id: string
    remix_reel_id: string
    kind: 'duet' | 'stitch' | 'remix'
    layout: 'side-by-side' | 'react' | 'full'
    clip_start_ms: number | null
    clip_end_ms: number | null
    created_by_actor_id: string
    created_at: Date
    deleted_at: Date | null
  }
  greenfield_reel_series: {
    id: string
    owner_actor_id: string
    title: string
    description: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_reel_series_items: {
    series_id: string
    reel_id: string
    position: number
    added_at: Date
  }
  greenfield_reel_templates: {
    id: string
    owner_actor_id: string
    title: string
    description: string | null
    clip_count: number
    clip_durations_ms: number[]
    aspect_ratio: '9:16' | '16:9' | '1:1' | '4:5'
    use_count: number
    is_public: boolean
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_reel_trials: {
    reel_id: string
    author_actor_id: string
    status: 'trial' | 'promoted' | 'discarded'
    trial_started_at: Date
    trial_ends_at: Date
    promoted_at: Date | null
    discarded_at: Date | null
  }
  greenfield_reel_views: {
    id: string
    reel_id: string
    viewer_actor_id: string | null
    watch_ms: number
    duration_ms: number
    completed: boolean
    created_at: Date
  }
  greenfield_audio_rooms: {
    room_id: string
    host_actor_id: string
    title: string
    description: string | null
    status: 'scheduled' | 'live' | 'ended' | 'cancelled'
    scheduled_at: Date | null
    started_at: Date | null
    ended_at: Date | null
    recording_enabled: boolean
    version: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_audio_room_participants: {
    room_id: string
    actor_id: string
    role: 'host' | 'co_host' | 'speaker' | 'listener'
    state: 'joined' | 'left' | 'removed'
    hand_raised: boolean
    muted_by_host: boolean
    credential_window_started_at: Date | null
    credential_window_count: number
    joined_at: Date
    left_at: Date | null
    updated_at: Date
  }
  greenfield_audio_room_invites: {
    invite_id: string
    room_id: string
    actor_id: string
    invited_by_actor_id: string
    role: 'co_host' | 'speaker'
    status: 'pending' | 'accepted' | 'declined' | 'revoked'
    created_at: Date
    updated_at: Date
  }
  greenfield_audio_room_reactions: {
    reaction_id: string
    room_id: string
    actor_id: string
    kind: 'love' | 'applause' | 'fire' | 'celebrate' | 'thumbs_up' | 'laugh'
    created_at: Date
  }
  greenfield_audio_room_recordings: {
    recording_id: string
    room_id: string
    status: 'recording' | 'ready' | 'failed'
    storage_key: string | null
    duration_ms: number | null
    size_bytes: number | null
    started_at: Date
    ended_at: Date | null
    created_at: Date
    updated_at: Date
  }
  greenfield_audio_room_clips: {
    clip_id: string
    recording_id: string
    room_id: string
    creator_actor_id: string
    title: string
    start_ms: number
    end_ms: number
    storage_key: string | null
    status: 'ready' | 'processing'
    created_at: Date
    updated_at: Date
  }
  greenfield_audio_room_signalling_tickets: {
    ticket_id: string
    ticket_hash: string
    room_id: string
    actor_id: string
    session_id: string
    device_id: string | null
    expires_at: Date
    consumed_at: Date | null
    revoked_at: Date | null
    created_at: Date
  }
  greenfield_post_articles: {
    post_id: string
    title: string
    subtitle: string | null
    header_image_attachment_id: string | null
    body: unknown
    body_text: string
    reading_time_minutes: number
    word_count: number
    version: number
    created_at: Date
    updated_at: Date
  }
  greenfield_article_reading_progress: {
    reader_actor_id: string
    post_id: string
    furthest_progress: number
    furthest_block_index: number
    block_count: number
    finished: boolean
    finished_at: Date | null
    reading_seconds: number
    created_at: Date
    updated_at: Date
  }
  greenfield_article_views: {
    view_id: string
    post_id: string
    viewer_key: string
    viewed_date: Date
    created_at: Date
  }
  greenfield_post_article_tags: {
    post_id: string
    tag: string
    created_at: Date
  }
  greenfield_article_series: {
    series_id: string
    author_actor_id: string
    title: string
    description: string | null
    version: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_article_series_items: {
    series_id: string
    post_id: string
    position: number
    created_at: Date
  }
  greenfield_article_co_authors: {
    post_id: string
    co_author_actor_id: string
    invited_by_actor_id: string
    status: 'invited' | 'accepted' | 'declined'
    created_at: Date
    updated_at: Date
    responded_at: Date | null
  }
  greenfield_saved_collections: {
    collection_id: string
    owner_actor_id: string
    name: string
    idempotency_key: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_profile_tabs: {
    tab_id: string
    owner_actor_id: string
    kind: string
    builtin_key: string | null
    title: string
    icon: string | null
    target: unknown
    position: number
    hidden: boolean
    version: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_saved_collection_items: {
    item_id: string
    collection_id: string
    save_id: string
    position: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_post_drafts: {
    draft_id: string
    owner_actor_id: string
    idempotency_key: string | null
    text: string
    kind: 'text' | 'long' | 'article'
    article: unknown
    feed: FeedMode
    audience: Audience
    reply_permission: ReplyPermission
    disclosure_ai_made: boolean
    disclosure_paid_partnership: boolean
    publish_to_atproto: boolean
    state: PostDraftState
    published_post_id: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_post_draft_content: {
    draft_id: string
    attachment_id: string
    content_type: Exclude<AttachmentKind, 'unknown'>
    caption: string | null
    position: number
    created_at: Date
  }
  greenfield_inmail_drafts: {
    draft_id: string
    owner_actor_id: string
    idempotency_key: string | null
    recipients: unknown
    subject: string | null
    body: string
    thread_id: string | null
    reply_to_message_id: string | null
    state: InMailDraftState
    sent_message_id: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_inmail_draft_attachments: {
    draft_id: string
    attachment_id: string
    position: number
    created_at: Date
  }
  greenfield_story_drafts: {
    draft_id: string
    owner_actor_id: string
    idempotency_key: string | null
    media_attachment_id: string
    media_kind: 'image' | 'video'
    overlay_schema_version: number
    overlay_document: unknown
    visibility: 'public' | 'followers' | 'close' | null
    state: StoryDraftState
    published_story_id: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_goals: {
    goal_id: string
    owner_actor_id: string
    idempotency_key: string | null
    title: string
    unit: string
    target_amount: string
    deadline_at: Date | null
    status: GoalStatus
    completed_at: Date | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_goal_progress_entries: {
    entry_id: string
    goal_id: string
    idempotency_key: string | null
    amount_delta: string
    note: string | null
    recorded_at: Date
  }
  // Thoughts (provisional migration 188): one non-deleted thought per
  // owner; expiry is a read-time clock comparison.
  greenfield_thoughts: {
    thought_id: string
    owner_actor_id: string
    text: string | null
    feeling_id: string | null
    emojis: unknown
    gif: unknown | null
    audience: 'public' | 'followers' | 'close' | 'private'
    created_at: Date
    updated_at: Date
    edited_at: Date | null
    expires_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_thought_reactions: {
    thought_id: string
    actor_id: string
    emoji: string
    created_at: Generated<Date>
    updated_at: Generated<Date>
  }
  // Finance bookkeeping (migration 180). DATE columns are date-only
  // strings on the wire; the driver may hand back local-midnight Dates,
  // which domains/finance/service.ts dateText() normalises.
  greenfield_finance_settings: {
    account_id: string
    default_currency: string | null
    business_name: string | null
    business_email: string | null
    business_address: string | null
    tax_id: string | null
    invoice_prefix: string
    next_invoice_number: number
    created_at: Date
    updated_at: Date
  }
  greenfield_finance_entries: {
    entry_id: string
    account_id: string
    idempotency_key: string | null
    idempotency_payload_hash: string | null
    kind: 'income' | 'expense'
    amount_minor: string | number
    currency: string
    occurred_on: string
    title: string
    counterparty: string | null
    category: string | null
    note: string | null
    receipt_attachment_id: string | null
    version: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_finance_invoices: {
    invoice_id: string
    account_id: string
    idempotency_key: string | null
    idempotency_payload_hash: string | null
    state: 'draft' | 'sent' | 'void'
    invoice_number: string | null
    currency: string
    client_name: string
    client_email: string | null
    client_address: string | null
    issue_date: string | null
    due_date: string | null
    tax_rate_bps: number
    discount_minor: string | number
    notes: string | null
    internal_note: string | null
    issuer_json: unknown
    sent_at: Date | null
    voided_at: Date | null
    version: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_finance_invoice_lines: {
    line_id: string
    invoice_id: string
    sort_order: number
    description: string
    quantity_thousandths: number
    unit_price_minor: string | number
  }
  greenfield_finance_invoice_payments: {
    payment_id: string
    invoice_id: string
    account_id: string
    idempotency_key: string | null
    idempotency_payload_hash: string | null
    amount_minor: string | number
    paid_on: string
    method: 'bank_transfer' | 'cash' | 'card' | 'other'
    reference: string | null
    voided_at: Date | null
    created_at: Date
  }
  greenfield_finance_invoice_shares: {
    share_id: string
    invoice_id: string
    account_id: string
    token_hash: string
    expires_at: Date
    revoked_at: Date | null
    last_viewed_at: Date | null
    created_at: Date
  }
  greenfield_scheduled_posts: {
    scheduled_post_id: string
    owner_actor_id: string
    idempotency_key: string | null
    text: string
    kind: 'text' | 'long' | 'article'
    article: unknown
    feed: FeedMode
    audience: Audience
    reply_permission: ReplyPermission
    disclosure_ai_made: boolean
    disclosure_paid_partnership: boolean
    publish_to_atproto: boolean
    state: 'pending' | 'publishing' | 'sent' | 'failed' | 'cancelled'
    publish_at: Date
    published_post_id: string | null
    failure_reason: string | null
    attempts: number
    background_job_id: string | null
    created_at: Date
    updated_at: Date
    version: number
  }
  greenfield_scheduled_post_content: {
    scheduled_post_id: string
    attachment_id: string
    content_type: Exclude<AttachmentKind, 'unknown'>
    caption: string | null
    position: number
    created_at: Date
  }
  greenfield_post_edits: {
    edit_id: string
    post_id: string
    editor_actor_id: string
    previous_text: string
    new_text: string
    edit_number: number
    created_at: Date
  }
  greenfield_premium_catalogue_versions: {catalogue_version: number; status: 'active' | 'retired'; effective_at: Date; metadata: unknown; created_at: Date}
  greenfield_premium_tiers: {catalogue_version: number; tier_id: 'core' | 'plus' | 'horizon' | 'horizon_plus' | 'studio'; display_name: string; rank: number; paid: boolean; metadata: unknown}
  greenfield_premium_capabilities: {catalogue_version: number; capability_id: string; display_name: string; minimum_rank: number; availability_mode: 'existing_free' | 'qa_only' | 'future_disabled'; value_by_tier: unknown; metadata: unknown}
  greenfield_premium_memberships: {account_id: string; catalogue_version: number; tier_id: 'core' | 'plus' | 'horizon' | 'horizon_plus' | 'studio'; subscription_status: 'active' | 'grace' | 'expired' | 'revoked' | 'downgraded'; entitlement_source: 'qa_fixture' | 'apple_verified' | 'migration' | 'promotion'; effective_at: Date; expires_at: Date | null; membership_since: Date | null; revision: number; provider_reference_hash: string | null; audit_metadata: unknown; created_at: Date; updated_at: Date}
  greenfield_premium_preferences: {account_id: string; badge_visible: boolean; revision: number; updated_by_actor_id: string; updated_at: Date}
  greenfield_premium_membership_events: {event_id: string; account_id: string; event_type: 'assigned' | 'purchased' | 'restored' | 'renewed' | 'upgraded' | 'downgraded' | 'grace_started' | 'grace_ended' | 'expired' | 'revoked' | 'badge_visibility_changed'; previous_tier_id: string | null; tier_id: string; previous_status: string | null; subscription_status: string; source: string; idempotency_key: string; actor_id: string | null; audit_metadata: unknown; occurred_at: Date}
  greenfield_premium_apple_products: {product_id: string; catalogue_version: number; tier_id: 'plus' | 'horizon' | 'horizon_plus' | 'studio'; billing_period: 'monthly' | 'annual'; environment: 'Sandbox'; state: 'active' | 'disabled'; configured_by_actor_id: string; created_at: Date; updated_at: Date}
  greenfield_premium_apple_accounts: {account_id: string; app_account_token: string; created_at: Date}
  greenfield_premium_apple_transactions: {transaction_id: string; original_transaction_id: string; web_order_line_item_id: string | null; account_id: string; app_account_token: string; product_id: string; purchase_at: Date; original_purchase_at: Date; expires_at: Date | null; grace_expires_at: Date | null; revoked_at: Date | null; environment: 'Sandbox'; ownership_type: 'PURCHASED'; is_upgraded: boolean; status: 'active' | 'grace' | 'expired' | 'revoked'; latest_signed_at: Date; evidence_sha256: string; created_at: Date; updated_at: Date}
  greenfield_premium_apple_transaction_events: {event_id: string; transaction_id: string; account_id: string; source: 'client' | 'notification'; notification_uuid: string | null; status: 'active' | 'grace' | 'expired' | 'revoked'; signed_at: Date; evidence_sha256: string; reason_code: string; occurred_at: Date}
  greenfield_premium_apple_notifications: {notification_uuid: string; notification_type: string; subtype: string | null; environment: 'Sandbox'; signed_at: Date; evidence_sha256: string; transaction_id: string | null; state: 'processed' | 'ignored' | 'unbound'; reason_code: string; processed_at: Date}
  greenfield_verification_applications: {application_id: string; account_id: string; requested_type: 'person' | 'notable_person' | 'organization' | 'public_body' | 'official_module_developer'; state: 'pending' | 'under_review' | 'verified' | 'paused' | 'denied' | 'revoked'; statement: string | null; submitted_by_actor_id: string; reviewer_actor_id: string | null; review_reason: string | null; reverification_due_at: Date | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_verification_statuses: {account_id: string; state: 'unverified' | 'pending' | 'under_review' | 'verified' | 'paused' | 'denied' | 'revoked'; verification_type: 'person' | 'notable_person' | 'organization' | 'public_body' | 'official_module_developer' | null; active_application_id: string | null; effective_at: Date; reverification_due_at: Date | null; revision: number; updated_at: Date; verified_via: 'application' | 'trusted_verifier' | null; verified_by_org_id: string | null}
  greenfield_verification_appeals: {appeal_id: string; application_id: string; account_id: string; state: 'pending' | 'under_review' | 'accepted' | 'denied'; statement: string; submitted_by_actor_id: string; reviewer_actor_id: string | null; review_reason: string | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_verification_events: {event_id: string; account_id: string; application_id: string | null; appeal_id: string | null; event_type: string; from_state: string | null; to_state: string; actor_id: string; reason: string | null; audit_metadata: unknown; occurred_at: Date}
  greenfield_trusted_verifier_orgs: {org_id: string; name: string; slug: string; owner_account_id: string; website: string | null; scope_types: Array<'person' | 'notable_person' | 'organization' | 'public_body' | 'official_module_developer'>; status: 'pending' | 'active' | 'suspended' | 'revoked'; created_by_actor_id: string; reviewer_actor_id: string | null; review_reason: string | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_trusted_verifier_members: {org_id: string; account_id: string; role: 'owner' | 'verifier'; state: 'active' | 'revoked'; added_by_actor_id: string; created_at: Date; updated_at: Date}
  greenfield_trusted_verifications: {verification_id: string; org_id: string; account_id: string; verification_type: 'person' | 'notable_person' | 'organization' | 'public_body' | 'official_module_developer'; state: 'active' | 'revoked' | 'expired'; granted_by_actor_id: string; evidence_note: string | null; granted_at: Date; expires_at: Date | null; revoked_at: Date | null; revoke_reason: string | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_verified_tier_subscriptions: {account_id: string; status: 'active' | 'grace' | 'expired' | 'revoked' | 'cancelled'; entitlement_source: 'qa_fixture' | 'billing_provider' | 'promotion'; provider: string; provider_reference_hash: string | null; effective_at: Date; expires_at: Date | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_verification_impersonation_reports: {report_id: string; reporter_account_id: string; impersonated_account_id: string; suspect_account_id: string | null; suspect_handle: string; statement: string; state: 'open' | 'dismissed' | 'confirmed'; reviewer_actor_id: string | null; review_reason: string | null; revision: number; created_at: Date; updated_at: Date}
  greenfield_verification_impersonation_alerts: {alert_id: string; verified_account_id: string; suspect_account_id: string | null; suspect_handle: string; signal: 'handle_similarity' | 'display_name_match' | 'report'; detail: unknown; state: 'open' | 'dismissed' | 'confirmed'; report_id: string | null; created_at: Date; resolved_at: Date | null; resolved_by_actor_id: string | null; resolve_reason: string | null}
  greenfield_story_groups: {
    group_id: string
    owner_actor_id: string
    visibility: 'public' | 'followers' | 'close'
    expires_at: Date
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_story_items: {
    item_id: string
    owner_actor_id: string
    group_id: string
    media_kind: 'image' | 'video'
    media_url: string | null
    media_file_name: string | null
    attachment_id: Generated<string | null>
    idempotency_key: Generated<string | null>
    request_hash: Generated<string | null>
    caption: string | null
    status: 'uploading' | 'ready' | 'failed'
    sort_order: number
    duration_ms: number | null
    effect_id: string | null
    music: unknown
    edited_at: Date | null
    created_at: Date
    deleted_at: Date | null
  }
  greenfield_effects: {
    effect_id: string
    slug: string
    title: string
    description: string
    category: 'colour' | 'light' | 'vintage' | 'mono' | 'mood' | 'portrait' | 'seasonal' | 'fun'
    kind: 'filter' | 'lut' | 'overlay' | 'frame'
    spec: unknown
    spec_version: number
    capabilities: string[]
    preview_asset_url: string | null
    surfaces: string[]
    author_account_id: string | null
    author_handle: string | null
    source: 'modula' | 'forge'
    source_draft_id: string | null
    source_module_id: string | null
    source_release_id: string | null
    package_sha256: string | null
    status: 'approved' | 'withdrawn' | 'removed'
    featured: boolean
    use_count: number
    favourite_count: number
    created_at: Date
    updated_at: Date
    reviewed_at: Date | null
    reviewed_by: string | null
  }
  greenfield_effect_reviews: {
    review_id: string
    effect_id: string
    package_sha256: string | null
    reviewer_account_id: string
    decision: 'approved' | 'removed'
    reason: string | null
    decided_at: Date
    created_at: Date
  }
  greenfield_effect_favourites: {account_id: string; effect_id: string; created_at: Date}
  greenfield_effect_uses: {
    use_id: string
    effect_id: string
    account_id: string
    surface: 'stories' | 'reels' | 'camera'
    subject_type: 'story' | 'reel' | null
    subject_id: string | null
    created_at: Date
  }
  greenfield_story_views: {
    view_id: string
    item_id: string
    viewer_actor_id: string
    viewed_at: Date
  }
  greenfield_story_reactions: {
    item_id: string
    actor_id: string
    emoji: string
    created_at: Generated<Date>
    updated_at: Generated<Date>
  }
  greenfield_story_highlights: {
    highlight_id: string
    owner_actor_id: string
    title: string
    cover_item_id: string | null
    sort_order: Generated<number>
    created_at: Generated<Date>
    updated_at: Generated<Date>
    deleted_at: Date | null
  }
  greenfield_story_highlight_items: {
    highlight_id: string
    item_id: string
    sort_order: Generated<number>
    added_at: Generated<Date>
  }
  greenfield_close_friends: {
    owner_actor_id: string
    friend_actor_id: string
    created_at: Generated<Date>
    deleted_at: Date | null
  }
  greenfield_story_stickers: {
    sticker_id: string
    item_id: string
    kind: 'poll' | 'quiz' | 'question' | 'addYours'
    position: unknown
    payload: unknown
    created_at: Generated<Date>
    updated_at: Generated<Date>
    deleted_at: Date | null
  }
  greenfield_story_sticker_responses: {
    response_id: string
    sticker_id: string
    actor_id: string
    option_id: string | null
    text: string | null
    created_at: Generated<Date>
    updated_at: Generated<Date>
  }
  greenfield_product_families: {family_id: string; display_name: string; created_at: Date; updated_at: Date}
  greenfield_product_family_members: {family_id: string; product_id: string; member_role: 'root' | 'member'; created_at: Date}
  greenfield_product_relationships: {relationship_id: string; product_id: string; relationship_type: 'belongsToFamily' | 'extends' | 'targets' | 'requires' | 'optionallyRequires' | 'replaces' | 'supersedes' | 'compatibleWith' | 'providesFor'; target_product_id: string; version_range: string | null; created_at: Date}
  greenfield_product_identity_aliases: {alias_id: string; canonical_product_id: string; reason: string; created_at: Date}
  greenfield_mps_ingestions: {ingestion_id: string; product_id: string; version: string; release_id: string | null; manifest_sha256: string; product_standard: string; manifest_format: string; registry_kind: GreenfieldExtensionProductKind; frontend_mode: 'none' | 'declarative' | 'host-contribution' | 'react-native'; backend_mode: 'none' | 'greenfield-records' | 'service' | 'engine-backed'; storage_mode: string | null; greenfield_backend_mode: string; test_fixture: boolean; visibility: string; manifest: unknown; projection: unknown; ingested_at: Date}
  greenfield_release_presentation_assets: {asset_id: string; ingestion_id: string; release_id: string | null; product_id: string; version: string; role: string; artifact_path: string; media_type: string; width: number | null; height: number | null; sha256: string | null; development_asset: boolean; alt_text: string | null; presentation_slot: string | null; sort_order: number; created_at: Date}
  greenfield_release_asset_blobs: {sha256: string; media_type: string; byte_size: number; bytes: Buffer; created_at: Date}
  greenfield_release_artifacts: {artifact_id: string; release_id: string; kind: 'module-package' | 'frontend' | 'asset' | 'icon' | 'cover' | 'screenshot' | 'schema' | 'other'; sha256: string; filename: string; access_class: 'public' | 'installation'; required_for_offline_launch: boolean; created_at: Date}
  greenfield_release_artifact_signatures: {artifact_signature_id: string; artifact_id: string; signature_key_id: string; algorithm: 'Ed25519'; signed_digest: string; signature: string; verification_state: 'verified' | 'invalid' | 'unknownKey' | 'revokedKey'; verified_at: Date; created_at: Date}
  greenfield_moliboo_care_actions: {account_id: string; moliboo_instance_id: string; action: 'feed' | 'play' | 'groom' | 'chat'; performed_at: Date; created_at: Generated<Date>}
  greenfield_moliboo_characters: {character_id: string; character_number: number; character_key: string; display_name: string; family_id: string; series: number; wearable: boolean; created_at: Date; updated_at: Date}
  greenfield_moliboo_events: {event_id: string; account_id: string; event_type: string; character_id: string | null; detail: unknown; idempotency_key: string | null; occurred_at: Date}
  greenfield_moliboo_genesis_instances: {instance_id: string; account_id: string; registry_id: string; character_id: string | null; name: string | null; origin: string; bond: string; transfer_status: string; born_at: Generated<Date>; revealed_at: Date | null; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_moliboo_genesis_dna: {instance_id: string; dna_version: Generated<number>; dna_seed: string; appearance: unknown; temperament: unknown; personality: unknown; aptitudes: unknown; lineage: unknown; dna_fingerprint: Generated<string>; appearance_fingerprint: Generated<string>; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_moliboo_genesis_trait_claims: {claim_kind: string; fingerprint: string; source: string; claimed_at: Generated<Date>}
  greenfield_moliboo_genesis_certificates: {certificate_id: string; registry_id: string; instance_id: string; certificate_type: string; instance_registry_id: string; born_at: Date; origin: string; family: string; bond: string; transfer_status: string; immutable_hash: string; signature: string | null; signature_key_id: string | null; signature_state: 'unsigned' | 'signed'; issued_at: Generated<Date>; verified_at: Date | null; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_moliboo_creator_characters: {
    creator_character_id: string; registry_id: string; creator_account_id: string; name: string
    description: string | null; personality: unknown
    status: Generated<'draft' | 'submitted' | 'approved' | 'rejected' | 'published'>
    review_note: string | null; reviewed_by: string | null; reviewed_at: Date | null
    created_at: Generated<Date>; updated_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_editions: {
    edition_id: string; registry_id: string; character_id: string; name: string
    distribution_model: 'open' | 'limited' | 'one_of_one' | 'exclusive' | 'creator_release' | 'commission' | 'seasonal' | 'licensed'
    rarity: 'common' | 'rare' | 'epic' | 'legendary'; supply_total: number; claimed_count: Generated<number>
    status: Generated<'upcoming' | 'active' | 'sold_out' | 'closed'>; created_at: Generated<Date>; updated_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_edition_copies: {
    copy_id: string; edition_id: string; edition_number: number; holder_account_id: string | null
    listing_id: string | null; adopted_at: Date | null; created_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_accessories: {
    accessory_id: string; item_id: string; sku: string; price_amount_minor: number | null
    price_currency: Generated<string>
    distribution_model: 'open' | 'limited' | 'one_of_one' | 'exclusive' | 'creator_release' | 'commission' | 'seasonal' | 'licensed'
    active: Generated<boolean>; created_at: Generated<Date>; updated_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_listings: {
    listing_id: string; listing_type: 'adoption' | 'accessory' | 'limited_edition' | 'creator'
    status: Generated<'draft' | 'active' | 'paused' | 'sold_out' | 'withdrawn'>
    character_id: string | null; creator_character_id: string | null; edition_id: string | null
    accessory_id: string | null; price_amount_minor: number | null; price_currency: Generated<string>
    distribution_model: 'open' | 'limited' | 'one_of_one' | 'exclusive' | 'creator_release' | 'commission' | 'seasonal' | 'licensed'
    rarity: 'common' | 'rare' | 'epic' | 'legendary' | null; supply_total: number | null
    supply_claimed: Generated<number>; created_at: Generated<Date>; updated_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_accessory_ownership: {
    ownership_id: string; account_id: string; accessory_id: string; source_listing_id: string | null
    acquired_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_certificates: {
    certificate_id: string; registry_id: string
    certificate_type: 'adoption' | 'authenticity' | 'ownership' | 'creation' | 'limited_edition'
    adoption_id: string | null; edition_copy_id: string | null; creator_character_id: string | null
    subject_registry_id: string; immutable_hash: string; signature: string | null
    signature_key_id: string | null; signature_state: Generated<'unsigned' | 'signed'>
    issued_at: Generated<Date>; verified_at: Date | null; created_at: Generated<Date>; updated_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_adoptions: {
    adoption_id: string; account_id: string; character_id: string | null
    creator_character_id: string | null; edition_copy_id: string | null; listing_id: string
    certificate_id: string; adopted_at: Generated<Date>; created_at: Generated<Date>; updated_at: Generated<Date>
  }
  greenfield_moliboo_marketplace_transfers: {
    transfer_id: string; adoption_id: string | null; edition_copy_id: string | null
    from_account_id: string | null; to_account_id: string; reason: string; transferred_at: Generated<Date>
  }
  greenfield_moliboo_pack_releases: {release_id: string; artifact_id: string; package_id: string; version: string; character_id: string; family_id: string; minimum_host_version: string; runtime_version: number; asset_capabilities: unknown; rollback_compatible: boolean; availability: 'approved' | 'withdrawn'; state_revision: number; approved_at: Date; withdrawn_at: Date | null; withdrawal_reason: string | null; created_at: Date; updated_at: Date}
  greenfield_moliboo_pack_release_events: {event_id: string; release_id: string; event_type: 'approved' | 'withdrawn' | 'restored'; state_revision: number; actor_account_id: string | null; reason: string | null; occurred_at: Date}
  greenfield_moliboo_items: {
    item_id: string; name: string; slot: string; rarity: 'common' | 'uncommon' | 'rare' | 'epic' | 'legendary'
    access: 'free' | 'earnable' | 'premium'; family: string | null; set_id: string | null; icon_key: string
    palette: unknown; sort_order: Generated<number>; active: Generated<boolean>; created_at: Generated<Date>
    item_type: Generated<'character' | 'cosmetic' | 'scroll'>; character_id: string | null; wearable: Generated<boolean>
    revoked_at: Date | null; updated_at: Generated<Date>
    effect_kind: Generated<'name_change' | null>; stackable: Generated<boolean>; bound_default: Generated<boolean>
    description: Generated<string | null>; definition_version: Generated<number>
  }
  greenfield_moliboo_inventory_stacks: {account_id: string; item_id: string; bound: Generated<boolean>; quantity: Generated<number>; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_moliboo_inventory_instances: {inventory_instance_id: string; account_id: string; item_id: string; bound: Generated<boolean>; enhancement_level: Generated<number>; provenance: Generated<unknown>; acquired_at: Generated<Date>; consumed_at: Date | null; revoked_at: Date | null; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_moliboo_inventory_grants: {grant_id: string; account_id: string; item_id: string; quantity: number; bound: Generated<boolean>; source: 'achievement' | 'quest' | 'milestone' | 'seasonal' | 'gift' | 'admin_grant' | 'system' | 'qa_fixture'; source_ref: string; idempotency_key: string; inventory_instance_ids: Generated<unknown>; created_at: Generated<Date>}
  greenfield_moliboo_name_history: {history_id: string; account_id: string; instance_id: string; kind: 'first_naming' | 'free_correction' | 'scroll' | 'safety' | 'undo'; previous_name: string | null; new_name: string; created_at: Generated<Date>}
  greenfield_moliboo_naming_state: {account_id: string; free_corrections_used: Generated<number>; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_moliboo_inventory_ledger: {ledger_id: string; account_id: string; item_id: string; entry_type: 'consumption' | 'undo'; effect_kind: 'name_change'; quantity_delta: number; bound: Generated<boolean>; inventory_instance_id: string | null; history_id: string | null; undoes_ledger_id: string | null; idempotency_key: string; request_hash: string; undo_until: Date | null; created_at: Generated<Date>}
  greenfield_moliboo_inventory_entitlements: {account_id: string; entitlement_key: string; version: Generated<number>; source_item_id: string | null; granted_at: Generated<Date>; expires_at: Date | null; revoked_at: Date | null}
  greenfield_moliboo_inventory: {
    account_id: string; item_id: string
    source: 'quest' | 'achievement' | 'collection' | 'premium_entitlement' | 'admin_grant' | 'gift' | 'qa_fixture' | 'purchase' | 'promotion' | 'migration' | 'system' | 'marketplace'
    source_ref: string; acquired_at: Generated<Date>; revoked_at: Date | null; grant_id: Generated<string | null>
  }
  greenfield_moliboo_equipped: {
    account_id: string; character_id: string; item_ids: Generated<unknown>; source_set_id: string | null
    source_outfit_id: string | null; revision: Generated<number>; updated_at: Generated<Date>; is_active: Generated<boolean>
  }
  greenfield_sticker_pack_releases: {release_id: string; manifest_artifact_id: string; pack_id: string; version: string; title: string; icon: string; series: number | null; availability: 'approved' | 'withdrawn'; sort_order: number; approved_at: Date; withdrawn_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_stickers: {release_id: string; sticker_id: string; label: string; emoji: string; artifact_id: string; sort_order: number; created_at: Date}
  greenfield_game_catalogue_entries: {game_id: string; publisher_id: string; origin_type: 'modula-developed' | 'external-open-source' | 'independent-publisher' | 'commercial-publisher'; genre: string; categories: unknown; runtime_category: 'html5-javascript' | 'phaser' | 'playcanvas' | 'retro-emulation' | 'browser-runtime' | 'streamed'; age_classification: unknown; availability: 'available' | 'coming-soon' | 'unavailable' | 'region-restricted'; publication_status: 'draft' | 'in-review' | 'published' | 'rejected' | 'retired'; featured: boolean; featured_rank: number | null; created_by_account_id: string | null; updated_by_account_id: string | null; created_at: Date; updated_at: Date}
  greenfield_game_catalogue_events: {event_id: string; game_id: string; publisher_id: string; event_type: 'registered' | 'metadata-updated' | 'submitted' | 'published' | 'rejected' | 'retired' | 'featured' | 'unfeatured'; actor_account_id: string | null; previous_status: string | null; publication_status: string; evidence: unknown; occurred_at: Date}
  greenfield_gubic_library_items: {account_id: string; game_id: string; added_at: Date; hidden: boolean; favourite: boolean; last_played_at: Date | null; play_count: number; total_play_seconds: string | number; updated_at: Date}
  greenfield_gubic_play_sessions: {session_id: string; account_id: string; game_id: string; release_version: string | null; lobby_id: string | null; client_platform: 'ios' | 'ipados' | 'macos' | 'web' | 'android'; status: 'active' | 'ended' | 'abandoned'; started_at: Date; last_heartbeat_at: Date; ended_at: Date | null; duration_seconds: number | null}
  greenfield_gubic_lobbies: {lobby_id: string; game_id: string; host_account_id: string; title: string; visibility: 'public' | 'invite'; join_code: string; max_players: number; status: 'open' | 'in-game' | 'closed'; revision: number; created_at: Date; updated_at: Date; expires_at: Date}
  greenfield_gubic_lobby_members: {lobby_id: string; account_id: string; role: 'host' | 'player'; ready: boolean; joined_at: Date; left_at: Date | null}
  greenfield_gubic_achievements: {game_id: string; achievement_key: string; title: string; description: string; points: number; hidden: boolean; retired: boolean; created_at: Date; updated_at: Date}
  greenfield_gubic_achievement_unlocks: {account_id: string; game_id: string; achievement_key: string; session_id: string | null; unlocked_at: Date}
  greenfield_gubic_submissions: {submission_id: string; game_id: string; publisher_id: string; submitted_by_account_id: string; version: string; manifest: unknown; manifest_sha256: string; monetisation: 'free' | 'paid' | 'in-game-purchases'; status: 'submitted' | 'in-review' | 'approved' | 'rejected' | 'withdrawn'; reviewer_account_id: string | null; decision_reason: string | null; created_at: Date; updated_at: Date; decided_at: Date | null}
  greenfield_gubic_activity_sharing: {account_id: string; share_recently_played: boolean; share_achievements: boolean; updated_at: Date}
  greenfield_review_rooms: {room_id: string; owner_account_id: string; title: string; created_at: Date; updated_at: Date}
  greenfield_review_room_versions: {room_id: string; version: number; attachment_id: string; created_at: Date}
  greenfield_review_links: {link_id: string; room_id: string; name: string; token_sha256: string; can_comment: boolean; can_download: boolean; can_approve: boolean; can_see_earlier_versions: boolean; expires_at: Date; revoked_at: Date | null; created_at: Date}
  greenfield_review_notes: {note_id: string; room_id: string; version: number; link_id: string; reviewer_account_id: string; at_seconds: number; body: string; created_at: Date}
  greenfield_review_approvals: {room_id: string; version: number; link_id: string; approver_account_id: string; approved_at: Date}
  greenfield_gubic_played_marks: {account_id: string; game_id: string; marked_at: Date}
  greenfield_community_event_form_versions: {event_id: string; form_version: number; questions: unknown; terms: string | null; created_by_actor_id: string; created_at: Date}
  greenfield_community_event_form_submissions: {event_id: string; actor_id: string; form_version: number; answers: unknown; terms_accepted_at: Date | null; submitted_at: Date}
  greenfield_community_event_form_exports: {export_id: string; event_id: string; actor_id: string; exported_at: Date}
  greenfield_locked_spaces: {space_id: string; account_id: string; label: string; state: 'locked' | 'unlocked'; unlocked_until: Date | null; unlocked_session_id: string | null; locked_at: Date; created_at: Date; updated_at: Date}
  greenfield_locked_space_modules: {space_id: string; account_id: string; module_id: string; added_at: Date}
  greenfield_gubic_session_markers: {marker_id: string; session_id: string; account_id: string; source: 'player' | 'game'; offset_ms: string | number; label: string | null; event_key: string | null; created_at: Date}
  greenfield_release_frontends: {frontend_id: string; ingestion_id: string; release_id: string | null; product_id: string; version: string; frontend_mode: 'declarative' | 'host-contribution'; artifact_role: 'product.frontend'; artifact_path: string; media_type: 'application/vnd.modula.frontend+json'; artifact_sha256: string; schema_version: '1.0.0'; mps_version: '1.0-RC' | '1.0'; entry_view: string | null; route_count: number; routes: unknown; compatibility: unknown; required_capabilities: unknown; runtime_projection: unknown; verified_at: Date; created_at: Date}
  greenfield_product_privacy_declarations: {ingestion_id: string; product_id: string; version: string; data_accessed: unknown; data_created: unknown; data_transmitted: unknown; processors: unknown; retention: string | null; export_policy: string | null; deletion_policy: string | null; telemetry: string | null; declaration: unknown; created_at: Date}
  greenfield_nodus_backup_consents: {account_id: string; key_salt: string; key_version: Generated<number>; enabled_at: Generated<Date>; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_nodus_backup_snapshots: {snapshot_id: string; account_id: string; kind: 'memory' | 'conversation'; client_id: string; ciphertext: Buffer; nonce: Buffer; key_version: number; ciphertext_sha256: string; byte_size: number; client_updated_at: Date; version: Generated<number>; created_at: Generated<Date>; updated_at: Generated<Date>}
  greenfield_saved_items: {id: string; account_id: string; item_type: 'post' | 'module' | 'record' | 'profile_media'; item_id: string; item_context: string | null; created_at: Generated<Date>; updated_at: Generated<Date>}
  moliboo_doors: {account_id: string; domain: 'goals' | 'care' | 'personal_memory'; state: 'open' | 'ask_first' | 'never'; updated_at: Date}
  moliboo_trust_grants: {account_id: string; module_id: string; level: 'observe' | 'suggest' | 'draft' | 'approve'; updated_at: Date}
  moliboo_prevention_rules: {rule_id: string; account_id: string; module_id: string; capability: string; repair_id: string | null; revoked_at: Date | null; created_at: Date}
  moliboo_action_drafts: {draft_id: string; account_id: string; proposal_id: string; module_id: string; collection: string; capability: string; input: unknown; status: 'draft' | 'applied' | 'discarded'; applied_record_id: string | null; created_at: Date; resolved_at: Date | null}
  moliboo_repairs: {repair_id: string; account_id: string; mission_id: string; execution_id: string; proposal_id: string; module_id: string | null; family: string; capability: string; note: string | null; undo_state: 'available' | 'done' | 'not_applicable' | 'blocked_changed' | 'blocked_permission' | 'already_gone'; prevention: 'block_capability' | 'demote_to_observe' | 'demote_to_draft' | 'none' | null; created_at: Date; updated_at: Date}
  moliboo_core_events: {event_id: string; account_id: string; event_type: 'door.changed' | 'door.evaluated' | 'trust.changed' | 'trust.cleared' | 'draft.created' | 'draft.applied' | 'draft.discarded' | 'repair.created' | 'repair.undone' | 'repair.undo_blocked' | 'prevention.created' | 'prevention.revoked' | 'key.revoked'; subject: string; from_state: string | null; to_state: string | null; detail: unknown; created_at: Date}
  intelligence_missions: {mission_id: string; owner_account_id: string; workspace_id: string | null; objective_id: string | null; grant_id: string | null; objective: string; status: IntelligenceMissionStatus; correlation_id: string; created_at: Date; updated_at: Date; completed_at: Date | null}
  intelligence_plans: {plan_id: string; mission_id: string; version: number; summary: string; created_at: Date}
  intelligence_plan_steps: {step_id: string; plan_id: string; mission_id: string; order_index: number; description: string; capability: string; dependencies: unknown; state: 'pending' | 'ready' | 'authorized' | 'running' | 'completed' | 'failed' | 'blocked'; created_at: Date; updated_at: Date}
  intelligence_proposals: {proposal_id: string; mission_id: string; plan_id: string; step_id: string; module_id: string | null; family: string; capability: string; action_id: string | null; input: unknown; requested_by: 'gaia'; idempotency_key: string | null; created_at: Date}
  intelligence_evidence: {evidence_id: string; mission_id: string; proposal_id: string | null; kind: 'record' | 'document' | 'api' | 'user_input' | 'system' | 'derived'; source_id: string | null; uri: string | null; content_hash: string | null; captured_at: Date | null; metadata: unknown; created_at: Date}
  intelligence_aki_decisions: {decision_id: string; mission_id: string; proposal_id: string; verdict: 'allow' | 'allow_with_conditions' | 'require_approval' | 'deny' | 'abstain'; risk: IntelligenceRisk; reversibility: 'reversible' | 'compensatable' | 'irreversible'; checks: unknown; evidence_state: 'EVIDENCE_PRESENT' | 'NO_EVIDENCE' | 'INSUFFICIENT_EVIDENCE' | 'CONFLICTING_EVIDENCE'; conflicts: unknown; conditions: unknown; confidence: number | null; created_at: Date}
  intelligence_governor_decisions: {governor_decision_id: string; mission_id: string; proposal_id: string; aki_decision_id: string; authorization_state: 'autonomous' | 'supervised' | 'human_required' | 'blocked'; allowed_capabilities: unknown; constraints: unknown; tier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | null; policy_version: string | null; created_at: Date}
  intelligence_approvals: {approval_id: string; mission_id: string; proposal_id: string; requested_account_id: string; resolver_account_id: string | null; reason: string; status: IntelligenceApprovalStatus; requested_at: Date; resolved_at: Date | null; expires_at: Date | null}
  intelligence_runs: {execution_id: string; mission_id: string; proposal_id: string; governor_decision_id: string; approval_id: string | null; status: IntelligenceExecutionStatus; idempotency_key: string | null; result: unknown | null; error_code: string | null; started_at: Date | null; completed_at: Date | null; created_at: Date}
  intelligence_run_steps: {run_step_id: string; execution_id: string; plan_step_id: string; status: IntelligenceExecutionStatus; started_at: Date | null; completed_at: Date | null; error_code: string | null}
  intelligence_artifacts: {artifact_id: string; mission_id: string; execution_id: string; kind: string; media_type: string; uri: string | null; content_hash: string | null; metadata: unknown; created_at: Date}
  intelligence_ledger_events: {event_id: string; schema_version: '1.0.0'; event_type: string; occurred_at: Date; actor_type: 'user' | 'gaia' | 'aki' | 'governor' | 'command' | 'runtime' | 'system'; actor_id: string | null; mission_id: string; correlation_id: string; owner_account_id: string | null; workspace_id: string | null; proposal_id: string | null; aki_decision_id: string | null; governor_decision_id: string | null; approval_id: string | null; execution_id: string | null; artifact_id: string | null; payload: unknown}
  intelligence_circuits: {circuit_id: string; owner_account_id: string; workspace_id: string | null; name: string; state: 'draft' | 'validating' | 'active' | 'deprecated' | 'quarantined'; active_revision_id: string | null; created_at: Date; updated_at: Date}
  intelligence_circuit_revisions: {revision_id: string; circuit_id: string; version: number; definition: unknown; created_by_account_id: string; created_at: Date}
  intelligence_claims: {claim_id: string; owner_account_id: string; workspace_id: string | null; scope: 'personal' | 'workspace'; kind: 'user_preference' | 'user_instruction' | 'personal_memory' | 'model_inference' | 'third_party_claim' | 'public_factual'; state: 'observed' | 'hypothesised' | 'incubating' | 'validated' | 'canonical' | 'quarantined' | 'rejected' | 'superseded' | 'expired'; subject: string; predicate: string; value: string; polarity: 'affirm' | 'deny'; statement: string; subject_key: string; predicate_key: string; value_key: string; privacy_class: 'private' | 'workspace'; confidence: number | null; calibration_method: string | null; expires_at: Date | null; superseded_by_claim_id: string | null; canonical_at: Date | null; canonical_by_account_id: string | null; created_at: Date; updated_at: Date}
  intelligence_knowledge_evidence: {evidence_id: string; claim_id: string; relation: 'supports' | 'contradicts'; source_kind: 'user_input' | 'record' | 'document' | 'api' | 'system' | 'derived' | 'third_party'; source_id: string | null; uri: string | null; content_hash: string | null; captured_at: Date; captured_by_account_id: string; capture_authority: 'owner' | 'workspace_member' | 'system'; provenance: boolean; note: string | null; created_at: Date}
  intelligence_claim_relations: {relation_id: string; from_claim_id: string; to_claim_id: string; relation: 'contradicts' | 'supersedes' | 'challenges'; created_by_account_id: string; created_at: Date}
  intelligence_claim_events: {event_id: string; claim_id: string; owner_account_id: string; workspace_id: string | null; event_type: 'claim.observed' | 'claim.evidence_added' | 'claim.assessed' | 'claim.validated' | 'claim.canonical' | 'claim.quarantined' | 'claim.rejected' | 'claim.superseded' | 'claim.expired' | 'claim.challenged' | 'claim.deleted'; actor_type: 'user' | 'aki' | 'governor' | 'system'; actor_account_id: string | null; from_state: string | null; to_state: string | null; reason_codes: unknown; claim_hash: string; created_at: Date}
  intelligence_circuit_provenance: {provenance_id: string; circuit_id: string; revision_id: string | null; kind: 'mission' | 'claim' | 'user'; mission_id: string | null; claim_id: string | null; claim_hash: string | null; note: string | null; created_at: Date}
  intelligence_circuit_events: {event_id: string; circuit_id: string; owner_account_id: string; workspace_id: string | null; revision_id: string | null; event_type: 'circuit.created' | 'circuit.revision_added' | 'circuit.validating' | 'circuit.validated' | 'circuit.validation_failed' | 'circuit.activated' | 'circuit.deprecated' | 'circuit.quarantined' | 'circuit.reused' | 'circuit.deleted'; actor_type: 'user' | 'aki' | 'governor' | 'system'; actor_account_id: string | null; from_state: string | null; to_state: string | null; reason_codes: unknown; definition_hash: string; created_at: Date}
  intelligence_circuit_reuses: {reuse_id: string; circuit_id: string; revision_id: string; mission_id: string; account_id: string; created_at: Date}
  intelligence_aki_pipeline_runs: {run_id: string; owner_account_id: string; source_text: string; source_hash: string; claims: unknown; summary: unknown; created_at: Date}
  intelligence_objectives: {objective_id: string; owner_account_id: string; workspace_id: string | null; title: string; objective: string; status: 'active' | 'paused' | 'completed' | 'archived'; created_at: Date; updated_at: Date}
  intelligence_gaia_memories: {memory_id: string; owner_account_id: string; kind: 'short_term' | 'long_term'; key: string; value: unknown; mission_id: string | null; created_at: Date; updated_at: Date}
  intelligence_autonomy_grants: {grant_id: string; owner_account_id: string; workspace_id: string | null; capabilities: unknown; max_tier: 'T0' | 'T1'; max_steps: number; expires_at: Date; revoked_at: Date | null; created_at: Date}
  intelligence_governance_events: {event_id: string; subject_kind: 'objective' | 'autonomy_grant'; subject_id: string; owner_account_id: string; workspace_id: string | null; event_type: 'objective.created' | 'objective.updated' | 'autonomy_grant.created' | 'autonomy_grant.revoked'; actor_type: 'user' | 'system'; actor_account_id: string | null; from_state: string | null; to_state: string | null; reason_codes: unknown; subject_hash: string; created_at: Date}
  intelligence_ledger_tombstones: {tombstone_id: string; mission_id: string; owner_account_id: string; scope: 'mission_payloads'; reason: 'user_erasure' | 'retention'; created_at: Date}
  nodus_kaizen_settings: {account_id: string; friction_sharing: boolean; server_memory_sync: boolean; dataset_sharing: boolean; created_at: Date; updated_at: Date}
  nodus_kaizen_friction_events: {event_id: string; account_id: string; kind: 'wrong_answer' | 'correction' | 'repeated_question' | 'abstention' | 'rating' | 'guidance_request'; signal_key: string | null; interaction_id: string | null; question_hash: string | null; confidence_band: 'low' | 'medium' | 'high' | null; rating: 'good' | 'wrong' | 'unsure' | 'outdated' | 'hallucinated' | null; detail: unknown; mission_id: string | null; occurred_at: Date; created_at: Date}
  nodus_kaizen_proposals: {proposal_id: string; account_id: string; kind: 'memory_add' | 'memory_correct' | 'persona_guidance' | 'retrieval_tuning' | 'dataset_candidate'; status: 'pending' | 'approved' | 'applied' | 'rejected' | 'expired' | 'superseded'; signal_key: string; supersede_scope: string; title: string; summary: string; payload: unknown; evidence: unknown; occurrence_count: number; first_seen_at: Date; last_seen_at: Date; created_at: Date; updated_at: Date; resolved_at: Date | null; resolved_reason: string | null; supersedes_proposal_id: string | null; applied_effect: unknown}
  nodus_kaizen_proposal_events: {event_id: string; proposal_id: string; event_type: 'proposed' | 'occurrence' | 'approved' | 'applied' | 'rejected' | 'expired' | 'superseded'; actor_type: 'user' | 'system' | 'nodus'; actor_id: string | null; payload: unknown; created_at: Date}
  nodus_kaizen_memories: {memory_id: string; account_id: string; proposal_id: string; kind: 'personReference' | 'project' | 'preference' | 'generalFact' | 'instruction'; scope: 'global' | 'conversation'; text: string; conversation_id: string | null; source: 'kaizen_proposal'; active: boolean; superseded_by: string | null; created_at: Date; updated_at: Date}
  nodus_kaizen_persona_guidance: {guidance_id: string; account_id: string; proposal_id: string; text: string; version: number; active: boolean; created_at: Date}
  nodus_kaizen_tuning: {tuning_id: string; account_id: string; proposal_id: string; hint_key: 'memory_top_k' | 'prefer_global_memory' | 'freshness_weight'; hint_value: unknown; active: boolean; created_at: Date}
  nodus_kaizen_dataset_candidates: {candidate_id: string; account_id: string; proposal_id: string; question_hash: string | null; original_answer_hash: string | null; verified_answer_hash: string | null; source_verification_id: string | null; privacy_class: 'public_data' | 'internal_non_secret'; status: 'pending_review'; created_at: Date}
  foundry_datasets: {dataset_revision: string; parent_revision: string | null; approval_state: 'draft' | 'under_review' | 'approved' | 'rejected' | 'deprecated' | 'legacy'; total_examples: number | null; split_train: number | null; split_validation: number | null; split_test: number | null; category_counts: unknown; training_mix: unknown; licences: unknown; manifest_sha256: string | null; provenance_note: string | null; created_by: string | null; created_at: Date; updated_at: Date}
  foundry_runs: {run_id: string; parent_run_id: string | null; base_model_id: string; base_revision: string; dataset_revision: string; lora_config: unknown; code_versions: unknown; hardware: unknown; status: 'running' | 'completed' | 'failed' | 'discarded'; started_at: Date | null; ended_at: Date | null; sealed_at: Date | null; adapter_sha256: string | null; fused_sha256: string | null; fused_bytes: number | null; quantized_sha256: string | null; quantized_bytes: number | null; supersedes_run_id: string | null; superseded_by_run_id: string | null; created_by: string | null; created_at: Date; updated_at: Date}
  foundry_model_manifests: {manifest_id: string; run_id: string; base_revision: string; dataset_revision: string; method: string; quantization: string | null; file_hashes: unknown; artifact_digests: unknown; lifecycle_stage: 'experimental' | 'candidate' | 'accepted' | 'deprecated' | 'quarantined'; shipping_allowed: boolean; known_failed_gates: unknown; known_quality_results: unknown; licence: string | null; created_by: string | null; created_at: Date; updated_at: Date}
  foundry_evaluations: {evaluation_id: string; run_id: string; manifest_id: string | null; eval_data_revision: string; eval_data_manifest_sha256: string | null; evaluator: string | null; evaluator_sha256: string | null; hardware: unknown; base_scores: unknown; thresholds: unknown; gate_results: unknown; diagnostics: unknown; verdict: 'pass' | 'fail' | 'undecided'; evaluated_at: Date | null; created_by: string | null; created_at: Date}
  foundry_review_packs: {pack_id: string; run_id: string; evaluation_id: string | null; pack_version: number; pack_markdown: string; eval_json: unknown; pack_sha256: string; sign_off: unknown; signed_at: Date | null; signed_by: string | null; generated_by: string | null; generated_at: Date}
  foundry_run_events: {event_id: string; run_id: string; event_type: 'created' | 'sealed' | 'superseded' | 'evaluation_recorded' | 'pack_generated' | 'pack_signed_off' | 'manifest_recorded'; actor: string | null; payload: unknown; created_at: Date}
  forge_drafts: {draft_id: string; owner_account_id: string; module_id: string; version: string; title: string; draft_json: unknown; generated_manifest_json: unknown | null; validation_json: unknown | null; status: 'draft' | 'generated' | 'validated' | 'in_review' | 'approved' | 'published' | 'rejected'; package_sha256: string | null; template_pin: string | null; template_source_commit: string | null; idempotency_key: string | null; release_id: string | null; contribution_type: string; family_id: string | null; family_display_name: string | null; created_at: Date; updated_at: Date}
  forge_reviews: {review_id: string; draft_id: string; package_sha256: string; reviewer_account_id: string; decision: 'approved' | 'rejected'; reason: string | null; decided_at: Date; created_at: Date}
  greenfield_forge_release_job_links: {job_id: string; draft_id: string; forge_review_id: string; owner_account_id: string; forge_package_sha256: string; release_package_sha256: string; product_manifest_sha256: string; frontend_sha256: string; source_commit: string; submitted_at: Date}
  forge_draft_assets: {asset_id: string; draft_id: string; slot: string; sha256: string; size_bytes: number; mime: string; created_at: Date; updated_at: Date}
  forge_draft_declarations: {draft_id: string; owner_account_id: string; collects_data: boolean; data_categories: unknown; privacy_policy_url: string | null; licence_spdx: string; copyright_holder: string; rights_attested: boolean; revision: number; created_at: Date; updated_at: Date}
  ai_answer_corrections: {correction_id: string; execution_id: string; owner_account_id: string; source_type: string | null; source_id: string | null; note: string; state: 'open' | 'withdrawn'; created_at: Date; updated_at: Date}
  greenfield_gubic_hint_reveals: {account_id: string; game_id: string; game_version: string; objective_id: string; revealed_count: number; created_at: Date; updated_at: Date}
  greenfield_vault_note_placements: {account_id: string; note_record_id: string; folder_record_id: string; sharing_confirmed: boolean; created_at: Date; updated_at: Date}
  forge_diagnostic_runs: {run_id: string; draft_id: string; owner_account_id: string; product_id: string; version: string; draft_fingerprint: string; mode: 'declared-surface-static'; synthetic_identity: 'synthetic-tester-a'; findings: unknown; snapshots: unknown; coverage: unknown; limitations: unknown; created_at: Date}
  greenfield_device_compatibility_tests: {test_id: string; release_id: string; product_id: string; version: string; device_profile: 'ios-phone' | 'ios-tablet' | 'android-phone' | 'android-tablet' | 'macos' | 'web-desktop' | 'web-mobile'; outcome: 'ready' | 'works_with_adjustments' | 'not_for_this_device'; criteria_version: '1'; reasons: unknown; evidence_note: string; host_version: string | null; os_version: string | null; tested_at: Date; tester_account_id: string; invalidated_at: Date | null; invalidated_by_account_id: string | null; invalidation_reason: string | null; created_at: Date}
  greenfield_gubic_playtime_submissions: {account_id: string; game_id: string; playstyle: 'main' | 'main_plus_extras' | 'completionist' | 'retired'; minutes: number | null; source: 'self_reported' | 'recorded_sessions'; share_in_aggregate: boolean; retired_reason: string | null; release_version: string | null; created_at: Date; updated_at: Date}
  ai_answer_correction_events: {event_id: string; correction_id: string; execution_id: string; owner_account_id: string; event_type: 'correction.opened' | 'correction.withdrawn'; created_at: Date}
  intelligence_taught_routines: {routine_id: string; owner_account_id: string; title: string; status: 'draft' | 'ready'; latest_revision_id: string; created_at: Date; updated_at: Date}
  intelligence_taught_revisions: {revision_id: string; routine_id: string; version: number; card: unknown; created_by_account_id: string; created_at: Date}
  intelligence_taught_trials: {trial_id: string; routine_id: string; revision_id: string; kind: 'fresh' | 'exception'; expected_outcome: 'valid' | 'invalid'; expected_result: string; passed: boolean; detail: unknown; created_at: Date}
  greenfield_collect_links: {link_id: string; owner_account_id: string; title: string; instructions: string | null; token_hash: string; allowed_mime_types: unknown; max_file_bytes: string; max_files: number; max_total_bytes: string; expires_at: Date; revoked_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_collect_submissions: {submission_id: string; link_id: string; submitter_account_id: string; attachment_id: string; status: 'quarantined' | 'accepted' | 'rejected'; byte_size: string; mime_type: string; decided_at: Date | null; created_at: Date; updated_at: Date}
}
