import {createHash} from 'node:crypto'
import {sql, type Kysely, type Transaction} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {AuditRepository} from '../audit/repository.js'
import {uuidv7} from '../../lib/uuidv7.js'

type Exec = Kysely<any> | Transaction<any>

/**
 * NODUS-BACKUP-01. Opt-in encrypted backup of Nodus memory + conversations.
 *
 * The server stores ciphertext only and has NO decryption path: the
 * data-encryption key is derived on the client from the user's Modula
 * password (PBKDF2-HMAC-SHA256, 600k iterations, per-account salt stored
 * in the consent row) and never leaves the device. Per record the client
 * uses AES-256-GCM with a fresh 96-bit nonce. This service validates the
 * envelope only (sizes, encodings, versions, ownership) — it never reads,
 * logs, or merges Nodus content, because it cannot.
 *
 * Limits (DESIGN.md §5): 1 MiB per snapshot, 10 MiB per account,
 * 500 snapshots per account. The per-account checks run inside the upsert
 * transaction, under a per-account advisory lock, with the row being
 * replaced excluded from the totals.
 */
export const NODUS_BACKUP_MAX_SNAPSHOT_BYTES = 1_048_576
export const NODUS_BACKUP_MAX_ACCOUNT_BYTES = 10_485_760
export const NODUS_BACKUP_MAX_SNAPSHOTS = 500

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const KEY_SALT_RE = /^[A-Za-z0-9_-]{22}$/

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

function failWithDetails(code: string, message: string, details: Record<string, unknown>): never {
  throw Object.assign(new Error(message), {code, details})
}

/** Strict base64url decode: rejects padding, whitespace and bad characters. */
export function decodeBase64url(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !BASE64URL_RE.test(value)) return null
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.toString('base64url') !== value) return null
  return decoded
}

/** key_salt is base64url of 16 random bytes: exactly 22 characters, no padding. */
export function isValidKeySalt(value: unknown): value is string {
  return typeof value === 'string' && KEY_SALT_RE.test(value)
}

export function isValidSnapshotKind(value: unknown): value is BackupKind {
  return value === 'memory' || value === 'conversation'
}

/**
 * kind/clientId pairing (mirrors the migration CHECKs): the memory unit is
 * always clientId 'memory'; a conversation unit is its conversation UUID.
 */
export function isValidClientId(kind: BackupKind, clientId: unknown): clientId is string {
  if (typeof clientId !== 'string' || clientId.length < 1 || clientId.length > 64) return false
  if (kind === 'memory') return clientId === 'memory'
  return UUID_RE.test(clientId)
}

export function parseClientUpdatedAt(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return null
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export type BackupKind = 'memory' | 'conversation'

export type BackupSnapshotMetadata = {
  kind: BackupKind
  clientId: string
  version: number
  byteSize: number
  ciphertextSha256: string
  keyVersion: number
  clientUpdatedAt: string
  updatedAt: string
}

export type BackupSnapshot = BackupSnapshotMetadata & {
  nonce: string
  ciphertext: string
}

export type BackupStatus = {
  optedIn: boolean
  keySalt: string | null
  keyVersion: number | null
  enabledAt: string | null
  snapshots: BackupSnapshotMetadata[]
}

export type UpsertSnapshotInput = {
  ciphertext: unknown
  nonce: unknown
  keyVersion: unknown
  clientUpdatedAt: unknown
  expectedVersion?: unknown
}

type ConsentRow = {
  account_id: string
  key_salt: string
  key_version: number
  enabled_at: Date
  created_at: Date
  updated_at: Date
}

type SnapshotRow = {
  snapshot_id: string
  account_id: string
  kind: string
  client_id: string
  ciphertext: Buffer
  nonce: Buffer
  key_version: number
  ciphertext_sha256: string
  byte_size: number
  client_updated_at: Date
  version: number
  created_at: Date
  updated_at: Date
}

function snapshotMetadata(row: SnapshotRow): BackupSnapshotMetadata {
  return {
    kind: row.kind as BackupKind,
    clientId: row.client_id,
    version: row.version,
    byteSize: row.byte_size,
    ciphertextSha256: row.ciphertext_sha256,
    keyVersion: row.key_version,
    clientUpdatedAt: row.client_updated_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function snapshotDto(row: SnapshotRow): BackupSnapshot {
  return {
    ...snapshotMetadata(row),
    nonce: row.nonce.toString('base64url'),
    ciphertext: row.ciphertext.toString('base64url'),
  }
}

export class NodusBackupService {
  constructor(private readonly db: ModulaDb) {}

  private get exec(): Exec {
    return this.db as unknown as Kysely<any>
  }

  private async lockAccount(trx: Transaction<any>, accountId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${'nodus-backup:' + accountId})::bigint)`.execute(trx)
  }

  /** Metadata only — never ciphertext. optedIn:false is indistinguishable from never having opted in. */
  async getStatus(accountId: string): Promise<BackupStatus> {
    const consent = await this.exec
      .selectFrom('greenfield_nodus_backup_consents')
      .selectAll()
      .where('account_id', '=', accountId)
      .executeTakeFirst() as ConsentRow | undefined
    if (!consent) {
      return {optedIn: false, keySalt: null, keyVersion: null, enabledAt: null, snapshots: []}
    }
    const rows = (await this.exec
      .selectFrom('greenfield_nodus_backup_snapshots')
      .selectAll()
      .where('account_id', '=', accountId)
      .orderBy('updated_at', 'desc')
      .execute()) as SnapshotRow[]
    return {
      optedIn: true,
      keySalt: consent.key_salt,
      keyVersion: consent.key_version,
      enabledAt: consent.enabled_at.toISOString(),
      snapshots: rows.map(snapshotMetadata),
    }
  }

  async optIn(accountId: string, input: {keySalt: unknown; keyVersion: unknown}): Promise<BackupStatus> {
    if (!isValidKeySalt(input.keySalt)) {
      fail('VALIDATION_FAILED', 'keySalt must be base64url of 16 random bytes')
    }
    if (input.keyVersion !== 1) {
      fail('VALIDATION_FAILED', 'keyVersion must be 1 at opt-in')
    }
    const keySalt = input.keySalt
    const enabledAt = await this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, accountId)
      const existing = await trx
        .selectFrom('greenfield_nodus_backup_consents')
        .select('account_id')
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      if (existing) fail('CONFLICT', 'Nodus backup is already enabled for this account')
      const now = new Date()
      await trx
        .insertInto('greenfield_nodus_backup_consents')
        .values({
          account_id: accountId,
          key_salt: keySalt,
          key_version: 1,
          enabled_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute()
      return now
    })
    return {optedIn: true, keySalt, keyVersion: 1, enabledAt: enabledAt.toISOString(), snapshots: []}
  }

  /**
   * One transaction: delete all snapshots, delete the consent, append a
   * metadata-only audit event. Idempotent: 200 with deletedSnapshots 0
   * when not opted in. Afterwards the server holds nothing for the account.
   */
  async optOut(accountId: string): Promise<{optedIn: false; deletedSnapshots: number}> {
    const deletedSnapshots = await this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, accountId)
      const consent = await trx
        .selectFrom('greenfield_nodus_backup_consents')
        .select('account_id')
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      if (!consent) return 0
      const deleted = await trx
        .deleteFrom('greenfield_nodus_backup_snapshots')
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      const count = Number(deleted.numDeletedRows ?? 0)
      await trx
        .deleteFrom('greenfield_nodus_backup_consents')
        .where('account_id', '=', accountId)
        .execute()
      await new AuditRepository(trx).append(
        'nodus-backup.opted-out',
        {deletedSnapshots: count},
        {type: 'account', id: accountId, actorId: accountId},
        {accountId},
      )
      return count
    })
    return {optedIn: false, deletedSnapshots}
  }

  /**
   * Upsert one snapshot. Creates at version 1, otherwise version + 1.
   * expectedVersion is the drafts optimistic-concurrency pattern: a
   * mismatch on an existing row is a 409 carrying the current metadata
   * (no ciphertext), so the client can download, decrypt and decide.
   * A missing row is always created at version 1 — expectedVersion only
   * constrains a row that exists.
   */
  async upsertSnapshot(
    accountId: string,
    kindRaw: unknown,
    clientIdRaw: unknown,
    input: UpsertSnapshotInput,
  ): Promise<BackupSnapshotMetadata> {
    if (!isValidSnapshotKind(kindRaw)) fail('VALIDATION_FAILED', 'kind must be memory or conversation')
    const kind = kindRaw
    if (!isValidClientId(kind, clientIdRaw)) {
      fail('VALIDATION_FAILED', 'clientId must be "memory" for kind memory and a conversation UUID for kind conversation')
    }
    const clientId = clientIdRaw
    const ciphertext = decodeBase64url(input.ciphertext)
    if (!ciphertext || ciphertext.length < 1 || ciphertext.length > NODUS_BACKUP_MAX_SNAPSHOT_BYTES) {
      fail('VALIDATION_FAILED', 'ciphertext must be base64url of 1 byte to 1 MiB')
    }
    const nonce = decodeBase64url(input.nonce)
    if (!nonce || nonce.length !== 12) {
      fail('VALIDATION_FAILED', 'nonce must be base64url of exactly 12 bytes')
    }
    if (typeof input.keyVersion !== 'number' || !Number.isInteger(input.keyVersion) || input.keyVersion < 1) {
      fail('VALIDATION_FAILED', 'keyVersion must be an integer of at least 1')
    }
    const clientUpdatedAt = parseClientUpdatedAt(input.clientUpdatedAt)
    if (!clientUpdatedAt) fail('VALIDATION_FAILED', 'clientUpdatedAt must be an ISO-8601 date')
    let expectedVersion: number | undefined
    if (input.expectedVersion !== undefined && input.expectedVersion !== null) {
      if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
        fail('VALIDATION_FAILED', 'expectedVersion must be an integer of at least 1')
      }
      expectedVersion = input.expectedVersion
    }

    const keyVersion = input.keyVersion
    const ciphertextSha256 = sha256Hex(ciphertext)
    const byteSize = ciphertext.length

    const row = await this.db.transaction().execute(async trx => {
      await this.lockAccount(trx, accountId)
      const consent = await trx
        .selectFrom('greenfield_nodus_backup_consents')
        .select('account_id')
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      if (!consent) fail('FORBIDDEN', 'Nodus backup is not enabled for this account')
      const existing = (await trx
        .selectFrom('greenfield_nodus_backup_snapshots')
        .selectAll()
        .where('account_id', '=', accountId)
        .where('kind', '=', kind)
        .where('client_id', '=', clientId)
        .executeTakeFirst()) as SnapshotRow | undefined
      if (existing && expectedVersion !== undefined && existing.version !== expectedVersion) {
        failWithDetails('CONFLICT', 'Snapshot version conflict', {snapshot: snapshotMetadata(existing)})
      }

      // Account limits, with the row being replaced excluded from the totals.
      const totals = await sql<{count: string; total_bytes: string}>`
        SELECT count(*)::text AS count,
          COALESCE(SUM(byte_size), 0)::text AS total_bytes
        FROM greenfield_nodus_backup_snapshots
        WHERE account_id = ${accountId}
          AND NOT (kind = ${kind} AND client_id = ${clientId})
      `.execute(trx)
      const total = totals.rows[0]
      if (!existing && Number(total?.count ?? 0) >= NODUS_BACKUP_MAX_SNAPSHOTS) {
        fail('VALIDATION_FAILED', 'Snapshot limit reached (500 snapshots per account)')
      }
      if (Number(total?.total_bytes ?? 0) + byteSize > NODUS_BACKUP_MAX_ACCOUNT_BYTES) {
        fail('VALIDATION_FAILED', 'Account backup size limit reached (10 MiB per account)')
      }

      const now = new Date()
      if (!existing) {
        await trx
          .insertInto('greenfield_nodus_backup_snapshots')
          .values({
            snapshot_id: uuidv7(),
            account_id: accountId,
            kind,
            client_id: clientId,
            ciphertext,
            nonce,
            key_version: keyVersion,
            ciphertext_sha256: ciphertextSha256,
            byte_size: byteSize,
            client_updated_at: clientUpdatedAt,
            version: 1,
            created_at: now,
            updated_at: now,
          })
          .execute()
      } else {
        await trx
          .updateTable('greenfield_nodus_backup_snapshots')
          .set({
            ciphertext,
            nonce,
            key_version: keyVersion,
            ciphertext_sha256: ciphertextSha256,
            byte_size: byteSize,
            client_updated_at: clientUpdatedAt,
            version: existing.version + 1,
            updated_at: now,
          })
          .where('account_id', '=', accountId)
          .where('kind', '=', kind)
          .where('client_id', '=', clientId)
          .execute()
      }
      const saved = (await trx
        .selectFrom('greenfield_nodus_backup_snapshots')
        .selectAll()
        .where('account_id', '=', accountId)
        .where('kind', '=', kind)
        .where('client_id', '=', clientId)
        .executeTakeFirstOrThrow()) as SnapshotRow
      return saved
    })
    return snapshotMetadata(row)
  }

  async getSnapshot(accountId: string, kindRaw: unknown, clientIdRaw: unknown): Promise<BackupSnapshot> {
    if (!isValidSnapshotKind(kindRaw)) fail('VALIDATION_FAILED', 'kind must be memory or conversation')
    const kind = kindRaw
    if (!isValidClientId(kind, clientIdRaw)) {
      fail('VALIDATION_FAILED', 'clientId must be "memory" for kind memory and a conversation UUID for kind conversation')
    }
    const clientId = clientIdRaw
    const consent = await this.exec
      .selectFrom('greenfield_nodus_backup_consents')
      .select('account_id')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!consent) fail('FORBIDDEN', 'Nodus backup is not enabled for this account')
    const row = (await this.exec
      .selectFrom('greenfield_nodus_backup_snapshots')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('kind', '=', kind)
      .where('client_id', '=', clientId)
      .executeTakeFirst()) as SnapshotRow | undefined
    if (!row) fail('NOT_FOUND', 'Snapshot not found')
    return snapshotDto(row)
  }

  async deleteSnapshot(accountId: string, kindRaw: unknown, clientIdRaw: unknown): Promise<{deleted: true}> {
    if (!isValidSnapshotKind(kindRaw)) fail('VALIDATION_FAILED', 'kind must be memory or conversation')
    const kind = kindRaw
    if (!isValidClientId(kind, clientIdRaw)) {
      fail('VALIDATION_FAILED', 'clientId must be "memory" for kind memory and a conversation UUID for kind conversation')
    }
    const clientId = clientIdRaw
    const consent = await this.exec
      .selectFrom('greenfield_nodus_backup_consents')
      .select('account_id')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!consent) fail('FORBIDDEN', 'Nodus backup is not enabled for this account')
    const deleted = await this.exec
      .deleteFrom('greenfield_nodus_backup_snapshots')
      .where('account_id', '=', accountId)
      .where('kind', '=', kind)
      .where('client_id', '=', clientId)
      .executeTakeFirst()
    if (Number(deleted.numDeletedRows ?? 0) === 0) fail('NOT_FOUND', 'Snapshot not found')
    return {deleted: true}
  }
}
