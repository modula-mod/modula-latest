import {randomUUID} from 'node:crypto'
import {createPool, type PoolOptions} from 'mysql2/promise'
import {sql, type Transaction} from 'kysely'
import type {WorkerConfig} from '../config.js'
import type {Database, ModulaWorkerDb} from '../database.js'
import {PermanentJobError, TransientJobError} from '../jobs/errors.js'
import {decryptMailboxSecret, zeroBuffer} from './credential-crypto.js'
import {quotaBytesToMiB} from './hestia-api.js'
import {sha512Crypt} from './sha512-crypt.js'

// MySQL auth-row sync for per-user mailboxes.
//
// The defect (muse mailbox proof, 2026-12-01): Exim and Dovecot both
// authenticate against the host MariaDB table
// `andrei_modula_core.modula_mailboxes`, but neither Hestia nor the worker
// ever wrote a row there — so a freshly provisioned (or rotated) mailbox
// could not SMTP/IMAP-authenticate until an operator inserted the row by
// hand. The provisioner and rotation now enqueue a
// `mail.identity.sync-mysql-auth` job (this module) that writes the row.
//
// What the row carries, verified against the live configs and the live muse
// row — not assumed:
//   - Exim `plain_server`/`login_server` compare `plaintext_password`
//     literally; Dovecot `password_query` selects `plaintext_password as
//     password` with `default_pass_scheme = PLAIN`. The plaintext column is
//     the live auth credential for both.
//   - `password` is NOT NULL and is read by no live config today — but the
//     only existing live row carries a real `{SHA512-CRYPT}$6$...` hash
//     there (operator recovery), so the worker writes a real hash of the
//     same secret in the same Dovecot scheme-prefix format, instead of a
//     placeholder. If any consumer ever switches to the hash column, the
//     row is already valid.
//   - `provider` is the table's enum ('mailcow','hestia','manual'): the
//     worker writes 'hestia' for rows it provisions, whichever Hestia
//     adapter did the provisioning ('hestia-api' is not an enum value).
//   - `username` is the local part and `user_id` stays NULL, matching the
//     operator-written muse row. `quota`/`quota_mb` use the same
//     bytes→MiB conversion Hestia provisioning uses, so Dovecot's quota
//     agrees with Hestia's. `used_quota` is set on INSERT only and never
//     reset by a later sync (a rotation must not zero real usage).
//
// Connectivity: the worker reaches MariaDB at the Docker bridge gateway
// (MODULA_MAIL_MYSQL_HOST, default 172.21.0.1). MariaDB binds 127.0.0.1
// only today, so the deploy must add the bridge address to `bind-address`
// and grant a MySQL user for the worker — see the PR body; this module
// changes no production MariaDB configuration itself. The link stays
// inside the host/bridge network; MariaDB has no TLS configured there.
//
// The plaintext is held only in a Buffer the caller zeroes after the
// upsert; it is never logged, never placed in a job payload, and never
// appears in an error message (MySQL errors are redacted the same way
// the provisioner redacts provider errors).

export const MAIL_MYSQL_AUTH_SYNC_JOB_TYPE = 'mail.identity.sync-mysql-auth'
export const MAIL_MYSQL_AUTH_SYNC_MAX_ATTEMPTS = 5

/** One row of `modula_mailboxes`, as the worker writes it. */
export type MailboxAuthRow = {
  email: string
  localPart: string
  domain: string
  /** Dovecot scheme-prefixed hash: `{SHA512-CRYPT}$6$<salt>$<hash>`. */
  passwordHash: string
  plaintextPassword: string
  quotaMb: number
}

/**
 * Build the auth row for an identity from the live mailbox secret.
 * Pure (no I/O) so the mapping is unit-testable without MySQL.
 */
export function buildMailboxAuthRow(
  identity: {local_part: string; domain: string; address: string; quota_bytes: number | null},
  secret: string,
): MailboxAuthRow {
  return {
    email: identity.address,
    localPart: identity.local_part,
    domain: identity.domain,
    passwordHash: `{SHA512-CRYPT}${sha512Crypt(secret)}`,
    plaintextPassword: secret,
    quotaMb: quotaBytesToMiB(identity.quota_bytes ?? 1_073_741_824),
  }
}

/**
 * INSERT-or-update by the `email` unique key. `used_quota` and `user_id`
 * are INSERT-only on purpose (see the module comment): a rotation must
 * not reset real usage. `VALUES()` is the MariaDB-compatible upsert
 * reference; the host runs MariaDB, not MySQL 8.
 */
export const MAILBOX_AUTH_UPSERT_SQL =
  'INSERT INTO modula_mailboxes ' +
  '(user_id, username, email, local_part, domain, `password`, plaintext_password, provider, quota, quota_mb, status, used_quota, active) ' +
  "VALUES (NULL, ?, ?, ?, ?, ?, ?, 'hestia', ?, ?, 'active', 0, 1) " +
  'ON DUPLICATE KEY UPDATE ' +
  'username = VALUES(username), ' +
  'local_part = VALUES(local_part), ' +
  'domain = VALUES(domain), ' +
  '`password` = VALUES(`password`), ' +
  'plaintext_password = VALUES(plaintext_password), ' +
  'provider = VALUES(provider), ' +
  'quota = VALUES(quota), ' +
  'quota_mb = VALUES(quota_mb), ' +
  'status = VALUES(status), ' +
  'active = VALUES(active)'

export function mailboxAuthUpsertParams(row: MailboxAuthRow): unknown[] {
  return [
    row.localPart,
    row.email,
    row.localPart,
    row.domain,
    row.passwordHash,
    row.plaintextPassword,
    row.quotaMb,
    row.quotaMb,
  ]
}

/** Minimal pool surface the store needs — the seam the tests fake. */
export type MailboxAuthPool = {
  execute(sqlText: string, params: unknown[]): Promise<unknown>
  end(): Promise<void>
}

export type MailboxAuthPoolFactory = (options: PoolOptions) => MailboxAuthPool

export type MailboxAuthStore = {
  upsertRow(row: MailboxAuthRow): Promise<void>
}

/**
 * The real store: one short-lived mysql2 pool per upsert (provision and
 * rotation are rare), closed in `finally`. `multipleStatements` stays off.
 */
export class MysqlMailboxAuthStore implements MailboxAuthStore {
  constructor(
    private readonly options: PoolOptions,
    private readonly createPoolFn: MailboxAuthPoolFactory = options => createPool(options) as MailboxAuthPool,
  ) {}

  async upsertRow(row: MailboxAuthRow): Promise<void> {
    const pool = this.createPoolFn({
      ...this.options,
      connectionLimit: 1,
      connectTimeout: 10_000,
      multipleStatements: false,
    })
    try {
      await pool.execute(MAILBOX_AUTH_UPSERT_SQL, mailboxAuthUpsertParams(row))
    } finally {
      await pool.end()
    }
  }
}

function createStoreFromConfig(config: WorkerConfig): MailboxAuthStore {
  if (!config.mailMysqlUser || !config.mailMysqlPassword) {
    throw new PermanentJobError(
      'MAIL_MYSQL_AUTH_SYNC_NOT_CONFIGURED',
      'MySQL auth sync is not configured: MODULA_MAIL_MYSQL_USER and MODULA_MAIL_MYSQL_PASSWORD must both be set',
    )
  }
  return new MysqlMailboxAuthStore({
    host: config.mailMysqlHost,
    port: config.mailMysqlPort,
    user: config.mailMysqlUser,
    password: config.mailMysqlPassword,
    database: config.mailMysqlDatabase,
  })
}

/**
 * Enqueue one `mail.identity.sync-mysql-auth` job per identity at a time
 * (same WHERE NOT EXISTS guard as the rotate-repair enqueue in
 * `mail/handler.ts`). Call inside the provision/rotation transaction so
 * the job is durable exactly when the credential is. No-op for dry-run
 * (and disabled) provisioning: a dry-run provisions no real provider
 * account, so there is no auth row to sync.
 */
export async function enqueueMailboxAuthSync(
  db: ModulaWorkerDb | Transaction<Database>,
  config: WorkerConfig,
  mailIdentityId: string,
): Promise<void> {
  if (config.mailProvisionerMode !== 'hestia' && config.mailProvisionerMode !== 'hestia-api') return
  const now = new Date()
  const jobId = `job-mail-mysql-auth-sync-${randomUUID()}`
  await sql`
    INSERT INTO background_jobs (id, job_type, payload, status, action, trace_id, priority, available_at, attempt_count, maximum_attempts, created_at, updated_at)
    SELECT ${jobId}, ${MAIL_MYSQL_AUTH_SYNC_JOB_TYPE}, ${JSON.stringify({mailIdentityId})}::jsonb,
      'QUEUED', ${MAIL_MYSQL_AUTH_SYNC_JOB_TYPE}, ${mailIdentityId}, 5, ${now}, 0, ${MAIL_MYSQL_AUTH_SYNC_MAX_ATTEMPTS}, ${now}, ${now}
    WHERE NOT EXISTS (
      SELECT 1 FROM background_jobs
      WHERE job_type = ${MAIL_MYSQL_AUTH_SYNC_JOB_TYPE}
        AND payload->>'mailIdentityId' = ${mailIdentityId}
        AND status IN ('QUEUED', 'RETRYING', 'LEASED', 'RUNNING')
    )
  `.execute(db)
}

function redactedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/[A-Za-z0-9_-]{16,}/g, '[redacted]')
}

/**
 * `mail.identity.sync-mysql-auth`: resolve the identity, decrypt the live
 * credential in memory, and upsert the `modula_mailboxes` row. Payload
 * carries the identity id only — never an address or a secret.
 *
 * Failure classification: a missing/inactive identity, a missing
 * credential, or an unconfigured MySQL is permanent (retrying cannot
 * help); a MySQL connection/query failure is transient and follows the
 * runner's retry schedule, so a deploy that lands before the
 * bind-address/grant prerequisite still heals itself once the operator
 * applies it. The upsert is idempotent, so a retried job is safe.
 */
export async function syncMailboxAuthRow(
  db: ModulaWorkerDb,
  config: WorkerConfig,
  mailIdentityId: string,
  storeOverride?: MailboxAuthStore,
): Promise<void> {
  const store = storeOverride ?? createStoreFromConfig(config)
  const identity = await db
    .selectFrom('greenfield_mail_identities')
    .selectAll()
    .where('mail_identity_id', '=', mailIdentityId)
    .executeTakeFirst()
  if (!identity) throw new PermanentJobError('MAIL_IDENTITY_NOT_FOUND', 'Mail identity not found')
  if (identity.state !== 'active') throw new PermanentJobError('MAIL_IDENTITY_NOT_ACTIVE', 'Active mail identity not found')
  const credential = await db
    .selectFrom('greenfield_mailbox_credentials')
    .select(['credential_id', 'encrypted_secret', 'encryption_key_version'])
    .where('mail_identity_id', '=', mailIdentityId)
    .where('credential_kind', '=', 'imap_smtp_password')
    .where('revoked_at', 'is', null)
    .executeTakeFirst()
  if (!credential || !credential.encrypted_secret || credential.encryption_key_version === null) {
    throw new PermanentJobError('MAILBOX_CREDENTIAL_UNAVAILABLE', 'No encrypted mailbox credential stored for this identity')
  }
  const storedVersion = Number(credential.encryption_key_version)
  if (!Number.isInteger(storedVersion)) {
    throw new PermanentJobError('MAILBOX_CREDENTIAL_UNAVAILABLE', 'Stored mailbox credential has an invalid encryption key version')
  }
  let plaintext: Buffer | null = null
  try {
    plaintext = decryptMailboxSecret(config.mailboxCredentialKeysByVersion, credential.encrypted_secret, storedVersion)
    const row = buildMailboxAuthRow(identity, plaintext.toString('utf8'))
    try {
      await store.upsertRow(row)
    } catch (error) {
      throw new TransientJobError('MAIL_MYSQL_AUTH_SYNC_FAILURE', redactedError(error))
    }
    const now = new Date()
    await db
      .insertInto('greenfield_mail_identity_events')
      .values({
        event_id: `mail-event-${randomUUID()}`,
        mail_identity_id: mailIdentityId,
        account_id: identity.account_id,
        event_type: 'mail_identity.mysql_auth_synced',
        actor_account_id: null,
        service_actor: 'modula-mail-provisioner',
        metadata: sql<unknown>`${JSON.stringify({provider: 'hestia'})}::jsonb`,
        created_at: now,
      })
      .execute()
  } finally {
    if (plaintext) zeroBuffer(plaintext)
  }
}

export async function handleMailIdentitySyncMysqlAuth(db: ModulaWorkerDb, config: WorkerConfig, payload: unknown): Promise<void> {
  const mailIdentityId = (payload as {mailIdentityId?: unknown} | null)?.mailIdentityId
  if (typeof mailIdentityId !== 'string' || !mailIdentityId) {
    throw new PermanentJobError('VALIDATION_FAILED', 'mail identity payload missing mailIdentityId')
  }
  await syncMailboxAuthRow(db, config, mailIdentityId)
}
