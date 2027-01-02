import {randomBytes} from 'node:crypto'
import {resolve} from 'node:path'
import {z} from 'zod'
import { DEFAULT_MAIL_WORDMARK_URL } from '../mail/contract.js'
import {
  DEFAULT_CREATOR_SHARE,
  DEFAULT_PAYOUT_THRESHOLD_MINOR,
  parseCurrency,
  parseShare,
  parseSubscriptionTiers,
  parseThresholdMinor,
  parseTipPlatformFee,
  stripeConfigured,
  type SubscriptionTierConfig,
} from '../domains/monetisation/config.js'
import {
  DEFAULT_ADS_CREATOR_SHARE,
  DEFAULT_ADS_CURRENCY,
  DEFAULT_ADS_PROVIDER,
  DEFAULT_ADS_RATE_CARD,
  parseAdsCurrency,
  parseAdsRateCard,
  parseAdsShare,
  type AdsConfig,
} from '../domains/ads/config.js'

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  MODULA_API_HOST: z.string().default('127.0.0.1'),
  MODULA_API_PORT: z.coerce.number().int().positive().default(4020),
  MODULA_PUBLIC_API_URL: z.string().url(),
  MODULA_PUBLIC_WEB_URL: z.string().url().optional(),
  MODULA_DATABASE_URL: z.string().min(1),
  MODULA_SIGNING_IDENTITY_AUTHORITY_DATABASE_URL: z.string().min(1).optional(),
  MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL: z.string().min(1).optional(),
  MODULA_SIGNING_GRANTOR_MUSE_DATABASE_URL: z.string().min(1).optional(),
  MODULA_RELEASE_APPROVER_HUMAN_DATABASE_URL: z.string().min(1).optional(),
  MODULA_RELEASE_APPROVER_HUMAN_ACCOUNT_ID: z.string().min(1).optional(),
  MODULA_RELEASE_APPROVER_FOUNDER_DATABASE_URL: z.string().min(1).optional(),
  MODULA_RELEASE_APPROVER_FOUNDER_ACCOUNT_ID: z.string().min(1).optional(),
  MODULA_PUBLISHER_GOVERNANCE_DATABASE_URL: z.string().min(1).optional(),
  MODULA_TRUST_VERIFIER_DATABASE_URL: z.string().min(1).optional(),
  MODULA_PUBLICATION_AUTHORITY_DATABASE_URL: z.string().min(1).optional(),
  MODULA_QUARANTINE_AUTHORITY_DATABASE_URL: z.string().min(1).optional(),
  MODULA_REVOCATION_AUTHORITY_DATABASE_URL: z.string().min(1).optional(),
  APNS_BUNDLE_ID: z.string().min(1).default('digital.modula.app.native'),
  // VAPID public key served to web clients (GET /v1/push/web-push/public-key).
  // The private half lives only in the worker env, never here.
  MODULA_WEBPUSH_VAPID_PUBLIC_KEY: z.string().optional(),
  MODULA_DATABASE_MIGRATOR_URL: z.string().min(1).optional(),
  MODULA_ALLOWED_ORIGINS: z.string().min(1),
  // The one exact browser origin allowed a HttpOnly web refresh cookie
  // (production: https://app.modula.digital). Unset = web cookie sessions
  // disabled and CORS credentials stay off. Must also be in
  // MODULA_ALLOWED_ORIGINS; validated in loadConfig, never a wildcard.
  MODULA_WEB_SESSION_ORIGIN: z.string().min(1).optional(),
  MODULA_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MODULA_TRUST_PROXY: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  MODULA_RATE_LIMIT_ENABLED: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  MODULA_PREVIEW_WRITES_ENABLED: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  MODULA_PRODUCTION_WRITES_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  MODULA_API_DOCUMENTATION_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  MODULA_REQUEST_BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(4_194_304),
  MODULA_EXPECTED_MIGRATION: z.string().regex(/^\d{3}_[a-z0-9_]+$/).optional(),
  MODULA_MIN_STORAGE_FREE_BYTES: z.coerce.number().int().nonnegative().default(1_073_741_824),
  MODULA_API_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  MODULA_SEARCH_QUERY_MAX_CHARS: z.coerce.number().int().positive().default(500),
  MODULA_SEARCH_DEFAULT_LIMIT: z.coerce.number().int().positive().default(20),
  MODULA_SEARCH_MAX_LIMIT: z.coerce.number().int().positive().default(100),
  MODULA_SEARCH_MAX_ENTITY_TYPES: z.coerce.number().int().positive().default(10),
  MODULA_SEARCH_MAX_TAGS: z.coerce.number().int().positive().default(20),
  MODULA_SEARCH_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),
  MODULA_SEARCH_RECENT_LIMIT: z.coerce.number().int().positive().default(50),
  MODULA_MEDIA_ROOT: z.string().min(1).optional(),
  MODULA_MEDIA_UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(2_097_152),
  MODULA_SECRETS_SERVICE_URL: z.string().url().optional(),
  MODULA_SECRETS_SERVICE_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),
  MODULA_AI_BACKEND_URL: z.string().url().optional(),
  MODULA_AI_BACKEND_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  MODULA_ENVIRONMENT: z.enum(['development', 'preview', 'production']).default('development'),
  // GF-AUTH-FLOWS-01b (#194): explicit, test-only opt-in for returning verificationToken /
  // recoveryToken in API responses. Off by default; ignored (fail closed) in production/preview.
  MODULA_TEST_INBAND_AUTH_TOKENS: z.string().optional(),
  MODULA_MINIMUM_CLIENT_VERSION: z.string().default('0.1.0'),
  MODULA_SESSION_TTL_HOURS: z.coerce.number().int().positive().default(720),
  MODULA_WANT_BOARD_ENABLED: z.string().optional().transform(value => value === 'true'),
  MODULA_ATPROTO_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  MODULA_INVITE_ONLY: z
    .string()
    .optional()
    .transform(v => (v === undefined ? undefined : v !== 'false')),
  MODULA_REGISTRATION_MODE: z.enum(['open', 'invite-only', 'closed']).optional(),
  MODULA_REGISTRATION_INVITE_CODES: z.string().optional(),
  MODULA_ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  MODULA_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  MODULA_EMAIL_VERIFICATION_TTL_HOURS: z.coerce.number().int().positive().default(24),
  MODULA_APPLE_AUTH_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  MODULA_APPLE_CLIENT_IDS: z.string().optional(),
  MODULA_SUPPORT_EMAIL: z.string().email().default('support@modula.digital'),
  MODULA_MAIL_WORDMARK_URL: z.string().url().default(DEFAULT_MAIL_WORDMARK_URL),
  MODULA_CHECKPOINT_SIGNING_KEY: z.string().optional(),
  MODULA_SESSION_PEPPER: z.string().optional(),
  MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY: z.string().min(1).optional(),
  MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS: z.string().min(1).optional(),
  MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: z.string().min(1).optional(),
  MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: z.string().min(1).optional(),
  MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY: z.string().min(1).optional(),
  MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: z.string().min(1).optional(),
  MODULA_PDS_PILOT_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_REGISTRY_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_INSTALLATION_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_DECLARATIVE_CONTRIBUTIONS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_FIRST_PARTY_EXECUTION_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_REMOTE_FUNCTIONS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_COMMUNITY_EXECUTION_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_GITHUB_SYNC_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_VAULT_NOTES_REFERENCE_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_DIMON_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_AI_GATEWAY_ENABLED: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  /** Comma-separated handles granted admin:* capabilities on preview session mint. Preview/dev only. */
  MODULA_ADMIN_HANDLES: z.string().optional(),
  /** GUBIC play platform routes (library, sessions, lobbies, achievements, submissions). Off by default. */
  MODULA_GUBIC_PLAY_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Intelligence knowledge routes (claims, evidence, AKI lifecycle). Off by default. */
  MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Circuit Memory routes (draft, validate, activate, reuse). Off by default. */
  MODULA_INTELLIGENCE_CIRCUITS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Intelligence objectives and autonomy-grant routes. Tier classification in the mission path is not behind this flag. Off by default. */
  MODULA_INTELLIGENCE_GOVERNANCE_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Intelligence Ledger erasure routes. Read redaction for existing tombstones is not behind this flag. Off by default. */
  MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Model-backed GAIA planner for governed missions. Off by default; when on, mission planning runs through ModelGaiaPlanner over the account's own AI gateway provider resolution. */
  MODULA_INTELLIGENCE_MODEL_PLANNER_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Mark a conversation unread (per member). Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_MARK_UNREAD_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Owner-only story viewer lists. Off by default; enabled only when set to exactly 'true'. */
  MODULA_STORY_VIEWERS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Emoji reactions on story items, delivered to the owner. Off by default; enabled only when set to exactly 'true'. */
  MODULA_STORY_REACTIONS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Story highlight collections on profiles. Off by default; enabled only when set to exactly 'true'. */
  MODULA_STORY_HIGHLIGHTS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Live comment and like updates over the messaging socket. Off by default; enabled only when set to exactly 'true'. */
  MODULA_LIVE_COMMENTS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /**
   * Teen Accounts + Family Centre (P17). Safety is ON by default (fail
   * closed): set MODULA_TEEN_SAFETY_ENABLED=false only to disable the
   * age-gated defaults and parental-link enforcement entirely. The
   * thresholds below are the policy values Andrei may change; the code
   * reads them from config, never from literals.
   */
  MODULA_TEEN_SAFETY_ENABLED: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  /** Age below which an account is a teen (private by default, stricter messaging). Default 18 (TikTok/IG). */
  MODULA_TEEN_SAFETY_TEEN_AGE: z.coerce.number().int().min(13).max(25).default(18),
  /** Age below which an account is a young teen (strictest tier: DMs parents-only by default, never public). Default 16. */
  MODULA_TEEN_SAFETY_YOUNG_TEEN_AGE: z.coerce.number().int().min(5).max(24).default(16),
  /** Default daily screen-time limit (minutes) for a teen with no parent-set limit. Default 60. */
  MODULA_TEEN_SAFETY_DEFAULT_DAILY_SCREEN_MINUTES: z.coerce.number().int().min(0).max(1440).default(60),
  /** Default quiet-hours start (hour of day, 0-23, in the teen's timezone when set, else UTC). Default 22. */
  MODULA_TEEN_SAFETY_QUIET_HOURS_START: z.coerce.number().int().min(0).max(23).default(22),
  /** Default quiet-hours end (hour of day, 0-23). Default 7. */
  MODULA_TEEN_SAFETY_QUIET_HOURS_END: z.coerce.number().int().min(0).max(23).default(7),
  /** Maximum active parents linked to one teen. Default 2. */
  MODULA_TEEN_SAFETY_MAX_PARENTS_PER_TEEN: z.coerce.number().int().min(1).max(5).default(2),
  /** Pinned messages per chat. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_PINNED_MESSAGES_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Saved (bookmarked) messages synced across devices. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_SAVED_MESSAGES_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Message edit history. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_EDIT_HISTORY_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Scheduled messages. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_SCHEDULED_MESSAGES_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Disappearing messages timer per chat. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_DISAPPEARING_MESSAGES_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Synced chat folders. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_CHAT_FOLDERS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** In-Mail folders (migration 106). Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_INMAIL_FOLDERS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Synced pinned chats. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_CHAT_PINS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Per-chat notification levels. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_NOTIFICATION_LEVELS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Quick-reply templates. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_QUICK_REPLIES_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Forward with attribution. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_FORWARDING_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Shared chat themes. Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_CHAT_THEMES_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Tempo Chat (migration 188). Off by default; enabled only when set to exactly 'true'. */
  MODULA_MESSAGING_TEMPO_CHAT_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Scheduled-message dispatch and disappearing-message sweep interval (ms). 0 disables the in-process timer. */
  MODULA_MESSAGING_SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(0).max(600_000).optional(),
  /** Newsroom due-sends sweep interval (ms): starts due scheduled editions and resumes stuck sends. 0 disables the in-process timer. */
  MODULA_NEWSROOM_SWEEP_INTERVAL_MS: z.coerce.number().int().min(0).max(600_000).optional(),
  /** Photo and video direct/group messages. Off by default; voice notes do not need this. */
  MODULA_MESSAGING_MEDIA_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** P14 E2E encrypted DMs (key server + opaque relay). Off by default until the pre-launch audit (design section 16). */
  MODULA_E2EE_DMS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** PQXDH hybrid handshake (design section 5.2). Off by default; when off, existing clients see byte-identical behaviour. */
  MODULA_E2EE_PQ_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /**
   * 1:1 voice and video calls. Off by default. Even when true, calls are only
   * reported as enabled when TURN (URLs + shared secret) and the ticket pepper
   * are configured; nothing is advertised that cannot work.
   */
  MODULA_CALLS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Comma-separated stun: URLs returned to call participants. */
  MODULA_CALLS_STUN_URLS: z.string().optional(),
  /** Comma-separated turn:/turns: URLs (coturn with use-auth-secret). */
  MODULA_CALLS_TURN_URLS: z.string().optional(),
  /** coturn static-auth-secret (TURN REST HMAC). Never sent to clients. */
  MODULA_CALLS_TURN_SECRET: z.string().min(32).optional(),
  /** TURN credential lifetime in seconds (default 600, bounded 60..3600). */
  MODULA_CALLS_TURN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  /** Maximum participants in a group call (mesh cap, default 6, bounded 2..8). 2 disables group calls. */
  MODULA_CALLS_GROUP_MAX_PARTICIPANTS: z.coerce.number().int().min(2).max(8).default(6),
  /** Server-side pepper for signalling-ticket hashes. */
  MODULA_CALLS_TICKET_PEPPER: z.string().min(32).optional(),
  /** Base64 32-byte AES-256-GCM key for PushKit VoIP tokens at rest. VoIP push is off without it. */
  MODULA_CALLS_VOIP_TOKEN_KEY: z.string().optional(),
  /**
   * P1 LIVE streaming. Off by default. Even when true, live is only
   * reported as enabled when the LiveKit server URL, API key and API
   * secret are all configured; nothing is advertised that cannot work.
   * The media plane itself is NOT deployed with this flag — see
   * docs/ops/live-livekit.md; the token-mint -> publish -> subscribe
   * round-trip is verified after the deploy go.
   */
  MODULA_LIVE_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** LiveKit server URL (wss://livekit.modula.digital). */
  MODULA_LIVEKIT_URL: z.string().optional(),
  /** LiveKit API key (issued by the LiveKit server; sent as the JWT iss). */
  MODULA_LIVEKIT_API_KEY: z.string().optional(),
  /** LiveKit API secret (HS256 signing key for minted tokens). Never sent to clients. */
  MODULA_LIVEKIT_API_SECRET: z.string().min(32).optional(),
  /** Follower threshold to go live (default 1000, TikTok/IG norm). 0 disables the threshold. */
  MODULA_LIVE_MIN_FOLLOWERS: z.coerce.number().int().min(0).max(1_000_000).default(1000),
  /** Maximum live duration in minutes (default 240, IG parity). The worker ends over-long streams. */
  MODULA_LIVE_MAX_DURATION_MINUTES: z.coerce.number().int().min(5).max(1440).default(240),
  /** Per-room viewer cap (SFU fan-out bound; default 500, measured before raising). */
  MODULA_LIVE_MAX_VIEWERS: z.coerce.number().int().min(1).max(100_000).default(500),
  /** Minimum age to go live (default 18). */
  MODULA_LIVE_MIN_AGE: z.coerce.number().int().min(13).max(21).default(18),
  /** Ads inside contributions (Monetisation Programme, Phase M3). On by default; house ads only in v1. */
  MODULA_ADS_ENABLED: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  /** Ads creator share 0-1 (D-A1: 0.7). */
  MODULA_ADS_CREATOR_SHARE: z.string().optional(),
  /** Ads currency (3-letter code, default USD). */
  MODULA_ADS_CURRENCY: z.string().optional(),
  /** House rate-card JSON override (partial: impressionMinor and/or clickMinor). */
  MODULA_ADS_RATE_CARD: z.string().optional(),
  /** Modula Premium entitlement routes and public badge fields. Off by default. */
  MODULA_PREMIUM_ENTITLEMENTS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Creator monetisation master switch (P2). Off by default; money routes answer CAPABILITY_DISABLED until it is on. Strictly parsed in monetisationConfig: 'true'/'1' on, 'false'/'0'/absent off, any other value refuses boot. */
  MODULA_MONETISATION_ENABLED: z.string().optional(),
  /** Payment provider for creator monetisation. Only 'stripe' is implemented; anything else fails boot. */
  MODULA_MONETISATION_PROVIDER: z.enum(['stripe']).optional(),
  /** DIMON devnet developer surface master switch. Off by default; the /v1/dev/dimon routes are not registered until it is on. */
  MODULA_DIMON_SURFACE_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Base URL of the DIMON chain CometBFT-style RPC, read server-side only. Must be plain loopback http (validated in dimonConfig). */
  MODULA_DIMON_RPC_URL: z.string().optional(),
  /** Single settlement currency (3-letter code, default USD). */
  MODULA_MONETISATION_CURRENCY: z.string().optional(),
  /** Creator share of a gross payment, 0-1 (default 0.70). Business decision, not code. */
  MODULA_MONETISATION_CREATOR_SHARE: z.string().optional(),
  /** Platform fee on tips, 0-1 (default 0 — X takes 0%). Business decision, not code. */
  MODULA_MONETISATION_TIP_PLATFORM_FEE: z.string().optional(),
  /** Minimum payout in minor units (default 5000 = $50.00). Business decision, not code. */
  MODULA_MONETISATION_PAYOUT_THRESHOLD_MINOR: z.string().optional(),
  /** JSON override for the subscription tiers (see src/domains/monetisation/config.ts for the defaults). */
  MODULA_MONETISATION_SUBSCRIPTION_TIERS: z.string().optional(),
  /** Stripe secret key (live or test). Env only — never committed. Without it the provider reports unconfigured. */
  MODULA_STRIPE_SECRET_KEY: z.string().optional(),
  /** Stripe publishable key for native clients. Env only. */
  MODULA_STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  /** Stripe webhook signing secret. Without it every webhook is rejected. Env only. */
  MODULA_STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** Money sandbox mode. When true, boot refuses a non-test Stripe secret key. Set only where test keys are in use. Strictly parsed in monetisationConfig: 'true'/'1' on (the key-entry script writes '1'), 'false'/'0'/absent off, any other value refuses boot. */
  MODULA_MONEY_SANDBOX: z.string().optional(),
  /** QA-only membership fixture assignments. Refused in production. */
  MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Apple StoreKit 2 verification for isolated sandbox/QA only. Refused in production. */
  MODULA_PREMIUM_APPLE_SANDBOX_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  MODULA_PREMIUM_APPLE_BUNDLE_ID: z.string().min(3).max(255).optional(),
  /** Comma-separated absolute paths to DER-encoded Apple root CA certificates. */
  MODULA_PREMIUM_APPLE_ROOT_CA_FILES: z.string().optional(),
  /** Certificate revocation checks. May only be disabled by isolated tests. */
  MODULA_PREMIUM_APPLE_ONLINE_CHECKS_ENABLED: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  /** Independent identity verification routes and public status. Off by default. */
  MODULA_VERIFICATION_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /**
   * Comma-separated handles granted ONLY the dedicated verification:review
   * capability (the production verification review console). Deliberately
   * separate from MODULA_ADMIN_HANDLES: a broad admin is not a verification
   * reviewer, and a reviewer gets no admin:* capability. Empty = the review
   * routes fail closed for every account.
   */
  MODULA_VERIFICATION_REVIEWER_HANDLES: z.string().optional(),
  MODULA_VERIFICATION_REVIEWER_ACCOUNT_ID: z.string().trim().uuid().optional(),
  /** QA-only synthetic review decisions. Refused in production. */
  MODULA_VERIFICATION_QA_REVIEW_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Production admin verification review. Real (non-synthetic) decisions, gated by the admin handle allowlist. */
  MODULA_VERIFICATION_ADMIN_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  /** Paid verified tier billing (P2 provider). Off by default; enabling it without a wired provider still fails closed. */
  MODULA_VERIFICATION_PAID_TIER_BILLING_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
})

export type EncryptionKeyMaterial = {
  version: number
  key: Buffer
}

export type RegistrationMode = 'open' | 'invite-only' | 'closed'

/** Creator monetisation (P2). Every money number is a configurable default — see src/domains/monetisation/config.ts. Keys come from the environment only. */
export type MonetisationConfig = {
  enabled: boolean
  sandbox: boolean
  provider: 'stripe'
  currency: string
  creatorShare: number
  tipPlatformFee: number
  payoutThresholdMinor: number
  subscriptionTiers: SubscriptionTierConfig[]
  stripe: {
    secretKey: string | null
    publishableKey: string | null
    webhookSecret: string | null
    configured: boolean
  }
}

/** DIMON devnet developer surface (activation prep). Read-only chain status proxy; tDIM is a valueless test asset. */
export type DimonConfig = {
  enabled: boolean
  rpcUrl: string
}

export type AppConfig = {
  nodeEnv: 'development' | 'test' | 'production'
  /**
   * GF-AUTH-FLOWS-01b (#194): true only when MODULA_TEST_INBAND_AUTH_TOKENS=1 and the process is
   * neither MODULA_ENVIRONMENT=production/preview nor NODE_ENV=production. Never derived from
   * "not production" alone. Read it through `inbandAuthTokensEnabled(config)`.
   */
  testInbandAuthTokens?: boolean
  host: string
  port: number
  publicApiUrl: string
  pushBundleId: string
  /** VAPID public key for Web Push (null until configured). */
  webPushVapidPublicKey: string | null
  publicWebUrl: string
  databaseUrl: string
  /** Dedicated fixed-operation credential; never shared with the ordinary API pool. */
  signingIdentityAuthorityDatabaseUrl: string | null
  signingGrantorAndreiDatabaseUrl: string | null
  signingGrantorMuseDatabaseUrl: string | null
  releaseApproverHumanDatabaseUrl?: string | null
  releaseApproverHumanAccountId?: string | null
  releaseApproverFounderDatabaseUrl?: string | null
  releaseApproverFounderAccountId?: string | null
  publisherGovernanceDatabaseUrl: string | null
  /** Dedicated fixed-operation credential for independent external-signature settlement. */
  trustVerifierDatabaseUrl: string | null
  /** Dedicated fixed-operation credential for registry publication transitions. */
  publicationAuthorityDatabaseUrl: string | null
  /** Dedicated fixed-operation credential for release quarantine transitions. */
  quarantineAuthorityDatabaseUrl: string | null
  /** Dedicated fixed-operation credential for release revocation transitions. */
  revocationAuthorityDatabaseUrl: string | null
  migratorDatabaseUrl: string
  allowedOrigins: string[]
  /** Exact web origin for HttpOnly cookie sessions, or null when disabled. Optional so test config literals stay valid; loadConfig always sets it. */
  webSessionOrigin?: string | null
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'
  trustProxy: boolean
  rateLimitEnabled: boolean
  previewWritesEnabled: boolean
  productionWritesEnabled: boolean
  apiDocumentationEnabled: boolean
  requestBodyLimitBytes: number
  expectedMigration: string | null
  minStorageFreeBytes: number
  shutdownTimeoutMs: number
  searchQueryMaxChars: number
  searchDefaultLimit: number
  searchMaxLimit: number
  searchMaxEntityTypes: number
  searchMaxTags: number
  searchTimeoutMs: number
  searchRecentLimit: number
  mediaRoot: string
  mediaUploadMaxBytes: number
  secretsServiceUrl: string | null
  secretsServiceTimeoutMs: number
  aiBackendUrl: string | null
  aiBackendTimeoutMs: number
  environment: 'development' | 'preview' | 'production'
  minimumClientVersion: string
  /** Derived: true when the explicit write gate for the current environment is enabled. */
  mutationsEnabled: boolean
  wantBoardEnabled?: boolean
  sessionTtlHours: number
  atprotoEnabled: boolean
  registrationMode: RegistrationMode
  inviteOnly: boolean
  registrationInviteCodes: string[]
  accessTokenTtlMinutes: number
  refreshTokenTtlDays: number
  emailVerificationTtlHours: number
  appleAuthEnabled: boolean
  appleClientIds: string[]
  mailSupportEmail: string
  mailWordmarkUrl: string
  checkpointSigningKey?: string
  sessionPepper?: string
  /** Current (highest version) key used to encrypt new AT Protocol OAuth session material. */
  atprotoOAuthEncryptionKey: EncryptionKeyMaterial
  /** Older keys kept only for decrypting previously encrypted material during rotation. */
  atprotoOAuthEncryptionKeysByVersion: Map<number, Buffer>
  atprotoOAuthEncryptionKeyIsEphemeral: boolean
  /** Current key used to encrypt connector credential envelopes. */
  connectorCredentialEncryptionKey: EncryptionKeyMaterial
  /** Older connector credential keys kept only for decrypting during rotation. */
  connectorCredentialEncryptionKeysByVersion: Map<number, Buffer>
  connectorCredentialEncryptionKeyIsEphemeral: boolean
  /** Current key used to encrypt AI provider credential envelopes. */
  aiProviderCredentialEncryptionKey: EncryptionKeyMaterial
  /** Older AI provider credential keys kept only for decrypting during rotation. */
  aiProviderCredentialEncryptionKeysByVersion: Map<number, Buffer>
  aiProviderCredentialEncryptionKeyIsEphemeral: boolean
  pdsPilotEnabled: boolean
  moduleRegistryEnabled: boolean
  moduleInstallationEnabled: boolean
  /** Explicit local-only escape hatch for unsigned development fixtures. */
  moduleAllowUntrustedDevelopmentReleases: boolean
  moduleDeclarativeContributionsEnabled: boolean
  moduleFirstPartyExecutionEnabled: boolean
  moduleRemoteFunctionsEnabled: boolean
  moduleCommunityExecutionEnabled: boolean
  moduleGithubSyncEnabled: boolean
  vaultNotesReferenceEnabled: boolean
  dimonEnabled: boolean
  aiGatewayEnabled: boolean
  /** Lower-cased handles granted admin:moderation + admin:ops on preview session mint. */
  adminHandles: string[]
  gubic: {
    playEnabled: boolean
  }
  intelligence: {
    /** MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED, default off; routes answer CAPABILITY_DISABLED while off. */
    knowledgeEnabled: boolean
    /** MODULA_INTELLIGENCE_CIRCUITS_ENABLED, default off; routes answer CAPABILITY_DISABLED while off. */
    circuitsEnabled: boolean
    /** MODULA_INTELLIGENCE_GOVERNANCE_ENABLED, default off; objectives/grants routes answer CAPABILITY_DISABLED while off. */
    governanceEnabled: boolean
    /** MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED, default off; erasure routes answer CAPABILITY_DISABLED while off. */
    ledgerPrivacyEnabled: boolean
    /** MODULA_INTELLIGENCE_MODEL_PLANNER_ENABLED, default off; when on, governed mission planning uses the model-backed GAIA planner. */
    modelPlannerEnabled: boolean
  }
  messaging: {
    /** Photo/video message kinds; voice notes are always available. */
    mediaEnabled: boolean
  }
  e2ee: {
    /** P14 E2E DMs master switch; routes answer CAPABILITY_DISABLED while off. */
    enabled: boolean
  }
  e2eePq: {
    /** PQXDH hybrid handshake (design section 5.2); MODULA_E2EE_PQ_ENABLED, default off. */
    enabled: boolean
    kem: 'ML-KEM-1024'
  }
  calls: CallsConfig
  /** P1 LIVE streaming (LiveKit SFU ingest). Off unless fully configured. */
  live: LiveConfig
  /** Additive social features; each is advertised through a capability flag. */
  social: SocialFeaturesConfig
  /** Teen Accounts + Family Centre (P17) policy: age thresholds and defaults. See TeenSafetyConfig. */
  teenSafety: TeenSafetyConfig
  /** Messaging features 4; each is advertised in /v1/messaging/capabilities. */
  messagingFeatures: MessagingFeaturesConfig
  /** Newsroom due-sends sweep interval (ms); 0 disables the in-process timer. */
  newsroomSweepIntervalMs: number
  /** Ads inside contributions (Monetisation Programme, Phase M3). */
  ads: AdsConfig
  premium: {
    enabled: boolean
    qaAssignmentsEnabled: boolean
    verificationEnabled: boolean
    /** Lower-cased handles granted only verification:review. */
    verificationReviewerHandles: string[]
    verificationReviewerAccountId: string | null
    verificationQaReviewEnabled: boolean
    verificationAdminEnabled: boolean
    verificationPaidTierBillingEnabled: boolean
    appleSandbox: {
      enabled: boolean
      bundleId: string | null
      rootCaFiles: string[]
      onlineChecks: boolean
    }
  }
  monetisation: MonetisationConfig
  dimon: DimonConfig
}

/**
 * Fail-closed check used by the account and recovery services before returning a
 * verificationToken or recoveryToken in-band. Re-checks the environment so a config object
 * spread with `environment: 'production'` can never expose tokens.
 */
export function inbandAuthTokensEnabled(config: Pick<AppConfig, 'environment' | 'nodeEnv' | 'testInbandAuthTokens'>): boolean {
  return (
    config.testInbandAuthTokens === true &&
    config.environment !== 'production' &&
    config.environment !== 'preview' &&
    config.nodeEnv !== 'production'
  )
}

function resolveTestInbandAuthTokens(raw: {
  MODULA_TEST_INBAND_AUTH_TOKENS?: string
  MODULA_ENVIRONMENT: 'development' | 'preview' | 'production'
  NODE_ENV: 'development' | 'test' | 'production'
}): boolean {
  const requested = raw.MODULA_TEST_INBAND_AUTH_TOKENS
  if (requested === undefined || requested === '' || requested === '0' || requested === 'false') return false
  if (requested !== '1') {
    console.warn('[modula-config] MODULA_TEST_INBAND_AUTH_TOKENS must be "1" to enable; ignoring value and keeping in-band auth tokens disabled')
    return false
  }
  if (raw.MODULA_ENVIRONMENT === 'production' || raw.MODULA_ENVIRONMENT === 'preview' || raw.NODE_ENV === 'production') {
    console.warn(
      `[modula-config] MODULA_TEST_INBAND_AUTH_TOKENS=1 ignored: in-band auth tokens are refused when MODULA_ENVIRONMENT=${raw.MODULA_ENVIRONMENT} / NODE_ENV=${raw.NODE_ENV}`,
    )
    return false
  }
  return true
}

function refuse(message: string): never {
  throw new Error(`Invalid Modula API configuration: ${message}`)
}

function decodeBase64Key(label: string, value: string): Buffer {
  const buffer = Buffer.from(value, 'base64')
  if (buffer.length !== 32) {
    refuse(`${label} must decode from base64 to exactly 32 bytes (AES-256)`)
  }
  return buffer
}

function deterministicTestKey(label: string): Buffer {
  return Buffer.from(label.padEnd(32, '#').slice(0, 32), 'utf8')
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    refuse(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '))
  }
  const raw = parsed.data
  const allowedOrigins = raw.MODULA_ALLOWED_ORIGINS.split(',')
    .map(s => s.trim())
    .filter(Boolean)

  if (allowedOrigins.includes('*')) {
    refuse('origin list must not contain *')
  }
  // Web cookie sessions: one exact origin, fail closed on any doubt. It must
  // be a bare origin (no path/query/credentials/trailing slash, so the Origin
  // header comparison is exact), HTTPS outside local development, and already
  // in the CORS allowlist -- a cookie origin CORS would refuse is a
  // misconfiguration, not a mode to guess at.
  let webSessionOrigin: string | null = null
  if (raw.MODULA_WEB_SESSION_ORIGIN) {
    const candidate = raw.MODULA_WEB_SESSION_ORIGIN.trim()
    let parsedOrigin: URL | null = null
    try {
      parsedOrigin = new URL(candidate)
    } catch {
      parsedOrigin = null
    }
    if (!parsedOrigin || parsedOrigin.origin !== candidate) {
      refuse('MODULA_WEB_SESSION_ORIGIN must be a bare origin such as https://app.modula.digital')
    }
    const localHttp =
      parsedOrigin.protocol === 'http:' &&
      (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1') &&
      raw.NODE_ENV !== 'production' &&
      raw.MODULA_ENVIRONMENT === 'development'
    if (parsedOrigin.protocol !== 'https:' && !localHttp) {
      refuse('MODULA_WEB_SESSION_ORIGIN must be HTTPS outside local development')
    }
    if (!allowedOrigins.includes(candidate)) {
      refuse('MODULA_WEB_SESSION_ORIGIN must also be in MODULA_ALLOWED_ORIGINS')
    }
    webSessionOrigin = candidate
  }
  if (raw.MODULA_DATABASE_URL.includes('placeholder') || raw.MODULA_DATABASE_URL.includes('change-me')) {
    if (raw.NODE_ENV === 'production' || raw.MODULA_ENVIRONMENT === 'production' || raw.MODULA_ENVIRONMENT === 'preview') {
      refuse('placeholder database credentials are not allowed')
    }
  }
  if (
    (raw.NODE_ENV === 'production' || raw.MODULA_ENVIRONMENT === 'production' || raw.MODULA_ENVIRONMENT === 'preview') &&
    !raw.MODULA_PUBLIC_API_URL.startsWith('https://')
  ) {
    refuse('public API URL must be HTTPS outside local development')
  }
  const publicWebUrl =
    raw.MODULA_PUBLIC_WEB_URL ?? (raw.MODULA_ENVIRONMENT === 'development' ? 'http://localhost:8081' : 'https://modula.digital')
  if (
    (raw.NODE_ENV === 'production' || raw.MODULA_ENVIRONMENT === 'production' || raw.MODULA_ENVIRONMENT === 'preview') &&
    !publicWebUrl.startsWith('https://')
  ) {
    refuse('public web URL must be HTTPS outside local development')
  }
  // Preview containers often run with NODE_ENV=production while MODULA_ENVIRONMENT=preview.
  // Authenticated preview writes are allowed in that mode; only true production forbids them.
  if (raw.MODULA_ENVIRONMENT === 'production' && raw.MODULA_PREVIEW_WRITES_ENABLED) {
    refuse('preview writes must be disabled in production')
  }
  // Inside Docker the process must listen on 0.0.0.0 so the published
  // host-loopback mapping (127.0.0.1:4020->4020) can reach it. Host-level
  // exposure remains loopback-only via compose port publishing.
  if (
    raw.MODULA_API_HOST === '0.0.0.0' &&
    raw.MODULA_ENVIRONMENT === 'production' &&
    env.MODULA_ALLOW_DOCKER_BIND !== 'true'
  ) {
    refuse('API host must bind to loopback in production unless MODULA_ALLOW_DOCKER_BIND=true')
  }
  if (raw.MODULA_MEDIA_UPLOAD_MAX_BYTES >= raw.MODULA_REQUEST_BODY_LIMIT_BYTES) {
    refuse('media upload limit must be smaller than request body limit')
  }
  if (raw.MODULA_SEARCH_DEFAULT_LIMIT > raw.MODULA_SEARCH_MAX_LIMIT) {
    refuse('MODULA_SEARCH_DEFAULT_LIMIT must be less than or equal to MODULA_SEARCH_MAX_LIMIT')
  }
  const secretsServiceUrl = validateSecretsServiceUrl(raw.MODULA_SECRETS_SERVICE_URL, raw.MODULA_ENVIRONMENT)
  const aiBackendUrl = validateAIBackendUrl(raw.MODULA_AI_BACKEND_URL, raw.MODULA_ENVIRONMENT)

  const environment = raw.MODULA_ENVIRONMENT
  if (environment !== 'development' && raw.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES) {
    refuse('GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES is only valid in development')
  }
  const mediaRoot = raw.MODULA_MEDIA_ROOT ?? (raw.NODE_ENV === 'test' ? '/tmp/modula-greenfield-test-media' : '.data/greenfield-media')
  const isEphemeralEligible = environment === 'development' || raw.NODE_ENV === 'test'
  const registrationMode: RegistrationMode =
    raw.MODULA_REGISTRATION_MODE ??
    (raw.MODULA_INVITE_ONLY === true
      ? 'invite-only'
      : raw.MODULA_INVITE_ONLY === false
        ? 'open'
        : environment === 'production'
          ? 'invite-only'
          : 'open')
  const productionWritesEnabled = Boolean(raw.MODULA_PRODUCTION_WRITES_ENABLED)
  if (environment === 'production' && registrationMode === 'open' && !productionWritesEnabled) {
    refuse('open production registration requires MODULA_PRODUCTION_WRITES_ENABLED=true')
  }
  const appleClientIds = Array.from(
    new Set(
      (raw.MODULA_APPLE_CLIENT_IDS ?? '')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean),
    ),
  )
  if (appleClientIds.some(value => !/^[A-Za-z0-9][A-Za-z0-9.-]{1,254}$/.test(value))) {
    refuse('MODULA_APPLE_CLIENT_IDS contains an invalid client identifier')
  }
  if (raw.MODULA_APPLE_AUTH_ENABLED === true && appleClientIds.length === 0) {
    refuse('MODULA_APPLE_CLIENT_IDS is required when MODULA_APPLE_AUTH_ENABLED=true')
  }

  let currentKey: EncryptionKeyMaterial
  let isEphemeral = false
  const keysByVersion = new Map<number, Buffer>()

  if (raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY) {
    const key = decodeBase64Key('MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY', raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY)
    currentKey = {version: 1, key}
    keysByVersion.set(1, key)
    if (raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS) {
      const previous = decodeBase64Key(
        'MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS',
        raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS,
      )
      keysByVersion.set(0, previous)
    }
  } else if (isEphemeralEligible || raw.MODULA_ATPROTO_ENABLED !== true) {
    // Ephemeral material is fine in development/test, and when the optional AT bridge is disabled.
    const key = randomBytes(32)
    currentKey = {version: 1, key}
    keysByVersion.set(1, key)
    isEphemeral = true
  } else {
    refuse(
      'MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY is required when MODULA_ATPROTO_ENABLED=true outside development/test (base64-encoded 32 bytes)',
    )
  }

  let connectorCredentialKey: EncryptionKeyMaterial
  let connectorCredentialKeyIsEphemeral = false
  const connectorCredentialKeysByVersion = new Map<number, Buffer>()
  if (raw.MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY) {
    const key = decodeBase64Key(
      'MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY',
      raw.MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY,
    )
    connectorCredentialKey = {version: 1, key}
    connectorCredentialKeysByVersion.set(1, key)
    if (raw.MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS) {
      const previous = decodeBase64Key(
        'MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS',
        raw.MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS,
      )
      connectorCredentialKeysByVersion.set(0, previous)
    }
  } else if (raw.NODE_ENV === 'test') {
    const key = deterministicTestKey('modula-connector-credential-tests')
    connectorCredentialKey = {version: 1, key}
    connectorCredentialKeysByVersion.set(1, key)
  } else if (environment === 'development') {
    const key = randomBytes(32)
    connectorCredentialKey = {version: 1, key}
    connectorCredentialKeysByVersion.set(1, key)
    connectorCredentialKeyIsEphemeral = true
  } else {
    refuse(
      'MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY is required outside development/test (base64-encoded 32 bytes)',
    )
  }

  let aiProviderCredentialKey: EncryptionKeyMaterial
  let aiProviderCredentialKeyIsEphemeral = false
  const aiProviderCredentialKeysByVersion = new Map<number, Buffer>()
  if (raw.MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY) {
    const key = decodeBase64Key(
      'MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY',
      raw.MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY,
    )
    aiProviderCredentialKey = {version: 1, key}
    aiProviderCredentialKeysByVersion.set(1, key)
    if (raw.MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS) {
      const previous = decodeBase64Key(
        'MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS',
        raw.MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS,
      )
      aiProviderCredentialKeysByVersion.set(0, previous)
    }
  } else if (raw.NODE_ENV === 'test') {
    const key = deterministicTestKey('modula-ai-provider-credential-test')
    aiProviderCredentialKey = {version: 1, key}
    aiProviderCredentialKeysByVersion.set(1, key)
  } else if (environment === 'development') {
    const key = randomBytes(32)
    aiProviderCredentialKey = {version: 1, key}
    aiProviderCredentialKeysByVersion.set(1, key)
    aiProviderCredentialKeyIsEphemeral = true
  } else {
    refuse(
      'MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY is required outside development/test (base64-encoded 32 bytes)',
    )
  }

  const mutationsEnabled =
    environment === 'production' ? productionWritesEnabled : raw.MODULA_PREVIEW_WRITES_ENABLED

  return {
    nodeEnv: raw.NODE_ENV,
    testInbandAuthTokens: resolveTestInbandAuthTokens(raw),
    host: raw.MODULA_API_HOST,
    port: raw.MODULA_API_PORT,
    publicApiUrl: raw.MODULA_PUBLIC_API_URL,
    pushBundleId: raw.APNS_BUNDLE_ID,
    webPushVapidPublicKey: raw.MODULA_WEBPUSH_VAPID_PUBLIC_KEY ?? null,
    publicWebUrl,
    databaseUrl: raw.MODULA_DATABASE_URL,
    signingIdentityAuthorityDatabaseUrl: raw.MODULA_SIGNING_IDENTITY_AUTHORITY_DATABASE_URL ?? null,
    signingGrantorAndreiDatabaseUrl: raw.MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL ?? null,
    signingGrantorMuseDatabaseUrl: raw.MODULA_SIGNING_GRANTOR_MUSE_DATABASE_URL ?? null,
    releaseApproverHumanDatabaseUrl: raw.MODULA_RELEASE_APPROVER_HUMAN_DATABASE_URL ?? null,
    releaseApproverHumanAccountId: raw.MODULA_RELEASE_APPROVER_HUMAN_ACCOUNT_ID ?? null,
    releaseApproverFounderDatabaseUrl: raw.MODULA_RELEASE_APPROVER_FOUNDER_DATABASE_URL ?? null,
    releaseApproverFounderAccountId: raw.MODULA_RELEASE_APPROVER_FOUNDER_ACCOUNT_ID ?? null,
    publisherGovernanceDatabaseUrl: raw.MODULA_PUBLISHER_GOVERNANCE_DATABASE_URL ?? null,
    trustVerifierDatabaseUrl: raw.MODULA_TRUST_VERIFIER_DATABASE_URL ?? null,
    publicationAuthorityDatabaseUrl: raw.MODULA_PUBLICATION_AUTHORITY_DATABASE_URL ?? null,
    quarantineAuthorityDatabaseUrl: raw.MODULA_QUARANTINE_AUTHORITY_DATABASE_URL ?? null,
    revocationAuthorityDatabaseUrl: raw.MODULA_REVOCATION_AUTHORITY_DATABASE_URL ?? null,
    migratorDatabaseUrl: raw.MODULA_DATABASE_MIGRATOR_URL ?? raw.MODULA_DATABASE_URL,
    allowedOrigins,
    webSessionOrigin,
    logLevel: raw.MODULA_LOG_LEVEL,
    trustProxy: Boolean(raw.MODULA_TRUST_PROXY),
    rateLimitEnabled: raw.MODULA_RATE_LIMIT_ENABLED !== false,
    previewWritesEnabled: Boolean(raw.MODULA_PREVIEW_WRITES_ENABLED),
    productionWritesEnabled,
    apiDocumentationEnabled: Boolean(raw.MODULA_API_DOCUMENTATION_ENABLED),
    requestBodyLimitBytes: raw.MODULA_REQUEST_BODY_LIMIT_BYTES,
    expectedMigration: raw.MODULA_EXPECTED_MIGRATION ?? null,
    minStorageFreeBytes: raw.MODULA_MIN_STORAGE_FREE_BYTES,
    shutdownTimeoutMs: raw.MODULA_API_SHUTDOWN_TIMEOUT_MS,
    searchQueryMaxChars: raw.MODULA_SEARCH_QUERY_MAX_CHARS,
    searchDefaultLimit: raw.MODULA_SEARCH_DEFAULT_LIMIT,
    searchMaxLimit: raw.MODULA_SEARCH_MAX_LIMIT,
    searchMaxEntityTypes: raw.MODULA_SEARCH_MAX_ENTITY_TYPES,
    searchMaxTags: raw.MODULA_SEARCH_MAX_TAGS,
    searchTimeoutMs: raw.MODULA_SEARCH_TIMEOUT_MS,
    searchRecentLimit: raw.MODULA_SEARCH_RECENT_LIMIT,
    mediaRoot: resolve(mediaRoot),
    mediaUploadMaxBytes: raw.MODULA_MEDIA_UPLOAD_MAX_BYTES,
    secretsServiceUrl,
    secretsServiceTimeoutMs: raw.MODULA_SECRETS_SERVICE_TIMEOUT_MS,
    aiBackendUrl,
    aiBackendTimeoutMs: raw.MODULA_AI_BACKEND_TIMEOUT_MS,
    environment,
    minimumClientVersion: raw.MODULA_MINIMUM_CLIENT_VERSION,
    mutationsEnabled,
    wantBoardEnabled: raw.MODULA_WANT_BOARD_ENABLED,
    sessionTtlHours: raw.MODULA_SESSION_TTL_HOURS,
    atprotoEnabled: raw.MODULA_ATPROTO_ENABLED === true,
    registrationMode,
    inviteOnly: registrationMode === 'invite-only',
    registrationInviteCodes: (raw.MODULA_REGISTRATION_INVITE_CODES ?? '').split(',').map(code => code.trim()).filter(Boolean),
    accessTokenTtlMinutes: raw.MODULA_ACCESS_TOKEN_TTL_MINUTES,
    refreshTokenTtlDays: raw.MODULA_REFRESH_TOKEN_TTL_DAYS,
    emailVerificationTtlHours: raw.MODULA_EMAIL_VERIFICATION_TTL_HOURS,
    appleAuthEnabled: raw.MODULA_APPLE_AUTH_ENABLED === true,
    appleClientIds,
    mailSupportEmail: raw.MODULA_SUPPORT_EMAIL,
    mailWordmarkUrl: raw.MODULA_MAIL_WORDMARK_URL,
    checkpointSigningKey: raw.MODULA_CHECKPOINT_SIGNING_KEY,
    sessionPepper: raw.MODULA_SESSION_PEPPER,
    atprotoOAuthEncryptionKey: currentKey,
    atprotoOAuthEncryptionKeysByVersion: keysByVersion,
    atprotoOAuthEncryptionKeyIsEphemeral: isEphemeral,
    connectorCredentialEncryptionKey: connectorCredentialKey,
    connectorCredentialEncryptionKeysByVersion: connectorCredentialKeysByVersion,
    connectorCredentialEncryptionKeyIsEphemeral: connectorCredentialKeyIsEphemeral,
    aiProviderCredentialEncryptionKey: aiProviderCredentialKey,
    aiProviderCredentialEncryptionKeysByVersion: aiProviderCredentialKeysByVersion,
    aiProviderCredentialEncryptionKeyIsEphemeral: aiProviderCredentialKeyIsEphemeral,
    pdsPilotEnabled: Boolean(raw.MODULA_PDS_PILOT_ENABLED),
    moduleRegistryEnabled: Boolean(raw.GREENFIELD_MODULE_REGISTRY_ENABLED),
    moduleInstallationEnabled: Boolean(raw.GREENFIELD_MODULE_INSTALLATION_ENABLED),
    moduleAllowUntrustedDevelopmentReleases: Boolean(raw.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES),
    moduleDeclarativeContributionsEnabled: Boolean(raw.GREENFIELD_MODULE_DECLARATIVE_CONTRIBUTIONS_ENABLED),
    moduleFirstPartyExecutionEnabled: Boolean(raw.GREENFIELD_MODULE_FIRST_PARTY_EXECUTION_ENABLED),
    moduleRemoteFunctionsEnabled: Boolean(raw.GREENFIELD_MODULE_REMOTE_FUNCTIONS_ENABLED),
    moduleCommunityExecutionEnabled: Boolean(raw.GREENFIELD_MODULE_COMMUNITY_EXECUTION_ENABLED),
    moduleGithubSyncEnabled: Boolean(raw.GREENFIELD_MODULE_GITHUB_SYNC_ENABLED),
    vaultNotesReferenceEnabled: Boolean(raw.GREENFIELD_VAULT_NOTES_REFERENCE_ENABLED),
    // Pinned false, whatever GREENFIELD_DIMON_ENABLED says: no DIMON
    // coin, wallet, balance, ledger or chain exists in GreenField,
    // so the public capability must never claim one. The env name
    // stays parsed so existing deployments do not fail validation.
    dimonEnabled: false,
    aiGatewayEnabled: raw.GREENFIELD_AI_GATEWAY_ENABLED !== false,
    adminHandles: (raw.MODULA_ADMIN_HANDLES ?? '')
      .split(',')
      .map(h => h.trim().toLowerCase())
      .filter(Boolean),
    gubic: {playEnabled: Boolean(raw.MODULA_GUBIC_PLAY_ENABLED)},
    intelligence: {knowledgeEnabled: Boolean(raw.MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED), circuitsEnabled: Boolean(raw.MODULA_INTELLIGENCE_CIRCUITS_ENABLED), governanceEnabled: Boolean(raw.MODULA_INTELLIGENCE_GOVERNANCE_ENABLED), ledgerPrivacyEnabled: Boolean(raw.MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED), modelPlannerEnabled: Boolean(raw.MODULA_INTELLIGENCE_MODEL_PLANNER_ENABLED)},
    messaging: {mediaEnabled: Boolean(raw.MODULA_MESSAGING_MEDIA_ENABLED)},
    e2ee: {enabled: Boolean(raw.MODULA_E2EE_DMS_ENABLED)},
    e2eePq: {enabled: Boolean(raw.MODULA_E2EE_PQ_ENABLED), kem: 'ML-KEM-1024' as const},
    calls: callsConfig(raw),
    live: liveConfig(raw),
    social: {
      markUnread: raw.MODULA_MESSAGING_MARK_UNREAD_ENABLED === true,
      storyViewers: raw.MODULA_STORY_VIEWERS_ENABLED === true,
      storyReactions: raw.MODULA_STORY_REACTIONS_ENABLED === true,
      storyHighlights: raw.MODULA_STORY_HIGHLIGHTS_ENABLED === true,
      liveComments: raw.MODULA_LIVE_COMMENTS_ENABLED === true,
    },
    teenSafety: teenSafetyConfig(raw),
    messagingFeatures: {
      pinnedMessages: raw.MODULA_MESSAGING_PINNED_MESSAGES_ENABLED === true,
      savedMessages: raw.MODULA_MESSAGING_SAVED_MESSAGES_ENABLED === true,
      editHistory: raw.MODULA_MESSAGING_EDIT_HISTORY_ENABLED === true,
      scheduledMessages: raw.MODULA_MESSAGING_SCHEDULED_MESSAGES_ENABLED === true,
      disappearingMessages: raw.MODULA_MESSAGING_DISAPPEARING_MESSAGES_ENABLED === true,
      chatFolders: raw.MODULA_MESSAGING_CHAT_FOLDERS_ENABLED === true,
      inMailFolders: raw.MODULA_MESSAGING_INMAIL_FOLDERS_ENABLED === true,
      chatPins: raw.MODULA_MESSAGING_CHAT_PINS_ENABLED === true,
      notificationLevels: raw.MODULA_MESSAGING_NOTIFICATION_LEVELS_ENABLED === true,
      quickReplies: raw.MODULA_MESSAGING_QUICK_REPLIES_ENABLED === true,
      forwarding: raw.MODULA_MESSAGING_FORWARDING_ENABLED === true,
      chatThemes: raw.MODULA_MESSAGING_CHAT_THEMES_ENABLED === true,
      tempoChat: raw.MODULA_MESSAGING_TEMPO_CHAT_ENABLED === true,
      schedulerIntervalMs: raw.MODULA_MESSAGING_SCHEDULER_INTERVAL_MS ?? 15_000,
    },
    /** Newsroom due-sends sweep interval (ms); 0 disables the in-process timer. Default 60s so scheduled editions fire within a minute. */
    newsroomSweepIntervalMs: raw.MODULA_NEWSROOM_SWEEP_INTERVAL_MS ?? 60_000,
    ads: adsConfig(raw),
    premium: premiumConfig(raw),
    monetisation: monetisationConfig(raw),
    dimon: dimonConfig(raw),
  }
}

export type MessagingFeaturesConfig = {
  pinnedMessages: boolean
  savedMessages: boolean
  editHistory: boolean
  scheduledMessages: boolean
  disappearingMessages: boolean
  chatFolders: boolean
  inMailFolders: boolean
  chatPins: boolean
  notificationLevels: boolean
  quickReplies: boolean
  forwarding: boolean
  chatThemes: boolean
  tempoChat: boolean
  schedulerIntervalMs: number
}

export const MESSAGING_FEATURES_ALL_ON: MessagingFeaturesConfig = {
  pinnedMessages: true, savedMessages: true, editHistory: true, scheduledMessages: true, disappearingMessages: true, chatFolders: true, inMailFolders: true, chatPins: true, notificationLevels: true, quickReplies: true, forwarding: true, chatThemes: true, tempoChat: true, schedulerIntervalMs: 15_000,
}

/** Default for every messaging features 4 switch: off. Each is enabled only by its MODULA_*_ENABLED flag set to exactly 'true'. */
export const MESSAGING_FEATURES_ALL_OFF: MessagingFeaturesConfig = {
  pinnedMessages: false, savedMessages: false, editHistory: false, scheduledMessages: false, disappearingMessages: false, chatFolders: false, inMailFolders: false, chatPins: false, notificationLevels: false, quickReplies: false, forwarding: false, chatThemes: false, tempoChat: false, schedulerIntervalMs: 15_000,
}

/** Effective messaging feature switches; hand-built configs without `messagingFeatures` get the defaults (all off). */
export function messagingFeatures(config: {messagingFeatures?: Partial<MessagingFeaturesConfig>}): MessagingFeaturesConfig {
  return {...MESSAGING_FEATURES_ALL_OFF, ...(config.messagingFeatures ?? {})}
}

export type SocialFeaturesConfig = {
  markUnread: boolean
  storyViewers: boolean
  storyReactions: boolean
  storyHighlights: boolean
  liveComments: boolean
}

export const SOCIAL_FEATURES_ALL_ON: SocialFeaturesConfig = {
  markUnread: true, storyViewers: true, storyReactions: true, storyHighlights: true, liveComments: true,
}

/** Default for every social gaps v1 switch: off. Each is enabled only by its MODULA_*_ENABLED flag set to exactly 'true'. */
export const SOCIAL_FEATURES_ALL_OFF: SocialFeaturesConfig = {
  markUnread: false, storyViewers: false, storyReactions: false, storyHighlights: false, liveComments: false,
}

/** Effective social feature switches; hand-built configs without `social` get the defaults (all off). */
export function socialFeatures(config: {social?: Partial<SocialFeaturesConfig>}): SocialFeaturesConfig {
  return {...SOCIAL_FEATURES_ALL_OFF, ...(config.social ?? {})}
}

export type TeenSafetyConfig = {
  /** Master switch for the P17 age-gated defaults and parental-link enforcement. Default true (fail closed). */
  enabled: boolean
  /** Age below which an account is a teen. Default 18. */
  teenAge: number
  /** Age below which an account is a young teen (strictest tier). Default 16. Must be below teenAge. */
  youngTeenAge: number
  /** Default daily screen-time limit in minutes when no parent set one. Default 60. */
  defaultDailyScreenTimeMinutes: number
  /** Default quiet-hours start hour (0-23). Default 22. */
  quietHoursStart: number
  /** Default quiet-hours end hour (0-23). Default 7. */
  quietHoursEnd: number
  /** Maximum active parents linked to one teen. Default 2. */
  maxParentsPerTeen: number
}

/** P17 policy defaults (TikTok Family Pairing / IG Teen Accounts norms). */
export const TEEN_SAFETY_DEFAULTS: TeenSafetyConfig = {
  enabled: true,
  teenAge: 18,
  youngTeenAge: 16,
  defaultDailyScreenTimeMinutes: 60,
  quietHoursStart: 22,
  quietHoursEnd: 7,
  maxParentsPerTeen: 2,
}

function teenSafetyConfig(raw: z.infer<typeof envSchema>): TeenSafetyConfig {
  if (raw.MODULA_TEEN_SAFETY_YOUNG_TEEN_AGE >= raw.MODULA_TEEN_SAFETY_TEEN_AGE) {
    refuse('MODULA_TEEN_SAFETY_YOUNG_TEEN_AGE must be below MODULA_TEEN_SAFETY_TEEN_AGE')
  }
  return {
    enabled: raw.MODULA_TEEN_SAFETY_ENABLED,
    teenAge: raw.MODULA_TEEN_SAFETY_TEEN_AGE,
    youngTeenAge: raw.MODULA_TEEN_SAFETY_YOUNG_TEEN_AGE,
    defaultDailyScreenTimeMinutes: raw.MODULA_TEEN_SAFETY_DEFAULT_DAILY_SCREEN_MINUTES,
    quietHoursStart: raw.MODULA_TEEN_SAFETY_QUIET_HOURS_START,
    quietHoursEnd: raw.MODULA_TEEN_SAFETY_QUIET_HOURS_END,
    maxParentsPerTeen: raw.MODULA_TEEN_SAFETY_MAX_PARENTS_PER_TEEN,
  }
}

/** Effective teen-safety policy; hand-built configs without `teenSafety` get the defaults. */
export function teenSafety(config: {teenSafety?: Partial<TeenSafetyConfig>}): TeenSafetyConfig {
  return {...TEEN_SAFETY_DEFAULTS, ...(config.teenSafety ?? {})}
}

export type LiveConfig = {
  /** Effective switch: the flag AND every prerequisite below. */
  enabled: boolean
  /** Why live is off when the flag is on (for startup logs; never sent to clients). */
  disabledReason: string | null
  livekitUrl: string | null
  livekitApiKey: string | null
  livekitApiSecret: string | null
  minFollowers: number
  maxDurationMinutes: number
  maxViewers: number
  minAge: number
}

function liveConfig(raw: z.infer<typeof envSchema>): LiveConfig {
  const url = (raw.MODULA_LIVEKIT_URL ?? '').trim() || null
  let disabledReason: string | null = null
  if (!raw.MODULA_LIVE_ENABLED) disabledReason = 'MODULA_LIVE_ENABLED is not true'
  else if (!url || !url.startsWith('wss://')) disabledReason = 'LiveKit URL is not configured (MODULA_LIVEKIT_URL, wss://)'
  else if (!raw.MODULA_LIVEKIT_API_KEY) disabledReason = 'LiveKit API key is not configured (MODULA_LIVEKIT_API_KEY)'
  else if (!raw.MODULA_LIVEKIT_API_SECRET) disabledReason = 'LiveKit API secret is not configured (MODULA_LIVEKIT_API_SECRET)'
  return {
    enabled: disabledReason === null,
    disabledReason,
    livekitUrl: url,
    livekitApiKey: raw.MODULA_LIVEKIT_API_KEY ?? null,
    livekitApiSecret: raw.MODULA_LIVEKIT_API_SECRET ?? null,
    minFollowers: raw.MODULA_LIVE_MIN_FOLLOWERS,
    maxDurationMinutes: raw.MODULA_LIVE_MAX_DURATION_MINUTES,
    maxViewers: raw.MODULA_LIVE_MAX_VIEWERS,
    minAge: raw.MODULA_LIVE_MIN_AGE,
  }
}
export type CallsConfig = {
  /** Effective switch: the flag AND every prerequisite below. */
  enabled: boolean
  /** Why calls are off when the flag is on (for startup logs; never sent to clients). */
  disabledReason: string | null
  stunUrls: string[]
  turnUrls: string[]
  turnSecret: string | null
  turnTtlSeconds: number
  /** Configured group-call participant cap (2..8). Group calls are off when this is 2. */
  groupMaxParticipants: number
  ticketPepper: string | null
  voipTokenKey: Buffer | null
}

function callsConfig(raw: z.infer<typeof envSchema>): CallsConfig {
  const list = (value: string | undefined, schemes: string[]) => Array.from(new Set((value ?? '')
    .split(',').map(item => item.trim()).filter(Boolean)))
    .filter(url => schemes.some(scheme => url.startsWith(`${scheme}:`)))
  const stunUrls = list(raw.MODULA_CALLS_STUN_URLS, ['stun', 'stuns'])
  const turnUrls = list(raw.MODULA_CALLS_TURN_URLS, ['turn', 'turns'])
  let voipTokenKey: Buffer | null = null
  if (raw.MODULA_CALLS_VOIP_TOKEN_KEY) {
    const decoded = Buffer.from(raw.MODULA_CALLS_VOIP_TOKEN_KEY, 'base64')
    if (decoded.length !== 32) refuse('MODULA_CALLS_VOIP_TOKEN_KEY must be base64 of exactly 32 bytes')
    voipTokenKey = decoded
  }
  let disabledReason: string | null = null
  if (!raw.MODULA_CALLS_ENABLED) disabledReason = 'MODULA_CALLS_ENABLED is not true'
  else if (turnUrls.length === 0 || !raw.MODULA_CALLS_TURN_SECRET) disabledReason = 'TURN is not configured (MODULA_CALLS_TURN_URLS, MODULA_CALLS_TURN_SECRET)'
  else if (!raw.MODULA_CALLS_TICKET_PEPPER) disabledReason = 'MODULA_CALLS_TICKET_PEPPER is not configured'
  return {
    enabled: disabledReason === null,
    disabledReason,
    stunUrls,
    turnUrls,
    turnSecret: raw.MODULA_CALLS_TURN_SECRET ?? null,
    turnTtlSeconds: raw.MODULA_CALLS_TURN_TTL_SECONDS,
    groupMaxParticipants: raw.MODULA_CALLS_GROUP_MAX_PARTICIPANTS,
    ticketPepper: raw.MODULA_CALLS_TICKET_PEPPER ?? null,
    voipTokenKey,
  }
}

function adsConfig(raw: z.infer<typeof envSchema>): AdsConfig {
  return {
    enabled: raw.MODULA_ADS_ENABLED,
    provider: DEFAULT_ADS_PROVIDER,
    creatorShare: parseAdsShare(raw.MODULA_ADS_CREATOR_SHARE, 'MODULA_ADS_CREATOR_SHARE', DEFAULT_ADS_CREATOR_SHARE),
    currency: parseAdsCurrency(raw.MODULA_ADS_CURRENCY),
    rateCard: parseAdsRateCard(raw.MODULA_ADS_RATE_CARD),
  }
}

function premiumConfig(raw: z.infer<typeof envSchema>): AppConfig['premium'] {
  const production = raw.MODULA_ENVIRONMENT === 'production'
  if (production && raw.MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED) refuse('MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED is refused in production')
  if (production && raw.MODULA_VERIFICATION_QA_REVIEW_ENABLED) refuse('MODULA_VERIFICATION_QA_REVIEW_ENABLED is refused in production')
  if (production && raw.MODULA_PREMIUM_APPLE_SANDBOX_ENABLED) refuse('MODULA_PREMIUM_APPLE_SANDBOX_ENABLED is refused in production')
  if (!raw.MODULA_PREMIUM_APPLE_ONLINE_CHECKS_ENABLED && raw.NODE_ENV !== 'test') {
    refuse('MODULA_PREMIUM_APPLE_ONLINE_CHECKS_ENABLED may only be false in tests')
  }
  const rootCaFiles = Array.from(new Set((raw.MODULA_PREMIUM_APPLE_ROOT_CA_FILES ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .map(value => resolve(value))))
  if (raw.MODULA_PREMIUM_APPLE_SANDBOX_ENABLED && !raw.MODULA_PREMIUM_ENTITLEMENTS_ENABLED) {
    refuse('MODULA_PREMIUM_ENTITLEMENTS_ENABLED is required for Apple sandbox verification')
  }
  if (raw.MODULA_PREMIUM_APPLE_SANDBOX_ENABLED && !raw.MODULA_PREMIUM_APPLE_BUNDLE_ID) {
    refuse('MODULA_PREMIUM_APPLE_BUNDLE_ID is required for Apple sandbox verification')
  }
  if (raw.MODULA_PREMIUM_APPLE_SANDBOX_ENABLED && rootCaFiles.length === 0) {
    refuse('MODULA_PREMIUM_APPLE_ROOT_CA_FILES is required for Apple sandbox verification')
  }
  return {
    enabled: Boolean(raw.MODULA_PREMIUM_ENTITLEMENTS_ENABLED),
    qaAssignmentsEnabled: Boolean(raw.MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED),
    verificationEnabled: Boolean(raw.MODULA_VERIFICATION_ENABLED),
    // A released handle can be claimed by a new account. Never grant production
    // access by handle alone, even when upgrading an existing deployment.
    verificationReviewerAccountId: raw.MODULA_VERIFICATION_REVIEWER_ACCOUNT_ID ?? null,
    verificationReviewerHandles: production && !raw.MODULA_VERIFICATION_REVIEWER_ACCOUNT_ID ? [] : Array.from(new Set((raw.MODULA_VERIFICATION_REVIEWER_HANDLES ?? '')
      .split(',')
      .map(h => h.trim().toLowerCase().replace(/^@/, ''))
      .filter(Boolean))),
    verificationQaReviewEnabled: Boolean(raw.MODULA_VERIFICATION_QA_REVIEW_ENABLED),
    verificationAdminEnabled: Boolean(raw.MODULA_VERIFICATION_ADMIN_ENABLED),
    verificationPaidTierBillingEnabled: Boolean(raw.MODULA_VERIFICATION_PAID_TIER_BILLING_ENABLED),
    appleSandbox: {
      enabled: Boolean(raw.MODULA_PREMIUM_APPLE_SANDBOX_ENABLED),
      bundleId: raw.MODULA_PREMIUM_APPLE_BUNDLE_ID ?? null,
      rootCaFiles,
      onlineChecks: raw.MODULA_PREMIUM_APPLE_ONLINE_CHECKS_ENABLED,
    },
  }
}

/**
 * Strict boolean parsing for the money switches, fail-closed on ambiguity.
 * 'true' and '1' mean on (the key-entry script writes MODULA_MONEY_SANDBOX=1,
 * and the deployed env file already contains that value, so the parser must
 * accept it); 'false', '0', an empty value and absence mean off; ANY other
 * non-empty value refuses boot rather than silently parsing as off.
 */
function parseMoneyBoolean(name: string, value: string | undefined): boolean {
  if (value === undefined) return false
  const normalised = value.trim()
  if (normalised === 'true' || normalised === '1') return true
  if (normalised === 'false' || normalised === '0' || normalised === '') return false
  refuse(`${name} has an ambiguous value (${JSON.stringify(value)}): expected 'true', '1', 'false', '0' or unset; refusing to boot on ambiguous money configuration`)
}

function stripeKeyMode(key: string, testPrefix: string, livePrefix: string): 'test' | 'live' | null {
  if (key.startsWith(testPrefix)) return 'test'
  if (key.startsWith(livePrefix)) return 'live'
  return null
}

function monetisationConfig(raw: z.infer<typeof envSchema>): MonetisationConfig {
  const provider = raw.MODULA_MONETISATION_PROVIDER ?? 'stripe'
  const currency = parseCurrency(raw.MODULA_MONETISATION_CURRENCY)
  const sandbox = parseMoneyBoolean('MODULA_MONEY_SANDBOX', raw.MODULA_MONEY_SANDBOX)
  const enabled = parseMoneyBoolean('MODULA_MONETISATION_ENABLED', raw.MODULA_MONETISATION_ENABLED)
  const secretKey = raw.MODULA_STRIPE_SECRET_KEY ?? null
  const publishableKey = raw.MODULA_STRIPE_PUBLISHABLE_KEY ?? null
  const webhookSecret = raw.MODULA_STRIPE_WEBHOOK_SECRET ?? null
  if (sandbox && secretKey && !secretKey.startsWith('sk_test_')) {
    refuse('MODULA_MONEY_SANDBOX is on but MODULA_STRIPE_SECRET_KEY is not a Stripe test key (sk_test_): refusing to boot a sandbox with a live key')
  }
  if (sandbox && publishableKey && !publishableKey.startsWith('pk_test_')) {
    refuse('MODULA_MONEY_SANDBOX is on but MODULA_STRIPE_PUBLISHABLE_KEY is not a Stripe test key (pk_test_): refusing to boot a sandbox with a live publishable key')
  }
  const secretMode = secretKey ? stripeKeyMode(secretKey, 'sk_test_', 'sk_live_') : null
  const publishableMode = publishableKey ? stripeKeyMode(publishableKey, 'pk_test_', 'pk_live_') : null
  if (secretMode && publishableMode && secretMode !== publishableMode) {
    refuse('MODULA_STRIPE_SECRET_KEY and MODULA_STRIPE_PUBLISHABLE_KEY are of different modes (one test, one live): refusing to boot with mismatched Stripe keys')
  }
  if (enabled && !secretKey) {
    refuse('MODULA_MONETISATION_ENABLED is on but MODULA_STRIPE_SECRET_KEY is missing: refusing to boot money switched on but half-configured')
  }
  if (enabled && !webhookSecret) {
    refuse('MODULA_MONETISATION_ENABLED is on but MODULA_STRIPE_WEBHOOK_SECRET is missing: refusing to boot money switched on but half-configured')
  }
  return {
    enabled,
    sandbox,
    provider,
    currency,
    creatorShare: parseShare(raw.MODULA_MONETISATION_CREATOR_SHARE, 'MODULA_MONETISATION_CREATOR_SHARE', DEFAULT_CREATOR_SHARE),
    tipPlatformFee: parseTipPlatformFee(raw.MODULA_MONETISATION_TIP_PLATFORM_FEE),
    payoutThresholdMinor: parseThresholdMinor(raw.MODULA_MONETISATION_PAYOUT_THRESHOLD_MINOR),
    subscriptionTiers: parseSubscriptionTiers(raw.MODULA_MONETISATION_SUBSCRIPTION_TIERS, currency),
    stripe: {
      secretKey,
      publishableKey,
      webhookSecret,
      configured: stripeConfigured(secretKey, webhookSecret),
    },
  }
}

/** Default DIMON RPC: the dedicated Cordon anchor chain endpoint on loopback. */
const DEFAULT_DIMON_RPC_URL = 'http://127.0.0.1:26661'

function dimonConfig(raw: z.infer<typeof envSchema>): DimonConfig {
  const rpcUrl = (raw.MODULA_DIMON_RPC_URL ?? DEFAULT_DIMON_RPC_URL).replace(/\/+$/, '')
  let target: URL
  try {
    target = new URL(rpcUrl)
  } catch {
    refuse('MODULA_DIMON_RPC_URL must be a valid loopback http URL for the DIMON chain RPC')
  }
  // The chain RPC is a trusted loopback neighbour only: the same
  // discipline as the DIMON live viewer — plain http, literal loopback
  // host, an explicit port, and no credentials, path, query or fragment
  // that could move the appended /status path or leak a secret in a URL.
  if (
    target!.protocol !== 'http:' ||
    !['127.0.0.1', '::1', 'localhost'].includes(target!.hostname) ||
    !target!.port ||
    target!.username ||
    target!.password ||
    (target!.pathname !== '/' && target!.pathname !== '') ||
    target!.search ||
    target!.hash
  ) {
    refuse('MODULA_DIMON_RPC_URL must be a plain loopback http URL (http://127.0.0.1:<port>) with no credentials, path, query or fragment')
  }
  return {
    enabled: raw.MODULA_DIMON_SURFACE_ENABLED === true,
    rpcUrl,
  }
}

function validateSecretsServiceUrl(value: string | undefined, environment: 'development' | 'preview' | 'production'): string | null {
  if (!value) return null
  const target = new URL(value)
  if (target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    refuse('secrets service URL must be an origin without credentials, path, query or fragment')
  }
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && (environment === 'development' || target.hostname === 'modula-secrets-service'))) {
    refuse('secrets service URL must use HTTPS or the approved private service identity')
  }
  return target.origin
}

function validateAIBackendUrl(value: string | undefined, environment: 'development' | 'preview' | 'production'): string | null {
  if (!value) return null
  const target = new URL(value)
  if (target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    refuse('AI backend URL must be an origin without credentials, path, query or fragment')
  }
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && (environment === 'development' || target.hostname === 'modula-ai-backend'))) {
    refuse('AI backend URL must use HTTPS or the approved private service identity')
  }
  if (environment === 'production' && target.origin !== 'http://modula-ai-backend:4040') {
    refuse('Production AI backend URL must use the approved private service identity and port')
  }
  return target.origin
}
