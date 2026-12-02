import {createHash, randomBytes} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {sql, type Transaction} from 'kysely'
import type {WorkerConfig} from '../config.js'
import type {Database, ModulaWorkerDb} from '../database.js'
import {PermanentJobError, TransientJobError} from '../jobs/errors.js'
import {
  encryptMailboxSecret,
  MailboxCredentialUnavailableError,
  reencryptMailboxSecret,
} from './credential-crypto.js'
import {enqueueMailboxAuthSync} from './mailbox-auth-sync.js'
import {HestiaApiMailProviderAdapter} from './hestia-api.js'

const execFileAsync = promisify(execFile)

type MailIdentityPayload = {
  requestId?: unknown
  mailIdentityId?: unknown
}

export type ProviderOperationResult = {
  providerReference: string
  quotaBytes?: number | null
  storageUsedBytes?: number | null
}

export type ProviderProvisionInput = {
  localPart: string
  domain: string
  address: string
  secret: string
}

export type ProviderForwardInput = {
  localPart: string
  domain: string
  address: string
  enabled: boolean
  destination: string | null
  keepLocalCopy: boolean
}

export type MailProviderAdapter = {
  providerId: string
  health(): Promise<{status: 'healthy' | 'disabled'; provider: string}>
  availability(input: {localPart: string; domain: string; address: string}): Promise<{available: boolean; reason: string | null}>
  provision(input: ProviderProvisionInput): Promise<ProviderOperationResult>
  adopt(input: {localPart: string; domain: string; address: string; providerReference: string}): Promise<ProviderOperationResult>
  suspend(input: {localPart: string; domain: string; address: string}): Promise<ProviderOperationResult>
  resume(input: {localPart: string; domain: string; address: string}): Promise<ProviderOperationResult>
  forward(input: ProviderForwardInput): Promise<ProviderOperationResult>
  release(input: {localPart: string; domain: string; address: string}): Promise<ProviderOperationResult>
  /**
   * Set the mailbox password on an existing provider account. Optional:
   * only adapters backed by a provider that can change a password
   * implement it (Hestia API, dry-run). The legacy CLI adapter does not —
   * rotation on it fails closed with MAIL_PROVIDER_ROTATION_UNSUPPORTED.
   */
  changePassword?(input: ProviderProvisionInput): Promise<ProviderOperationResult>
}

export async function handleMailIdentityProvision(db: ModulaWorkerDb, config: WorkerConfig, payload: unknown): Promise<void> {
  await new ModulaMailProvisioner(db, config).provision(parseRequestId(payload))
}

export async function handleMailIdentityForward(db: ModulaWorkerDb, config: WorkerConfig, payload: unknown): Promise<void> {
  await new ModulaMailProvisioner(db, config).forward(parseRequestId(payload))
}

/** `mail.identity.rotate-credential`: rotate the mailbox password (DESIGN.md §1). Payload carries ids only. */
export async function handleMailIdentityRotateCredential(db: ModulaWorkerDb, config: WorkerConfig, payload: unknown): Promise<void> {
  await new ModulaMailProvisioner(db, config).rotateCredential(parseMailIdentityId(payload))
}

/** `mail.identity.rotate-credential-key`: re-encrypt under the current env key (DESIGN.md §5). Payload carries ids only. */
export async function handleMailIdentityRotateCredentialKey(db: ModulaWorkerDb, config: WorkerConfig, payload: unknown): Promise<void> {
  await new ModulaMailProvisioner(db, config).reencryptCredential(parseMailIdentityId(payload))
}

export class ModulaMailProvisioner {
  private readonly adapter: MailProviderAdapter

  constructor(
    private readonly db: ModulaWorkerDb,
    private readonly config: WorkerConfig,
    /**
     * Test-only seam: inject a fake provider adapter instead of the one
     * `config.mailProvisionerMode` selects. Production construction never
     * passes this — the adapter always comes from the config.
     */
    overrides?: {adapter?: MailProviderAdapter},
  ) {
    this.adapter = overrides?.adapter ?? createAdapter(config)
  }

  async health(): Promise<{status: 'healthy' | 'disabled'; provider: string}> {
    return this.adapter.health()
  }

  async availability(localPart: string): Promise<{available: boolean; reason: string | null}> {
    const address = `${localPart}@${this.config.mailDomain}`
    const existing = await this.db
      .selectFrom('greenfield_mail_identities')
      .select('mail_identity_id')
      .where('address', '=', address)
      .where('released_at', 'is', null)
      .executeTakeFirst()
    if (existing) return {available: false, reason: 'already_allocated'}
    return this.adapter.availability({localPart, domain: this.config.mailDomain, address})
  }

  async provision(requestId: string): Promise<void> {
    if (this.config.mailProvisionerMode === 'disabled') {
      throw new PermanentJobError('MAIL_PROVISIONER_DISABLED', 'Modula Mail provisioner is disabled')
    }
    const request = await this.claimRequest(requestId, 'provision')
    if (!request) return
    const identity = await this.db
      .selectFrom('greenfield_mail_identities')
      .selectAll()
      .where('mail_identity_id', '=', request.mail_identity_id)
      .executeTakeFirst()
    if (!identity) throw new PermanentJobError('MAIL_IDENTITY_NOT_FOUND', 'Mail identity not found')
    if (identity.state === 'active' && identity.provider_reference) {
      await this.completeRequest(requestId, identity.mail_identity_id, identity.account_id, 'mail_identity.provision_idempotent', {
        providerReference: identity.provider_reference,
      }, {enqueueMysqlAuthSync: true})
      return
    }

    const secret = generateMailboxSecret()
    let result: ProviderOperationResult
    try {
      result = await this.adapter.provision({
        localPart: identity.local_part,
        domain: identity.domain,
        address: identity.address,
        secret,
      })
    } catch (error) {
      await this.failRequest(requestId, identity.mail_identity_id, identity.account_id, 'MAIL_PROVIDER_FAILURE', redactedError(error))
      throw new TransientJobError('MAIL_PROVIDER_FAILURE', redactedError(error))
    }

    const now = new Date()
    const secretHash = hashSecret(secret)
    // DESIGN.md §1/§5: encrypt the generated secret at provision time and
    // store the ciphertext with its key version. The plaintext is never
    // logged, never returned, and never placed in a job payload; it leaves
    // scope with this call.
    const encrypted = encryptMailboxSecret(this.config.mailboxCredentialKeysByVersion, secret)
    await this.db.transaction().execute(async trx => {
      await storeEncryptedCredential(trx, identity, secretHash, encrypted.ciphertext, String(encrypted.keyVersion), now, null)
      await trx
        .updateTable('greenfield_mail_identities')
        .set({
          state: 'active',
          provider: this.adapter.providerId,
          provider_reference: result.providerReference,
          provisioned_at: now,
          activated_at: now,
          quota_bytes: result.quotaBytes ?? identity.quota_bytes ?? this.config.mailDefaultQuotaBytes,
          storage_used_bytes: result.storageUsedBytes ?? identity.storage_used_bytes ?? 0,
          last_error_code: null,
          last_error_message: null,
          failed_at: null,
          updated_at: now,
        })
        .where('mail_identity_id', '=', identity.mail_identity_id)
        .execute()
      await trx
        .updateTable('greenfield_mail_identity_requests')
        .set({state: 'completed', completed_at: now, updated_at: now, last_error_code: null, last_error_message: null})
        .where('request_id', '=', requestId)
        .execute()
      await insertEvent(trx, {
        mailIdentityId: identity.mail_identity_id,
        accountId: identity.account_id,
        eventType: 'mail_identity.provisioned',
        serviceActor: 'modula-mail-provisioner',
        metadata: {provider: this.adapter.providerId, providerReference: result.providerReference},
        createdAt: now,
      })
      // The mailbox cannot SMTP/IMAP-authenticate until its
      // `modula_mailboxes` row exists (mailbox-auth-sync.ts). Enqueue the
      // sync in the same transaction as the credential, so the job is
      // durable exactly when the provision is.
      await enqueueMailboxAuthSync(trx, this.config, identity.mail_identity_id)
    })
  }

  async adopt(_requestId: string): Promise<void> {
    throw new PermanentJobError('MAIL_ADOPTION_API_ONLY', 'Mail adoption is recorded by the Greenfield admin API')
  }

  async suspend(requestId: string): Promise<void> {
    await this.completeUnsupportedProviderRequest(requestId, 'suspend', 'mail_identity.suspend_recorded')
  }

  async resume(requestId: string): Promise<void> {
    await this.completeUnsupportedProviderRequest(requestId, 'resume', 'mail_identity.resume_recorded')
  }

  async forward(requestId: string): Promise<void> {
    if (this.config.mailProvisionerMode === 'disabled') {
      throw new PermanentJobError('MAIL_PROVISIONER_DISABLED', 'Modula Mail provisioner is disabled')
    }
    const request = await this.claimRequest(requestId, 'forward')
    if (!request) return
    const identity = await this.db
      .selectFrom('greenfield_mail_identities')
      .selectAll()
      .where('mail_identity_id', '=', request.mail_identity_id)
      .executeTakeFirst()
    if (!identity || identity.state !== 'active') throw new PermanentJobError('MAIL_IDENTITY_NOT_ACTIVE', 'Active mail identity not found')
    const payload = request.payload as {enabled?: unknown; destination?: unknown; keepLocalCopy?: unknown}
    try {
      await this.adapter.forward({
        localPart: identity.local_part,
        domain: identity.domain,
        address: identity.address,
        enabled: Boolean(payload.enabled),
        destination: typeof payload.destination === 'string' ? payload.destination : null,
        keepLocalCopy: payload.keepLocalCopy !== false,
      })
    } catch (error) {
      await this.failRequest(requestId, identity.mail_identity_id, identity.account_id, 'MAIL_PROVIDER_FAILURE', redactedError(error))
      throw new TransientJobError('MAIL_PROVIDER_FAILURE', redactedError(error))
    }
    await this.completeRequest(requestId, identity.mail_identity_id, identity.account_id, 'mail_identity.forwarding_applied', {
      enabled: Boolean(payload.enabled),
      destinationConfigured: typeof payload.destination === 'string' && payload.destination.length > 0,
      keepLocalCopy: payload.keepLocalCopy !== false,
    })
  }

  async release(requestId: string): Promise<void> {
    await this.completeUnsupportedProviderRequest(requestId, 'release', 'mail_identity.release_recorded')
  }

  /**
   * Rotate the mailbox password (DESIGN.md §1): generate a new secret, set
   * it on the provider, then store it encrypted. The only recovery for an
   * identity whose credential was never stored encrypted.
   *
   * Provider first, database second: if the database write fails, the next
   * retry generates another secret and sets it again, so the stored
   * credential can never disagree with the provider password. A rotation
   * failure never takes the identity offline — the old password still
   * works, so only the last-error fields are recorded, never state 'failed'.
   */
  async rotateCredential(mailIdentityId: string): Promise<void> {
    if (this.config.mailProvisionerMode === 'disabled') {
      throw new PermanentJobError('MAIL_PROVISIONER_DISABLED', 'Modula Mail provisioner is disabled')
    }
    const identity = await this.db
      .selectFrom('greenfield_mail_identities')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .executeTakeFirst()
    if (!identity) throw new PermanentJobError('MAIL_IDENTITY_NOT_FOUND', 'Mail identity not found')
    if (identity.state !== 'active') throw new PermanentJobError('MAIL_IDENTITY_NOT_ACTIVE', 'Active mail identity not found')
    if (!this.adapter.changePassword) {
      throw new PermanentJobError(
        'MAIL_PROVIDER_ROTATION_UNSUPPORTED',
        'Mail provider adapter does not support credential rotation',
      )
    }
    const secret = generateMailboxSecret()
    try {
      await this.adapter.changePassword({
        localPart: identity.local_part,
        domain: identity.domain,
        address: identity.address,
        secret,
      })
    } catch (error) {
      await this.failRotation(mailIdentityId, identity.account_id, 'MAIL_PROVIDER_FAILURE', redactedError(error))
      throw new TransientJobError('MAIL_PROVIDER_FAILURE', redactedError(error))
    }
    const now = new Date()
    const secretHash = hashSecret(secret)
    const encrypted = encryptMailboxSecret(this.config.mailboxCredentialKeysByVersion, secret)
    await this.db.transaction().execute(async trx => {
      await storeEncryptedCredential(trx, identity, secretHash, encrypted.ciphertext, String(encrypted.keyVersion), now, now)
      await trx
        .updateTable('greenfield_mail_identities')
        .set({last_error_code: null, last_error_message: null, updated_at: now})
        .where('mail_identity_id', '=', mailIdentityId)
        .execute()
      await insertEvent(trx, {
        mailIdentityId,
        accountId: identity.account_id,
        eventType: 'mail_identity.credential_rotated',
        serviceActor: 'modula-mail-provisioner',
        metadata: {provider: this.adapter.providerId, encryptionKeyVersion: String(encrypted.keyVersion)},
        createdAt: now,
      })
      // The new password is live at the provider but Exim/Dovecot read
      // the MySQL row: sync it, in the same transaction as the new
      // credential, or the mailbox keeps authenticating with the old
      // password until the next rotation.
      await enqueueMailboxAuthSync(trx, this.config, mailIdentityId)
    })
  }

  /**
   * Re-encrypt the live credential under the current env key (DESIGN.md §5).
   * Key rotation only — the mailbox password itself does not change, and the
   * provider is never contacted. A credential that cannot be decrypted with
   * any configured key is permanent: retrying cannot help until the operator
   * restores the previous key.
   */
  async reencryptCredential(mailIdentityId: string): Promise<void> {
    const identity = await this.db
      .selectFrom('greenfield_mail_identities')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .executeTakeFirst()
    if (!identity) throw new PermanentJobError('MAIL_IDENTITY_NOT_FOUND', 'Mail identity not found')
    const credential = await this.db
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
    let reencrypted
    try {
      reencrypted = reencryptMailboxSecret(this.config.mailboxCredentialKeysByVersion, credential.encrypted_secret, storedVersion)
    } catch (error) {
      if (error instanceof MailboxCredentialUnavailableError) {
        throw new PermanentJobError('MAILBOX_CREDENTIAL_UNAVAILABLE', error.message)
      }
      throw error
    }
    if (!reencrypted) return
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_mailbox_credentials')
        .set({encrypted_secret: reencrypted.ciphertext, encryption_key_version: String(reencrypted.keyVersion)})
        .where('credential_id', '=', credential.credential_id)
        .execute()
      await insertEvent(trx, {
        mailIdentityId,
        accountId: identity.account_id,
        eventType: 'mail_identity.credential_reencrypted',
        serviceActor: 'modula-mail-provisioner',
        metadata: {encryptionKeyVersion: String(reencrypted.keyVersion)},
        createdAt: now,
      })
    })
  }

  private async failRotation(mailIdentityId: string, accountId: string, code: string, message: string): Promise<void> {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_mail_identities')
        .set({last_error_code: code, last_error_message: message, updated_at: now})
        .where('mail_identity_id', '=', mailIdentityId)
        .execute()
      await insertEvent(trx, {
        mailIdentityId,
        accountId,
        eventType: 'mail_identity.credential_rotation_failed',
        serviceActor: 'modula-mail-provisioner',
        metadata: {code, message},
        createdAt: now,
      })
    })
  }

  private async claimRequest(requestId: string, requestType: string) {
    const now = new Date()
    const updated = await sql<{
      request_id: string
      mail_identity_id: string
      account_id: string
      request_type: string
      payload: unknown
    }>`
      UPDATE greenfield_mail_identity_requests
      SET state = 'leased', attempt_count = attempt_count + 1, updated_at = ${now}
      WHERE request_id = ${requestId}
        AND request_type = ${requestType}
        AND state IN ('queued', 'failed')
      RETURNING request_id, mail_identity_id, account_id, request_type, payload
    `.execute(this.db)
    const request = updated.rows[0]
    if (request) {
      if (requestType === 'provision') {
        await this.db
          .updateTable('greenfield_mail_identities')
          .set({state: 'provisioning', updated_at: now})
          .where('mail_identity_id', '=', request.mail_identity_id)
          .where('state', 'in', ['queued', 'pending', 'failed'])
          .execute()
      } else {
        await this.db
          .updateTable('greenfield_mail_identities')
          .set({updated_at: now})
          .where('mail_identity_id', '=', request.mail_identity_id)
          .where('state', '=', 'active')
          .execute()
      }
      return request
    }
    const existing = await this.db
      .selectFrom('greenfield_mail_identity_requests')
      .select(['request_id', 'request_type', 'state'])
      .where('request_id', '=', requestId)
      .executeTakeFirst()
    if (!existing) throw new PermanentJobError('MAIL_REQUEST_NOT_FOUND', 'Mail identity request not found')
    if (existing.state === 'completed' || existing.state === 'cancelled') return null
    // A claim miss on a live request means another attempt is already in
    // flight (the row is `leased`, or a concurrent claim won the race).
    // The dispatch must retry, not succeed silently: a silent return
    // strands the request — the mail-deliver twin of this defect (PR #293)
    // stranded a send on 2026-12-01 the same way. Already completed /
    // cancelled requests are a genuine no-op.
    if (existing.state === 'leased') {
      throw new TransientJobError(
        'MAIL_REQUEST_ALREADY_IN_PROGRESS',
        `mail identity request ${requestId} is already being processed (state ${existing.state})`,
      )
    }
    // Any other claimable state (`queued` / `failed`) can only miss when
    // the dispatch's request type does not match the request row — a caller
    // error that no retry will fix.
    throw new PermanentJobError(
      'VALIDATION_FAILED',
      `mail identity request ${requestId} has type ${existing.request_type}, not ${requestType}`,
    )
  }

  private async completeRequest(
    requestId: string,
    mailIdentityId: string,
    accountId: string,
    eventType: string,
    metadata: Record<string, unknown>,
    options?: {enqueueMysqlAuthSync?: boolean},
  ): Promise<void> {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_mail_identity_requests')
        .set({state: 'completed', completed_at: now, updated_at: now, last_error_code: null, last_error_message: null})
        .where('request_id', '=', requestId)
        .execute()
      await insertEvent(trx, {
        mailIdentityId,
        accountId,
        eventType,
        serviceActor: 'modula-mail-provisioner',
        metadata,
        createdAt: now,
      })
      // Idempotent re-provision of an already-active identity still
      // enqueues the auth sync: it heals a row whose earlier sync job
      // dead-lettered, and the enqueue guard keeps it to one pending job.
      if (options?.enqueueMysqlAuthSync) {
        await enqueueMailboxAuthSync(trx, this.config, mailIdentityId)
      }
    })
  }

  private async failRequest(
    requestId: string,
    mailIdentityId: string,
    accountId: string,
    code: string,
    message: string,
  ): Promise<void> {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_mail_identity_requests')
        .set({state: 'failed', last_error_code: code, last_error_message: message, failed_at: now, updated_at: now})
        .where('request_id', '=', requestId)
        .execute()
      await trx
        .updateTable('greenfield_mail_identities')
        .set({state: 'failed', retry_count: sql<number>`retry_count + 1`, last_error_code: code, last_error_message: message, failed_at: now, updated_at: now})
        .where('mail_identity_id', '=', mailIdentityId)
        .execute()
      await insertEvent(trx, {
        mailIdentityId,
        accountId,
        eventType: 'mail_identity.provision_failed',
        serviceActor: 'modula-mail-provisioner',
        metadata: {code, message},
        createdAt: now,
      })
    })
  }

  private async completeUnsupportedProviderRequest(requestId: string, requestType: string, eventType: string): Promise<void> {
    const request = await this.claimRequest(requestId, requestType)
    if (!request) return
    await this.completeRequest(requestId, request.mail_identity_id, request.account_id, eventType, {requestType})
  }
}

class DryRunMailProviderAdapter implements MailProviderAdapter {
  readonly providerId = 'dry-run-hestia'

  async health() {
    return {status: 'healthy' as const, provider: this.providerId}
  }

  async availability() {
    return {available: true, reason: null}
  }

  async provision(input: ProviderProvisionInput): Promise<ProviderOperationResult> {
    return {providerReference: `dry-run-hestia:${input.address}`, storageUsedBytes: 0}
  }

  async changePassword(input: ProviderProvisionInput): Promise<ProviderOperationResult> {
    return {providerReference: `dry-run-hestia:${input.address}`, storageUsedBytes: 0}
  }

  async adopt(input: {providerReference: string}): Promise<ProviderOperationResult> {
    return {providerReference: input.providerReference}
  }

  async suspend(input: {address: string}): Promise<ProviderOperationResult> {
    return {providerReference: `dry-run-hestia:${input.address}`}
  }

  async resume(input: {address: string}): Promise<ProviderOperationResult> {
    return {providerReference: `dry-run-hestia:${input.address}`}
  }

  async forward(input: ProviderForwardInput): Promise<ProviderOperationResult> {
    return {providerReference: `dry-run-hestia:${input.address}:forward:${input.enabled ? 'enabled' : 'disabled'}`}
  }

  async release(input: {address: string}): Promise<ProviderOperationResult> {
    return {providerReference: `dry-run-hestia:${input.address}:released`}
  }
}

class HestiaMailProviderAdapter implements MailProviderAdapter {
  readonly providerId = 'hestia'

  constructor(private readonly config: WorkerConfig) {}

  async health() {
    await this.hestia('v-list-mail-domain', [this.user(), this.config.mailDomain])
    return {status: 'healthy' as const, provider: this.providerId}
  }

  async availability(input: {localPart: string; domain: string}) {
    const result = await this.hestia('v-list-mail-account', [this.user(), input.domain, input.localPart], {allowFailure: true})
    return result.ok ? {available: false, reason: 'provider_exists'} : {available: true, reason: null}
  }

  async provision(input: ProviderProvisionInput): Promise<ProviderOperationResult> {
    await this.hestia('v-add-mail-account', [this.user(), input.domain, input.localPart, input.secret])
    return {providerReference: `hestia:${this.user()}:${input.domain}:${input.localPart}`, storageUsedBytes: 0}
  }

  async adopt(input: {localPart: string; domain: string; providerReference: string}): Promise<ProviderOperationResult> {
    await this.hestia('v-list-mail-account', [this.user(), input.domain, input.localPart])
    return {providerReference: input.providerReference}
  }

  async suspend(input: {localPart: string; domain: string; address: string}): Promise<ProviderOperationResult> {
    await this.hestia('v-suspend-mail-account', [this.user(), input.domain, input.localPart])
    return {providerReference: `hestia:${this.user()}:${input.domain}:${input.localPart}`}
  }

  async resume(input: {localPart: string; domain: string; address: string}): Promise<ProviderOperationResult> {
    await this.hestia('v-unsuspend-mail-account', [this.user(), input.domain, input.localPart])
    return {providerReference: `hestia:${this.user()}:${input.domain}:${input.localPart}`}
  }

  async forward(input: ProviderForwardInput): Promise<ProviderOperationResult> {
    if (input.enabled && input.destination) {
      await this.hestia('v-add-mail-account-forward', [this.user(), input.domain, input.localPart, input.destination])
    } else {
      await this.hestia('v-delete-mail-account-forward', [this.user(), input.domain, input.localPart], {allowFailure: true})
    }
    return {providerReference: `hestia:${this.user()}:${input.domain}:${input.localPart}`}
  }

  async release(input: {localPart: string; domain: string; address: string}): Promise<ProviderOperationResult> {
    await this.hestia('v-delete-mail-account', [this.user(), input.domain, input.localPart])
    return {providerReference: `hestia:${this.user()}:${input.domain}:${input.localPart}:released`}
  }

  private user(): string {
    if (!this.config.mailHestiaUser) throw new Error('MODULA_MAIL_HESTIA_USER is required for Hestia provisioning')
    return this.config.mailHestiaUser
  }

  private async hestia(command: string, args: string[], options: {allowFailure?: boolean} = {}): Promise<{ok: boolean}> {
    const bin = `/usr/local/hestia/bin/${command}`
    try {
      await execFileAsync(bin, args, {timeout: this.config.mailProvisionerCommandTimeoutMs, maxBuffer: 128_000})
      return {ok: true}
    } catch (error) {
      if (options.allowFailure) return {ok: false}
      throw error
    }
  }
}

function createAdapter(config: WorkerConfig): MailProviderAdapter {
  if (config.mailProvisionerMode === 'hestia') return new HestiaMailProviderAdapter(config)
  if (config.mailProvisionerMode === 'hestia-api') return new HestiaApiMailProviderAdapter(config)
  return new DryRunMailProviderAdapter()
}

function parseRequestId(payload: unknown): string {
  const requestId = (payload as MailIdentityPayload | null)?.requestId
  if (typeof requestId !== 'string' || !requestId) {
    throw new PermanentJobError('VALIDATION_FAILED', 'mail identity payload missing requestId')
  }
  return requestId
}

function parseMailIdentityId(payload: unknown): string {
  const mailIdentityId = (payload as MailIdentityPayload | null)?.mailIdentityId
  if (typeof mailIdentityId !== 'string' || !mailIdentityId) {
    throw new PermanentJobError('VALIDATION_FAILED', 'mail identity payload missing mailIdentityId')
  }
  return mailIdentityId
}

/**
 * Replaces the live credential for an identity with a freshly encrypted
 * one. The partial unique index on (mail_identity_id, credential_kind)
 * allows exactly one live credential, so the old row is revoked in the same
 * transaction the new row is inserted — the old ciphertext stays readable
 * in history, never live. Used by provision (including its retry path, where
 * the provider password was already rotated to the new secret) and by
 * rotation.
 */
async function storeEncryptedCredential(
  trx: Transaction<Database>,
  identity: {mail_identity_id: string; account_id: string},
  secretHash: string,
  ciphertext: Buffer,
  keyVersion: string,
  now: Date,
  rotatedAt: Date | null,
): Promise<void> {
  await trx
    .updateTable('greenfield_mailbox_credentials')
    .set({revoked_at: now})
    .where('mail_identity_id', '=', identity.mail_identity_id)
    .where('credential_kind', '=', 'imap_smtp_password')
    .where('revoked_at', 'is', null)
    .execute()
  await trx
    .insertInto('greenfield_mailbox_credentials')
    .values({
      credential_id: `mailbox-cred-${randomBytes(16).toString('hex')}`,
      mail_identity_id: identity.mail_identity_id,
      account_id: identity.account_id,
      credential_kind: 'imap_smtp_password',
      secret_hash: secretHash,
      encrypted_secret: ciphertext,
      encryption_key_version: keyVersion,
      created_at: now,
      rotated_at: rotatedAt,
      revoked_at: null,
    })
    .execute()
}

async function insertEvent(
  db: ModulaWorkerDb | Transaction<Database>,
  input: {
    mailIdentityId: string | null
    accountId: string | null
    eventType: string
    serviceActor: string
    metadata: Record<string, unknown>
    createdAt: Date
  },
): Promise<void> {
  await db
    .insertInto('greenfield_mail_identity_events')
    .values({
      event_id: `mail-event-${randomBytes(16).toString('hex')}`,
      mail_identity_id: input.mailIdentityId,
      account_id: input.accountId,
      event_type: input.eventType,
      actor_account_id: null,
      service_actor: input.serviceActor,
      metadata: sql<unknown>`${JSON.stringify(input.metadata)}::jsonb`,
      created_at: input.createdAt,
    })
    .execute()
}

function generateMailboxSecret(): string {
  return randomBytes(32).toString('base64url')
}

function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function redactedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/[A-Za-z0-9_-]{16,}/g, '[redacted]')
}
