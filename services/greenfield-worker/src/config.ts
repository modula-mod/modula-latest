import {resolve} from 'node:path'
import {z} from 'zod'
import {DEFAULT_ATTACHMENT_ORPHAN_RETENTION_MS} from './media/cleanup.js'
import {DEFAULT_SESSION_EXPIRY_BATCH_SIZE, SESSION_EXPIRY_SWEEP_INTERVAL_MS} from './sessions/expiry.js'
import {parseNewsSources} from './news/sources.js'
import {TRENDING_REFRESH_INTERVAL_MS} from './trending/compute.js'

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  MODULA_ENVIRONMENT: z.enum(['development', 'preview', 'production']).default('development'),
  MODULA_WORKER_ID: z.string().min(1).default(`worker-${process.pid}`),
  MODULA_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MODULA_DATABASE_URL: z.string().min(1),
  MODULA_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
  MODULA_WORKER_EMPTY_POLL_BACKOFF_MS: z.coerce.number().int().positive().default(5_000),
  MODULA_WORKER_LEASE_DURATION_MS: z.coerce.number().int().positive().default(60_000),
  MODULA_WORKER_LEASE_REAP_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  // GF-OPS-01(c): renew a running job's lease on its own timer. Defaults to a third of the lease.
  // Parsed value must be >= 1000 ms and <= half the lease; fail closed, no clamping.
  MODULA_WORKER_LEASE_RENEW_INTERVAL_MS: z.coerce.number().int().min(1_000).optional(),
  // GF-OPS-01(c): liveness heartbeat on its own timer, independent of the job loop.
  // Capped at 30 s so a configured interval cannot exceed the <=30 s heartbeat-age criterion.
  MODULA_WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1_000).max(30_000).default(15_000),
  MODULA_WORKER_OUTBOX_DRAIN_INTERVAL_MS: z.coerce.number().int().positive().default(2_000),
  MODULA_WORKER_OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().default(50),
  MODULA_WORKER_OUTBOX_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  MODULA_WORKER_EVENT_SUBSCRIBER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  MODULA_WORKER_DATABASE_BACKOFF_MAX_MS: z.coerce.number().int().min(1_000).max(300_000).default(60_000),
  MODULA_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  MODULA_WORKER_INGEST_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  MODULA_WORKER_INGEST_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  // Week Summary news feed: the RSS allowlist (fail closed — see
  // news/sources.ts). Empty string disables ingestion entirely.
  MODULA_NEWS_SOURCES: z.string().optional(),
  MODULA_WORKER_NEWS_INGEST_INTERVAL_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  // Creator Studio foundations (b): how often the trending-topics pass
  // recomputes `trending_topics` from real post activity.
  MODULA_WORKER_TRENDING_INTERVAL_MS: z.coerce.number().int().positive().default(TRENDING_REFRESH_INTERVAL_MS),
  // P1 LIVE: how often the live sweeper ends over-long streams and
  // auto-cancels stale scheduled streams (default 60 s).
  MODULA_WORKER_LIVE_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  // P14 E2EE (audit R7): how often the worker physically deletes expired
  // disappearing-message envelope ciphertext (default 60 s).
  MODULA_WORKER_E2EE_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  // P1 LIVE: max live duration in minutes (default 240, IG parity; must
  // match the API's MODULA_LIVE_MAX_DURATION_MINUTES).
  MODULA_WORKER_LIVE_MAX_DURATION_MINUTES: z.coerce.number().int().min(5).max(1440).default(240),
  // P13: how often the safety-net pass re-claims due scheduled posts (the
  // `scheduled-post.publish` job is the precise trigger).
  MODULA_WORKER_SCHEDULED_POSTS_INTERVAL_MS: z.coerce.number().int().positive().default(60 * 1000),
  MODULA_MEDIA_ROOT: z.string().min(1).optional(),
  MODULA_WORKER_MEDIA_CLEANUP_MODE: z.enum(['disabled', 'dry-run', 'delete']).default('dry-run'),
  MODULA_WORKER_MEDIA_CLEANUP_INTERVAL_MS: z.coerce.number().int().min(60_000).default(3_600_000),
  MODULA_WORKER_MEDIA_CLEANUP_RETENTION_MS: z.coerce.number().int().min(86_400_000).default(DEFAULT_ATTACHMENT_ORPHAN_RETENTION_MS),
  MODULA_WORKER_MEDIA_CLEANUP_ACTIVE_UPLOAD_GRACE_MS: z.coerce.number().int().min(60_000).default(3_600_000),
  MODULA_WORKER_MEDIA_CLEANUP_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(200),
  MODULA_WORKER_SESSION_EXPIRY_INTERVAL_MS: z.coerce.number().int().min(60_000).default(SESSION_EXPIRY_SWEEP_INTERVAL_MS),
  MODULA_WORKER_SESSION_EXPIRY_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(DEFAULT_SESSION_EXPIRY_BATCH_SIZE),
  MODULA_MAIL_TRANSPORT: z.enum(['disabled', 'log', 'smtp']).optional(),
  MODULA_MAIL_PROVISIONER_MODE: z.enum(['disabled', 'dry-run', 'hestia', 'hestia-api']).optional(),
  MODULA_MAIL_DOMAIN: z.string().min(1).default('modula.digital'),
  MODULA_MAIL_IMAP_HOST: z.string().min(1).default('mail.modula.digital'),
  MODULA_MAIL_IMAP_PORT: z.coerce.number().int().positive().default(993),
  MODULA_MAIL_HESTIA_USER: z.string().min(1).optional(),
  MODULA_MAIL_HESTIA_API_URL: z.string().min(1).default('https://host.docker.internal:8083/api/'),
  MODULA_MAIL_HESTIA_API_KEY: z.string().min(1).optional(),
  MODULA_MAIL_HESTIA_API_SECRET: z.string().min(1).optional(),
  MODULA_MAIL_HESTIA_API_CA_PATH: z.string().min(1).optional(),
  MODULA_MAIL_PROVISIONER_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  MODULA_MAIL_LEASE_STALE_AFTER_MS: z.coerce.number().int().positive().default(60_000),
  // MySQL auth-row sync (mailbox-auth-sync.ts): the worker upserts the
  // `modula_mailboxes` row Exim/Dovecot authenticate against. Host
  // defaults to the Docker bridge gateway — the address MariaDB must
  // listen on for the worker to reach it (bind-address prerequisite, see
  // the PR body). User/password have no default: without both, the sync
  // job fails closed with MAIL_MYSQL_AUTH_SYNC_NOT_CONFIGURED.
  MODULA_MAIL_MYSQL_HOST: z.string().min(1).default('172.21.0.1'),
  MODULA_MAIL_MYSQL_PORT: z.coerce.number().int().positive().default(3306),
  MODULA_MAIL_MYSQL_USER: z.string().min(1).optional(),
  MODULA_MAIL_MYSQL_PASSWORD: z.string().min(1).optional(),
  MODULA_MAIL_MYSQL_DATABASE: z.string().min(1).default('andrei_modula_core'),
  MODULA_MAIL_DEFAULT_QUOTA_BYTES: z.coerce.number().int().positive().default(1_073_741_824),
  MODULA_MAIL_REQUIRED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  MODULA_MAIL_FROM: z.string().min(1).optional(),
  // Personalised mail (digests, In-Mail summaries) sends from inmail.modula.digital
  // once MODULA_MAIL_FROM_PERSONALISED is set; otherwise it uses MODULA_MAIL_FROM.
  MODULA_MAIL_FROM_PERSONALISED: z.string().min(1).optional(),
  // SMTP submission host. Defaults to the public mail host, matching the
  // IMAP default; the deploy-time flip to the bridge gateway (172.21.0.1)
  // is a deployment decision, not a code default. Note: the internal host
  // does NOT by itself stop the fail2ban self-ban — container→host-bridge
  // traffic still traverses host INPUT, where the fail2ban-MAIL jump
  // precedes the ACCEPT rules — the durable fix for that is the fail2ban
  // ignoreip scope (see the step-1 report §3).
  MODULA_SMTP_HOST: z.string().min(1).default('mail.modula.digital'),
  MODULA_SMTP_PORT: z.coerce.number().int().positive().optional(),
  MODULA_SMTP_USER: z.string().min(1).optional(),
  MODULA_SMTP_PASSWORD: z.string().min(1).optional(),
  // Optional dedicated SMTP account for personalised mail; defaults to the main pair.
  MODULA_SMTP_USER_PERSONALISED: z.string().min(1).optional(),
  MODULA_SMTP_PASSWORD_PERSONALISED: z.string().min(1).optional(),
  MODULA_SMTP_SECURE: z
    .string()
    .optional()
    .transform(v => (v === undefined ? undefined : v === 'true')),
  MODULA_SMTP_REQUIRE_TLS: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  MODULA_SMTP_TLS_REJECT_UNAUTHORIZED: z
    .string()
    .optional()
    .transform(v => v !== 'false'),
  // Same key material / env var names as services/api (see security/crypto.ts there) so a
  // single secret can be shared across /etc/modula/api.env and /etc/modula/worker.env.
  MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY: z.string().min(1).optional(),
  MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS: z.string().min(1).optional(),
  // Dedicated key for mailbox credentials (DESIGN.md §5): worker-only, never
  // seen by the API. Same loading pattern as the ATProto key above.
  MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY: z.string().min(1).optional(),
  MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: z.string().min(1).optional(),
  MODULA_ATPROTO_SSRF_ALLOW_PRIVATE_NETWORKS: z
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
  GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES: z
    .string()
    .optional()
    .transform(v => v === 'true'),
  GREENFIELD_MODULE_GITHUB_SYNC_ENABLED: z
    .string()
    .optional()
    .transform(v => v === 'true'),
})

export type WorkerConfig = {
  nodeEnv: 'development' | 'test' | 'production'
  environment: 'development' | 'preview' | 'production'
  workerId: string
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'
  databaseUrl: string
  pollIntervalMs: number
  emptyPollBackoffMs: number
  leaseDurationMs: number
  leaseReapIntervalMs: number
  /** How often a running job's lease is extended; at most half of leaseDurationMs, default lease/3. */
  leaseRenewIntervalMs: number
  /** How often the liveness heartbeat is written, independent of the job loop. */
  heartbeatIntervalMs: number
  outboxDrainIntervalMs: number
  outboxBatchSize: number
  outboxRetentionDays: number
  eventSubscriberTimeoutMs: number
  databaseBackoffMaxMs: number
  shutdownTimeoutMs: number
  ingestIntervalMs: number
  ingestEnabled: boolean
  newsSources: string[]
  newsIngestIntervalMs: number
  trendingIntervalMs: number
  liveSweepIntervalMs: number
  e2eeSweepIntervalMs: number
  liveMaxDurationMinutes: number
  scheduledPostsIntervalMs: number
  mediaRoot: string
  mediaCleanupMode: 'disabled' | 'dry-run' | 'delete'
  mediaCleanupIntervalMs: number
  mediaCleanupRetentionMs: number
  mediaCleanupActiveUploadGraceMs: number
  mediaCleanupBatchSize: number
  sessionExpiryIntervalMs: number
  sessionExpiryBatchSize: number
  mailTransport: 'disabled' | 'log' | 'smtp'
  mailProvisionerMode: 'disabled' | 'dry-run' | 'hestia' | 'hestia-api'
  mailDomain: string
  mailImapHost: string
  mailImapPort: number
  mailHestiaUser?: string
  mailHestiaApiUrl: string
  mailHestiaApiKey?: string
  mailHestiaApiSecret?: string
  mailHestiaApiCaPath?: string
  mailProvisionerCommandTimeoutMs: number
  /** A `leased` mail identity request / `sending` mail job is stale once its
   *  `updated_at` / `sending_at` stamp is older than this; the lease reaper
   *  revives it. Default 60 s = 2x the 30 s hard ceiling on a live attempt. */
  mailLeaseStaleAfterMs: number
  /** MariaDB the worker syncs `modula_mailboxes` auth rows into. */
  mailMysqlHost: string
  mailMysqlPort: number
  mailMysqlUser?: string
  mailMysqlPassword?: string
  mailMysqlDatabase: string
  mailDefaultQuotaBytes: number
  mailRequired: boolean
  mailFrom: string
  mailFromPersonalised: string
  smtpHost: string
  smtpPort: number
  smtpUser?: string
  smtpPassword?: string
  smtpUserPersonalised?: string
  smtpPasswordPersonalised?: string
  smtpSecure: boolean
  smtpRequireTls: boolean
  smtpTlsRejectUnauthorized: boolean
  /** version -> 32-byte key. Version 1 is "current"; version 0 is the previous key kept for rotation. */
  encryptionKeysByVersion: Map<number, Buffer>
  encryptionKeyIsEphemeral: boolean
  /** Mailbox credential keys (MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY); same version slots as above, separate key material. */
  mailboxCredentialKeysByVersion: Map<number, Buffer>
  mailboxCredentialKeyIsEphemeral: boolean
  ssrfAllowPrivateNetworks: boolean
  moduleRemoteFunctionsEnabled: boolean
  moduleCommunityExecutionEnabled: boolean
  moduleAllowUntrustedDevelopmentReleases: boolean
  moduleGithubSyncEnabled: boolean
}

function refuse(message: string): never {
  throw Object.assign(new Error(`Invalid Modula worker configuration: ${message}`), {code: 'INVALID_CONFIGURATION'})
}

function decodeBase64Key(label: string, value: string): Buffer {
  const buffer = Buffer.from(value, 'base64')
  if (buffer.length !== 32) {
    refuse(`${label} must decode from base64 to exactly 32 bytes (AES-256)`)
  }
  return buffer
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    refuse(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '))
  }
  const raw = parsed.data

  if (raw.MODULA_DATABASE_URL.includes('placeholder') || raw.MODULA_DATABASE_URL.includes('change-me')) {
    if (raw.NODE_ENV === 'production' || raw.MODULA_ENVIRONMENT === 'production' || raw.MODULA_ENVIRONMENT === 'preview') {
      refuse('placeholder database credentials are not allowed')
    }
  }

  const leaseRenewIntervalMs = raw.MODULA_WORKER_LEASE_RENEW_INTERVAL_MS ?? Math.max(1, Math.floor(raw.MODULA_WORKER_LEASE_DURATION_MS / 3))
  if (leaseRenewIntervalMs < 1_000) {
    refuse('MODULA_WORKER_LEASE_RENEW_INTERVAL_MS must be at least 1000')
  }
  if (leaseRenewIntervalMs * 2 > raw.MODULA_WORKER_LEASE_DURATION_MS) {
    refuse('MODULA_WORKER_LEASE_RENEW_INTERVAL_MS must be at most half of MODULA_WORKER_LEASE_DURATION_MS')
  }

  const environment = raw.MODULA_ENVIRONMENT
  if ((environment !== 'development' || raw.NODE_ENV === 'production') && raw.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES) {
    refuse('GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES is only valid in development')
  }
  if ((environment !== 'development' || raw.NODE_ENV === 'production') && raw.MODULA_ATPROTO_SSRF_ALLOW_PRIVATE_NETWORKS) {
    refuse('MODULA_ATPROTO_SSRF_ALLOW_PRIVATE_NETWORKS is only valid in development')
  }
  const mailTransport = raw.MODULA_MAIL_TRANSPORT ?? (environment === 'production' ? 'smtp' : 'disabled')
  const mediaRoot = raw.MODULA_MEDIA_ROOT
    ?? (raw.NODE_ENV === 'test' ? '/tmp/modula-greenfield-test-media'
      : environment === 'development' ? '.data/greenfield-media'
        : '/var/lib/modula/greenfield-media')
  const mailProvisionerMode = raw.MODULA_MAIL_PROVISIONER_MODE ?? (environment === 'production' ? 'disabled' : 'dry-run')
  const mailRequired = raw.MODULA_MAIL_REQUIRED === true || environment === 'production'
  const smtpPort = raw.MODULA_SMTP_PORT ?? 587
  const smtpSecure = raw.MODULA_SMTP_SECURE ?? smtpPort === 465
  if (mailRequired && mailTransport !== 'smtp') {
    refuse('MODULA_MAIL_TRANSPORT=smtp is required when mail is required')
  }
  if (mailTransport === 'smtp') {
    if (!raw.MODULA_MAIL_FROM) refuse('MODULA_MAIL_FROM is required when MODULA_MAIL_TRANSPORT=smtp')
    if (!raw.MODULA_SMTP_USER || !raw.MODULA_SMTP_PASSWORD) {
      refuse('MODULA_SMTP_USER and MODULA_SMTP_PASSWORD are required for authenticated SMTP relay delivery')
    }
    if (Boolean(raw.MODULA_SMTP_USER_PERSONALISED) !== Boolean(raw.MODULA_SMTP_PASSWORD_PERSONALISED)) {
      refuse('MODULA_SMTP_USER_PERSONALISED and MODULA_SMTP_PASSWORD_PERSONALISED must be set together')
    }
  }
  if (mailProvisionerMode === 'hestia' && !raw.MODULA_MAIL_HESTIA_USER) {
    refuse('MODULA_MAIL_HESTIA_USER is required when MODULA_MAIL_PROVISIONER_MODE=hestia')
  }
  if (mailProvisionerMode === 'hestia-api') {
    if (!raw.MODULA_MAIL_HESTIA_USER) {
      refuse('MODULA_MAIL_HESTIA_USER is required when MODULA_MAIL_PROVISIONER_MODE=hestia-api')
    }
    if (!raw.MODULA_MAIL_HESTIA_API_KEY) {
      refuse('MODULA_MAIL_HESTIA_API_KEY is required when MODULA_MAIL_PROVISIONER_MODE=hestia-api')
    }
    if (!raw.MODULA_MAIL_HESTIA_API_SECRET) {
      refuse('MODULA_MAIL_HESTIA_API_SECRET is required when MODULA_MAIL_PROVISIONER_MODE=hestia-api')
    }
  }
  if (Boolean(raw.MODULA_MAIL_MYSQL_USER) !== Boolean(raw.MODULA_MAIL_MYSQL_PASSWORD)) {
    refuse('MODULA_MAIL_MYSQL_USER and MODULA_MAIL_MYSQL_PASSWORD must be set together (or neither, to leave the MySQL auth sync unconfigured)')
  }
  const isEphemeralEligible = environment === 'development' || raw.NODE_ENV === 'test'
  const encryptionKeysByVersion = new Map<number, Buffer>()
  let isEphemeral = false

  if (raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY) {
    encryptionKeysByVersion.set(1, decodeBase64Key('MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY', raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY))
    if (raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS) {
      encryptionKeysByVersion.set(
        0,
        decodeBase64Key('MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS', raw.MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY_PREVIOUS),
      )
    }
  } else if (isEphemeralEligible) {
    // Ephemeral dev-only key. AT publish jobs that need to decrypt a real session
    // will simply fail with OAUTH_SESSION_UNAVAILABLE rather than crash the worker —
    // Modula posts must never be blocked on AT Protocol configuration.
    encryptionKeysByVersion.set(1, Buffer.alloc(32, 7))
    isEphemeral = true
  } else {
    refuse('MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY is required outside development/test (base64-encoded 32 bytes)')
  }

  // Mailbox credential key: same pattern as the ATProto key above (current
  // version 1, previous version 0). Worker-only — the API never loads it.
  // Ephemeral in development/test, so tests and local runs work without a
  // real key; production refuses to start without one.
  const mailboxCredentialKeysByVersion = new Map<number, Buffer>()
  let mailboxCredentialKeyIsEphemeral = false
  if (raw.MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY) {
    mailboxCredentialKeysByVersion.set(1, decodeBase64Key('MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY', raw.MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY))
    if (raw.MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS) {
      mailboxCredentialKeysByVersion.set(
        0,
        decodeBase64Key('MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', raw.MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS),
      )
    }
  } else if (isEphemeralEligible) {
    mailboxCredentialKeysByVersion.set(1, Buffer.alloc(32, 7))
    mailboxCredentialKeyIsEphemeral = true
  } else {
    refuse('MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY is required outside development/test (base64-encoded 32 bytes)')
  }

  return {
    nodeEnv: raw.NODE_ENV,
    environment,
    workerId: raw.MODULA_WORKER_ID,
    logLevel: raw.MODULA_LOG_LEVEL,
    databaseUrl: raw.MODULA_DATABASE_URL,
    pollIntervalMs: raw.MODULA_WORKER_POLL_INTERVAL_MS,
    emptyPollBackoffMs: raw.MODULA_WORKER_EMPTY_POLL_BACKOFF_MS,
    leaseDurationMs: raw.MODULA_WORKER_LEASE_DURATION_MS,
    leaseReapIntervalMs: raw.MODULA_WORKER_LEASE_REAP_INTERVAL_MS,
    leaseRenewIntervalMs,
    heartbeatIntervalMs: raw.MODULA_WORKER_HEARTBEAT_INTERVAL_MS,
    outboxDrainIntervalMs: raw.MODULA_WORKER_OUTBOX_DRAIN_INTERVAL_MS,
    outboxBatchSize: raw.MODULA_WORKER_OUTBOX_BATCH_SIZE,
    outboxRetentionDays: raw.MODULA_WORKER_OUTBOX_RETENTION_DAYS,
    eventSubscriberTimeoutMs: raw.MODULA_WORKER_EVENT_SUBSCRIBER_TIMEOUT_MS,
    databaseBackoffMaxMs: raw.MODULA_WORKER_DATABASE_BACKOFF_MAX_MS,
    shutdownTimeoutMs: raw.MODULA_WORKER_SHUTDOWN_TIMEOUT_MS,
    ingestIntervalMs: raw.MODULA_WORKER_INGEST_INTERVAL_MS,
    ingestEnabled: Boolean(raw.MODULA_WORKER_INGEST_ENABLED),
    newsSources: parseNewsSources(raw.MODULA_NEWS_SOURCES),
    newsIngestIntervalMs: raw.MODULA_WORKER_NEWS_INGEST_INTERVAL_MS,
    trendingIntervalMs: raw.MODULA_WORKER_TRENDING_INTERVAL_MS,
    liveSweepIntervalMs: raw.MODULA_WORKER_LIVE_SWEEP_INTERVAL_MS,
    e2eeSweepIntervalMs: raw.MODULA_WORKER_E2EE_SWEEP_INTERVAL_MS,
    liveMaxDurationMinutes: raw.MODULA_WORKER_LIVE_MAX_DURATION_MINUTES,
    scheduledPostsIntervalMs: raw.MODULA_WORKER_SCHEDULED_POSTS_INTERVAL_MS,
    mediaRoot: resolve(mediaRoot),
    mediaCleanupMode: raw.MODULA_WORKER_MEDIA_CLEANUP_MODE,
    mediaCleanupIntervalMs: raw.MODULA_WORKER_MEDIA_CLEANUP_INTERVAL_MS,
    mediaCleanupRetentionMs: raw.MODULA_WORKER_MEDIA_CLEANUP_RETENTION_MS,
    mediaCleanupActiveUploadGraceMs: raw.MODULA_WORKER_MEDIA_CLEANUP_ACTIVE_UPLOAD_GRACE_MS,
    mediaCleanupBatchSize: raw.MODULA_WORKER_MEDIA_CLEANUP_BATCH_SIZE,
    sessionExpiryIntervalMs: raw.MODULA_WORKER_SESSION_EXPIRY_INTERVAL_MS,
    sessionExpiryBatchSize: raw.MODULA_WORKER_SESSION_EXPIRY_BATCH_SIZE,
    mailTransport,
    mailProvisionerMode,
    mailDomain: raw.MODULA_MAIL_DOMAIN,
    mailImapHost: raw.MODULA_MAIL_IMAP_HOST,
    mailImapPort: raw.MODULA_MAIL_IMAP_PORT,
    mailHestiaUser: raw.MODULA_MAIL_HESTIA_USER,
    mailHestiaApiUrl: raw.MODULA_MAIL_HESTIA_API_URL,
    mailHestiaApiKey: raw.MODULA_MAIL_HESTIA_API_KEY,
    mailHestiaApiSecret: raw.MODULA_MAIL_HESTIA_API_SECRET,
    mailHestiaApiCaPath: raw.MODULA_MAIL_HESTIA_API_CA_PATH,
    mailProvisionerCommandTimeoutMs: raw.MODULA_MAIL_PROVISIONER_COMMAND_TIMEOUT_MS,
    mailLeaseStaleAfterMs: raw.MODULA_MAIL_LEASE_STALE_AFTER_MS,
    mailMysqlHost: raw.MODULA_MAIL_MYSQL_HOST,
    mailMysqlPort: raw.MODULA_MAIL_MYSQL_PORT,
    mailMysqlUser: raw.MODULA_MAIL_MYSQL_USER,
    mailMysqlPassword: raw.MODULA_MAIL_MYSQL_PASSWORD,
    mailMysqlDatabase: raw.MODULA_MAIL_MYSQL_DATABASE,
    mailDefaultQuotaBytes: raw.MODULA_MAIL_DEFAULT_QUOTA_BYTES,
    mailRequired,
    mailFrom: raw.MODULA_MAIL_FROM ?? 'Modula <no-reply@modula.digital>',
    mailFromPersonalised: raw.MODULA_MAIL_FROM_PERSONALISED ?? raw.MODULA_MAIL_FROM ?? 'Modula <no-reply@modula.digital>',
    smtpHost: raw.MODULA_SMTP_HOST,
    smtpPort,
    smtpUser: raw.MODULA_SMTP_USER,
    smtpPassword: raw.MODULA_SMTP_PASSWORD,
    smtpUserPersonalised: raw.MODULA_SMTP_USER_PERSONALISED ?? raw.MODULA_SMTP_USER,
    smtpPasswordPersonalised: raw.MODULA_SMTP_PASSWORD_PERSONALISED ?? raw.MODULA_SMTP_PASSWORD,
    smtpSecure,
    smtpRequireTls: raw.MODULA_SMTP_REQUIRE_TLS !== false,
    smtpTlsRejectUnauthorized: raw.MODULA_SMTP_TLS_REJECT_UNAUTHORIZED !== false,
    encryptionKeysByVersion,
    encryptionKeyIsEphemeral: isEphemeral,
    mailboxCredentialKeysByVersion,
    mailboxCredentialKeyIsEphemeral,
    ssrfAllowPrivateNetworks: Boolean(raw.MODULA_ATPROTO_SSRF_ALLOW_PRIVATE_NETWORKS),
    moduleRemoteFunctionsEnabled: Boolean(raw.GREENFIELD_MODULE_REMOTE_FUNCTIONS_ENABLED),
    moduleCommunityExecutionEnabled: Boolean(raw.GREENFIELD_MODULE_COMMUNITY_EXECUTION_ENABLED),
    moduleAllowUntrustedDevelopmentReleases: Boolean(raw.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES),
    moduleGithubSyncEnabled: Boolean(raw.GREENFIELD_MODULE_GITHUB_SYNC_ENABLED),
  }
}
