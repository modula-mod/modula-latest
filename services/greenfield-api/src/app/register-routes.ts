import {
  ADMIN_SESSION_CAPABILITIES,
  PHASE6_PREVIEW_CAPABILITIES,
  PREVIEW_ACTOR_CAPABILITIES,
  isModulaHandle,
  type AtmosphereFeedMode,
  type BroadcastChannelReactionType,
  type CreateArticleSeriesInput,
  type CreatePostInput,
  type CreateReportInput,
  type ModerationActionType,
  type ArticleReadingProgressInput,
  type PostArticlePatchInput,
  type ReportStatus,
  type SearchType,
  type SetArticleSeriesItemsInput,
  type UpdateArticleSeriesInput,
  type UpdatePostInput,
} from '@modula/api-contracts'
import {createHash} from 'node:crypto'
import {MODULA_PROTOCOL_VERSION} from '@modula/protocol-contracts'
import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AtprotoService} from '../bridges/atproto/service.js'
import {RecoveryService} from '../accounts/recovery.js'
import {AccountService} from '../accounts/service.js'
import {AuthenticationService} from '../authentication/service.js'
import {ExtensionRegistry} from '../extensions/extension-registry.js'
import {browserExtensionsCapabilities, listBrowserExtensions} from '../extensions/browser-extensions.js'
import {InstallationService} from '../extensions/installation-service.js'
import {FunctionService} from '../functions/service.js'
import {
  GreenfieldSessionService,
  WEB_COOKIE_SESSION_CLIENT,
  WEB_COOKIE_SESSION_PLATFORM,
  type IssuedSessionTokens,
} from '../sessions/service.js'
import {
  buildClearedWebRefreshCookie,
  buildWebRefreshCookie,
  checkWebSessionRequest,
  readWebRefreshCookie,
} from '../sessions/web-cookie.js'
import {GreenfieldEventReplayService} from '../events/index.js'
import {RepositoryService} from '../repositories/service.js'
import {RecordService} from '../records/service.js'
import {AuditRepository} from '../domains/audit/repository.js'
import {BoardLayoutService} from '../domains/board/service.js'
import {MascotProgressService} from '../domains/mascot-progress/service.js'
import {DiscoveryRepository} from '../domains/discovery/repository.js'
import {AlgorithmControlsService, validateTopicPreference} from '../domains/discovery/algorithm-controls.js'
import {ExploreService} from '../domains/discovery/explore.js'
import {HashtagDiscoveryService} from '../domains/discovery/hashtags.js'
import {TopicFeedService} from '../domains/discovery/topic-feeds.js'
import {getBuiltInFeed} from '../domains/feeds/built-ins.js'
import {FeedService} from '../domains/feeds/service.js'
import {StarterPackService} from '../domains/starter-packs/service.js'
import {ModerationRepository} from '../domains/moderation/repository.js'
import {REPORT_FORM_UNAVAILABLE, REPORT_FORM_VERSION, reportForms} from '../domains/moderation/report-forms.js'
import {PostMediaStorage} from '../domains/media/post-media-storage.js'
import {NotificationPreferencesService} from '../domains/notifications/preferences.js'
import {NotificationRepository} from '../domains/notifications/repository.js'
import {applyNotificationFallback, parseSupportedNotificationTypes, resolveNotificationLocale} from '../domains/notifications/fallback.js'
import {NotificationPriorityRules} from '../domains/notifications/priority-rules.js'
import {retryReactionNotificationDeadLetter} from '../domains/notifications/reaction-dead-letter-retry.js'
import {GreenfieldPolicyEngine} from '../domains/policy/index.js'
import {parseIdentityPostSort, parseIdentityPostView, PostRepository} from '../domains/posts/repository.js'
import {decodeRankedCursor, encodeRankedCursor, rankingV1Score} from '../domains/posts/ranked-cursor.js'
import {PostPollService, type PostPollCreateInput, type PostPollPatchInput} from '../domains/posts/polls.js'
import {PostArticleService} from '../domains/posts/articles.js'
import {ArticleCoAuthorService} from '../domains/posts/co-authors.js'
import {ArticleReadingProgressService} from '../domains/posts/reading-progress.js'
import {normalizeArticleTagQuery} from '../domains/posts/article-tags.js'
import {ArticleSeriesService} from '../domains/posts/series.js'
import {BroadcastChannelService, type ChannelListFilter, type ChannelMessageCreateInput, type ChannelNotificationPreferenceInput, type ChannelPollCreateInput, type ChannelPollPatchInput} from '../domains/channels/service.js'
import {CommunityNoteService, type CommunityNoteCreateInput, type CommunityNoteRateInput} from '../domains/community-notes/service.js'
import {PostWriteService} from '../domains/posts/writes.js'
import {ReactionService} from '../domains/reactions/service.js'
import {PostShareService, type PostShareChannel} from '../domains/shares/service.js'
import {ProfileRepository} from '../domains/profiles/repository.js'
import {ProfileWriteService} from '../domains/profiles/writes.js'
import {GreenfieldSearchService} from '../domains/search/index.js'
import {GreenfieldEngineRegistryService} from '../domains/engines/service.js'
import {checkReadiness} from '../domains/system/health.js'
import {
  GreenfieldConnectorProviderRegistry,
  TrustedConnectorAdapterRegistry,
  assertNoClientSuppliedConnectorScopes,
  loadGreenfieldConnectorProviderDefinitions,
} from '../connectors/index.js'
import {ConnectorCredentialService} from '../domains/connectors/credentials/index.js'
import {ConnectorConnectionService} from '../domains/connectors/connections/index.js'
import {ConnectorOAuthStateService} from '../domains/connectors/oauth-state/index.js'
import {displayNameFromIdentityMetadata, MailService} from '../mail/service.js'
import {MailIdentityService} from '../mail/identity-service.js'
import {attachAuth, attachGreenfieldAccountAuth, requireAuth, requireCapability} from '../security/auth-context.js'
import {SessionService} from '../security/session.js'
import {assertSafeHttpsUrl, isBlockedIp} from '../security/ssrf.js'
import {TotpService} from '../auth/mfa/totp.js'
import {RecoveryCodeService} from '../auth/mfa/recovery-codes.js'
import {PasskeyService} from '../auth/passkeys/service.js'
import {AppleAuthenticationService} from '../auth/apple/service.js'
import {requireStepUp} from '../auth/step-up/http.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit, toCursorPage} from '../transport/pagination.js'
import {registerModuleRoutes} from '../modules/routes/index.js'
import {MODULA_HOST_VERSION} from '../modules/module-domain.js'
import {registerAiRoutes} from '../ai/index.js'
import {registerPhase6sRoutes} from './register-phase6s-routes.js'
import {registerPhase7fStoriesRoutes} from './register-phase7f-stories-routes.js'
import {registerReelsRoutes} from './register-reels-routes.js'
import {registerAdminPushRoutes} from './register-admin-push-routes.js'
import {registerAdminRegistryRoutes} from './register-admin-registry-routes.js'
import {registerAdminContentRoutes} from './register-admin-content-routes.js'
import {registerAdminCoreRoutes} from './register-admin-core-routes.js'
import {registerDirectoryRoutes} from '../directory/routes.js'
import {registerPushRoutes} from './register-push-routes.js'
import {registerAdminPushRulesRoutes} from './register-admin-push-rules-routes.js'
import {registerMessagingRoutes} from './register-messaging-routes.js'
import {registerE2eeRoutes} from './register-e2ee-routes.js'
import {MessagingRealtimeHub} from '../domains/messaging/realtime-hub.js'
import {LiveCommentPublisher} from '../domains/comments/live.js'
import {socialFeatures} from '../config/env.js'
import {callsCapabilities, registerCallsRoutes, type CallPolicyHooks} from './register-calls-routes.js'
import {registerLiveRoutes} from './register-live-routes.js'
import {registerCallLinksChecklistsRoutes} from './register-call-links-checklists-routes.js'
import {registerGroupTopicsRoutes} from './register-group-topics-routes.js'
import {LiveService} from '../domains/live/service.js'
import {registerAudioRoomsRoutes} from './register-audio-rooms-routes.js'
import {registerMolibooGameRoutes} from './register-moliboo-game-routes.js'
import {registerMolibooBondingRoutes} from './register-moliboo-bonding-routes.js'
import {registerMolibooCelebrationRoutes} from './register-moliboo-celebration-routes.js'
import {registerMolibooPresenceRoutes} from './register-moliboo-presence-routes.js'
import {registerMolibooGenesisRoutes} from './register-moliboo-genesis-routes.js'
import {registerMolibooInventoryRoutes} from './register-moliboo-inventory-routes.js'
import {registerAccountExportRoutes} from './register-account-export-routes.js'
import {registerChannelPortableFeedsRoutes} from './register-channel-portable-feeds-routes.js'
import {registerIdentityStandingRoutes} from './register-identity-standing-routes.js'
import {registerSafetyReviewRoutes} from './register-safety-review-routes.js'
import {registerDailyDigestRoutes} from './register-daily-digest-routes.js'
import {registerHydratedSearchRoutes} from './register-hydrated-search-routes.js'
import {registerRelatedPostsRoutes} from './register-related-posts-routes.js'
import {registerFeedRecipeRoutes} from './register-feed-recipe-routes.js'
import {registerMorningHighlightsRoutes} from './register-morning-highlights-routes.js'
import {registerRecapRoutes} from './register-recap-routes.js'
import {registerMiniAppsRoutes} from './register-miniapps-routes.js'
import {registerIdentityTransferRoutes} from './register-identity-transfer-routes.js'
import {registerCompanyPagesRoutes} from './register-company-pages-routes.js'
import {registerIdentityAboutRoutes} from './register-identity-about-routes.js'
import {registerFinds1002And1004Routes} from './register-finds-1002-1004-routes.js'
import {registerApiDeprecationRoutes} from './api-deprecations.js'
import {resolveActingActor, resolveManageActingActor} from '../domains/company-pages/service.js'
import {evaluateBadgesForActor} from '../domains/identity-transfer/badges.js'
import {registerNewsroomRoutes} from './register-newsroom-routes.js'
import {registerNodusBackupRoutes} from './register-nodus-backup-routes.js'
import {registerMolibooMarketplaceRoutes} from './register-moliboo-marketplace-routes.js'
import {registerModuleReviewsRoutes} from './register-module-reviews-routes.js'
import {registerProductPageRoutes} from './register-product-page-routes.js'
import {registerHintsPlacementsRoutes} from './register-hints-placements-routes.js'
import {registerReleaseTruthRoutes} from './register-release-truth-routes.js'
import {registerLegalPolicyRoutes} from './register-legal-policy-routes.js'
import {registerQuietRegistryRoutes} from './register-quiet-registry-routes.js'
import {registerSavedItemsRoutes} from './register-saved-items-routes.js'
import {registerEntityReferenceRoutes} from './register-entity-reference-routes.js'
import {registerQuietWordsRoutes} from './register-quiet-words-routes.js'
import {registerConversationMuteRoutes} from './register-conversation-mute-routes.js'
import {registerSwitchingRoutes} from './register-switching-routes.js'
import {lockedModule} from '../domains/locked-spaces/service.js'
import {registerLockedSpacesRoutes} from './register-locked-spaces-routes.js'
import {registerTeenSafetyRoutes} from './register-teen-safety-routes.js'
import {TeenSafetyService} from '../domains/teen-safety/service.js'
import {registerAdsRoutes} from '../domains/ads/routes.js'
import {registerPremiumRoutes} from '../premium/routes.js'
import type {PremiumAppleVerifier} from '../premium/apple-verifier.js'
import {setPublicIdentityProjectionEnabled} from '../premium/badges.js'
import {MEDIA_CONTENT_RATE_LIMIT, sendBrowserVisibleMedia} from './media-response.js'
import {registerBackendFabricRoutes} from '../backend-fabric/routes.js'
import {registerDeveloperRoutes} from '../developers/routes.js'
import {registerPublisherConsoleRoutes, type PublisherConsoleTestOptions} from '../publisher/routes.js'
import {registerSigningGrantRoutes} from '../publisher/signing-grant-routes.js'
import {registerHumanReleaseApprovalRoutes} from '../publisher/human-release-approval-routes.js'
import {registerForgeRoutes} from '../forge/routes.js'
import {registerForgeChecklistRoutes} from '../forge/checklist.js'
import {registerAnswerProvenanceRoutes} from '../ai/answer-provenance.js'
import {registerEffectsRoutes} from './register-effects-routes.js'
import {registerGubicPlayRoutes} from '../gubic/routes.js'
import {registerEntitlementRoutes} from '../entitlements/routes.js'
import {registerAccountDataRoutes} from '../account-data/routes.js'
import {registerSupportRoutes} from '../support/routes.js'
import {registerSettingsV2Routes} from '../settings-v2/routes.js'
import {registerProviderRoutes} from '../providers/routes.js'
import {registerMonetisationRoutes} from '../domains/monetisation/routes.js'
import {registerDimonRoutes} from '../domains/dimon/routes.js'
import {createPaymentProvider} from '../domains/monetisation/providers/index.js'
import type {PaymentProvider} from '../domains/monetisation/providers/types.js'
import {registerIntelligenceRoutes} from '../intelligence/index.js'
import {registerNodusKaizenRoutes} from '../intelligence/kaizen/routes.js'
import {registerMolibooCoreRoutes} from '../domains/moliboo-core/routes.js'
import {registerFoundryRoutes} from '../intelligence/foundry/routes.js'
import {registerIntelligenceKnowledgeRoutes} from '../intelligence/knowledge/routes.js'
import {registerIntelligenceCircuitRoutes} from '../intelligence/circuits/routes.js'
import {registerIntelligenceGovernanceRoutes} from '../intelligence/governance/routes.js'
import {registerIntelligenceLedgerPrivacyRoutes} from '../intelligence/ledger-privacy/routes.js'
import {registerAttachmentRoutes} from './register-attachment-routes.js'
import {registerTaughtRoutineRoutes} from '../intelligence/taught-routines/routes.js'
import {registerCollectRoutes} from './register-collect-routes.js'
import {registerComposerRoutes} from './register-composer-routes.js'
import {registerCommunitiesRoutes} from './register-communities-routes.js'
import {registerEventScheduleRoutes} from './register-event-schedule-routes.js'
import {registerTransparencyRoutes} from './register-transparency-routes.js'
import {registerCollectionsDraftsRoutes} from './register-collections-drafts-routes.js'
import {registerExplainableDiscoveryRoutes} from './register-explainable-discovery-routes.js'
import {registerInMailStoryDraftsRoutes} from './register-inmail-story-drafts-routes.js'
import {registerGoalsRoutes} from './register-goals-routes.js'
import {registerDistributionRoutes} from './register-distribution-routes.js'
import {registerReviewLinksRoutes} from './register-review-links-routes.js'
import {registerEventQuestionsRoutes} from './register-event-questions-routes.js'
import {registerSurveysEventChangesRoutes} from './register-surveys-event-changes-routes.js'
import {registerThoughtsRoutes} from './register-thoughts-routes.js'
import {registerHandlesRoutes} from './register-handles-routes.js'
import {registerTrustRoutes} from './register-trust-routes.js'
import {registerFinanceRoutes} from './register-finance-routes.js'
import {registerProfileTabsRoutes} from './register-profile-tabs-routes.js'
import {registerIdentityMediaRoutes} from './register-identity-media-routes.js'
import {IDENTITY_MEDIA_MAX_VIDEO_SECONDS} from '../domains/profiles/identity-media.js'
import {registerProfilePackagesRoutes} from './register-profile-packages-routes.js'
import {registerPostComposerRoutes} from './register-post-composer-routes.js'
import {registerMolibooRoutes} from './register-moliboo-routes.js'
import {nativeEndpointOptionsFromEnv, registerNativeEndpointRoutes} from './register-native-endpoint-routes.js'
import {createNodusModelReleaseStore, registerNodusModelReleaseRoutes} from './nodus-model-releases.js'
import {PasswordLoginThrottle, PasswordLoginThrottledError} from '../auth/password-login-throttle.js'
import {registerCredentialBodyErrorEnvelope, registerCredentialBodyRequired, registerCredentialResponseNoStore} from './credential-routes.js'

function sendError(reply: any, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'EMAIL_VERIFICATION_REQUIRED') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId, {details: error.details}))
  }
  if (code === 'RATE_LIMITED') {
    const seconds = error?.retryAfterSeconds
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      reply.header('Retry-After', String(Math.max(1, Math.ceil(seconds))))
    }
    return sendError(reply, code, error.message ?? fallback, requestId)
  }
  if (
    code === 'VALIDATION_FAILED' ||
    code === 'NOT_FOUND' ||
    code === 'FORBIDDEN' ||
    code === 'CONFLICT' ||
    code === 'UNAUTHENTICATED' ||
    code === 'INVALID_CREDENTIALS' ||
    code === 'CHALLENGE_EXPIRED' ||
    code === 'CHALLENGE_INVALID' ||
    code === 'CHALLENGE_REPLAYED' ||
    code === 'STEP_UP_REQUIRED' ||
    code === 'PASSKEY_NOT_FOUND' ||
    code === 'AUTH_METHOD_UNAVAILABLE' ||
    code === 'ACCOUNT_SUSPENDED' ||
    code === 'HANDLE_CHANGE_COOLDOWN' ||
    code === 'CAPABILITY_DISABLED'
  ) {
    // Structured details ride along when a domain error carries them
    // (e.g. the handle-change cooldown's nextChangeAt, own account only).
    return error?.details
      ? reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId, {details: error.details}))
      : sendError(reply, code, error.message ?? fallback, requestId)
  }
  const route = reply.request?.routeOptions?.url ?? reply.request?.raw?.url
  reply.log?.error?.(
    {
      requestId,
      route,
      error: {
        name: error?.name,
        message: error?.message,
        stack: error?.stack,
        ...(error?.code !== undefined ? {code: error.code} : {}),
      },
    },
    fallback,
  )
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

function bodyString(body: unknown, key: string): string {
  if (!body || typeof body !== 'object') return ''
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/** #198: a missing body, non-object body or absent field is a 400 VALIDATION_FAILED, never a 500. */
function requiredBodyString(body: unknown, key: string): string | null {
  const value = bodyString(body, key)
  return value.trim() ? value : null
}

function requestIpHash(request: {ip?: string}, config: AppConfig): string | undefined {
  const ip = request.ip?.trim()
  if (!ip) return undefined
  return createHash('sha256').update(`${config.sessionPepper ?? ''}:ip:${ip}`).digest('hex')
}

function releaseIdentity(config: AppConfig) {
  const releaseSha = process.env.MODULA_RELEASE_SHA ?? 'unknown'
  const workerReleaseSha = process.env.MODULA_WORKER_RELEASE_SHA ?? releaseSha
  const mailProvisionerReleaseSha = process.env.MODULA_MAIL_PROVISIONER_RELEASE_SHA ?? workerReleaseSha
  const mailProvisionerMode =
    process.env.MODULA_MAIL_PROVISIONER_MODE ?? (config.environment === 'production' ? 'disabled' : 'dry-run')

  return {
    app: 'modula',
    service: 'greenfield-api',
    version: MODULA_HOST_VERSION,
    phase: 'phase7i-f5b',
    commit: releaseSha,
    builtAt: process.env.MODULA_RELEASE_BUILT_AT ?? null,
    releaseId: process.env.MODULA_RELEASE_ID ?? releaseSha,
    expectedMigration: process.env.MODULA_EXPECTED_MIGRATION ?? null,
    environment: config.environment,
    apiOrigin: config.publicApiUrl,
    worker: {
      service: 'greenfield-worker',
      expectedCommit: workerReleaseSha,
    },
    mailProvisioner: {
      service: 'modula-mail-provisioner',
      expectedCommit: mailProvisionerReleaseSha,
      mode: mailProvisionerMode,
    },
  }
}

/**
 * Feeds Phase 1 PR 3 (design §2.4): /v1/feed/home modes are aliases for
 * the built-in feed ids. The `mode` parameter stays; the home handler
 * resolves through the feed registry, so a mode only exists while its
 * built-in feed exists. Unknown modes keep the legacy listHome fallthrough
 * (all public posts, chronological) — the alias must not change behaviour.
 */
const HOME_MODE_TO_FEED_ID: Record<string, string> = {following: 'following', forYou: 'for-you', modules: 'modules'}
const FEED_ID_TO_HOME_MODE: Record<string, string> = {following: 'following', 'for-you': 'forYou', modules: 'modules'}

export async function registerRoutes(app: FastifyInstance, db: ModulaDb, config: AppConfig, options: {publisherConsole?: PublisherConsoleTestOptions, premiumAppleVerifier?: PremiumAppleVerifier | null, monetisationProvider?: PaymentProvider | null} = {}) {
  app.addContentTypeParser('application/octet-stream', (request, payload, done) => done(null, payload))
  const profiles = new ProfileRepository(db)
  const posts = new PostRepository(db, config.publicApiUrl)
  const discovery = new DiscoveryRepository(db, config.publicApiUrl)
  const liveService = new LiveService(db, config.live)
  const hashtagDiscovery = new HashtagDiscoveryService(db, config.publicApiUrl)
  const topicFeeds = new TopicFeedService(db, config.publicApiUrl)
  const algorithmControls = new AlgorithmControlsService(db)
  const explore = new ExploreService(db, config.publicApiUrl)
  const feeds = new FeedService(db, config.publicApiUrl, {live: liveService})
  const starterPacks = new StarterPackService(db, config.publicApiUrl, feeds)
  const sessions = new SessionService(db, config)
  const postWrites = new PostWriteService(db, config)
  const postPolls = new PostPollService(db, config)
  const postArticles = new PostArticleService(db, config)
  const articleReadingProgress = new ArticleReadingProgressService(db, config.publicApiUrl)
  const articleSeries = new ArticleSeriesService(db, config)
  const articleCoAuthors = new ArticleCoAuthorService(db)
  const channels = new BroadcastChannelService(db, config)
  const communityNotes = new CommunityNoteService(db, config)
  const reactions = new ReactionService(db)
  // One in-process realtime hub serves the messaging socket, calls and live comments.
  const features = socialFeatures(config)
  const messagingHub = new MessagingRealtimeHub()
  const liveComments = new LiveCommentPublisher(db, messagingHub, features.liveComments)
  const postShares = new PostShareService(db)
  const postMediaStorage = new PostMediaStorage(config)
  const profileWrites = new ProfileWriteService(db, config.teenSafety)
  const moderation = new ModerationRepository(db)
  const teenSafety = new TeenSafetyService(db, config.teenSafety)
  const callHooks: CallPolicyHooks = {}
  const notifications = new NotificationRepository(db)
  const notificationPriorityRules = new NotificationPriorityRules(db)
  const notificationPreferences = new NotificationPreferencesService(db)
  const policies = new GreenfieldPolicyEngine(db)
  const search = new GreenfieldSearchService(db, config)
  const engines = new GreenfieldEngineRegistryService(db)
  const boardLayouts = new BoardLayoutService(db)
  const mascotProgress = new MascotProgressService(db)
  const atproto = new AtprotoService(db, config)
  const greenfieldSessions = new GreenfieldSessionService(db, config)
  const eventReplays = new GreenfieldEventReplayService(db)
  const mail = new MailService(db, config)
  const mailIdentities = new MailIdentityService(db)
  const accounts = new AccountService(db, config, mail)
  const recovery = new RecoveryService(db, config, mail)
  const authentication = new AuthenticationService(db, config, greenfieldSessions, mail)
  const passwordLoginThrottle = new PasswordLoginThrottle(db, config.sessionPepper)
  const totp = new TotpService(db, config)
  const recoveryCodes = new RecoveryCodeService(db, config)
  const passkeys = new PasskeyService(db, config)
  const appleAuthentication = new AppleAuthenticationService(db, config, greenfieldSessions)
  const repositories = new RepositoryService(db)
  const records = new RecordService(db)
  const extensions = new ExtensionRegistry(db)
  const installations = new InstallationService(db)
  const functions = new FunctionService(db)
  const connectorProviders = new GreenfieldConnectorProviderRegistry()
  connectorProviders.registerMany(loadGreenfieldConnectorProviderDefinitions())
  const connectorAdapters = new TrustedConnectorAdapterRegistry()
  const connectorCredentials = new ConnectorCredentialService(db, config)
  const connectorConnections = new ConnectorConnectionService(db, connectorProviders)
  const connectorOAuthStates = new ConnectorOAuthStateService(db, config, connectorProviders)

  registerCredentialResponseNoStore(app)
  registerCredentialBodyErrorEnvelope(app)
  registerCredentialBodyRequired(app)

  app.addHook('preHandler', async (request, reply) => {
    if (request.url.startsWith('/v1/atproto') && !config.atprotoEnabled) {
      return reply
        .code(statusForError('CAPABILITY_DISABLED'))
        .send(failureEnvelope('CAPABILITY_DISABLED', 'AT Protocol bridge is disabled', request.id))
    }
    await attachAuth(request, sessions)
    await attachGreenfieldAccountAuth(request, {
      resolveAccess: token => greenfieldSessions.resolveAccess(token),
      resolveActorForAccount: async accountId => {
        const actor = await db
          .selectFrom('actors')
          .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
          .select(['actors.id as actorId', 'profiles.handle as handle'])
          .where('actors.account_id', '=', accountId)
          .where('actors.deleted_at', 'is', null)
          .where('profiles.deleted_at', 'is', null)
          .orderBy('actors.created_at', 'asc')
          .executeTakeFirst()
        if (!actor) return null
        return {actorId: actor.actorId, handle: actor.handle ?? null}
      },
      adminHandles: config.adminHandles,
      verificationReviewerHandles: config.premium.verificationReviewerHandles,
      verificationReviewerAccountId: config.premium.verificationReviewerAccountId,
    })
    const route = request.routeOptions.url ?? ''
    if (route.startsWith('/v1/modules/') || route.startsWith('/v1/module-host/')) {
      const params = request.params as {moduleId?: string; targetProductId?: string}
      const id = params.moduleId ?? params.targetProductId
      const token = request.headers.authorization
      const auth = request.auth ?? (id && token?.startsWith('Bearer ')
        ? await greenfieldSessions.resolveAccess(token.slice(7).trim()) : null)
      if (id && auth && await lockedModule(db, auth.accountId, auth.sessionId, id)) {
        return reply.code(403).send(failureEnvelope('FORBIDDEN', 'Unlock this module on this device', request.id))
      }
    }
  })

  const healthConfig = config.rateLimitEnabled ? {config: {rateLimit: {max: 120, timeWindow: '1 minute'}}} : {}
  const feedConfig = config.rateLimitEnabled ? {config: {rateLimit: {max: 60, timeWindow: '1 minute'}}} : {}
  // Media bytes (attachment content/derivatives, post media) are not feed
  // reads: one reel is many range requests. See MEDIA_CONTENT_RATE_LIMIT.
  const mediaContentConfig = config.rateLimitEnabled ? {config: {rateLimit: {...MEDIA_CONTENT_RATE_LIMIT}}} : {}
  const profileConfig = config.rateLimitEnabled ? {config: {rateLimit: {max: 120, timeWindow: '1 minute'}}} : {}
  const writeConfig = config.rateLimitEnabled ? {config: {rateLimit: {max: 30, timeWindow: '1 minute'}}} : {}
  // Handles check + watchlist PUT: the DURABLE limits in the service
  // govern (30/min + 300/day per account, 60/min per IP); this in-memory
  // backstop sits at twice the durable IP limit so it never pre-empts
  // them or makes a NAT share one person's minute.
  const handleCheckConfig = config.rateLimitEnabled ? {config: {rateLimit: {max: 120, timeWindow: '1 minute'}}} : {}
  const profileIdWriteConfig = {
    ...writeConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['profileId'], properties: {profileId: {type: 'string', minLength: 1, maxLength: 200}}}},
  }
  const followRequestListConfig = {
    ...profileConfig,
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {limit: {type: 'integer', minimum: 1, maximum: 100}, cursor: {type: 'string', minLength: 1, maxLength: 200}}}},
  }
  const followRequestActionConfig = {
    ...writeConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['requestId'], properties: {requestId: {type: 'string', format: 'uuid'}}}},
  }
  const reactionDeadLetterRetryConfig = {
    ...writeConfig,
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['jobId'], properties: {jobId: {type: 'string', minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9._:-]+$'}}},
      body: {type: 'object', additionalProperties: false, properties: {reason: {type: 'string', minLength: 1, maxLength: 500, pattern: '\\S'}}},
    },
  }

  const mutationsAllowed = config.mutationsEnabled
  await registerAttachmentRoutes(app, db, config, {writeConfig, feedConfig, mediaContentConfig, mutationsAllowed})
  await registerTaughtRoutineRoutes(app, db, config, {writeConfig, profileConfig, mutationsAllowed})
  await registerCollectRoutes(app, db, config, {writeConfig, profileConfig, mutationsAllowed})
  await registerComposerRoutes(app, db, {feedConfig, publicApiUrl: config.publicApiUrl})
  await registerCommunitiesRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerEventScheduleRoutes(app, db, {profileConfig})
  await registerTransparencyRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerCollectionsDraftsRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerExplainableDiscoveryRoutes(app, db, {feedConfig})
  await registerInMailStoryDraftsRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerGoalsRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerReviewLinksRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerEventQuestionsRoutes(app, db, {profileConfig, writeConfig, mutationsAllowed})
  await registerSurveysEventChangesRoutes(app, db, {profileConfig, writeConfig, mutationsAllowed})
  await registerThoughtsRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerLegalPolicyRoutes(app, {feedConfig})
  await registerDistributionRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerHandlesRoutes(app, db, {profileConfig, writeConfig, handleCheckConfig, mutationsAllowed})
  await registerTrustRoutes(app, db, {profileConfig, writeConfig, mutationsAllowed})
  await registerProfileTabsRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerIdentityMediaRoutes(app, db, config, {profileConfig, feedConfig, writeConfig, mutationsAllowed})
  await registerProfilePackagesRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})
  await registerPostComposerRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed})

  app.get('/version.json', healthConfig, async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send(releaseIdentity(config))
  })

  app.get('/v1/version', healthConfig, async (request, reply) => {
    return reply.header('Cache-Control', 'no-store').send(successEnvelope(releaseIdentity(config), request.id))
  })

  app.get('/v1/health/live', healthConfig, async (request, reply) => {
    return reply.send(successEnvelope({status: 'live'}, request.id))
  })

  app.get('/v1/health/ready', healthConfig, async (request, reply) => {
    try {
      const ready = await checkReadiness(db, config)
      if (!ready.ok) {
        return sendError(reply, 'SERVER_ERROR', `API not ready: ${ready.reason}`, request.id)
      }
      return reply.send(successEnvelope({status: 'ready'}, request.id))
    } catch {
      return sendError(reply, 'SERVER_ERROR', 'API not ready', request.id)
    }
  })

  app.get('/v1/meta', healthConfig, async (request, reply) => {
    const environment = config.environment === 'development' ? 'preview' : config.environment
    const capabilities = {
      ...PHASE6_PREVIEW_CAPABILITIES,
      authentication: true,
      appleAuthentication: appleAuthentication.status().configured,
      mutations: mutationsAllowed,
      greenfieldAccounts: true,
      greenfieldSessions: true,
      greenfieldRepositories: true,
      greenfieldExtensions: true,
      greenfieldModuleRegistry: config.moduleRegistryEnabled,
      greenfieldModuleInstallation: config.moduleInstallationEnabled,
      greenfieldModuleDeclarativeContributions: config.moduleDeclarativeContributionsEnabled,
      greenfieldModuleFirstPartyExecution: config.moduleFirstPartyExecutionEnabled,
      greenfieldModuleRemoteFunctions: config.moduleRemoteFunctionsEnabled,
      greenfieldModuleCommunityExecution: config.moduleCommunityExecutionEnabled,
      greenfieldModuleGithubSync: config.moduleGithubSyncEnabled,
      greenfieldVaultNotesReference: config.vaultNotesReferenceEnabled,
      greenfieldDimon: config.dimonEnabled,
      greenfieldAiGateway: config.aiGatewayEnabled,
      e2eePq: config.e2eePq ?? {enabled: false, kem: 'ML-KEM-1024'},
      modulaMail: true,
      savedItems: true,
      identityMedia: {enabled: true, maxVideoSeconds: IDENTITY_MEDIA_MAX_VIDEO_SECONDS},
      molibooBonding: true,
      inviteOnly: config.inviteOnly,
      atproto: config.atprotoEnabled,
      atprotoOAuth: config.atprotoEnabled,
      atprotoPublishing: config.atprotoEnabled,
      atprotoImport: config.atprotoEnabled,
      pdsPilot: config.pdsPilotEnabled,
      atprotoBridgeOptional: true,
    }
    return reply.send(
      successEnvelope(
        {
          apiVersion: 'v1' as const,
          protocolVersion: MODULA_PROTOCOL_VERSION,
          backend: 'greenfield',
          environment,
          minimumClientVersion: config.minimumClientVersion,
          registration: {
            mode: config.registrationMode,
            emailVerificationRequired: true,
          },
          authentication: {
            apple: appleAuthentication.status(),
          },
          capabilities,
          engines: await engines.publicTopology(),
        },
        request.id,
      ),
    )
  })

  app.get('/oauth/atproto/web-client-metadata.json', async (_request, reply) => {
    return reply.type('application/json').code(200).send(atproto.webClientMetadata())
  })

  app.get('/oauth/atproto/native-client-metadata.json', async (_request, reply) => {
    return reply.type('application/json').code(200).send(atproto.nativeClientMetadata())
  })

  app.post('/v1/auth/preview/session', writeConfig, async (request, reply) => {
    if (!(config.environment === 'development' || config.environment === 'preview' || config.nodeEnv === 'test')) {
      return sendError(reply, 'FORBIDDEN', 'Preview session mint is disabled', request.id)
    }
    if (!mutationsAllowed && config.environment === 'preview') {
      return sendError(reply, 'CAPABILITY_DISABLED', 'Preview writes are disabled', request.id)
    }
    const body = request.body as {handle?: string}
    const handle = body?.handle?.trim()
    if (!handle || !isModulaHandle(handle)) {
      return sendError(reply, 'VALIDATION_FAILED', 'Valid handle required', request.id)
    }
    const profile = await profiles.getByHandle(handle)
    if (!profile) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
    const actor = await db
      .selectFrom('profiles')
      .select('actor_id')
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()
    const isAdminHandle = config.adminHandles.includes(handle.toLowerCase())
    const grantedCapabilities = isAdminHandle
      ? Array.from(new Set([...PREVIEW_ACTOR_CAPABILITIES, ...ADMIN_SESSION_CAPABILITIES]))
      : PREVIEW_ACTOR_CAPABILITIES
    const created = await sessions.createSession(actor.actor_id, grantedCapabilities)
    return reply.send(
      successEnvelope(
        {
          accessToken: created.token,
          session: created.session,
        },
        request.id,
      ),
    )
  })

  const requireGreenfieldAuth = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const resolved = header?.startsWith('Bearer ')
      ? await greenfieldSessions.resolveAccess(header.slice(7).trim())
      : null
    if (!resolved) {
      sendError(reply, 'UNAUTHENTICATED', 'Authentication required', request.id)
      return null
    }
    return resolved
  }

  // Feed likes are keyed by actor (like reactions and post likes), while
  // pins are keyed by account. The preHandler usually attaches request.auth
  // with the actor id, but the like routes resolve it from the account so
  // they do not depend on hook ordering.
  const actorIdForAccount = async (accountId: string): Promise<string | null> => {
    const actor = await db
      .selectFrom('actors')
      .select('id')
      .where('account_id', '=', accountId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()
    return actor?.id ?? null
  }

  const accountPrimaryEmail = async (accountId: string) => {
    return db
      .selectFrom('greenfield_auth_identities')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_auth_identities.account_id')
      .select([
        'greenfield_auth_identities.identifier',
        'greenfield_auth_identities.metadata',
        'greenfield_accounts.primary_handle',
      ])
      .where('greenfield_auth_identities.account_id', '=', accountId)
      .where('greenfield_auth_identities.kind', '=', 'email')
      .where('greenfield_auth_identities.verified_at', 'is not', null)
      .orderBy('greenfield_auth_identities.created_at', 'asc')
      .executeTakeFirst()
  }

  const resolveSearchActorContext = async (request: any) => {
    const header = request.headers.authorization
    const resolved = header?.startsWith('Bearer ')
      ? await greenfieldSessions.resolveAccess(header.slice(7).trim())
      : null
    let greenfieldActorId: string | null = null
    if (resolved?.accountId) {
      const actor = await db
        .selectFrom('actors')
        .select('id')
        .where('account_id', '=', resolved.accountId)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'asc')
        .executeTakeFirst()
      greenfieldActorId = actor?.id ?? null
    }
    return {
      actorId: greenfieldActorId ?? request.auth?.actorId ?? null,
      accountId: resolved?.accountId ?? null,
      capabilities: request.auth?.capabilities ? Array.from(request.auth.capabilities).map(String) : [],
      requestId: request.id,
      correlationId: request.id,
    }
  }

  const authWriteConfig = config.rateLimitEnabled
    ? {config: {rateLimit: {max: 10, timeWindow: '1 minute'}}}
    : {}

  app.post('/v1/accounts/register', authWriteConfig, async (request, reply) => {
    try {
      const body = ((request.body as any) ?? {}) as Record<string, unknown>
      return reply.code(201).send(
        successEnvelope(
          await accounts.register({
            ...body,
            email: bodyString(body, 'email'),
            password: bodyString(body, 'password'),
            handle: bodyString(body, 'handle'),
            displayName: bodyString(body, 'displayName'),
            inviteCode: bodyString(body, 'inviteCode'),
            correlationId: request.id,
            ipHash: requestIpHash(request, config),
          } as any),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Registration failed')
    }
  })
  app.post('/v1/accounts/verify-email', authWriteConfig, async (request, reply) => {
    try {
      const token = bodyString(request.body, 'token')
      const account = token
        ? await accounts.verifyEmail(token)
        : await accounts.verifyEmailCode({
            challengeId: bodyString(request.body, 'challengeId'),
            code: bodyString(request.body, 'code'),
          })
      return reply.send(successEnvelope({verified: true, account}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Verification failed')
    }
  })
  app.post('/v1/accounts/resend-verification', authWriteConfig, async (request, reply) => {
    const email = requiredBodyString(request.body, 'email')
    if (email === null) return sendError(reply, 'VALIDATION_FAILED', 'Email required', request.id)
    try {
      return reply.send(
        successEnvelope(
          await accounts.resendVerification(email, {
            correlationId: request.id,
            ipHash: requestIpHash(request, config),
          }),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Resend failed')
    }
  })
  app.post('/v1/accounts/forgot-password', authWriteConfig, async (request, reply) => {
    const email = requiredBodyString(request.body, 'email')
    if (email === null) return sendError(reply, 'VALIDATION_FAILED', 'Email required', request.id)
    try {
      return reply.send(successEnvelope(await recovery.requestRecovery(email, {correlationId: request.id}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Recovery request failed')
    }
  })
  app.post('/v1/accounts/reset-password', authWriteConfig, async (request, reply) => {
    try {
      const body = ((request.body as any) ?? {}) as {token?: string; newPassword?: string}
      await recovery.completeRecovery(body.token ?? '', body.newPassword ?? '', {correlationId: request.id})
      return reply.send(successEnvelope({reset: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Password reset failed')
    }
  })
  app.get('/v1/accounts/handles/:handle/availability', profileConfig, async (request, reply) => {
    const {handle} = request.params as {handle: string}
    return reply.send(successEnvelope(await accounts.handleAvailability(handle), request.id))
  })
  app.get('/v1/accounts/mail-local-parts/:localPart/availability', profileConfig, async (request, reply) => {
    try {
      const {localPart} = request.params as {localPart: string}
      return reply.send(successEnvelope(await mailIdentities.availability(localPart), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Modula Mail availability lookup failed')
    }
  })
  app.get('/v1/accounts/me', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await accounts.getMe(auth.accountId), request.id))
  })
  app.get('/v1/accounts/me/modula-mail', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await mailIdentities.getForAccount(auth.accountId), request.id))
  })
  app.post('/v1/accounts/me/modula-mail/provision', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const result = await db.transaction().execute(trx => mailIdentities.queueProvisioningForVerifiedAccount(trx, auth.accountId))
      return reply.code(202).send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Modula Mail provisioning request failed')
    }
  })
  app.post('/v1/accounts/me/modula-mail/forwarding', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('change_mail_forwarding', auth, reply, request.id)) return
    try {
      const body = ((request.body as any) ?? {}) as {enabled?: boolean; destination?: string | null; keepLocalCopy?: boolean}
      const result = await mailIdentities.updateForwarding(auth.accountId, {
        enabled: Boolean(body.enabled),
        destination: body.destination ?? null,
        keepLocalCopy: body.keepLocalCopy ?? true,
        requestedByAccountId: auth.accountId,
      })
      const email = await accountPrimaryEmail(auth.accountId)
      if (email) {
        await mail.queueMailForwardingChanged({
          accountId: auth.accountId,
          email: email.identifier,
          displayName: displayNameFromIdentityMetadata(email.metadata, email.primary_handle),
          correlationId: request.id,
        })
      }
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Modula Mail forwarding update failed')
    }
  })
  app.patch('/v1/accounts/me', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await accounts.patchMe(auth.accountId, (request.body as any) ?? {}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Account update failed')
    }
  })

  app.get('/v1/accounts/me/privacy', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    const actor = await db
      .selectFrom('actors')
      .select('id')
      .where('account_id', '=', auth.accountId)
      .executeTakeFirst()
    if (!actor) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
    const privacy = await profiles.getPrivacy(actor.id)
    if (!privacy) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
    return reply.send(successEnvelope(privacy, request.id))
  })

  app.patch('/v1/accounts/me/privacy', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'profile:update')
    if (!auth) return
    try {
      const body = (request.body as any) ?? {}
      if (typeof body.publicLikes !== 'boolean') {
        return sendError(reply, 'VALIDATION_FAILED', 'publicLikes must be a boolean', request.id)
      }
      const updated = await profileWrites.updateMe(auth.actorId, {publicLikes: body.publicLikes}, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope({publicLikes: updated.likes?.public ?? body.publicLikes}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Privacy update failed')
    }
  })

  app.post('/v1/accounts/me/handle', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    // Handles v1 design 2.2: recent authentication, like mail forwarding
    // and page delete. A stolen session must not rename instantly.
    if (!requireStepUp('change_handle', auth, reply, request.id)) return
    try {
      return reply.send(
        successEnvelope(await accounts.changeHandle(auth.accountId, bodyString(request.body, 'handle')), request.id),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Handle change failed')
    }
  })
  app.post('/v1/accounts/me/password', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const body = ((request.body as any) ?? {}) as {currentPassword?: string; newPassword?: string}
      const changed = await accounts.changePassword(auth.accountId, body, {correlationId: request.id})
      await greenfieldSessions.revokeOtherSessions(auth.accountId, auth.sessionId)
      return reply.send(successEnvelope(changed, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Password change failed')
    }
  })

  await registerModuleRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerIntelligenceRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig}, config)
  await registerNodusKaizenRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig})
  await registerMolibooCoreRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig}, config)
  await registerFoundryRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerIntelligenceKnowledgeRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig}, {enabled: config.intelligence.knowledgeEnabled})
  await registerIntelligenceCircuitRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig}, {enabled: config.intelligence.circuitsEnabled, config})
  await registerIntelligenceGovernanceRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig}, {enabled: config.intelligence.governanceEnabled})
  await registerIntelligenceLedgerPrivacyRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig}, {enabled: config.intelligence.ledgerPrivacyEnabled})
  await registerBackendFabricRoutes(app, db, config)
  await registerAiRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  app.get('/v1/accounts/:accountId/handle-history', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    const {accountId} = request.params as {accountId: string}
    if (accountId !== auth.accountId && accountId !== 'me') {
      return sendError(reply, 'FORBIDDEN', 'Handle history is private', request.id)
    }
    return reply.send(successEnvelope(await accounts.handleHistory(auth.accountId), request.id))
  })
  app.get('/v1/accounts/me/sessions', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await greenfieldSessions.listSessions(auth.accountId, auth.sessionId), request.id))
  })
  app.delete('/v1/accounts/me/sessions', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('revoke_all_sessions', auth, reply, request.id)) return
    await greenfieldSessions.revokeOtherSessions(auth.accountId, auth.sessionId, 'session.revoked')
    return reply.send(successEnvelope({revoked: true}, request.id))
  })

  // Own-account only (the account comes from the session, never a
  // parameter). Under /v1/auth/ so the credential-route no-store hook
  // covers it. No step-up: this is the read the Security Center needs to
  // decide which action to offer, and it carries no secret.
  app.get('/v1/auth/totp/status', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await totp.status(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'TOTP status failed')
    }
  })
  app.post('/v1/auth/totp/enroll', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('enable_totp', auth, reply, request.id)) return
    try {
      return reply.send(
        successEnvelope(
          await totp.beginEnrollment(auth.accountId, {label: bodyString(request.body, 'label')}),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'TOTP enrollment failed')
    }
  })
  app.post('/v1/auth/totp/verify', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const result = await totp.verifyEnrollment({
        accountId: auth.accountId,
        challengeId: bodyString(request.body, 'challengeId'),
        code: bodyString(request.body, 'code'),
        sessionId: auth.sessionId,
        ipHash: requestIpHash(request, config) ?? null,
        userAgent: request.headers['user-agent'],
      })
      const email = await accountPrimaryEmail(auth.accountId)
      if (email) {
        await mail.queueAuthenticatorEnabled({
          accountId: auth.accountId,
          email: email.identifier,
          displayName: displayNameFromIdentityMetadata(email.metadata, email.primary_handle),
          correlationId: request.id,
        })
      }
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'TOTP verification failed')
    }
  })
  app.post('/v1/auth/totp/disable', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('disable_totp', auth, reply, request.id)) return
    try {
      const result = await totp.disable({
        accountId: auth.accountId,
        sessionId: auth.sessionId,
        ipHash: requestIpHash(request, config) ?? null,
        userAgent: request.headers['user-agent'],
      })
      const email = await accountPrimaryEmail(auth.accountId)
      if (email) {
        await mail.queueAuthenticatorDisabled({
          accountId: auth.accountId,
          email: email.identifier,
          displayName: displayNameFromIdentityMetadata(email.metadata, email.primary_handle),
          correlationId: request.id,
        })
      }
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'TOTP disable failed')
    }
  })
  app.post('/v1/auth/step-up/totp', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const result = await totp.verifyActiveTotp({
        accountId: auth.accountId,
        code: bodyString(request.body, 'code'),
        sessionId: auth.sessionId,
        ipHash: requestIpHash(request, config) ?? null,
        userAgent: request.headers['user-agent'],
      })
      await greenfieldSessions.markRecentlyAuthenticated(auth.sessionId, auth.accountId, {
        authenticationMethodId: result.methodId,
        authenticationStrength: 'strong',
      })
      return reply.send(successEnvelope({stepUp: true, authenticationStrength: 'strong'}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Step-up failed')
    }
  })
  app.get('/v1/auth/passkeys', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await passkeys.list(auth.accountId), request.id))
  })

  app.get('/v1/auth/apple/status', healthConfig, async (request, reply) => {
    return reply.send(successEnvelope(appleAuthentication.status(), request.id))
  })
  app.post('/v1/auth/apple/link/options', authWriteConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('link_external_identity', auth, reply, request.id)) return
    try {
      return reply.send(successEnvelope(await appleAuthentication.beginLink(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Apple linking failed')
    }
  })
  app.post('/v1/auth/apple/link', authWriteConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('link_external_identity', auth, reply, request.id)) return
    try {
      return reply.send(
        successEnvelope(
          await appleAuthentication.completeLink({
            accountId: auth.accountId,
            challengeId: bodyString(request.body, 'challengeId'),
            nonce: bodyString(request.body, 'nonce'),
            idToken: bodyString(request.body, 'idToken'),
            sessionId: auth.sessionId,
            ipHash: requestIpHash(request, config) ?? null,
            userAgent: request.headers['user-agent'],
          }),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Apple linking failed')
    }
  })
  app.post('/v1/auth/passkeys/registration/options', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('add_passkey', auth, reply, request.id)) return
    try {
      return reply.send(
        successEnvelope(
          await passkeys.beginRegistration(auth.accountId, {label: bodyString(request.body, 'label')}),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Passkey registration failed')
    }
  })
  app.post('/v1/auth/passkeys/registration/verify', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const body = ((request.body as any) ?? {}) as {challengeId?: string; response?: any; label?: string}
      const result = await passkeys.verifyRegistration({
        accountId: auth.accountId,
        challengeId: body.challengeId ?? '',
        response: body.response,
        label: body.label ?? null,
        sessionId: auth.sessionId,
        ipHash: requestIpHash(request, config) ?? null,
        userAgent: request.headers['user-agent'],
      })
      const email = await accountPrimaryEmail(auth.accountId)
      if (email) {
        await mail.queuePasskeyAdded({
          accountId: auth.accountId,
          email: email.identifier,
          displayName: displayNameFromIdentityMetadata(email.metadata, email.primary_handle),
          correlationId: request.id,
        })
      }
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Passkey verification failed')
    }
  })
  app.delete('/v1/auth/passkeys/:passkeyId', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('remove_passkey', auth, reply, request.id)) return
    try {
      const {passkeyId} = request.params as {passkeyId: string}
      const result = await passkeys.revoke(auth.accountId, passkeyId, {sessionId: auth.sessionId})
      const email = await accountPrimaryEmail(auth.accountId)
      if (email) {
        await mail.queuePasskeyRemoved({
          accountId: auth.accountId,
          email: email.identifier,
          displayName: displayNameFromIdentityMetadata(email.metadata, email.primary_handle),
          correlationId: request.id,
        })
      }
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Passkey removal failed')
    }
  })
  app.get('/v1/auth/recovery-codes', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await recoveryCodes.remaining(auth.accountId), request.id))
  })
  app.post('/v1/auth/recovery-codes/regenerate', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    if (!requireStepUp('regenerate_recovery_codes', auth, reply, request.id)) return
    try {
      return reply.send(
        successEnvelope(
          await recoveryCodes.regenerate(auth.accountId, {sessionId: auth.sessionId, reason: 'manual'}),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Recovery-code regeneration failed')
    }
  })

  // Web cookie sessions (SESSION.md 2026-12-15): the same sign-in handlers,
  // two transports. 'json' is the native flow, byte for byte as before.
  // 'web-cookie' is selected only by the dedicated /v1/sessions/web routes
  // (never User-Agent), requires the exact configured web Origin plus the
  // custom X-Modula-Web-Session header, stamps platform/client as web, and
  // puts the refresh credential only in a HttpOnly cookie -- the JSON body
  // carries the memory-only access token and no refresh token at all.
  type SessionTransport = 'json' | 'web-cookie'
  const webSessionGate = (request: any, reply: any): boolean => {
    const check = checkWebSessionRequest(request.headers, config.webSessionOrigin)
    if (check.ok) return true
    if (check.reason === 'disabled') {
      sendError(reply, 'CAPABILITY_DISABLED', 'Web cookie sessions are not configured', request.id)
    } else {
      sendError(reply, 'FORBIDDEN', 'Web session request refused', request.id)
    }
    return false
  }
  const sessionClientContext = (transport: SessionTransport) =>
    transport === 'web-cookie'
      ? {platform: WEB_COOKIE_SESSION_PLATFORM, clientName: WEB_COOKIE_SESSION_CLIENT}
      : {}
  const sendIssuedSession = (
    request: any,
    reply: any,
    transport: SessionTransport,
    issued: IssuedSessionTokens,
    extra: Record<string, unknown> = {},
  ) => {
    if (transport === 'web-cookie') {
      reply.header('Set-Cookie', buildWebRefreshCookie(issued.refreshToken, issued.refreshExpiresAt))
      return reply.send(
        successEnvelope(
          {
            accessToken: issued.accessToken,
            sessionId: issued.sessionId,
            accessExpiresAt: issued.accessExpiresAt.toISOString(),
            refreshExpiresAt: issued.refreshExpiresAt.toISOString(),
            sessionMode: 'web-cookie',
            ...extra,
          },
          request.id,
        ),
      )
    }
    return reply.send(
      successEnvelope(
        {
          accessToken: issued.accessToken,
          refreshToken: issued.refreshToken,
          sessionId: issued.sessionId,
          accessExpiresAt: issued.accessExpiresAt.toISOString(),
          refreshExpiresAt: issued.refreshExpiresAt.toISOString(),
          ...extra,
        },
        request.id,
      ),
    )
  }

  const passwordSignIn = (transport: SessionTransport) => async (request: any, reply: any) => {
    if (transport === 'web-cookie' && !webSessionGate(request, reply)) return
    const email = bodyString(request.body, 'email')
    try {
      // Per-account wrong-password backoff; unknown emails are throttled identically.
      await passwordLoginThrottle.assertAllowed(email)
      const issued = await authentication.login(email, bodyString(request.body, 'password'), {
        userAgent: request.headers['user-agent'],
        correlationId: request.id,
        ...sessionClientContext(transport),
      }, {ipHash: requestIpHash(request, config)})
      await passwordLoginThrottle.reset(email)
      return sendIssuedSession(request, reply, transport, issued)
    } catch (error) {
      if (error instanceof PasswordLoginThrottledError) {
        return reply
          .code(statusForError('RATE_LIMITED'))
          .header('Retry-After', String(error.retryAfterSeconds))
          .send(failureEnvelope('RATE_LIMITED', error.message, request.id, {retryable: true, details: {retryAfterSeconds: error.retryAfterSeconds}}))
      }
      const code = (error as {code?: string})?.code
      if (code === 'INVALID_CREDENTIALS') await passwordLoginThrottle.recordFailure(email)
      else if (code === 'EMAIL_VERIFICATION_REQUIRED') await passwordLoginThrottle.reset(email)
      return mapDomainError(reply, error, request.id, 'Sign-in failed')
    }
  }
  app.post('/v1/sessions', authWriteConfig, passwordSignIn('json'))
  app.post('/v1/sessions/web', authWriteConfig, passwordSignIn('web-cookie'))
  app.post('/v1/sessions/email-code/request', authWriteConfig, async (request, reply) => {
    try {
      return reply.send(
        successEnvelope(
          await authentication.requestEmailLoginCode(bodyString(request.body, 'email'), {
            ipHash: requestIpHash(request, config),
            correlationId: request.id,
          }),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Email code request failed')
    }
  })
  const emailCodeSignIn = (transport: SessionTransport) => async (request: any, reply: any) => {
    if (transport === 'web-cookie' && !webSessionGate(request, reply)) return
    try {
      const issued = await authentication.loginWithEmailCode(
        bodyString(request.body, 'email'),
        bodyString(request.body, 'challengeId'),
        bodyString(request.body, 'code'),
        {
          userAgent: request.headers['user-agent'],
          ipHash: requestIpHash(request, config),
          correlationId: request.id,
          ...sessionClientContext(transport),
        },
      )
      return sendIssuedSession(request, reply, transport, issued)
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Email code sign-in failed')
    }
  }
  app.post('/v1/sessions/email-code', authWriteConfig, emailCodeSignIn('json'))
  app.post('/v1/sessions/web/email-code', authWriteConfig, emailCodeSignIn('web-cookie'))
  const recoveryCodeSignIn = (transport: SessionTransport) => async (request: any, reply: any) => {
    if (transport === 'web-cookie' && !webSessionGate(request, reply)) return
    try {
      const issued = await authentication.loginWithRecoveryCode(
        bodyString(request.body, 'email'),
        bodyString(request.body, 'code'),
        {
          userAgent: request.headers['user-agent'],
          ipHash: requestIpHash(request, config),
          correlationId: request.id,
          ...sessionClientContext(transport),
        },
      )
      return sendIssuedSession(request, reply, transport, issued, {
        recoveryCodesRemaining: issued.recoveryCodesRemaining,
      })
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Recovery-code sign-in failed')
    }
  }
  app.post('/v1/sessions/recovery-code', authWriteConfig, recoveryCodeSignIn('json'))
  app.post('/v1/sessions/web/recovery-code', authWriteConfig, recoveryCodeSignIn('web-cookie'))
  app.post('/v1/sessions/passkey/options', authWriteConfig, async (request, reply) => {
    try {
      return reply.send(
        successEnvelope(
          await passkeys.beginAuthentication({
            email: bodyString(request.body, 'email') || null,
            ipHash: requestIpHash(request, config),
          }),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Passkey authentication failed')
    }
  })
  const passkeySignIn = (transport: SessionTransport) => async (request: any, reply: any) => {
    if (transport === 'web-cookie' && !webSessionGate(request, reply)) return
    try {
      const body = ((request.body as any) ?? {}) as {challengeId?: string; response?: any}
      const verified = await passkeys.verifyAuthentication({
        challengeId: body.challengeId ?? '',
        response: body.response,
        ipHash: requestIpHash(request, config) ?? null,
        userAgent: request.headers['user-agent'],
      })
      const issued = await greenfieldSessions.issue(verified.accountId, {
        userAgent: request.headers['user-agent'],
        ipHash: requestIpHash(request, config),
        authenticationMethodId: verified.methodId,
        authenticationStrength: 'phishing_resistant',
        recentAuthenticationAt: new Date(),
        ...sessionClientContext(transport),
      })
      const email = await accountPrimaryEmail(verified.accountId)
      if (email) {
        await mail.queueNewSignIn({
          accountId: verified.accountId,
          email: email.identifier,
          displayName: displayNameFromIdentityMetadata(email.metadata, email.primary_handle),
          correlationId: request.id,
        })
      }
      return sendIssuedSession(request, reply, transport, issued)
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Passkey sign-in failed')
    }
  }
  app.post('/v1/sessions/passkey', authWriteConfig, passkeySignIn('json'))
  app.post('/v1/sessions/web/passkey', authWriteConfig, passkeySignIn('web-cookie'))
  app.post('/v1/sessions/apple/options', authWriteConfig, async (request, reply) => {
    try {
      return reply.send(
        successEnvelope(
          await appleAuthentication.beginAuthentication({ipHash: requestIpHash(request, config) ?? null}),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Apple sign-in failed')
    }
  })
  app.post('/v1/sessions/apple', authWriteConfig, async (request, reply) => {
    try {
      const issued = await appleAuthentication.completeAuthentication({
        challengeId: bodyString(request.body, 'challengeId'),
        nonce: bodyString(request.body, 'nonce'),
        idToken: bodyString(request.body, 'idToken'),
        userAgent: request.headers['user-agent'],
        ipHash: requestIpHash(request, config) ?? null,
        clientName: bodyString(request.body, 'clientName').slice(0, 120) || null,
        platform: bodyString(request.body, 'platform').slice(0, 80) || null,
      })
      const email = await accountPrimaryEmail(issued.accountId)
      if (email) {
        await mail.queueNewSignIn({
          accountId: issued.accountId,
          email: email.identifier,
          displayName: displayNameFromIdentityMetadata(email.metadata, email.primary_handle),
          correlationId: request.id,
        })
      }
      return reply.send(
        successEnvelope(
          {
            accessToken: issued.accessToken,
            refreshToken: issued.refreshToken,
            sessionId: issued.sessionId,
            accessExpiresAt: issued.accessExpiresAt.toISOString(),
            refreshExpiresAt: issued.refreshExpiresAt.toISOString(),
          },
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Apple sign-in failed')
    }
  })
  app.post('/v1/sessions/refresh', authWriteConfig, async (request, reply) => {
    const refreshToken = requiredBodyString(request.body, 'refreshToken')
    if (refreshToken === null) return sendError(reply, 'VALIDATION_FAILED', 'Refresh token required', request.id)
    try {
      const issued = await greenfieldSessions.refresh(refreshToken)
      return reply.send(
        successEnvelope(
          {
            accessToken: issued.accessToken,
            refreshToken: issued.refreshToken,
            sessionId: issued.sessionId,
            accessExpiresAt: issued.accessExpiresAt.toISOString(),
            refreshExpiresAt: issued.refreshExpiresAt.toISOString(),
          },
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Refresh failed')
    }
  })
  // Web refresh: the cookie is the whole credential -- no body, no Bearer.
  // Rotation and reuse detection are the session service's, unchanged: the
  // presented token is single-use, the replacement arrives only as the new
  // cookie, and reuse revokes the family. There is deliberately no
  // server-side rotation grace window (it would weaken reuse detection and
  // the server stores only token hashes, so it cannot re-issue a lost
  // response); the client must serialise refresh across tabs (Web Locks)
  // before enabling the shared cookie, and treat an ambiguous/lost refresh
  // response as signed out rather than retrying the same cookie.
  app.post('/v1/sessions/web/refresh', authWriteConfig, async (request, reply) => {
    if (!webSessionGate(request, reply)) return
    const refreshToken = readWebRefreshCookie(request.headers.cookie)
    if (!refreshToken) {
      reply.header('Set-Cookie', buildClearedWebRefreshCookie())
      return sendError(reply, 'UNAUTHENTICATED', 'Authentication required', request.id)
    }
    try {
      const issued = await greenfieldSessions.refresh(refreshToken, {channel: 'web-cookie'})
      return sendIssuedSession(request, reply, 'web-cookie', issued)
    } catch (error) {
      // A definitive rejection (expired, reused, revoked, capped, wrong
      // channel) clears the cookie so the browser stops presenting it.
      if ((error as {code?: string})?.code === 'UNAUTHENTICATED') {
        reply.header('Set-Cookie', buildClearedWebRefreshCookie())
      }
      return mapDomainError(reply, error, request.id, 'Refresh failed')
    }
  })
  // Web sign-out: revoke by cookie (works with an expired access token, the
  // case the Bearer sign-out cannot serve) and always clear the cookie.
  // Idempotent: a missing or unknown cookie is revoked:false, not an error
  // the client has to special-case while trying to leave.
  app.delete('/v1/sessions/web/current', writeConfig, async (request, reply) => {
    if (!webSessionGate(request, reply)) return
    const refreshToken = readWebRefreshCookie(request.headers.cookie)
    const revoked = refreshToken ? await greenfieldSessions.revokeByWebRefreshToken(refreshToken) : false
    reply.header('Set-Cookie', buildClearedWebRefreshCookie())
    return reply.send(successEnvelope({revoked}, request.id))
  })
  app.delete('/v1/sessions/current', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    await greenfieldSessions.revokeSession(auth.sessionId, auth.accountId)
    // A web client that signs out by Bearer still leaves no cookie behind.
    // Native requests carry no such Origin and see no Set-Cookie.
    if (config.webSessionOrigin && request.headers.origin === config.webSessionOrigin) {
      reply.header('Set-Cookie', buildClearedWebRefreshCookie())
    }
    return reply.send(successEnvelope({revoked: true}, request.id))
  })
  app.delete('/v1/sessions/:sessionId', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    const {sessionId} = request.params as {sessionId: string}
    // A session owned by another account is answered exactly like a missing one.
    if (!(await greenfieldSessions.revokeSession(sessionId, auth.accountId))) {
      return sendError(reply, 'NOT_FOUND', 'Session not found', request.id)
    }
    return reply.send(successEnvelope({revoked: true}, request.id))
  })

  app.get('/v1/board/layout', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await boardLayouts.get(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Board layout lookup failed')
    }
  })

  app.patch('/v1/board/layout', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await boardLayouts.patch(auth.accountId, (request.body as any) ?? {}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Board layout update failed')
    }
  })

  app.get('/v1/me/mascot-progress', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await mascotProgress.get(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Mascot progress lookup failed')
    }
  })

  app.patch('/v1/me/mascot-progress', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await mascotProgress.patch(auth.accountId, (request.body as any) ?? {}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Mascot progress update failed')
    }
  })

  app.get('/v1/repositories/me', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await repositories.getMe(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Repository lookup failed')
    }
  })
  app.get('/v1/repositories/me/records', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    const collection = typeof (request.query as any).collection === 'string' ? (request.query as any).collection : undefined
    return reply.send(successEnvelope(await records.listForAccount(auth.accountId, collection), request.id))
  })
  app.get('/v1/repositories/me/records/:recordId', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    const {recordId} = request.params as {recordId: string}
    const record = await records.getForAccount(auth.accountId, recordId)
    if (!record) return sendError(reply, 'NOT_FOUND', 'Record not found', request.id)
    return reply.send(successEnvelope(record, request.id))
  })
  app.post('/v1/repositories/me/records', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const body = request.body as any
      const record = await records.mutate({
        accountId: auth.accountId,
        collection: body.collection,
        schemaId: body.schemaId,
        schemaVersion: body.schemaVersion,
        visibility: body.visibility ?? 'private',
        data: body.data ?? {},
        operation: 'create',
      })
      return reply.code(201).send(successEnvelope(record, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Record create failed')
    }
  })
  app.patch('/v1/repositories/me/records/:recordId', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const body = request.body as any
      const {recordId} = request.params as {recordId: string}
      const existing = await records.getForAccount(auth.accountId, recordId)
      if (!existing) return sendError(reply, 'NOT_FOUND', 'Record not found', request.id)
      const record = await records.mutate({
        accountId: auth.accountId,
        recordId,
        collection: existing.collection,
        schemaId: body.schemaId ?? existing.schema_id,
        schemaVersion: body.schemaVersion ?? existing.schema_version,
        visibility: body.visibility ?? existing.visibility,
        data: body.data ?? existing.data,
        expectedRevision: body.expectedRevision,
        operation: 'update',
      })
      return reply.send(successEnvelope(record, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Record update failed')
    }
  })
  app.delete('/v1/repositories/me/records/:recordId', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {recordId} = request.params as {recordId: string}
      const existing = await records.getForAccount(auth.accountId, recordId)
      if (!existing) return sendError(reply, 'NOT_FOUND', 'Record not found', request.id)
      const record = await records.mutate({
        accountId: auth.accountId,
        recordId,
        collection: existing.collection,
        schemaId: existing.schema_id,
        schemaVersion: existing.schema_version,
        visibility: existing.visibility,
        data: existing.data,
        expectedRevision: (request.body as any)?.expectedRevision,
        operation: 'delete',
      })
      return reply.send(successEnvelope(record, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Record delete failed')
    }
  })
  app.post('/v1/repositories/me/exports', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await repositories.createExport(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Export failed')
    }
  })
  app.get('/v1/repositories/me/exports/:exportId', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {exportId} = request.params as {exportId: string}
      return reply.send(successEnvelope(await repositories.getExport(auth.accountId, exportId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Export lookup failed')
    }
  })

  app.get('/v1/extensions', profileConfig, async (request, reply) => {
    return reply.send(successEnvelope(await extensions.listPublished(), request.id))
  })
  app.get('/v1/extensions/catalogue', profileConfig, async (request, reply) => {
    const {ExtensionLifecycleService} = await import('../extensions/lifecycle-service.js')
    const lifecycle = new ExtensionLifecycleService(db)
    return reply.send(successEnvelope(await lifecycle.listCatalogue(), request.id))
  })
  app.get('/v1/extensions/:extensionId', profileConfig, async (request, reply) => {
    const {extensionId} = request.params as {extensionId: string}
    const items = await extensions.listPublished()
    const match = items.find((item: any) => item.slug === extensionId || item.extension_id === extensionId)
    if (!match) return sendError(reply, 'NOT_FOUND', 'Extension not found', request.id)
    return reply.send(successEnvelope(match, request.id))
  })
  app.get('/v1/extensions/installed', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await installations.listInstalled(auth.accountId), request.id))
  })
  // H1: the legacy extension install route is retired. greenfield_extension_versions
  // has no link to module releases, so no signature or trust check can be
  // applied to this path. Install modules via POST /v1/modules/:moduleId/install,
  // which enforces trust.verified. 410 Gone, deliberately before any lookup.
  app.post('/v1/extensions/:extensionId/install', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.code(410).send(failureEnvelope(
      'NOT_FOUND',
      'The legacy extension install route is retired. Install modules via POST /v1/modules/:moduleId/install, which requires a verified signed release.',
      request.id,
      {details: {retiredRoute: '/v1/extensions/:extensionId/install', replacement: 'POST /v1/modules/:moduleId/install'}},
    ))
  })
  app.delete('/v1/extensions/:extensionId/install', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {extensionId} = request.params as {extensionId: string}
      return reply.send(successEnvelope(await installations.uninstall(auth.accountId, extensionId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Uninstall failed')
    }
  })
  app.patch('/v1/extensions/:extensionId/preferences', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {extensionId} = request.params as {extensionId: string}
      return reply.send(
        successEnvelope(await installations.updatePreferences(auth.accountId, extensionId, (request.body as any) ?? {}), request.id),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Preference update failed')
    }
  })
  app.get('/v1/browser-extensions', profileConfig, async (request, reply) => {
    return reply.send(successEnvelope({items: await listBrowserExtensions(db)}, request.id))
  })
  app.get('/v1/browser-extensions/capabilities', profileConfig, async (request, reply) => {
    return reply.send(successEnvelope(browserExtensionsCapabilities(await listBrowserExtensions(db)), request.id))
  })
  app.get('/v1/tools', profileConfig, async (request, reply) => {
    const tools = await db.selectFrom('greenfield_tools').selectAll().orderBy('slug').execute()
    return reply.send(successEnvelope(tools, request.id))
  })
  app.get('/v1/tools/:toolId', profileConfig, async (request, reply) => {
    const {toolId} = request.params as {toolId: string}
    const tool = await db
      .selectFrom('greenfield_tools')
      .selectAll()
      .where(eb => eb.or([eb('tool_id', '=', toolId), eb('slug', '=', toolId)]))
      .executeTakeFirst()
    if (!tool) return sendError(reply, 'NOT_FOUND', 'Tool not found', request.id)
    return reply.send(successEnvelope(tool, request.id))
  })
  app.get('/v1/functions', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await functions.listForAccount(auth.accountId), request.id))
  })
  app.post('/v1/functions/:functionId/invoke', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {functionId} = request.params as {functionId: string}
      const body = ((request.body as any) ?? {}) as Record<string, unknown>
      if (typeof body.installationId !== 'string' || !body.installationId) {
        throw Object.assign(new Error('installationId is required'), {code: 'VALIDATION_FAILED'})
      }
      const result = await functions.invoke(auth.accountId, body.installationId, functionId, body.input ?? {})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Function invoke failed')
    }
  })
  app.get('/v1/plugins', profileConfig, async (request, reply) => {
    const plugins = await db.selectFrom('greenfield_plugins').selectAll().execute()
    let authed = null
    if (request.headers.authorization?.startsWith('Bearer ')) {
      authed = await requireGreenfieldAuth(request, reply)
      if (!authed) return
    }
    const enriched = await Promise.all(plugins.map(async plugin => {
      // greenfield_plugins.manifest is the plugin contribution itself
      // ({pluginId, lifecycle, hooks, ...}).
      const manifest = (plugin.manifest ?? {}) as Record<string, any>
      const hooks = Array.isArray(manifest.hooks) ? manifest.hooks : []
      const lifecycle = Array.isArray(manifest.lifecycle) ? manifest.lifecycle : []
      const release = plugin.extension_version_id
        ? await db
          .selectFrom('greenfield_module_releases')
          .select(['release_id', 'module_id', 'version', 'product_kind'])
          .where('extension_version_id', '=', plugin.extension_version_id)
          .executeTakeFirst()
        : undefined
      let host: {productId: string; versionRange: string | null} | null = null
      if (release?.product_kind === 'plugin') {
        const target = await db
          .selectFrom('greenfield_extension_targets')
          .select(['target_product_id', 'version_range'])
          .where('release_id', '=', release.release_id)
          .executeTakeFirst()
        host = target ? {productId: target.target_product_id, versionRange: target.version_range} : null
      } else if (release) {
        // Bundled plugin: the host is the declaring module.
        host = {productId: release.module_id, versionRange: null}
      }
      let installation: {installationId: string; status: string; projectionState: string | null} | null = null
      if (authed && release) {
        const installed = await db
          .selectFrom('greenfield_extension_installations')
          .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
          .leftJoin('greenfield_extension_runtime_projection', 'greenfield_extension_runtime_projection.installation_id', 'greenfield_extension_installations.installation_id')
          .select([
            'greenfield_extension_installations.installation_id',
            'greenfield_extension_installations.status',
            'greenfield_extension_runtime_projection.state as projectionState',
          ])
          .where('greenfield_extension_installations.account_id', '=', authed.accountId)
          .where('greenfield_module_releases.module_id', '=', plugin.plugin_id)
          .executeTakeFirst()
        installation = installed
          ? {installationId: installed.installation_id, status: installed.status, projectionState: (installed as {projectionState?: string | null}).projectionState ?? null}
          : null
      }
      return {...plugin, host, hooks, lifecycle, installation}
    }))
    return reply.send(successEnvelope(enriched, request.id))
  })
  app.get('/v1/connectors', profileConfig, async (request, reply) => {
    return reply.send(successEnvelope(connectorProviders.list(), request.id))
  })
  app.get('/v1/connectors/:providerId', profileConfig, async (request, reply) => {
    const provider = connectorProviders.get((request.params as any).providerId)
    if (!provider) return sendError(reply, 'NOT_FOUND', 'Connector provider not found', request.id)
    return reply.send(successEnvelope(provider, request.id))
  })
  app.post('/v1/connectors/:providerId/authorise', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const providerId = (request.params as any).providerId
      const adapter = connectorAdapters.require(providerId)
      const body = (request.body as any) ?? {}
      // Adapter first, then the scope boundary, then state: an unconfigured
      // provider stays CAPABILITY_DISABLED, and a client that tries to
      // choose OAuth scopes is rejected before any OAuth state exists.
      // Scopes come only from the adapter's reviewed server declaration.
      assertNoClientSuppliedConnectorScopes(body)
      const initiated = await connectorOAuthStates.initiate({
        accountId: auth.accountId,
        providerId,
        redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri : undefined,
        idempotencyKey: idempotencyKey(request, body),
      })
      const adapterResult = await adapter.getAuthorisationUrl({
        accountId: auth.accountId,
        providerId,
        state: initiated.state,
        redirectUri: initiated.redirectUri,
        pkceChallenge: initiated.pkceChallenge,
        pkceChallengeMethod: initiated.pkceChallengeMethod,
      })
      return reply.code(202).send(
        successEnvelope(
          {
            providerId,
            stateId: initiated.stateId,
            status: initiated.status,
            authorisationUrl: adapterResult.authorisationUrl,
            redirectUri: initiated.redirectUri,
            expiresAt: initiated.expiresAt,
          },
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Connector authorisation could not be started')
    }
  })
  app.get('/v1/connections', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await connectorConnections.list(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Connection lookup failed')
    }
  })
  app.get('/v1/connections/:connectionId', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await connectorConnections.get(auth.accountId, (request.params as any).connectionId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Connection lookup failed')
    }
  })
  app.post('/v1/connections/:connectionId/enable', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await connectorConnections.enable(auth.accountId, (request.params as any).connectionId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Connection enable failed')
    }
  })
  app.post('/v1/connections/:connectionId/disable', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await connectorConnections.disable(auth.accountId, (request.params as any).connectionId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Connection disable failed')
    }
  })
  app.post('/v1/connections/:connectionId/refresh', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const connection = await connectorConnections.get(auth.accountId, (request.params as any).connectionId)
      await policies.assertAllowed({
        accountId: auth.accountId,
        action: 'connection.refresh',
        connectionId: connection.connectionId,
        resource: {type: 'connection', id: connection.connectionId, ownerAccountId: auth.accountId},
        requestContext: {requestId: request.id, correlationId: request.id},
      })
      const adapter = connectorAdapters.require(connection.providerId)
      await connectorConnections.beginRefresh(auth.accountId, connection.connectionId)
      try {
        const credentials = await connectorCredentials.decryptForTrustedBackend({
          accountId: auth.accountId,
          providerId: connection.providerId,
          connectionId: connection.connectionId,
        })
        const refreshed = await adapter.refreshCredentials({
          accountId: auth.accountId,
          providerId: connection.providerId,
          connectionId: connection.connectionId,
          credentials,
        })
        await connectorCredentials.storeEncrypted({
          accountId: auth.accountId,
          providerId: connection.providerId,
          connectionId: connection.connectionId,
          credentials: refreshed,
        })
        return reply.send(
          successEnvelope(
            await connectorConnections.completeRefresh(auth.accountId, connection.connectionId, {
              expiresAt: refreshed.expiresAt ? new Date(refreshed.expiresAt) : null,
            }),
            request.id,
          ),
        )
      } catch (error) {
        await connectorConnections.fail(auth.accountId, connection.connectionId, {failureCode: 'refresh_failed'})
        throw error
      }
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Connection refresh failed')
    }
  })
  app.delete('/v1/connections/:connectionId', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      await policies.assertAllowed({
        accountId: auth.accountId,
        action: 'connection.disconnect',
        connectionId: (request.params as any).connectionId,
        resource: {type: 'connection', id: (request.params as any).connectionId, ownerAccountId: auth.accountId},
        requestContext: {requestId: request.id, correlationId: request.id},
      })
      return reply.send(successEnvelope(await connectorConnections.disconnect(auth.accountId, (request.params as any).connectionId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Connection disconnect failed')
    }
  })
  app.get('/v1/widgets', profileConfig, async (request, reply) => {
    return reply.send(successEnvelope(await db.selectFrom('greenfield_widgets').selectAll().execute(), request.id))
  })
  app.get('/v1/modules', profileConfig, async (request, reply) => {
    const modules = await db
      .selectFrom('greenfield_extensions')
      .innerJoin(
        'greenfield_extension_versions',
        'greenfield_extension_versions.extension_id',
        'greenfield_extensions.extension_id',
      )
      .selectAll('greenfield_extensions')
      .select(['greenfield_extension_versions.manifest', 'greenfield_extension_versions.version'])
      .where('greenfield_extension_versions.status', '=', 'published')
      .execute()
    const onlyModules = modules.filter((row: any) => (row.manifest as any)?.kind === 'module')
    return reply.send(successEnvelope(onlyModules, request.id))
  })

  app.get('/v1/sessions/me', profileConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(auth.session, request.id))
  })

  app.delete('/v1/sessions/me', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    await sessions.revokeSession(auth.session.id)
    return reply.send(successEnvelope({revoked: true}, request.id))
  })

  app.get('/v1/feed/home', feedConfig, async (request, reply) => {
    try {
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const mode = typeof query.mode === 'string' ? query.mode : 'following'
      const viewerActorId = request.auth?.actorId ?? null
      // §2.4 alias: mode -> built-in feed id -> listHome mode. The response
      // shape and behaviour are unchanged; the registry is the source of
      // truth for which modes exist.
      const homeFeedId = HOME_MODE_TO_FEED_ID[mode]
      const homeFeed = homeFeedId ? getBuiltInFeed(homeFeedId) : null
      const homeMode = homeFeed ? (FEED_ID_TO_HOME_MODE[homeFeed.feedId] ?? mode) : mode
      const blocked = await moderation.blockedSet(viewerActorId)
      const muted = await moderation.mutedSet(viewerActorId)
      // Find 89: the Home alias honours exclusive custom feeds exactly
      // as the built-in feed items do; modules is never excluded.
      const exclusive = homeMode === 'following' || homeMode === 'forYou'
        ? await feeds.exclusiveHomeActorIds(request.auth?.accountId ?? null, viewerActorId)
        : []
      const excluded = Array.from(new Set([...blocked, ...muted, ...exclusive]))
      // Ranked cursors carry a frozen reference time (v2): page 2+ reuse
      // the ref stored in the cursor; page 1 captures it now so the SQL
      // ranking and the JS cursor score below share the exact same instant
      // (see domains/posts/ranked-cursor.ts — the old Date.now()/SQL now()
      // drift could make a post near the boundary vanish between pages).
      const decodedRanked = homeMode === 'forYou' ? decodeRankedCursor(cursor) : null
      const ref = decodedRanked?.kind === 'ranked' ? decodedRanked.ref : new Date()
      const items = await feeds.listHomeForViewer(homeMode, limit, cursor, excluded, viewerActorId, ref)
      const rankingVersion = homeMode === 'forYou' ? 'ranking-v1' : homeMode === 'following' ? 'following-graph-v1' : 'modules-chrono-v1'
      const page = toCursorPage(items, limit, item => {
        if (homeMode === 'forYou') {
          return encodeRankedCursor({score: rankingV1Score(item, ref), createdAt: item.createdAt, id: item.id, ref})
        }
        return `${item.createdAt}|${item.id}`
      })
      return reply.send(successEnvelope({...page, rankingVersion}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load feed')
    }
  })

  // Feeds Phase 1 PR 3 (design §2): My Feeds, feed items, pin/unpin, like.
  // My Feeds and items are publicly readable like the home feed (the
  // following feed is empty signed-out, per listHome); pin/like require a
  // Greenfield session. NOT in this PR: GET /v1/feeds/discover (phase 4)
  // and GET /v1/feeds/featured (tied to Popular With Friends, phase 2).
  app.get('/v1/feeds', feedConfig, async (request, reply) => {
    try {
      return reply.send(successEnvelope(
        await feeds.listMyFeeds(request.auth?.accountId ?? null, request.auth?.actorId ?? null),
        request.id,
      ))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load feeds')
    }
  })

  // Feeds P3 (custom feeds, migration 136): create/update/delete/follow.
  // POST /v1/feeds creates a custom feed; GET /v1/feeds/:feedId is the
  // shared-link target (built-ins resolve to their manifest definition).
  // Items, pin/unpin and like already resolve custom feeds through the
  // service (resolveFeed / pinFeed / likeFeed).
  app.post('/v1/feeds', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const created = await feeds.createCustomFeed(auth.accountId, request.body)
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create feed')
    }
  })

  app.get('/v1/feeds/:feedId', feedConfig, async (request, reply) => {
    try {
      const {feedId} = request.params as {feedId: string}
      const detail = await feeds.getFeedDetail(feedId, request.auth?.accountId ?? null, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(detail, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load feed')
    }
  })

  app.patch('/v1/feeds/:feedId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      if (getBuiltInFeed(feedId)) return sendError(reply, 'VALIDATION_FAILED', 'Built-in feeds cannot be edited', request.id)
      const actorId = await actorIdForAccount(auth.accountId)
      const updated = await feeds.updateCustomFeed(auth.accountId, feedId, request.body, actorId)
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update feed')
    }
  })

  app.delete('/v1/feeds/:feedId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      if (getBuiltInFeed(feedId)) return sendError(reply, 'VALIDATION_FAILED', 'Built-in feeds cannot be deleted', request.id)
      const deleted = await feeds.deleteCustomFeed(auth.accountId, feedId)
      return reply.send(successEnvelope(deleted, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete feed')
    }
  })

  app.post('/v1/feeds/:feedId/follow', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      return reply.send(successEnvelope(await feeds.followCustomFeed(auth.accountId, feedId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to follow feed')
    }
  })

  app.delete('/v1/feeds/:feedId/follow', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      return reply.send(successEnvelope(await feeds.unfollowCustomFeed(auth.accountId, feedId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to unfollow feed')
    }
  })

  app.get('/v1/feeds/:feedId/items', feedConfig, async (request, reply) => {
    try {
      const {feedId} = request.params as {feedId: string}
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const page = await feeds.resolveFeed(feedId, {
        viewerActorId: request.auth?.actorId ?? null,
        viewerAccountId: request.auth?.accountId ?? null,
        limit,
        cursor,
      })
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load feed items')
    }
  })

  app.post('/v1/feeds/:feedId/pin', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      // Phase 4 wires the install-on-pin branch here: a community feed
      // module installs first, through the same install flow and trust
      // gate as any module install. In phase 1 only built-ins resolve, so
      // a non-built-in feedId is a 404 — no feed module exists yet to install.
      const pin = await feeds.pinFeed(auth.accountId, feedId)
      return reply.send(successEnvelope({...pin, installed: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to pin feed')
    }
  })

  app.delete('/v1/feeds/:feedId/pin', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      if (!(await feeds.feedExists(feedId))) return sendError(reply, 'NOT_FOUND', `Unknown feed: ${feedId}`, request.id)
      const unpinned = await feeds.unpinFeed(auth.accountId, feedId)
      return reply.send(successEnvelope({feedId, unpinned}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to unpin feed')
    }
  })

  app.post('/v1/feeds/:feedId/like', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      return reply.send(successEnvelope(await feeds.likeFeed(actorId, feedId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to like feed')
    }
  })

  app.delete('/v1/feeds/:feedId/like', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {feedId} = request.params as {feedId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      return reply.send(successEnvelope(await feeds.unlikeFeed(actorId, feedId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to unlike feed')
    }
  })

  // Starter Packs P11 (migration 155): shareable packs of up to 150
  // accounts + up to 3 custom feeds (P3); one-tap follow applies the
  // whole pack. GET /v1/starter-packs/:packId is the shared-link target
  // (auth-optional preview, like GET /v1/feeds/:feedId); POST .../follow
  // is the one-tap apply. There is no unfollow-all: the follows a pack
  // creates are ordinary follows afterwards.
  app.post('/v1/starter-packs', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const actorId = await actorIdForAccount(auth.accountId)
      const created = await starterPacks.createStarterPack(auth.accountId, request.body, actorId)
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create starter pack')
    }
  })

  app.get('/v1/starter-packs', feedConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await starterPacks.listMyStarterPacks(auth.accountId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load starter packs')
    }
  })

  app.get('/v1/starter-packs/:packId', feedConfig, async (request, reply) => {
    try {
      const {packId} = request.params as {packId: string}
      const detail = await starterPacks.getStarterPack(packId, request.auth?.accountId ?? null, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(detail, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load starter pack')
    }
  })

  app.patch('/v1/starter-packs/:packId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {packId} = request.params as {packId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      const updated = await starterPacks.updateStarterPack(auth.accountId, packId, request.body, actorId)
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update starter pack')
    }
  })

  app.delete('/v1/starter-packs/:packId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {packId} = request.params as {packId: string}
      const deleted = await starterPacks.deleteStarterPack(auth.accountId, packId)
      return reply.send(successEnvelope(deleted, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete starter pack')
    }
  })

  app.post('/v1/starter-packs/:packId/follow', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {packId} = request.params as {packId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const applied = await starterPacks.followStarterPack(auth.accountId, actorId, packId)
      return reply.send(successEnvelope(applied, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to follow starter pack')
    }
  })

  app.get('/v1/feed/profile/:profileId', feedConfig, async (request, reply) => {
    try {
      const {profileId} = request.params as {profileId: string}
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const profile = await db
        .selectFrom('profiles')
        .select('handle')
        .where('id', '=', profileId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!profile) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const items = await posts.listForHandle(profile.handle, limit, cursor, request.auth?.actorId ?? null)
      if (!items) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const page = toCursorPage(items, limit, item => `${item.createdAt}|${item.id}`)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load profile feed')
    }
  })

  app.get('/v1/posts/:postId', profileConfig, async (request, reply) => {
    const {postId} = request.params as {postId: string}
    const post = await posts.getById(postId, request.auth?.actorId ?? null)
    if (!post) return sendError(reply, 'NOT_FOUND', 'Post not found', request.id)
    return reply.send(successEnvelope(post, request.id))
  })

  app.post('/v1/posts', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const body = request.body as CreatePostInput
      // Acting-as (Company Pages design section 3): an X-Acting-Actor header
      // names the author actor; absent = the caller's primary actor. The
      // helper authorises owner-or-role per request and fails closed.
      const actingActorId = await resolveActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)
      if ((body as any)?.authorActorId && (body as any).authorActorId !== actingActorId) {
        return sendError(reply, 'FORBIDDEN', 'Cross-actor create denied', request.id)
      }
      const created = await postWrites.create(actingActorId, body, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create post')
    }
  })

  app.patch('/v1/posts/:postId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const body = request.body as UpdatePostInput
      const updated = await postWrites.update(auth.actorId, postId, body, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update post')
    }
  })

  // Find 150a: author tightens who can reply (tightening only; see
  // PostWriteService.tightenReplyPermission). Acting-as resolver, same as
  // create/delete, so a page author can tighten a page post.
  app.patch('/v1/posts/:postId/reply-permission', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const actingActorId = await resolveActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)
      const updated = await postWrites.tightenReplyPermission(actingActorId, postId, request.body as any)
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update reply permission')
    }
  })

  app.delete('/v1/posts/:postId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:delete')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      // Acting-as (Company Pages design section 3): the same resolver the
      // create/comment paths use - a page-authored post can be deleted by
      // the page's owner or a live Admin/Editor acting as the page. An
      // absent header resolves to the caller's primary actor, exactly as
      // before; an unauthorised header fails closed at the resolver.
      const actingActorId = await resolveActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)
      await postWrites.delete(actingActorId, postId, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete post')
    }
  })

  for (const [method, path, kind, enabled] of [
    ['POST', '/v1/posts/:postId/like', 'like', true],
    ['DELETE', '/v1/posts/:postId/like', 'like', false],
    ['POST', '/v1/posts/:postId/save', 'save', true],
    ['DELETE', '/v1/posts/:postId/save', 'save', false],
    ['POST', '/v1/posts/:postId/repost', 'repost', true],
    ['DELETE', '/v1/posts/:postId/repost', 'repost', false],
  ] as const) {
    app.route({
      method,
      url: path,
      ...writeConfig,
      handler: async (request, reply) => {
        if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
        const auth = requireCapability(request, reply, 'post:engage')
        if (!auth) return
        try {
          const {postId} = request.params as {postId: string}
          if (kind === 'like') {
            const current = await reactions.listReactions(auth.actorId, postId)
            if (enabled && current.viewerReaction !== 'like') await reactions.setReaction(auth.actorId, postId, 'like')
            if (!enabled && current.viewerReaction === 'like') await reactions.setReaction(auth.actorId, postId, null)
          } else {
            await postWrites.setEngagement(auth.actorId, postId, kind, enabled)
          }
          const post = await posts.getById(postId, auth.actorId)
          if (!post) return sendError(reply, 'NOT_FOUND', 'Post not found', request.id)
          if (kind === 'like' && liveComments.active) {
            liveComments.publish(postId, {type: 'post.engagement', postId, likeCount: post.likeCount, reactionCount: post.reactionCount, replyCount: post.replyCount, at: new Date().toISOString()})
              .catch(error => request.log.warn({error: error?.message}, 'live engagement publish failed'))
          }
          return reply.send(successEnvelope({
            liked: post.liked,
            saved: post.saved,
            reposted: post.reposted,
            likeCount: post.likeCount,
            reactionCount: post.reactionCount,
            viewerReaction: post.viewerReaction,
            replyCount: post.replyCount,
            repostCount: post.repostCount,
            quoteCount: post.quoteCount,
          }, request.id))
        } catch (error: any) {
          return mapDomainError(reply, error, request.id, 'Engagement failed')
        }
      },
    })
  }

  app.post('/v1/posts/:postId/share', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const body = (request.body ?? {}) as {channel?: PostShareChannel; idempotencyKey?: string}
      const share = await postShares.record({
        actorId: auth.actorId,
        postId,
        channel: body.channel ?? 'native',
        idempotencyKey: idempotencyKey(request, body),
      })
      return reply.code(201).send(successEnvelope(share, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Share failed')
    }
  })

  // Posts P6 (post polls, migration 137): one poll per post, 2-4 options
  // of at most 25 characters, open 5 minutes to 7 days. Only the post
  // author can create or cancel the poll; anyone who can read the post
  // can read the poll and vote on it.
  app.post('/v1/posts/:postId/poll', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const created = await postPolls.createPoll(auth.actorId, postId, request.body as PostPollCreateInput, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create post poll')
    }
  })

  app.get('/v1/posts/:postId/poll', feedConfig, async (request, reply) => {
    try {
      const {postId} = request.params as {postId: string}
      const poll = await postPolls.getPoll(postId, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(poll, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load post poll')
    }
  })

  app.post('/v1/posts/:postId/poll/vote', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const body = (request.body ?? {}) as {optionId?: string}
      if (typeof body.optionId !== 'string' || !body.optionId) return sendError(reply, 'VALIDATION_FAILED', 'optionId is required', request.id)
      const voted = await postPolls.vote(auth.actorId, postId, body.optionId, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(voted, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to vote on post poll')
    }
  })

  app.patch('/v1/posts/:postId/poll', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const updated = await postPolls.cancelPoll(auth.actorId, postId, request.body as PostPollPatchInput, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to cancel post poll')
    }
  })

  // Broadcast channels P4 (migration 143): IG Broadcast Channels model.
  // One-to-many creator channel: the owner posts announcements (text /
  // photo / video / voice-note messages, plus polls); followers react and
  // vote but cannot reply — there is deliberately no reply endpoint.
  // Reads are public; reacting and voting require following the channel.
  // Channel polls reuse the P6 post-poll machinery (same validation,
  // one vote per actor, advisory-locked voting).
  //
  // Acting identity (no migration): 143 keys owner/author/creator on
  // actors(id) and a Company/Page identity is a real actor, so the same
  // X-Acting-Actor resolver the post/comment writes use authorises
  // channel writes here. The role lines mirror the established page
  // ones, not a new policy:
  //   content (post/delete a message, create/cancel a poll) — the owner
  //     or any live Admin/Editor, exactly like post create/delete;
  //   manage (create a channel, edit its title/description/icon, pin
  //     or unpin an announcement — migration 191) — the owner or an
  //     Admin, the requireManager line updatePage uses;
  //   delete the channel itself — the owning account only, like
  //     deletePage. An identity the caller owns outright (their own
  //     organisation/team/secondary identity) is the owner at every line.
  // Reads resolve the header too, so owned/followed and the owned flag
  // describe the acting identity; channels are public either way, and
  // blocks/mutes apply to the acting actor as they do to any viewer.
  // Following, reacting, voting and recording a view stay
  // primary-identity actions (the
  // post-engagement precedent): acting there would let one account
  // vote once per identity it can act as. A non-primary header on those
  // routes is refused outright rather than silently written as the
  // primary. An absent header is the old primary behaviour.
  const channelActingHeader = (request: any): string | null => {
    const raw = request.headers['x-acting-actor']
    if (raw === undefined || raw === null) return null
    const value = String(raw).trim()
    return value ? value : null
  }
  const channelError = (code: string, message: string) => Object.assign(new Error(message), {code})
  const channelActingActor = async (
    request: any,
    accountId: string,
    callerActorId: string,
    line: 'content' | 'manage' | 'own',
  ): Promise<string> => {
    // Manage is the shared owner/Admin line (company-pages service),
    // also used by declared identity labels; only content and the
    // channel-specific own line remain here.
    if (line === 'manage') return resolveManageActingActor(db, accountId, request.headers['x-acting-actor'], callerActorId)
    const actingActorId = await resolveActingActor(db, accountId, request.headers['x-acting-actor'], callerActorId)
    if (actingActorId === callerActorId || line === 'content') return actingActorId
    // resolveActingActor has already proved the caller owns this actor
    // or holds a live role on it as a page; this only separates the
    // owner from a role holder for the own line.
    const actor = await db.selectFrom('actors').select('account_id')
      .where('id', '=', actingActorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (actor?.account_id === accountId) return actingActorId
    throw channelError('FORBIDDEN', 'Only the identity owner can delete its channel')
  }
  const channelViewerActor = async (request: any): Promise<string | null> => {
    if (!channelActingHeader(request)) return request.auth?.actorId ?? null
    if (!request.auth) throw channelError('UNAUTHENTICATED', 'Authentication required to act as an identity')
    return resolveActingActor(db, request.auth.accountId, request.headers['x-acting-actor'], request.auth.actorId)
  }
  const refuseActingEngagement = (request: any, callerActorId: string): void => {
    const header = channelActingHeader(request)
    if (header && header !== callerActorId) {
      throw channelError('FORBIDDEN', 'Following, reacting and voting are primary-identity actions')
    }
  }
  app.post('/v1/channels', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'manage')
      const created = await channels.createChannel(auth.accountId, actingActorId, request.body as never, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create channel')
    }
  })

  app.get('/v1/channels', feedConfig, async (request, reply) => {
    try {
      const query = request.query as Record<string, unknown>
      const filter = (query.filter ?? 'all') as ChannelListFilter
      if (filter !== 'all' && filter !== 'owned' && filter !== 'followed') {
        return sendError(reply, 'VALIDATION_FAILED', 'filter must be all, owned or followed', request.id)
      }
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const page = await channels.listChannels(await channelViewerActor(request), filter, limit, cursor)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load channels')
    }
  })

  app.get('/v1/channels/:channelId', feedConfig, async (request, reply) => {
    try {
      const {channelId} = request.params as {channelId: string}
      const channel = await channels.getChannel(channelId, await channelViewerActor(request))
      return reply.send(successEnvelope(channel, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load channel')
    }
  })

  app.patch('/v1/channels/:channelId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId} = request.params as {channelId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'manage')
      const updated = await channels.updateChannel(actingActorId, channelId, request.body as never, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update channel')
    }
  })

  app.delete('/v1/channels/:channelId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId} = request.params as {channelId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'own')
      const deleted = await channels.deleteChannel(actingActorId, channelId, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(deleted, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete channel')
    }
  })

  app.post('/v1/channels/:channelId/follow', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId} = request.params as {channelId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      refuseActingEngagement(request, actorId)
      const followed = await channels.followChannel(auth.accountId, actorId, channelId, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(followed, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to follow channel')
    }
  })

  app.delete('/v1/channels/:channelId/follow', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId} = request.params as {channelId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      refuseActingEngagement(request, actorId)
      const unfollowed = await channels.unfollowChannel(auth.accountId, actorId, channelId, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(unfollowed, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to unfollow channel')
    }
  })

  // Per-follower notification preference (migration 193): the level
  // (all | highlights | none) and the channel mute flag on the viewer's
  // follows row. Follower-only, like reacting/voting — a non-follower
  // gets FORBIDDEN from the service, an invisible channel NOT_FOUND.
  // Setting a preference is a primary-identity action, so the acting
  // header is refused the same way it is on follow/unfollow.
  app.get('/v1/channels/:channelId/notification-preference', feedConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId} = request.params as {channelId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      refuseActingEngagement(request, actorId)
      const preference = await channels.getNotificationPreference(channelId, actorId)
      return reply.send(successEnvelope(preference, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load channel notification preference')
    }
  })

  app.put('/v1/channels/:channelId/notification-preference', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId} = request.params as {channelId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      refuseActingEngagement(request, actorId)
      const preference = await channels.setNotificationPreference(auth.accountId, actorId, channelId, (request.body ?? {}) as ChannelNotificationPreferenceInput, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(preference, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update channel notification preference')
    }
  })

  app.get('/v1/channels/:channelId/messages', feedConfig, async (request, reply) => {
    try {
      const {channelId} = request.params as {channelId: string}
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const page = await channels.listMessages(channelId, await channelViewerActor(request), limit, cursor)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load channel messages')
    }
  })

  app.post('/v1/channels/:channelId/messages', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId} = request.params as {channelId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'content')
      const created = await channels.postMessage(actingActorId, channelId, request.body as ChannelMessageCreateInput, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to post channel message')
    }
  })

  app.delete('/v1/channels/:channelId/messages/:messageId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'content')
      const deleted = await channels.deleteMessage(actingActorId, channelId, messageId, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(deleted, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete channel message')
    }
  })

  app.post('/v1/channels/:channelId/messages/:messageId/pin', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'manage')
      const pinned = await channels.pinMessage(actingActorId, channelId, messageId, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(pinned, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to pin channel message')
    }
  })

  app.delete('/v1/channels/:channelId/messages/:messageId/pin', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'manage')
      const unpinned = await channels.unpinMessage(actingActorId, channelId, messageId, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(unpinned, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to unpin channel message')
    }
  })

  app.post('/v1/channels/:channelId/messages/:messageId/react', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      refuseActingEngagement(request, actorId)
      const body = (request.body ?? {}) as {type?: BroadcastChannelReactionType | null}
      if (!('type' in body)) return sendError(reply, 'VALIDATION_FAILED', 'type is required', request.id)
      const reacted = await channels.setReaction(actorId, channelId, messageId, body.type ?? null, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(reacted, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to react to channel message')
    }
  })

  // Announcement views (migration 192): the story-views dedupe — one
  // count per authenticated viewer, repeats idempotent. Recording a
  // view is a primary-identity action like reacting or voting (refused
  // under a non-primary X-Acting-Actor, never silently primary), so one
  // account cannot count once per identity it can act as. Anonymous
  // reads stay public but record nothing. The count itself is
  // owner-only in the message DTO and in this response.
  app.post('/v1/channels/:channelId/messages/:messageId/view', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      refuseActingEngagement(request, actorId)
      const viewed = await channels.recordMessageView(actorId, channelId, messageId)
      return reply.send(successEnvelope(viewed, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to record channel message view')
    }
  })

  app.get('/v1/channels/:channelId/messages/:messageId/reactions', feedConfig, async (request, reply) => {
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const reactions = await channels.getReactions(channelId, messageId, await channelViewerActor(request))
      return reply.send(successEnvelope(reactions, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load channel message reactions')
    }
  })

  app.post('/v1/channels/:channelId/messages/:messageId/poll', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'content')
      const created = await channels.createPoll(actingActorId, channelId, messageId, request.body as ChannelPollCreateInput, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create channel poll')
    }
  })

  app.get('/v1/channels/:channelId/messages/:messageId/poll', feedConfig, async (request, reply) => {
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const poll = await channels.getPoll(channelId, messageId, await channelViewerActor(request))
      return reply.send(successEnvelope(poll, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load channel poll')
    }
  })

  app.post('/v1/channels/:channelId/messages/:messageId/poll/vote', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      refuseActingEngagement(request, actorId)
      const body = (request.body ?? {}) as {optionId?: string}
      if (typeof body.optionId !== 'string' || !body.optionId) return sendError(reply, 'VALIDATION_FAILED', 'optionId is required', request.id)
      const voted = await channels.votePoll(actorId, channelId, messageId, body.optionId, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(voted, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to vote on channel poll')
    }
  })

  app.patch('/v1/channels/:channelId/messages/:messageId/poll', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {channelId, messageId} = request.params as {channelId: string; messageId: string}
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const actingActorId = await channelActingActor(request, auth.accountId, actorId, 'content')
      const updated = await channels.cancelPoll(actingActorId, channelId, messageId, request.body as ChannelPollPatchInput, {
        accountId: auth.accountId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to cancel channel poll')
    }
  })

  // Posts P15 (Community Notes, migration 152): crowdsourced context
  // on misleading posts. Anyone who can read the post and meets the
  // contributor bar (active account, at least 7 days old) can write a
  // note or rate one; a note is SHOWN only when raters across
  // viewpoints agree it is helpful (bridging algorithm in
  // domains/community-notes/bridging.ts). The display endpoint is
  // the single note a reader should see under the post.
  app.post('/v1/posts/:postId/community-notes', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const created = await communityNotes.createNote(auth.actorId, postId, request.body as CommunityNoteCreateInput, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create community note')
    }
  })

  app.get('/v1/posts/:postId/community-notes', feedConfig, async (request, reply) => {
    try {
      const {postId} = request.params as {postId: string}
      const query = (request.query ?? {}) as {status?: string}
      const status = query.status === undefined ? undefined : query.status
      if (status !== undefined && status !== 'helpful' && status !== 'needs_more_ratings' && status !== 'not_helpful') {
        return sendError(reply, 'VALIDATION_FAILED', 'status must be helpful, needs_more_ratings or not_helpful', request.id)
      }
      const notes = await communityNotes.listNotes(postId, request.auth?.actorId ?? null, status)
      return reply.send(successEnvelope(notes, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load community notes')
    }
  })

  app.get('/v1/posts/:postId/community-notes/display', feedConfig, async (request, reply) => {
    try {
      const {postId} = request.params as {postId: string}
      const display = await communityNotes.getDisplayNote(postId, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(display, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load community note display')
    }
  })

  app.get('/v1/community-notes/eligibility', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const eligibility = await communityNotes.getEligibility(auth.actorId)
      return reply.send(successEnvelope(eligibility, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load community notes eligibility')
    }
  })

  app.get('/v1/community-notes/open-data', feedConfig, async (request, reply) => {
    try {
      const query = (request.query ?? {}) as {limit?: string; offset?: string}
      const limit = Math.min(1000, Math.max(1, Number(query.limit ?? 100) || 100))
      const offset = Math.max(0, Number(query.offset ?? 0) || 0)
      const data = await communityNotes.getOpenData(limit, offset)
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load community notes open data')
    }
  })

  app.get('/v1/community-notes/:noteId', feedConfig, async (request, reply) => {
    try {
      const {noteId} = request.params as {noteId: string}
      const note = await communityNotes.getNote(noteId, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(note, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load community note')
    }
  })

  app.post('/v1/community-notes/:noteId/ratings', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {noteId} = request.params as {noteId: string}
      const rated = await communityNotes.rateNote(auth.actorId, noteId, request.body as CommunityNoteRateInput, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(rated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to rate community note')
    }
  })

  app.delete('/v1/community-notes/:noteId/ratings', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {noteId} = request.params as {noteId: string}
      const rated = await communityNotes.deleteRating(auth.actorId, noteId, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(rated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete community note rating')
    }
  })

  app.delete('/v1/community-notes/:noteId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {noteId} = request.params as {noteId: string}
      await communityNotes.deleteNote(auth.actorId, noteId, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope({deleted: true, noteId}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete community note')
    }
  })

  // Posts P12 (long-form posts / Articles, migration 156): the article
  // is created inline with its post (POST /v1/posts with `article`).
  // These routes read the full article (blocks + server-rendered HTML)
  // and let the author edit it. Anyone who can read the post can read
  // its article; only the author can edit it.
  app.get('/v1/posts/:postId/article', feedConfig, async (request, reply) => {
    try {
      const {postId} = request.params as {postId: string}
      const article = await postArticles.getArticle(postId, request.auth?.actorId ?? null, {
        ip: request.ip,
        userAgent: request.headers['user-agent'] ?? null,
      })
      return reply.send(successEnvelope(article, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load post article')
    }
  })

  app.patch('/v1/posts/:postId/article', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const updated = await postArticles.updateArticle(auth.actorId, postId, request.body as PostArticlePatchInput, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update post article')
    }
  })

  // Articles A-S5 (migration 203): reading progress + author stats.
  // This reverses the finds 425/426 decision not to record reading
  // progress, on Andrei's explicit instruction of 2026-12-25. Signed-in
  // readers only — there is no anonymous progress. A reader writes and
  // reads back only their own progress; the author stats routes answer
  // aggregates only and only to the article's author.
  app.put('/v1/posts/:postId/reading-progress', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const progress = await articleReadingProgress.recordProgress(
        auth.actorId,
        postId,
        request.body as ArticleReadingProgressInput,
      )
      return reply.send(successEnvelope(progress, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to record reading progress')
    }
  })

  app.get('/v1/posts/:postId/reading-progress', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const progress = await articleReadingProgress.getOwnProgress(auth.actorId, postId)
      return reply.send(successEnvelope(progress, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load reading progress')
    }
  })

  app.get('/v1/posts/:postId/reading-stats', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const stats = await articleReadingProgress.statsForArticle(auth.actorId, postId)
      return reply.send(successEnvelope(stats, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load article reading stats')
    }
  })

  app.get('/v1/me/article-reading-stats', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const stats = await articleReadingProgress.statsForAuthor(auth.actorId)
      return reply.send(successEnvelope(stats, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load article reading stats')
    }
  })

  // Articles A-S2 (migration 197): browse articles by one author-supplied
  // tag. A dedicated listing rather than a parameter on the home feeds:
  // the feeds are ranked/curated surfaces with their own cursor schemes,
  // while a tag page is a plain chronological browse like the profile
  // posts listing (which is where the `createdAt|id` cursor comes from).
  // Public articles only — a listing never widens an article's audience.
  app.get('/v1/articles', feedConfig, async (request, reply) => {
    try {
      const query = request.query as Record<string, unknown>
      const tag = normalizeArticleTagQuery(query.tag)
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const items = await posts.listArticlesByTag(tag, limit, cursor, request.auth?.actorId ?? null)
      const page = toCursorPage(items, limit, item => `${item.createdAt}|${item.id}`)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load articles by tag')
    }
  })

  // Articles A-S2: author series. Only the author mutates a series, and
  // only their own articles can be listed in it; reads resolve every
  // item through the post read policy, so a series never leaks an
  // article the viewer could not open directly.
  app.post('/v1/article-series', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const created = await articleSeries.createSeries(auth.actorId, request.body as CreateArticleSeriesInput)
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to create article series')
    }
  })

  app.get('/v1/article-series/:seriesId', feedConfig, async (request, reply) => {
    try {
      const {seriesId} = request.params as {seriesId: string}
      const series = await articleSeries.getSeries(seriesId, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(series, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load article series')
    }
  })

  app.patch('/v1/article-series/:seriesId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {seriesId} = request.params as {seriesId: string}
      const updated = await articleSeries.updateSeries(auth.actorId, seriesId, request.body as UpdateArticleSeriesInput)
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to update article series')
    }
  })

  app.delete('/v1/article-series/:seriesId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {seriesId} = request.params as {seriesId: string}
      await articleSeries.deleteSeries(auth.actorId, seriesId)
      return reply.send(successEnvelope({deleted: true, seriesId}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to delete article series')
    }
  })

  app.put('/v1/article-series/:seriesId/items', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {seriesId} = request.params as {seriesId: string}
      const updated = await articleSeries.setItems(auth.actorId, seriesId, request.body as SetArticleSeriesItemsInput)
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to set article series items')
    }
  })

  app.get('/v1/profiles/:handle/article-series', feedConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      if (!isModulaHandle(handle)) return sendError(reply, 'VALIDATION_FAILED', 'Invalid handle', request.id)
      const series = await articleSeries.listForHandle(handle, request.auth?.actorId ?? null)
      if (!series) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      return reply.send(successEnvelope({items: series}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load article series')
    }
  })

  // Articles A-S6 co-authoring (migration 204): the owner invites by
  // handle, the invitee accepts or declines, the owner removes a
  // co-author and a co-author can remove themselves. Accepted
  // co-authors can edit the article via the PATCH route above; only
  // the owner can publish, change the audience or delete the post.
  app.get('/v1/posts/:postId/article/co-authors', feedConfig, async (request, reply) => {
    try {
      const {postId} = request.params as {postId: string}
      const viewer = request.auth?.actorId ?? null
      const post = await posts.getById(postId, viewer)
      if (!post || post.kind !== 'article') return sendError(reply, 'NOT_FOUND', 'Post article not found', request.id)
      const coAuthors = await articleCoAuthors.listForPost(viewer, postId)
      return reply.send(successEnvelope(coAuthors, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load article co-authors')
    }
  })

  app.post('/v1/posts/:postId/article/co-authors', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const invited = await articleCoAuthors.invite(auth.actorId, postId, (request.body as {handle?: unknown}) ?? {})
      return reply.code(201).send(successEnvelope(invited, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to invite article co-author')
    }
  })

  for (const action of ['accept', 'decline'] as const) {
    app.post(`/v1/posts/:postId/article/co-authors/${action}`, writeConfig, async (request, reply) => {
      if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        const {postId} = request.params as {postId: string}
        const responded = await articleCoAuthors.respond(auth.actorId, postId, action)
        return reply.send(successEnvelope(responded, request.id))
      } catch (error: any) {
        return mapDomainError(reply, error, request.id, 'Failed to respond to co-author invitation')
      }
    })
  }

  app.delete('/v1/posts/:postId/article/co-authors/:actorId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:update')
    if (!auth) return
    try {
      const {postId, actorId} = request.params as {postId: string; actorId: string}
      await articleCoAuthors.remove(auth.actorId, postId, actorId)
      return reply.send(successEnvelope({removed: true, postId, actorId}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to remove article co-author')
    }
  })

  app.get('/v1/me/article-co-author-invitations', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const actorId = await actorIdForAccount(auth.accountId)
      if (!actorId) return sendError(reply, 'UNAUTHENTICATED', 'Active actor is required', request.id)
      const invitations = await articleCoAuthors.listMyInvitations(actorId)
      return reply.send(successEnvelope(invitations, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load co-author invitations')
    }
  })

  app.get('/v1/profiles/:handle', profileConfig, async (request, reply) => {
    const {handle} = request.params as {handle: string}
    if (!isModulaHandle(handle)) return sendError(reply, 'VALIDATION_FAILED', 'Invalid handle', request.id)
    const resolved = await profiles.resolveByHandle(handle, request.auth?.actorId ?? null)
    if (resolved.status === 'missing') return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
    if (resolved.status === 'not-visible') return sendError(reply, 'PROFILE_NOT_VISIBLE', 'Profile not visible', request.id)
    return reply.send(successEnvelope(resolved.profile, request.id))
  })

  app.get('/v1/profiles/:handle/posts', feedConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      if (!isModulaHandle(handle)) return sendError(reply, 'VALIDATION_FAILED', 'Invalid handle', request.id)
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const view = parseIdentityPostView(query.view)
      const sort = parseIdentityPostSort(query.sort)
      const items = await posts.listForHandle(handle, limit, cursor, request.auth?.actorId ?? null, {view, sort})
      if (!items) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const page = toCursorPage(items, limit, item =>
        sort === 'most-liked' ? `${item.likeCount}|${item.createdAt}|${item.id}` : `${item.createdAt}|${item.id}`)
      // The echo is the client capability gate: a server without
      // these parameters sends no applied field, so most-liked can
      // never be a re-sorted recent subset under the label.
      return reply.send(successEnvelope({...page, applied: {view, sort}}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load posts')
    }
  })

  app.get('/v1/profiles/:handle/replies', feedConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      if (!isModulaHandle(handle)) return sendError(reply, 'VALIDATION_FAILED', 'Invalid handle', request.id)
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const items = await posts.listRepliesForHandle(handle, limit, cursor, request.auth?.actorId ?? null)
      if (!items) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const page = toCursorPage(items, limit, item => `${item.createdAt}|${item.id}`)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load replies')
    }
  })

  app.get('/v1/profiles/:handle/likes', feedConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      if (!isModulaHandle(handle)) return sendError(reply, 'VALIDATION_FAILED', 'Invalid handle', request.id)
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const result = await posts.listLikedForHandle(handle, limit, cursor, request.auth?.actorId ?? null)
      // Private likes answer 404, indistinguishable from an unknown handle (no enumeration).
      if (!result || result === 'private') return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const page = toCursorPage(result, limit, item => `${item.likedAt}|${item.id}`)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load likes')
    }
  })

  app.get('/v1/profiles/:handle/followers', profileConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      if (!isModulaHandle(handle)) return sendError(reply, 'VALIDATION_FAILED', 'Invalid handle', request.id)
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      if (query.order !== undefined && query.order !== 'known-first') {
        return sendError(reply, 'VALIDATION_FAILED', 'Invalid followers order', request.id)
      }
      const knownFirst = query.order === 'known-first'
      const result = await profiles.listFollowers(handle, limit, cursor, request.auth?.actorId ?? null, knownFirst)
      if (!result) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      // isFollowing is the same viewer edge the ordering used.
      const page = toCursorPage(result.items, limit, item =>
        knownFirst ? `${item.isFollowing ? 1 : 0}|${item.id}` : item.id)
      // Same gate for the headings: known-first is claimed only
      // when this server actually ordered by it.
      return reply.send(successEnvelope(
        {...page, applied: {order: knownFirst ? 'known-first' : 'standing'}}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load followers')
    }
  })

  app.get('/v1/profiles/:handle/following', profileConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      if (!isModulaHandle(handle)) return sendError(reply, 'VALIDATION_FAILED', 'Invalid handle', request.id)
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const result = await profiles.listFollowing(handle, limit, cursor, request.auth?.actorId ?? null)
      if (!result) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      const page = toCursorPage(result.items, limit, item => item.id)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load following')
    }
  })

  app.post('/v1/profiles/:profileId/follow', profileIdWriteConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:follow')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const relationship = await profileWrites.follow(auth.actorId, profileId)
      // Badge hook (design section 7): a follow may cross the Influencer threshold. Idempotent; a failure self-heals on the next evaluation.
      try { const followed = await profiles.getById(profileId); if (followed) await evaluateBadgesForActor(db, followed.actorId) } catch { /* badge evaluation never blocks a follow */ }
      const profile = relationship.following ? await profiles.getById(profileId, auth.actorId) : null
      return reply.send(
        successEnvelope(
          {
            ...relationship,
            isFollowing: relationship.following,
            ...(profile ? {profile, followerCount: profile.followerCount} : {}),
          },
          request.id,
        ),
      )
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Follow failed')
    }
  })

  app.delete('/v1/profiles/:profileId/follow', profileIdWriteConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:follow')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const relationship = await profileWrites.unfollow(auth.actorId, profileId)
      // Badge hook (design section 7): an unfollow may drop the identity below the Influencer revoke band.
      try { const unfollowed = await profiles.getById(profileId); if (unfollowed) await evaluateBadgesForActor(db, unfollowed.actorId) } catch { /* badge evaluation never blocks an unfollow */ }
      const profile = await profiles.getById(profileId, auth.actorId)
      return reply.send(
        successEnvelope(
          {
            ...relationship,
            isFollowing: false,
            ...(profile ? {profile, followerCount: profile.followerCount} : {}),
          },
          request.id,
        ),
      )
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Unfollow failed')
    }
  })

  app.get('/v1/profiles/me/follow-requests', followRequestListConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:follow')
    if (!auth) return
    try {
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const requests = await profileWrites.listIncomingFollowRequests(auth.actorId, limit, cursor)
      return reply.send(successEnvelope(toCursorPage(requests, limit, item => item.requestId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load follow requests')
    }
  })

  app.post('/v1/follow-requests/:requestId/accept', followRequestActionConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:follow')
    if (!auth) return
    try {
      const {requestId} = request.params as {requestId: string}
      return reply.send(successEnvelope(await profileWrites.acceptFollowRequest(auth.actorId, requestId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Follow request acceptance failed')
    }
  })

  app.post('/v1/follow-requests/:requestId/reject', followRequestActionConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:follow')
    if (!auth) return
    try {
      const {requestId} = request.params as {requestId: string}
      return reply.send(successEnvelope(await profileWrites.rejectFollowRequest(auth.actorId, requestId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Follow request rejection failed')
    }
  })

  app.delete('/v1/follow-requests/:requestId', followRequestActionConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:follow')
    if (!auth) return
    try {
      const {requestId} = request.params as {requestId: string}
      return reply.send(successEnvelope(await profileWrites.cancelFollowRequest(auth.actorId, requestId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Follow request cancellation failed')
    }
  })

  app.patch('/v1/profiles/me', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'profile:update')
    if (!auth) return
    try {
      const body = request.body as {displayName?: string; bio?: string; visibility?: 'public' | 'followers' | 'teams' | 'private'; publicLikes?: boolean; expectedVersion?: number; actorId?: string; handle?: string}
      if (body.actorId && body.actorId !== auth.actorId) {
        return sendError(reply, 'FORBIDDEN', 'Cross-actor profile edit denied', request.id)
      }
      const requestedHandle = typeof body.handle === 'string' ? body.handle.trim().toLowerCase() : ''
      if (requestedHandle) {
        const currentProfile = await profiles.getByActorId(auth.actorId, auth.actorId)
        if (!currentProfile) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
        if (requestedHandle !== currentProfile.handle.toLowerCase()) {
          // A profile edit must not be a step-up bypass around
          // POST /v1/accounts/me/handle. Check the same change_handle
          // policy before either the handle or the profile is changed,
          // so a refusal writes nothing at all.
          // Same-handle (after the existing trim/lowercase normalisation)
          // and no-handle edits stay ordinary profile updates.
          if (!requireStepUp('change_handle', auth, reply, request.id)) return
          await accounts.changeHandle(auth.accountId, requestedHandle)
        }
      }
      const updated = await profileWrites.updateMe(auth.actorId, body, {
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(updated, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Profile update failed')
    }
  })

  for (const mediaKind of ['avatar', 'cover'] as const) {
    app.post(`/v1/profiles/me/${mediaKind}`, writeConfig, async (request, reply) => {
      if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
      const auth = requireCapability(request, reply, 'profile:update')
      if (!auth) return
      try {
        const body = request.body as {attachmentId?: unknown; altText?: unknown} | undefined
        const attachmentId = body?.attachmentId
        if (typeof attachmentId !== 'string') {
          return sendError(reply, 'VALIDATION_FAILED', 'attachmentId is required', request.id)
        }
        const updated = await profileWrites.updateMedia(auth.actorId, auth.accountId, mediaKind, attachmentId, config.publicApiUrl, {
          requestId: request.id, correlationId: request.id, altText: body?.altText,
        })
        return reply.send(successEnvelope(updated, request.id))
      } catch (error: any) {
        return mapDomainError(reply, error, request.id, 'Profile media update failed')
      }
    })
    app.delete(`/v1/profiles/me/${mediaKind}`, writeConfig, async (request, reply) => {
      if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
      const auth = requireCapability(request, reply, 'profile:update')
      if (!auth) return
      try {
        const updated = await profileWrites.updateMedia(auth.actorId, auth.accountId, mediaKind, null, config.publicApiUrl, {
          requestId: request.id, correlationId: request.id,
        })
        return reply.send(successEnvelope(updated, request.id))
      } catch (error: any) {
        return mapDomainError(reply, error, request.id, 'Profile media removal failed')
      }
    })
  }

  app.post('/v1/profiles/:profileId/block', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:block')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const actorId = await profileWrites.actorIdForProfileId(profileId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      await moderation.block(auth.actorId, actorId)
      await callHooks.onBlock?.(auth.actorId, actorId).catch(error => request.log.warn({error: error?.message}, 'ending calls after block failed'))
      return reply.send(successEnvelope({blocked: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Block failed')
    }
  })

  app.delete('/v1/profiles/:profileId/block', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:block')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const actorId = await profileWrites.actorIdForProfileId(profileId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      await moderation.unblock(auth.actorId, actorId)
      return reply.send(successEnvelope({blocked: false}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Unblock failed')
    }
  })

  app.post('/v1/profiles/:profileId/mute', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const actorId = await profileWrites.actorIdForProfileId(profileId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      await moderation.mute(auth.actorId, actorId)
      return reply.send(successEnvelope({muted: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Mute failed')
    }
  })

  app.delete('/v1/profiles/:profileId/mute', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const actorId = await profileWrites.actorIdForProfileId(profileId)
      if (!actorId) return sendError(reply, 'NOT_FOUND', 'Profile not found', request.id)
      await moderation.unmute(auth.actorId, actorId)
      return reply.send(successEnvelope({muted: false}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Unmute failed')
    }
  })

  app.post('/v1/reports', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'report:create')
    if (!auth) return
    try {
      const body = request.body as CreateReportInput
      // P17 reporting on behalf: only a linked parent may file for their
      // teen, and only for that teen. The link check lives in the teen
      // safety service; the report itself is unchanged otherwise.
      if (body.onBehalfOfActorId) {
        await teenSafety.assertCanReportOnBehalf(auth.actorId, body.onBehalfOfActorId)
      }
      const report = await moderation.createReport(auth.actorId, body)
      return reply.code(201).send(successEnvelope(report, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Report failed')
    }
  })

  // Find 837: the typed report forms, owned and versioned by the server.
  app.get('/v1/reports/forms', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'report:create')
    if (!auth) return
    return reply.send(successEnvelope({
      version: REPORT_FORM_VERSION,
      forms: reportForms(),
      unavailable: [...REPORT_FORM_UNAVAILABLE],
    }, request.id))
  })

  app.get('/v1/reports/me', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'report:create')
    if (!auth) return
    try {
      const query = request.query as Record<string, unknown>
      return reply.send(successEnvelope({items: await moderation.listForReporter(auth.actorId, parseLimit(query.limit))}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load reports')
    }
  })

  app.get('/v1/admin/moderation/reports', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const items = await moderation.listReports({
        status: typeof query.status === 'string' ? query.status : undefined,
        targetType: typeof query.targetType === 'string' ? query.targetType : undefined,
        category: typeof query.category === 'string' ? query.category : undefined,
        limit,
        cursor,
      })
      return reply.send(successEnvelope(toCursorPage(items, limit, item => `${item.createdAt}|${item.id}`), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load moderation queue')
    }
  })

  app.get('/v1/admin/moderation/reports/:reportId', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const {reportId} = request.params as {reportId: string}
      return reply.send(successEnvelope(await moderation.getReport(reportId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load report')
    }
  })

  app.patch('/v1/admin/moderation/reports/:reportId', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const {reportId} = request.params as {reportId: string}
      const body = (request.body ?? {}) as {status?: ReportStatus; resolution?: string; expectedVersion?: number}
      return reply.send(successEnvelope(await moderation.reviewReport({
        reportId,
        reviewerActorId: auth.actorId,
        status: body.status as ReportStatus,
        resolution: body.resolution,
        expectedVersion: Number(body.expectedVersion),
      }), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to review report')
    }
  })

  app.post('/v1/admin/moderation/reports/:reportId/actions', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const {reportId} = request.params as {reportId: string}
      const body = (request.body ?? {}) as {actionType?: ModerationActionType; note?: string; expectedVersion?: number}
      return reply.send(successEnvelope(await moderation.applyAction({
        reportId,
        reviewerActorId: auth.actorId,
        actionType: body.actionType as ModerationActionType,
        note: body.note,
        expectedVersion: Number(body.expectedVersion),
      }), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to apply moderation action')
    }
  })

  app.get('/v1/notifications', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      // Find 449: optional supported-types negotiation. Absent keeps the
      // legacy shape; present replaces unknown/unsupported types with a
      // redacted server fallback card (see domains/notifications/fallback).
      const supportedTypes = parseSupportedNotificationTypes(query.supportedTypes)
      const locale = resolveNotificationLocale(query.locale, request.headers['accept-language'])
      const rows = await notifications.listForActor(auth.actorId, limit, cursor)
      const items = rows.map(item => applyNotificationFallback(item, supportedTypes, locale))
      const page = toCursorPage(items, limit, item => `${item.createdAt}|${item.id}`)
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load notifications')
    }
  })

  app.post('/v1/notifications/:notificationId/read', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {notificationId} = request.params as {notificationId: string}
    const ok = await notifications.markRead(auth.actorId, notificationId)
    if (!ok) return sendError(reply, 'NOT_FOUND', 'Notification not found', request.id)
    return reply.send(successEnvelope({read: true}, request.id))
  })

  app.post('/v1/notifications/read-all', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const count = await notifications.markAllRead(auth.actorId)
    return reply.send(successEnvelope({updated: count}, request.id))
  })


  // Find 450: the expandable actor list behind a grouped reaction
  // summary. Canonical counts, cursor pagination, blocks/mutes excluded;
  // a reply or mention is never a group, and another identity's group
  // is a plain 404.
  app.get('/v1/notifications/:notificationId/actors', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {notificationId} = request.params as {notificationId: string}
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const result = await notifications.groupActors(auth.actorId, notificationId, limit, cursor)
      if (!result) return sendError(reply, 'NOT_FOUND', 'Notification not found', request.id)
      if (!result.grouped) return sendError(reply, 'VALIDATION_FAILED', 'This notification is not a group', request.id)
      const page = toCursorPage(result.actors, limit, item => `${item.reactedAt}|${item.reactionId}`)
      return reply.send(successEnvelope({group: result.group, ...page}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load notification actors')
    }
  })

  // Find 488: recently cleared + snoozed tray, recipient-scoped.
  // Clearing keeps the row for the short retention window unless
  // history is off, when it is deleted at once; snoozing holds this
  // one row out of the list (the find-30 rule holds future ones).
  app.get('/v1/notifications/tray', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = request.query as Record<string, unknown>
      const supportedTypes = parseSupportedNotificationTypes(query.supportedTypes)
      const locale = resolveNotificationLocale(query.locale, request.headers['accept-language'])
      const tray = await notifications.tray(auth.actorId)
      const project = (item: (typeof tray.snoozed)[number]) => applyNotificationFallback(item, supportedTypes, locale)
      return reply.send(successEnvelope({
        ...tray,
        recentlyCleared: tray.recentlyCleared.map(project),
        snoozed: tray.snoozed.map(project),
      }, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load notification tray')
    }
  })

  app.post('/v1/notifications/:notificationId/dismiss', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const {notificationId} = request.params as {notificationId: string}
    const result = await notifications.dismiss(auth.actorId, notificationId)
    if (!result) return sendError(reply, 'NOT_FOUND', 'Notification not found', request.id)
    return reply.send(successEnvelope({dismissed: true, retained: result.retained}, request.id))
  })

  app.post('/v1/notifications/:notificationId/restore', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const {notificationId} = request.params as {notificationId: string}
    const ok = await notifications.restore(auth.actorId, notificationId)
    if (!ok) return sendError(reply, 'NOT_FOUND', 'Notification not found', request.id)
    return reply.send(successEnvelope({restored: true}, request.id))
  })

  app.post('/v1/notifications/:notificationId/snooze', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const {notificationId} = request.params as {notificationId: string}
    const raw = (request.body as any)?.hours
    const hours = raw === undefined ? 24 : Number(raw)
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 30) {
      return sendError(reply, 'VALIDATION_FAILED', 'hours must be a whole number between 1 and 720', request.id)
    }
    const snoozedUntil = await notifications.snooze(auth.actorId, notificationId, hours)
    if (!snoozedUntil) return sendError(reply, 'NOT_FOUND', 'Notification not found', request.id)
    return reply.send(successEnvelope({snoozedUntil}, request.id))
  })

  app.post('/v1/notifications/:notificationId/unsnooze', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const {notificationId} = request.params as {notificationId: string}
    const ok = await notifications.unsnooze(auth.actorId, notificationId)
    if (!ok) return sendError(reply, 'NOT_FOUND', 'Notification not found', request.id)
    return reply.send(successEnvelope({snoozed: false}, request.id))
  })

  app.patch('/v1/notifications/tray/preferences', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const enabled = (request.body as any)?.historyEnabled
    if (typeof enabled !== 'boolean') {
      return sendError(reply, 'VALIDATION_FAILED', 'historyEnabled must be true or false', request.id)
    }
    const historyEnabled = await notifications.setHistoryEnabled(auth.actorId, enabled)
    return reply.send(successEnvelope({historyEnabled}, request.id))
  })

  // Find 30: explicit per-identity corrections. The scope comes from the
  // recorded row, never the client; rules are listable and deletable.
  app.get('/v1/notifications/priority-rules', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope({rules: await notificationPriorityRules.list(auth.actorId)}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load notification rules')
    }
  })

  app.post('/v1/notifications/:notificationId/priority-correction', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    try {
      const {notificationId} = request.params as {notificationId: string}
      const rule = await notificationPriorityRules.correct(auth.actorId, notificationId, (request.body as any) ?? {})
      if (!rule) return sendError(reply, 'NOT_FOUND', 'Notification not found', request.id)
      return reply.send(successEnvelope({rule}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to save notification rule')
    }
  })

  app.delete('/v1/notifications/priority-rules/:ruleId', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const {ruleId} = request.params as {ruleId: string}
    const removed = await notificationPriorityRules.remove(auth.actorId, ruleId)
    if (!removed) return sendError(reply, 'NOT_FOUND', 'Notification rule not found', request.id)
    return reply.send(successEnvelope({removed: true}, request.id))
  })

  app.get('/v1/accounts/me/notification-preferences', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await notificationPreferences.get(auth.accountId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Notification preferences lookup failed')
    }
  })

  app.patch('/v1/accounts/me/notification-preferences', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(
        successEnvelope(
          await notificationPreferences.patch(auth.accountId, (request.body as any) ?? {}),
          request.id,
        ),
      )
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Notification preferences update failed')
    }
  })

  app.get('/v1/search', feedConfig, async (request, reply) => {
    try {
      const data = await search.search(request.query as Record<string, unknown>, await resolveSearchActorContext(request))
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Search failed')
    }
  })

  app.get('/v1/search/suggestions', feedConfig, async (request, reply) => {
    try {
      return reply.send(successEnvelope(await search.suggestions(request.query as Record<string, unknown>, await resolveSearchActorContext(request)), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Search suggestions failed')
    }
  })

  app.get('/v1/search/recent', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await search.listRecent(await resolveSearchActorContext(request), request.query as Record<string, unknown>), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Recent search lookup failed')
    }
  })

  app.post('/v1/search/recent', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await search.recordRecent(await resolveSearchActorContext(request), (request.body as any) ?? {}), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Recent search save failed')
    }
  })

  app.delete('/v1/search/recent', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const query = {...(request.query as Record<string, unknown>), ...(((request.body as any) ?? {}) as Record<string, unknown>)}
      return reply.send(successEnvelope(await search.deleteRecent(await resolveSearchActorContext(request), query), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Recent search delete failed')
    }
  })

  app.get('/v1/search/saved', profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await search.listSaved(await resolveSearchActorContext(request)), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Saved search lookup failed')
    }
  })

  app.post('/v1/search/saved', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await search.createSaved(await resolveSearchActorContext(request), (request.body as any) ?? {}), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Saved search create failed')
    }
  })

  app.patch('/v1/search/saved/:savedSearchId', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {savedSearchId} = request.params as {savedSearchId: string}
      return reply.send(successEnvelope(await search.patchSaved(await resolveSearchActorContext(request), savedSearchId, (request.body as any) ?? {}), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Saved search update failed')
    }
  })

  app.delete('/v1/search/saved/:savedSearchId', writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {savedSearchId} = request.params as {savedSearchId: string}
      return reply.send(successEnvelope(await search.deleteSaved(await resolveSearchActorContext(request), savedSearchId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Saved search delete failed')
    }
  })

  app.get('/v1/media/:mediaFile', mediaContentConfig, async (request, reply) => {
    const params = request.params as {mediaFile?: string}
    const mediaFile = params.mediaFile ?? ''
    const match = /^([0-9a-f-]{36})\.(jpg|png|webp)$/i.exec(mediaFile)
    if (!match) return sendError(reply, 'NOT_FOUND', 'Media not found', request.id)
    const mediaId = match[1]
    if (!mediaId) return sendError(reply, 'NOT_FOUND', 'Media not found', request.id)
    const row = await db
      .selectFrom('post_media')
      .innerJoin('posts', 'posts.id', 'post_media.post_id')
      .select([
        'post_media.id as media_id',
        'posts.id as post_id',
        'posts.author_actor_id as author_actor_id',
        'posts.audience as audience',
      ])
      .where('post_media.id', '=', mediaId)
      .where('post_media.deleted_at', 'is', null)
      .where('posts.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) return sendError(reply, 'NOT_FOUND', 'Media not found', request.id)
    if (!await posts.getById(row.post_id, request.auth?.actorId ?? null)) return sendError(reply, 'FORBIDDEN', 'Media unavailable', request.id)
    const stored = await postMediaStorage.readPostMedia(mediaFile)
    if (!stored) return sendError(reply, 'NOT_FOUND', 'Media not found', request.id)
    return sendBrowserVisibleMedia(reply, stored.contentType, stored.bytes)
  })

  app.get('/v1/discover', feedConfig, async (request, reply) => {
    const data = await discovery.getDiscover(request.auth?.actorId ?? null)
    return reply.send(successEnvelope(data, request.id))
  })

  app.get('/v1/activity', feedConfig, async (request, reply) => {
    const data = await discovery.listActivity(request.auth?.actorId ?? null)
    return reply.send(successEnvelope(data, request.id))
  })

  app.get('/v1/reels', feedConfig, async (request, reply) => {
    const query = (request.query ?? {}) as {scope?: string}
    const scope = query.scope
    if (scope !== undefined && scope !== 'following' && scope !== 'forYou') {
      return sendError(reply, 'VALIDATION_FAILED', 'scope must be following or forYou', request.id)
    }
    const data = scope === 'following'
      ? await discovery.listReels(request.auth?.actorId ?? null, undefined, {followingOnly: true})
      : await discovery.listReels(request.auth?.actorId ?? null)
    return reply.send(successEnvelope(data, request.id))
  })

  // P10 hashtag timelines + discovery polish (migration 142): hashtag
  // timelines, hashtag follows, the Explore grid, curated topic feeds and
  // "Your Algorithm" topic controls. Timelines and topic feeds are public
  // like the home feed; follows and controls need a Greenfield session.
  const parseRanking = (value: unknown): 'chrono' | 'ranking-v1' => {
    if (value === undefined || value === null || value === '') return 'chrono'
    if (value === 'chrono' || value === 'ranking-v1') return value
    throw Object.assign(new Error('ranking must be chrono or ranking-v1'), {code: 'VALIDATION_FAILED'})
  }

  app.get('/v1/hashtags/following', feedConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const items = await hashtagDiscovery.listFollowedTags(auth.accountId)
      return reply.send(successEnvelope({items}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load followed hashtags')
    }
  })

  app.get('/v1/hashtags/:tag', feedConfig, async (request, reply) => {
    try {
      const {tag} = request.params as {tag: string}
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const ranking = parseRanking(query.ranking)
      const page = await hashtagDiscovery.getTimeline(
        tag,
        request.auth?.actorId ?? null,
        request.auth?.accountId ?? null,
        {limit, cursor, ranking},
      )
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load hashtag timeline')
    }
  })

  app.post('/v1/hashtags/:tag/follow', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {tag} = request.params as {tag: string}
      return reply.send(successEnvelope(await hashtagDiscovery.followTag(auth.accountId, tag), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to follow hashtag')
    }
  })

  app.delete('/v1/hashtags/:tag/follow', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {tag} = request.params as {tag: string}
      return reply.send(successEnvelope(await hashtagDiscovery.unfollowTag(auth.accountId, tag), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to unfollow hashtag')
    }
  })

  app.get('/v1/discover/explore', feedConfig, async (request, reply) => {
    try {
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const page = await explore.getExplore(request.auth?.actorId ?? null, request.auth?.accountId ?? null, {limit, cursor})
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load Explore grid')
    }
  })

  app.get('/v1/topics', feedConfig, async (request, reply) => {
    try {
      const items = await topicFeeds.listTopicFeeds()
      return reply.send(successEnvelope({items}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load topic feeds')
    }
  })

  app.get('/v1/topics/:slug', feedConfig, async (request, reply) => {
    try {
      const {slug} = request.params as {slug: string}
      return reply.send(successEnvelope(await topicFeeds.getTopicFeed(slug), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load topic feed')
    }
  })

  app.get('/v1/topics/:slug/items', feedConfig, async (request, reply) => {
    try {
      const {slug} = request.params as {slug: string}
      const query = request.query as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const cursor = decodeCursor(query.cursor)
      const ranking = parseRanking(query.ranking)
      const page = await topicFeeds.resolveTopicFeedItems(slug, request.auth?.actorId ?? null, {limit, cursor, ranking})
      return reply.send(successEnvelope(page, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load topic feed items')
    }
  })

  app.get('/v1/me/algorithm/topics', feedConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const items = await algorithmControls.listControls(auth.accountId)
      return reply.send(successEnvelope({items}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to load topic controls')
    }
  })

  app.put('/v1/me/algorithm/topics/:tag', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {tag} = request.params as {tag: string}
      const preference = validateTopicPreference((request.body as {preference?: unknown} | null)?.preference)
      return reply.send(successEnvelope(await algorithmControls.setControl(auth.accountId, tag, preference), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to save topic control')
    }
  })

  app.delete('/v1/me/algorithm/topics/:tag', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {tag} = request.params as {tag: string}
      return reply.send(successEnvelope(await algorithmControls.deleteControl(auth.accountId, tag), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to remove topic control')
    }
  })

  app.get('/v1/atproto/connections', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'atproto:connect')
    if (!auth) return
    const connections = await atproto.listConnections(auth.actorId)
    return reply.send(successEnvelope({items: connections}, request.id))
  })

  app.post('/v1/atproto/oauth/start', writeConfig, async (request, reply) => {
    if (!config.atprotoEnabled) return sendError(reply, 'CAPABILITY_DISABLED', 'AT Proto disabled', request.id)
    const auth = requireCapability(request, reply, 'atproto:connect')
    if (!auth) return
    try {
      const body = request.body as {
        clientKind?: 'web' | 'native'
        returnRoute?: string
        requestScope?: 'atproto' | 'publish'
        handle?: string
      }
      const started = await atproto.startOAuth({
        actorId: auth.actorId,
        sessionId: auth.session.id,
        clientKind: body.clientKind === 'native' ? 'native' : 'web',
        returnRoute: body.returnRoute ?? '/settings/connections/atproto',
        requestScope: body.requestScope === 'publish' ? 'publish' : 'atproto',
        handle: body.handle,
      })
      return reply.send(successEnvelope(started, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'OAuth start failed')
    }
  })

  app.get('/v1/atproto/oauth/callback', writeConfig, async (request, reply) => {
    if (!config.atprotoEnabled) return sendError(reply, 'CAPABILITY_DISABLED', 'AT Proto disabled', request.id)
    const auth = requireCapability(request, reply, 'atproto:connect')
    if (!auth) return
    try {
      const query = request.query as Record<string, string>
      const state = query.state
      if (!state) return sendError(reply, 'VALIDATION_FAILED', 'state required', request.id)
      // Preview completion path for disposable test identities (no provider tokens returned).
      if (config.environment !== 'production' && query.preview === '1') {
        const pdsUrl = query.pdsUrl || 'https://bsky.social'
        await assertSafeHttpsUrl(pdsUrl)
        const connection = await atproto.completePreviewOAuth({
          actorId: auth.actorId,
          sessionId: auth.session.id,
          state,
          did: query.did || `did:plc:preview${auth.actorId.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`,
          handle: query.handle || 'preview.modula.test',
          pdsUrl,
        })
        return reply.send(successEnvelope({connection}, request.id))
      }
      const consumed = await atproto.consumeOAuthState({
        state,
        actorId: auth.actorId,
        sessionId: auth.session.id,
      })
      return reply.send(successEnvelope({returnRoute: consumed.returnRoute, status: 'pending_provider'}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'OAuth callback failed')
    }
  })

  app.post('/v1/atproto/connections/:connectionId/disconnect', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'atproto:connect')
    if (!auth) return
    try {
      const {connectionId} = request.params as {connectionId: string}
      await atproto.disconnect(auth.actorId, connectionId)
      return reply.send(successEnvelope({disconnected: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Disconnect failed')
    }
  })

  app.post('/v1/atproto/connections/:connectionId/refresh', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'atproto:connect')
    if (!auth) return
    const {connectionId} = request.params as {connectionId: string}
    const connection = await atproto.getConnection(auth.actorId, connectionId)
    if (!connection) return sendError(reply, 'NOT_FOUND', 'Connection not found', request.id)
    if (connection.status === 'revoked' || connection.status === 'disconnected') {
      return sendError(reply, 'FORBIDDEN', 'Connection is not refreshable', request.id)
    }
    return reply.send(successEnvelope({connection, refreshed: true}, request.id))
  })

  app.get('/v1/atproto/connections/:connectionId/status', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'atproto:connect')
    if (!auth) return
    const {connectionId} = request.params as {connectionId: string}
    const connection = await atproto.getConnection(auth.actorId, connectionId)
    if (!connection) return sendError(reply, 'NOT_FOUND', 'Connection not found', request.id)
    return reply.send(successEnvelope(connection, request.id))
  })

  app.get('/v1/atproto/preferences', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'atproto:publish')
    if (!auth) return
    const prefs = await atproto.getPreferences(auth.actorId)
    return reply.send(successEnvelope(prefs, request.id))
  })

  app.patch('/v1/atproto/preferences', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'atproto:publish')
    if (!auth) return
    const prefs = await atproto.updatePreferences(auth.actorId, request.body as any)
    return reply.send(successEnvelope(prefs, request.id))
  })

  app.get('/v1/atproto/feed', feedConfig, async (request, reply) => {
    const query = request.query as Record<string, unknown>
    const mode = (typeof query.mode === 'string' ? query.mode : 'modula-network') as AtmosphereFeedMode
    const limit = parseLimit(query.limit)
    const items = await atproto.atmosphereFeed(mode, limit)
    return reply.send(
      successEnvelope(
        {
          label: 'Atmosphere Preview',
          mode,
          items,
        },
        request.id,
      ),
    )
  })

  async function setOperationalControl(key: string, value: unknown, updatedBy: string): Promise<void> {
    await db
      .insertInto('operational_controls')
      .values({key, value, updated_at: new Date(), updated_by: updatedBy})
      .onConflict(oc => oc.column('key').doUpdateSet({value, updated_at: new Date(), updated_by: updatedBy}))
      .execute()
  }

  app.post('/v1/admin/ops/atproto/publish', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    const body = request.body as {enabled?: boolean}
    await setOperationalControl('atproto.publish.enabled', Boolean(body.enabled), auth.actorId)
    return reply.send(successEnvelope({atprotoPublishEnabled: Boolean(body.enabled)}, request.id))
  })

  app.post('/v1/admin/ops/atproto/ingest', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    const body = request.body as {paused?: boolean}
    await setOperationalControl('atproto.ingest.paused', Boolean(body.paused), auth.actorId)
    return reply.send(successEnvelope({atprotoIngestPaused: Boolean(body.paused)}, request.id))
  })

  app.post('/v1/admin/ops/atproto/connections/:connectionId/revoke', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const {connectionId} = request.params as {connectionId: string}
      await atproto.adminRevokeConnection(connectionId, auth.actorId)
      return reply.send(successEnvelope({revoked: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to revoke connection')
    }
  })

  app.post('/v1/admin/ops/queue/drain', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    const body = request.body as {drained?: boolean}
    await setOperationalControl('jobs.queue.drained', Boolean(body.drained), auth.actorId)
    return reply.send(successEnvelope({queueDrained: Boolean(body.drained)}, request.id))
  })

  app.get('/v1/admin/ops/mail/summary', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    return reply.send(successEnvelope(await mail.summary(), request.id))
  })

  app.post('/v1/admin/ops/mail/identities/adopt', writeConfig, async (request, reply) => {
    const greenfieldAuth = await requireGreenfieldAuth(request, reply)
    if (!greenfieldAuth) return
    const adminAuth = requireCapability(request, reply, 'admin:ops')
    if (!adminAuth) return
    try {
      const body = ((request.body as any) ?? {}) as {
        accountId?: string
        address?: string
        providerReference?: string
        operatorIntent?: boolean
      }
      return reply.send(
        successEnvelope(
          await mailIdentities.adopt({
            accountId: body.accountId ?? '',
            address: body.address ?? '',
            providerReference: body.providerReference ?? '',
            operatorIntent: body.operatorIntent === true,
            operatorAccountId: greenfieldAuth.accountId,
          }),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Modula Mail adoption failed')
    }
  })

  app.post('/v1/admin/ops/jobs/reaction-dead-letters/:jobId/retry', reactionDeadLetterRetryConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    const {jobId} = request.params as {jobId: string}
    const body = (request.body ?? {}) as {reason?: string}
    try {
      return reply.send(successEnvelope(await retryReactionNotificationDeadLetter(db, jobId, auth.actorId, {
        reason: body.reason?.trim() || undefined,
        requestId: request.id,
        correlationId: request.id,
      }), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to retry reaction notification dead letter')
    }
  })

  app.post('/v1/admin/ops/queue/dead-letters/:deadLetterId/retry', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    const {deadLetterId} = request.params as {deadLetterId: string}
    try {
      const requeued = await db.transaction().execute(async trx => {
        const deadLetter = await trx
          .selectFrom('atproto_dead_letters')
          .selectAll()
          .where('id', '=', deadLetterId)
          .where('resolved_at', 'is', null)
          .executeTakeFirst()
        if (!deadLetter) throw Object.assign(new Error('Dead letter not found'), {code: 'NOT_FOUND'})
        const now = new Date()
        const jobId = `job-${deadLetterId}-retry-${now.getTime()}`
        await trx
          .insertInto('background_jobs')
          .values({
            id: jobId,
            job_type: deadLetter.source,
            payload: deadLetter.payload,
            status: 'QUEUED',
            action: deadLetter.source,
            trace_id: request.id,
            priority: 100,
            available_at: now,
            lease_owner: null,
            lease_expires_at: null,
            attempt_count: 0,
            maximum_attempts: 5,
            last_error: null,
            created_at: now,
            updated_at: now,
            completed_at: null,
          })
          .execute()
        await trx.updateTable('atproto_dead_letters').set({resolved_at: now}).where('id', '=', deadLetterId).execute()
        await new AuditRepository(trx).append('admin.queue.dead_letter.retried', {deadLetterId, jobId}, {type: 'job', id: jobId, actorId: auth.actorId})
        return jobId
      })
      return reply.send(successEnvelope({jobId: requeued}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to retry dead letter')
    }
  })

  app.get('/v1/admin/ops/events/subscriber-failures', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    const query = request.query as {subscriberId?: string}
    try {
      return reply.send(successEnvelope(await eventReplays.inspectSubscriberFailures(query.subscriberId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to inspect event subscriber failures')
    }
  })

  app.get('/v1/admin/ops/search/health', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await search.health(), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Search health lookup failed')
    }
  })

  app.get('/v1/admin/ops/engines', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try {
      return reply.send(successEnvelope({items: await engines.list()}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Engine topology lookup failed')
    }
  })

  app.get('/v1/admin/ops/engines/:engineId', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try {
      const {engineId} = request.params as {engineId: string}
      const engine = await engines.get(engineId)
      if (!engine) return sendError(reply, 'NOT_FOUND', 'Engine not found', request.id)
      return reply.send(successEnvelope(engine, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Engine topology lookup failed')
    }
  })

  app.get('/v1/admin/ops/search/projections', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await search.projectionStates(), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Search projection lookup failed')
    }
  })

  app.get('/v1/admin/ops/search/failures', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await search.projectionFailures(), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Search projection failure lookup failed')
    }
  })

  app.post('/v1/admin/ops/search/reindex', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try {
      const context = await resolveSearchActorContext(request)
      context.capabilities = Array.from(auth.capabilities)
      return reply.code(202).send(successEnvelope(await search.requestReindex(context, (request.body as any) ?? {}), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Search reindex request failed')
    }
  })

  app.post('/v1/admin/ops/search/failures/:failureId/retry', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try {
      const context = await resolveSearchActorContext(request)
      context.capabilities = Array.from(auth.capabilities)
      const {failureId} = request.params as {failureId: string}
      return reply.send(successEnvelope(await search.retryFailure(context, failureId), request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Search projection failure retry failed')
    }
  })

  app.post('/v1/admin/ops/policy/evaluate', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    const body = (request.body as Record<string, unknown>) ?? {}
    try {
      const decision = await policies.evaluateAndAudit({
        actorId: textField(body.actorId) ?? auth.actorId,
        accountId: textField(body.accountId),
        action: textField(body.action) ?? 'policy.inspect',
        capability: textField(body.capability),
        moduleId: textField(body.moduleId),
        connectionId: textField(body.connectionId),
        workspaceId: textField(body.workspaceId),
        teamId: textField(body.teamId),
        riskClassification: textField(body.riskClassification),
        currentState: textField(body.currentState),
        resource: objectField(body.resource),
        requestContext: {
          requestId: request.id,
          correlationId: request.id,
          userAgentClassification: classifyUserAgent(request.headers['user-agent']),
          ipClassification: 'unknown',
        },
      })
      return reply.send(successEnvelope({decision}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Policy evaluation failed')
    }
  })

  app.post('/v1/admin/ops/events/replay', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    const body = request.body as Record<string, unknown>
    try {
      const result = await eventReplays.replay({
        eventId: textField(body.eventId),
        eventType: textField(body.eventType),
        aggregateType: textField(body.aggregateType),
        aggregateId: textField(body.aggregateId),
        subscriberId: textField(body.subscriberId),
        occurredFrom: dateField(body.occurredFrom),
        occurredTo: dateField(body.occurredTo),
        dryRun: Boolean(body.dryRun),
        reason: textField(body.reason) ?? 'operator event replay',
        requestedByActorId: auth.actorId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to replay event deliveries')
    }
  })

  app.post('/v1/admin/ops/events/dead-letters/retry', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    const body = request.body as Record<string, unknown>
    try {
      const result = await eventReplays.retryDeadLetters({
        eventType: textField(body.eventType),
        subscriberId: textField(body.subscriberId),
        dryRun: Boolean(body.dryRun),
        reason: textField(body.reason) ?? 'operator dead-letter retry',
        requestedByActorId: auth.actorId,
        requestId: request.id,
        correlationId: request.id,
      })
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to retry event dead letters')
    }
  })

  app.post('/v1/admin/ops/events/replay/:replayId/cancel', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    const {replayId} = request.params as {replayId: string}
    const body = request.body as {reason?: string}
    try {
      const cancelled = await eventReplays.cancelReplay(replayId, auth.actorId, body.reason ?? 'operator cancelled unsafe replay')
      return reply.send(successEnvelope({replayId, cancelled}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Failed to cancel event replay')
    }
  })

  app.post('/v1/admin/ops/atproto/lexicons/:collection/disable', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    const {collection} = request.params as {collection: string}
    const body = request.body as {disabled?: boolean}
    await setOperationalControl(`atproto.lexicon.${collection}.disabled`, Boolean(body.disabled), auth.actorId)
    return reply.send(successEnvelope({collection, disabled: Boolean(body.disabled)}, request.id))
  })

  function textField(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
  }

  function dateField(value: unknown): Date | undefined {
    if (typeof value !== 'string' || value.trim().length === 0) return undefined
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return undefined
    return date
  }

  function objectField(value: unknown): any {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  }

  function classifyUserAgent(value: unknown): 'unknown' | 'browser' | 'mobile' | 'service' | 'bot' | 'cli' {
    const userAgent = Array.isArray(value) ? value.join(' ') : typeof value === 'string' ? value : ''
    if (!userAgent) return 'unknown'
    if (/(curl|httpie|wget|python-requests|go-http-client)/i.test(userAgent)) return 'cli'
    if (/(bot|crawler|spider)/i.test(userAgent)) return 'bot'
    if (/(iphone|ipad|android|mobile)/i.test(userAgent)) return 'mobile'
    if (/(mozilla|safari|chrome|firefox|edge)/i.test(userAgent)) return 'browser'
    return 'service'
  }

  // SSRF helper exposed only in tests via internal assert
  app.get('/v1/internal/ssrf-check', async (request, reply) => {
    if (config.nodeEnv !== 'test' && config.environment !== 'development') {
      return sendError(reply, 'NOT_FOUND', 'Not found', request.id)
    }
    const query = request.query as {url?: string; ip?: string}
    if (query.ip) {
      return reply.send(successEnvelope({blocked: isBlockedIp(query.ip)}, request.id))
    }
    try {
      await assertSafeHttpsUrl(query.url ?? '')
      return reply.send(successEnvelope({safe: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Unsafe URL')
    }
  })

  await registerPhase6sRoutes(app, db, config, {
    greenfieldSessions,
    mutationsAllowed,
    writeConfig,
    feedConfig,
    profileConfig,
    authWriteConfig,
    liveComments,
  })

  await registerPhase7fStoriesRoutes(app, db, config, {
    sessions,
    feedConfig,
    writeConfig,
    hub: messagingHub,
    features,
  })
  await registerReelsRoutes(app, db, config, {feedConfig, writeConfig})
  const messagingRegistration = await registerMessagingRoutes(app, db, {
    feedConfig, writeConfig, publicApiUrl: config.publicApiUrl, mediaEnabled: config.messaging.mediaEnabled,
    callsCapabilities: callsCapabilities(config.calls),
    hub: messagingHub,
    features,
    messagingFeatures: config.messagingFeatures,
    teenSafety: config.teenSafety,
    e2eePqCapabilities: config.e2eePq ?? {enabled: false, kem: 'ML-KEM-1024'},
    e2eeEnabled: config.e2ee?.enabled === true,
  })
  const e2eeRegistration = await registerE2eeRoutes(app, db, {
    feedConfig, writeConfig, enabled: config.e2ee?.enabled === true,
    hub: messagingHub, messaging: messagingRegistration.messaging,
  })
  app.decorate('e2eeHooks', e2eeRegistration)
  // Run-once hooks for the scheduled-message dispatcher and the disappearing sweeper (tests, ops).
  app.decorate('messagingFeatureHooks', messagingRegistration.featureHooks)
  const {signalling: callSignalling} = await registerCallsRoutes(app, db, {
    config: config.calls, feedConfig, writeConfig, publicApiUrl: config.publicApiUrl, bundleId: config.pushBundleId,
    messagingHub, hooks: callHooks,
  })
  registerCallLinksChecklistsRoutes(app, db, {
    feedConfig, writeConfig, callsEnabled: config.calls.enabled,
    groupMaxParticipants: config.calls.groupMaxParticipants, hub: messagingHub,
  })
  registerGroupTopicsRoutes(app, db, {feedConfig, writeConfig})
  await registerLiveRoutes(app, db, {
    config: config.live, feedConfig, writeConfig, messagingHub, live: liveService,
  })
  // P5 live audio rooms share the calls signalling hub + TURN config.
  await registerAudioRoomsRoutes(app, db, {
    config: config.calls, feedConfig, writeConfig, publicApiUrl: config.publicApiUrl,
    signalling: callSignalling,
  })
  await registerPushRoutes(app, db, {bundleId: config.pushBundleId, profileConfig, writeConfig, webPushVapidPublicKey: config.webPushVapidPublicKey})
  await registerAdminPushRoutes(app, db, config, greenfieldSessions, {profileConfig, adminWriteConfig: authWriteConfig})
  await registerAdminRegistryRoutes(app, db, config, greenfieldSessions, {profileConfig, adminWriteConfig: authWriteConfig})
  await registerAdminContentRoutes(app, db, config, greenfieldSessions, {profileConfig, adminWriteConfig: authWriteConfig})
  await registerAdminCoreRoutes(app, db, config, greenfieldSessions, {profileConfig, adminWriteConfig: authWriteConfig})
  await registerDirectoryRoutes(app, db, config, greenfieldSessions)
  await registerAdminPushRulesRoutes(app, db, config, greenfieldSessions, {profileConfig, adminWriteConfig: authWriteConfig})
  await registerMolibooRoutes(app, db, config, {feedConfig, writeConfig})
  await registerNativeEndpointRoutes(app, db, config.publicApiUrl, {feedConfig}, {
    ...nativeEndpointOptionsFromEnv(),
    nodusReleaseStore: createNodusModelReleaseStore(db),
  })
  await registerNodusModelReleaseRoutes(app, db, config, greenfieldSessions, {feedConfig, profileConfig, writeConfig})
  setPublicIdentityProjectionEnabled({premium: config.premium.enabled, verification: config.premium.verificationEnabled})
  await registerPremiumRoutes(app, db, config, {profileConfig, writeConfig}, {appleVerifier: options.premiumAppleVerifier})
  await registerMolibooGameRoutes(app, db, config, {feedConfig, writeConfig})
  await registerMolibooGenesisRoutes(app, db, config, {feedConfig, writeConfig})
  await registerMolibooInventoryRoutes(app, db, config, {feedConfig, writeConfig})
  await registerMolibooBondingRoutes(app, db, config, {feedConfig, writeConfig})
  await registerMolibooCelebrationRoutes(app, db, config, {feedConfig, writeConfig})
  await registerMolibooPresenceRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerAccountExportRoutes(app, db, config, {feedConfig})
  await registerChannelPortableFeedsRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerIdentityStandingRoutes(app, db, {feedConfig})
  await registerSafetyReviewRoutes(app, db, {feedConfig, writeConfig, mutationsAllowed})
  await registerDailyDigestRoutes(app, db, config, {feedConfig})
  await registerHydratedSearchRoutes(app, db, config, {feedConfig, resolveSearchActorContext, mapDomainError})
  await registerRelatedPostsRoutes(app, db, config, {feedConfig})
  await registerFeedRecipeRoutes(app, db, config, {feedConfig})
  await registerMorningHighlightsRoutes(app, db, config, {feedConfig})
  await registerRecapRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerMiniAppsRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerIdentityTransferRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerCompanyPagesRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerIdentityAboutRoutes(app, db, {profileConfig})
  await registerFinds1002And1004Routes(app, db, {profileConfig, feedConfig, publicApiUrl: config.publicApiUrl})
  await registerApiDeprecationRoutes(app, {profileConfig})
  const newsroomRegistration = registerNewsroomRoutes(app, db, config, greenfieldSessions, {
    profileConfig, writeConfig, sweepIntervalMs: config.newsroomSweepIntervalMs,
  })
  // Run-once hook for the due-sends sweep (tests, ops).
  app.decorate('newsroomHooks', newsroomRegistration)
  await registerNodusBackupRoutes(app, db, config, {feedConfig, writeConfig})
  await registerMolibooMarketplaceRoutes(app, db, config, {feedConfig, writeConfig})
  await registerModuleReviewsRoutes(app, db, config, {feedConfig, writeConfig})
  await registerProductPageRoutes(app, db, config, {feedConfig, writeConfig})
  await registerHintsPlacementsRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerReleaseTruthRoutes(app, db, {feedConfig, writeConfig})
  await registerSavedItemsRoutes(app, db, config, {feedConfig, writeConfig})
  await registerEntityReferenceRoutes(app, db, {feedConfig, writeConfig})
  await registerQuietWordsRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerConversationMuteRoutes(app, db, config, {feedConfig, writeConfig, mutationsAllowed})
  await registerQuietRegistryRoutes(app, db, {feedConfig, writeConfig, mutationsAllowed, publicApiUrl: config.publicApiUrl})
  await registerSwitchingRoutes(app, db, config, {feedConfig, writeConfig})
  await registerLockedSpacesRoutes(app, db, {feedConfig, writeConfig})
  await registerTeenSafetyRoutes(app, db, config, {feedConfig, writeConfig})
  await registerAdsRoutes(app, db, config, {feedConfig, writeConfig})

  await registerDeveloperRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerSigningGrantRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  const publisherReleaseJobRunner = await registerPublisherConsoleRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig}, options.publisherConsole)
  await registerForgeRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerForgeChecklistRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig})
  await registerAnswerProvenanceRoutes(app, db, greenfieldSessions, {profileConfig, writeConfig})
  await registerEffectsRoutes(app, db, config, {profileConfig, writeConfig})
  await registerGubicPlayRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerEntitlementRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerAccountDataRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerSupportRoutes(app, db, config, greenfieldSessions, {healthConfig, profileConfig, writeConfig})
  // One resolved provider for both route sets: the monetisation domain
  // and the settings-v2 payout view must agree on whether money can
  // move (a test-injected provider counts as configured; without an
  // override the factory builds the configured Stripe provider).
  const monetisationProvider = options.monetisationProvider ?? createPaymentProvider(config.monetisation)
  await registerSettingsV2Routes(app, db, config, greenfieldSessions, {profileConfig, writeConfig}, {monetisationProvider})
  await registerMonetisationRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig}, {provider: monetisationProvider})
  // DIMON devnet developer surface: registered only when its master
  // switch is on (MODULA_DIMON_SURFACE_ENABLED, default off) — with the
  // flag off the route does not exist at all.
  if (config.dimon.enabled) {
    await registerDimonRoutes(app, db, config, greenfieldSessions, {profileConfig})
  }
  await registerFinanceRoutes(app, db, config, {profileConfig, writeConfig, mutationsAllowed, monetisationProvider})
  await registerProviderRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  await registerHumanReleaseApprovalRoutes(app, db, config, greenfieldSessions, {profileConfig, writeConfig})
  return {publisherReleaseJobRunner}
}

function idempotencyKey(request: any, body: unknown): string | undefined {
  const header = request.headers?.['idempotency-key'] ?? request.headers?.['x-idempotency-key']
  if (typeof header === 'string' && header.trim()) return header.trim()
  if (body && typeof body === 'object' && typeof (body as any).idempotencyKey === 'string') {
    const value = (body as any).idempotencyKey.trim()
    return value || undefined
  }
  return undefined
}
