import {randomUUID} from 'node:crypto'
import type {DirectoryDocument} from '@modula/greenfield-federation-delivery'
import {DirectoryError, isUniqueViolation} from './errors.js'
import type {DirectoryStore, NewRollover, NewRotation, NewTransition, SqlExecutor} from './store.js'
import type {
  CertificationRecord,
  DirectoryRecordStatus,
  DirectoryTransition,
  DirectoryTombstone,
  DirectoryTrustLevel,
  MasterRolloverRow,
  NodeManifest,
  NodeRotationRow,
  RegistrationChallenge,
  RetirementRecord,
  StoredDirectoryRecord,
  TrustRootDocument,
  TrustRootRow,
} from './types.js'

/**
 * Postgres-backed directory store (GF-D06-01, Child A).
 *
 * Proof DDL ships in sql/003_greenfield_directory.sql (D03-5 pattern); no
 * production migration in D06. The store is written against the minimal
 * SqlExecutor so the same code runs on a `pg` Pool (proofs) and on the
 * API's Kysely pool (services/greenfield-api/src/directory/store.ts).
 * No driver import lives in this package's TypeScript: `pg` is a runtime
 * dependency used by createPgExecutor and by the .mjs proof tests only.
 */

/** Structural shape of a `pg` Pool — enough for the executor, no `pg` types needed. */
export type PgPoolLike = {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{rows: Array<Record<string, unknown>>; rowCount: number | null}>
}

export function createPgExecutor(pool: PgPoolLike): SqlExecutor {
  return {
    async query<T = Record<string, unknown>>(text: string, params?: unknown[]) {
      const result = await pool.query(text, params)
      return {rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length}
    },
  }
}

type Row = Record<string, unknown>

function asString(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') throw new Error(`PostgresDirectoryStore: expected string at ${key}`)
  return value
}

function asNullableString(row: Row, key: string): string | null {
  const value = row[key]
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new Error(`PostgresDirectoryStore: expected string|null at ${key}`)
  return value
}

function asIso(row: Row, key: string): string {
  const value = row[key]
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  throw new Error(`PostgresDirectoryStore: expected timestamp at ${key}`)
}

function asNullableIso(row: Row, key: string): string | null {
  const value = row[key]
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  throw new Error(`PostgresDirectoryStore: expected timestamp|null at ${key}`)
}

function asJson<T>(row: Row, key: string): T {
  const value = row[key]
  if (typeof value === 'string') return JSON.parse(value) as T
  return value as T
}

function recordFromRow(row: Row): StoredDirectoryRecord {
  return {
    node_id: asString(row, 'node_id'),
    short_name: asString(row, 'short_name'),
    manifest_digest: asString(row, 'manifest_digest'),
    manifest_expires_at: asIso(row, 'manifest_expires_at'),
    status: asString(row, 'status') as DirectoryRecordStatus,
    trust_level: asString(row, 'trust_level') as DirectoryTrustLevel,
    operator: asJson(row, 'operator'),
    api_base_url: asString(row, 'api_base_url'),
    capabilities: asJson(row, 'capabilities'),
    registered_at: asIso(row, 'registered_at'),
    certified_at: asNullableIso(row, 'certified_at'),
    suspended_at: asNullableIso(row, 'suspended_at'),
    suspension_reason: asNullableString(row, 'suspension_reason'),
    revoked_at: asNullableIso(row, 'revoked_at'),
    revocation_reason: asNullableString(row, 'revocation_reason'),
    retired_at: asNullableIso(row, 'retired_at'),
    record_expires_at: asIso(row, 'record_expires_at'),
    quarantined_at: asNullableIso(row, 'quarantined_at'),
    quarantine_reason: asNullableString(row, 'quarantine_reason'),
    quarantined_by: asNullableString(row, 'quarantined_by'),
    status_before_quarantine: asNullableString(row, 'status_before_quarantine') as DirectoryRecordStatus | null,
    manifest: asJson<NodeManifest>(row, 'manifest'),
    updated_at: asIso(row, 'updated_at'),
  }
}

function transitionFromRow(row: Row): DirectoryTransition {
  return {
    id: asString(row, 'id'),
    node_id: asString(row, 'node_id'),
    from_status: asNullableString(row, 'from_status') as DirectoryTransition['from_status'],
    to_status: asString(row, 'to_status') as DirectoryTransition['to_status'],
    reason: asString(row, 'reason'),
    actor: asString(row, 'actor'),
    created_at: asIso(row, 'created_at'),
  }
}

const RECORD_COLUMNS = [
  'short_name',
  'manifest_digest',
  'manifest_expires_at',
  'status',
  'trust_level',
  'operator',
  'api_base_url',
  'capabilities',
  'registered_at',
  'certified_at',
  'suspended_at',
  'suspension_reason',
  'revoked_at',
  'revocation_reason',
  'retired_at',
  'record_expires_at',
  'quarantined_at',
  'quarantine_reason',
  'quarantined_by',
  'status_before_quarantine',
  'manifest',
  'updated_at',
] as const

const JSONB_COLUMNS = new Set(['operator', 'capabilities', 'manifest'])

export class PostgresDirectoryStore implements DirectoryStore {
  constructor(private readonly db: SqlExecutor) {}

  async insertRecord(record: StoredDirectoryRecord): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO greenfield_directory_records
           (node_id, short_name, manifest_digest, manifest_expires_at, status, trust_level,
            operator, api_base_url, capabilities, registered_at, certified_at,
            suspended_at, suspension_reason, revoked_at, revocation_reason, retired_at,
            record_expires_at, quarantined_at, quarantine_reason, quarantined_by,
            status_before_quarantine, manifest, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23)`,
        [
          record.node_id,
          record.short_name,
          record.manifest_digest,
          record.manifest_expires_at,
          record.status,
          record.trust_level,
          JSON.stringify(record.operator),
          record.api_base_url,
          JSON.stringify(record.capabilities),
          record.registered_at,
          record.certified_at,
          record.suspended_at,
          record.suspension_reason,
          record.revoked_at,
          record.revocation_reason,
          record.retired_at,
          record.record_expires_at,
          record.quarantined_at,
          record.quarantine_reason,
          record.quarantined_by,
          record.status_before_quarantine,
          JSON.stringify(record.manifest),
          record.updated_at,
        ],
      )
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error as {code: unknown}).code === '23505') {
        throw new DirectoryError('SHORT_NAME_UNAVAILABLE', 'short_name is already held by another node')
      }
      throw error
    }
  }

  async getRecordByNodeId(nodeId: string): Promise<StoredDirectoryRecord | null> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_records WHERE node_id = $1',
      [nodeId],
    )
    return rows[0] ? recordFromRow(rows[0]) : null
  }

  async getRecordByShortName(shortName: string): Promise<StoredDirectoryRecord | null> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_records WHERE short_name = $1',
      [shortName],
    )
    return rows[0] ? recordFromRow(rows[0]) : null
  }

  async listRecords(): Promise<StoredDirectoryRecord[]> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_records ORDER BY node_id ASC',
    )
    return rows.map(recordFromRow)
  }

  async updateRecord(
    nodeId: string,
    patch: Partial<Omit<StoredDirectoryRecord, 'node_id'>>,
  ): Promise<StoredDirectoryRecord | null> {
    const sets: string[] = []
    const params: unknown[] = [nodeId]
    for (const column of RECORD_COLUMNS) {
      if (patch[column] === undefined) continue
      params.push(JSONB_COLUMNS.has(column) ? JSON.stringify(patch[column]) : patch[column])
      sets.push(`${column} = $${params.length}${JSONB_COLUMNS.has(column) ? '::jsonb' : ''}`)
    }
    if (sets.length === 0) return this.getRecordByNodeId(nodeId)
    const {rows} = await this.db.query<Row>(
      `UPDATE greenfield_directory_records SET ${sets.join(', ')} WHERE node_id = $1 RETURNING *`,
      params,
    ).catch(error => { throw updateRecordFailure(error, patch) })
    return rows[0] ? recordFromRow(rows[0]) : null
  }

  async deleteRecord(nodeId: string): Promise<void> {
    await this.db.query('DELETE FROM greenfield_directory_records WHERE node_id = $1', [nodeId])
  }

  async countPending(): Promise<number> {
    const {rows} = await this.db.query<Row>(
      `SELECT COUNT(*)::int AS count FROM greenfield_directory_records WHERE status = 'pending'`,
    )
    return Number(rows[0]?.count ?? 0)
  }

  async listOldestPending(limit: number): Promise<StoredDirectoryRecord[]> {
    const {rows} = await this.db.query<Row>(
      `SELECT * FROM greenfield_directory_records WHERE status = 'pending' ORDER BY registered_at ASC LIMIT $1`,
      [limit],
    )
    return rows.map(recordFromRow)
  }

  async listExpiredPending(now: Date): Promise<StoredDirectoryRecord[]> {
    const {rows} = await this.db.query<Row>(
      `SELECT * FROM greenfield_directory_records
        WHERE status = 'pending' AND registered_at + interval '7 days' <= $1
        ORDER BY registered_at ASC`,
      [now.toISOString()],
    )
    return rows.map(recordFromRow)
  }

  async insertTransition(transition: NewTransition): Promise<DirectoryTransition> {
    const {rows} = await this.db.query<Row>(
      `INSERT INTO greenfield_directory_transitions (id, node_id, from_status, to_status, reason, actor, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        transition.id ?? randomUUID(),
        transition.node_id,
        transition.from_status ?? null,
        transition.to_status,
        transition.reason,
        transition.actor,
        transition.created_at ?? new Date().toISOString(),
      ],
    )
    const row = rows[0]
    if (!row) throw new Error('PostgresDirectoryStore: insertTransition returned no row')
    return transitionFromRow(row)
  }

  async listTransitions(nodeId: string): Promise<DirectoryTransition[]> {
    const {rows} = await this.db.query<Row>(
      `SELECT * FROM greenfield_directory_transitions WHERE node_id = $1 ORDER BY seq ASC`,
      [nodeId],
    )
    return rows.map(transitionFromRow)
  }

  async insertTombstone(tombstone: DirectoryTombstone): Promise<void> {
    await this.db.query(
      `INSERT INTO greenfield_directory_tombstones (node_id, retired_at, reason, last_known_record, created_at)
       VALUES ($1,$2,$3,$4::jsonb,$5)
       ON CONFLICT (node_id) DO NOTHING`,
      [
        tombstone.node_id,
        tombstone.retired_at,
        tombstone.reason,
        JSON.stringify(tombstone.last_known_record),
        tombstone.created_at,
      ],
    )
  }

  async getTombstone(nodeId: string): Promise<DirectoryTombstone | null> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_tombstones WHERE node_id = $1',
      [nodeId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      node_id: asString(row, 'node_id'),
      retired_at: asIso(row, 'retired_at'),
      reason: asString(row, 'reason'),
      last_known_record: asJson(row, 'last_known_record'),
      created_at: asIso(row, 'created_at'),
    }
  }

  async listTombstones(): Promise<DirectoryTombstone[]> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_tombstones ORDER BY node_id ASC',
    )
    return rows.map(row => ({
      node_id: asString(row, 'node_id'),
      retired_at: asIso(row, 'retired_at'),
      reason: asString(row, 'reason'),
      last_known_record: asJson(row, 'last_known_record'),
      created_at: asIso(row, 'created_at'),
    }))
  }

  async upsertTrustRoot(root: TrustRootRow): Promise<void> {
    await this.db.query(
      `INSERT INTO greenfield_directory_trust_roots (key_id, public_key_der_base64, state, valid_from, valid_until, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (key_id) DO UPDATE SET
         public_key_der_base64 = EXCLUDED.public_key_der_base64,
         state = EXCLUDED.state,
         valid_from = EXCLUDED.valid_from,
         valid_until = EXCLUDED.valid_until`,
      [
        root.key_id,
        root.public_key_der_base64,
        root.state,
        root.valid_from,
        root.valid_until,
        root.created_at,
      ],
    )
  }

  async listTrustRoots(): Promise<TrustRootRow[]> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_trust_roots ORDER BY key_id ASC',
    )
    return rows.map(row => ({
      key_id: asString(row, 'key_id'),
      public_key_der_base64: asString(row, 'public_key_der_base64'),
      state: asString(row, 'state') as TrustRootRow['state'],
      valid_from: asIso(row, 'valid_from'),
      valid_until: asNullableIso(row, 'valid_until'),
      created_at: asIso(row, 'created_at'),
    }))
  }

  async getTrustRoot(keyId: string): Promise<TrustRootRow | null> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_trust_roots WHERE key_id = $1',
      [keyId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      key_id: asString(row, 'key_id'),
      public_key_der_base64: asString(row, 'public_key_der_base64'),
      state: asString(row, 'state') as TrustRootRow['state'],
      valid_from: asIso(row, 'valid_from'),
      valid_until: asNullableIso(row, 'valid_until'),
      created_at: asIso(row, 'created_at'),
    }
  }

  async storeTrustRootDocument(document: TrustRootDocument): Promise<void> {
    await this.db.query(
      `INSERT INTO greenfield_directory_trust_root_documents (id, document, issued_at, expires_at, created_at)
       VALUES ($1,$2::jsonb,$3,$4,$5)`,
      [
        randomUUID(),
        JSON.stringify(document),
        document.issued_at,
        document.expires_at,
        new Date().toISOString(),
      ],
    )
  }

  async getLatestTrustRootDocument(): Promise<TrustRootDocument | null> {
    const {rows} = await this.db.query<Row>(
      `SELECT document FROM greenfield_directory_trust_root_documents ORDER BY issued_at DESC LIMIT 1`,
    )
    return rows[0] ? (asJson<TrustRootDocument>(rows[0], 'document')) : null
  }

  async insertRollover(rollover: NewRollover): Promise<MasterRolloverRow> {
    const {rows} = await this.db.query<Row>(
      `INSERT INTO greenfield_directory_rollovers (id, old_key_id, new_key_id, new_public_key_der_base64, effective_at, signature, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        rollover.id ?? randomUUID(),
        rollover.old_key_id,
        rollover.new_key_id,
        rollover.new_public_key_der_base64,
        rollover.effective_at,
        rollover.signature,
        rollover.created_at ?? new Date().toISOString(),
      ],
    )
    const row = rows[0]
    if (!row) throw new Error('PostgresDirectoryStore: insertRollover returned no row')
    return {
      id: asString(row, 'id'),
      old_key_id: asString(row, 'old_key_id'),
      new_key_id: asString(row, 'new_key_id'),
      new_public_key_der_base64: asString(row, 'new_public_key_der_base64'),
      effective_at: asIso(row, 'effective_at'),
      signature: asString(row, 'signature'),
      created_at: asIso(row, 'created_at'),
    }
  }

  async listRollovers(): Promise<MasterRolloverRow[]> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_rollovers ORDER BY created_at ASC, id ASC',
    )
    return rows.map(row => ({
      id: asString(row, 'id'),
      old_key_id: asString(row, 'old_key_id'),
      new_key_id: asString(row, 'new_key_id'),
      new_public_key_der_base64: asString(row, 'new_public_key_der_base64'),
      effective_at: asIso(row, 'effective_at'),
      signature: asString(row, 'signature'),
      created_at: asIso(row, 'created_at'),
    }))
  }

  async insertRotation(rotation: NewRotation): Promise<NodeRotationRow> {
    const {rows} = await this.db.query<Row>(
      `INSERT INTO greenfield_directory_rotations (id, node_id, old_key_id, new_key_id, new_key, rotated_at, signature, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8) RETURNING *`,
      [
        rotation.id ?? randomUUID(),
        rotation.node_id,
        rotation.old_key_id,
        rotation.new_key_id,
        JSON.stringify(rotation.new_key),
        rotation.rotated_at,
        rotation.signature,
        rotation.created_at ?? new Date().toISOString(),
      ],
    )
    const row = rows[0]
    if (!row) throw new Error('PostgresDirectoryStore: insertRotation returned no row')
    return {
      id: asString(row, 'id'),
      node_id: asString(row, 'node_id'),
      old_key_id: asString(row, 'old_key_id'),
      new_key_id: asString(row, 'new_key_id'),
      new_key: asJson(row, 'new_key'),
      rotated_at: asIso(row, 'rotated_at'),
      signature: asString(row, 'signature'),
      created_at: asIso(row, 'created_at'),
    }
  }

  async listRotations(nodeId: string): Promise<NodeRotationRow[]> {
    const {rows} = await this.db.query<Row>(
      `SELECT * FROM greenfield_directory_rotations WHERE node_id = $1 ORDER BY rotated_at ASC, id ASC`,
      [nodeId],
    )
    return rows.map(row => ({
      id: asString(row, 'id'),
      node_id: asString(row, 'node_id'),
      old_key_id: asString(row, 'old_key_id'),
      new_key_id: asString(row, 'new_key_id'),
      new_key: asJson(row, 'new_key'),
      rotated_at: asIso(row, 'rotated_at'),
      signature: asString(row, 'signature'),
      created_at: asIso(row, 'created_at'),
    }))
  }

  async findRotation(nodeId: string, newKeyId: string): Promise<NodeRotationRow | null> {
    const {rows} = await this.db.query<Row>(
      `SELECT * FROM greenfield_directory_rotations WHERE node_id = $1 AND new_key_id = $2`,
      [nodeId, newKeyId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      id: asString(row, 'id'),
      node_id: asString(row, 'node_id'),
      old_key_id: asString(row, 'old_key_id'),
      new_key_id: asString(row, 'new_key_id'),
      new_key: asJson(row, 'new_key'),
      rotated_at: asIso(row, 'rotated_at'),
      signature: asString(row, 'signature'),
      created_at: asIso(row, 'created_at'),
    }
  }

  async insertChallenge(challenge: RegistrationChallenge): Promise<void> {
    await this.db.query(
      `INSERT INTO greenfield_directory_challenges (nonce, node_id, short_name, manifest_digest, manifest, issued_at, expires_at, used, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)`,
      [
        challenge.nonce,
        challenge.node_id,
        challenge.short_name,
        challenge.manifest_digest,
        JSON.stringify(challenge.manifest),
        challenge.issued_at,
        challenge.expires_at,
        challenge.used,
        new Date().toISOString(),
      ],
    )
  }

  async getChallenge(nonce: string): Promise<RegistrationChallenge | null> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_challenges WHERE nonce = $1',
      [nonce],
    )
    const row = rows[0]
    if (!row) return null
    return {
      nonce: asString(row, 'nonce'),
      node_id: asString(row, 'node_id'),
      short_name: asString(row, 'short_name'),
      manifest_digest: asString(row, 'manifest_digest'),
      manifest: asJson(row, 'manifest'),
      issued_at: asIso(row, 'issued_at'),
      expires_at: asIso(row, 'expires_at'),
      used: row.used === true,
    }
  }

  async markChallengeUsed(nonce: string): Promise<void> {
    await this.db.query(
      'UPDATE greenfield_directory_challenges SET used = true WHERE nonce = $1',
      [nonce],
    )
  }

  async deleteExpiredChallenges(now: Date): Promise<number> {
    const {rowCount} = await this.db.query(
      'DELETE FROM greenfield_directory_challenges WHERE expires_at <= $1',
      [now.toISOString()],
    )
    return rowCount
  }

  async recordSubmission(operatorIdentity: string, at: Date): Promise<number> {
    await this.db.query(
      `INSERT INTO greenfield_directory_submissions (id, operator_identity, submitted_at)
       VALUES ($1,$2,$3)`,
      [randomUUID(), operatorIdentity, at.toISOString()],
    )
    // Bounded retention: submissions are rate-limit evidence, kept 24h.
    await this.db.query(
      `DELETE FROM greenfield_directory_submissions WHERE submitted_at < $1`,
      [new Date(at.getTime() - 24 * 60 * 60 * 1000).toISOString()],
    )
    const {rows} = await this.db.query<Row>(
      `SELECT COUNT(*)::int AS count FROM greenfield_directory_submissions
        WHERE operator_identity = $1 AND submitted_at > $2`,
      [operatorIdentity, new Date(at.getTime() - 60 * 60 * 1000).toISOString()],
    )
    return Number(rows[0]?.count ?? 0)
  }

  async insertCertification(certification: CertificationRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO greenfield_directory_certifications (node_id, checklist, certified_by, certified_at)
       VALUES ($1,$2::jsonb,$3,$4)
       ON CONFLICT (node_id) DO UPDATE SET
         checklist = EXCLUDED.checklist,
         certified_by = EXCLUDED.certified_by,
         certified_at = EXCLUDED.certified_at`,
      [
        certification.node_id,
        JSON.stringify(certification.checklist),
        certification.certified_by,
        certification.certified_at,
      ],
    )
  }

  async getCertification(nodeId: string): Promise<CertificationRecord | null> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_certifications WHERE node_id = $1',
      [nodeId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      node_id: asString(row, 'node_id'),
      checklist: asJson(row, 'checklist'),
      certified_by: asString(row, 'certified_by'),
      certified_at: asIso(row, 'certified_at'),
    }
  }

  async insertRetirement(retirement: RetirementRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO greenfield_directory_retirements (node_id, attested_account_count, attestation, emergency_plan_id, operator_confirmation, created_at)
       VALUES ($1,$2,$3::jsonb,$4,$5::jsonb,$6)
       ON CONFLICT (node_id) DO UPDATE SET
         attested_account_count = EXCLUDED.attested_account_count,
         attestation = EXCLUDED.attestation,
         emergency_plan_id = EXCLUDED.emergency_plan_id,
         operator_confirmation = EXCLUDED.operator_confirmation`,
      [
        retirement.node_id,
        retirement.attested_account_count,
        JSON.stringify(retirement.attestation),
        retirement.emergency_plan_id,
        JSON.stringify(retirement.operator_confirmation),
        retirement.created_at,
      ],
    )
  }

  async getRetirement(nodeId: string): Promise<RetirementRecord | null> {
    const {rows} = await this.db.query<Row>(
      'SELECT * FROM greenfield_directory_retirements WHERE node_id = $1',
      [nodeId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      node_id: asString(row, 'node_id'),
      attested_account_count: Number(row.attested_account_count),
      attestation: asJson(row, 'attestation'),
      emergency_plan_id: asNullableString(row, 'emergency_plan_id'),
      operator_confirmation: asJson(row, 'operator_confirmation'),
      created_at: asIso(row, 'created_at'),
    }
  }

  async storePublishedDocument(document: DirectoryDocument): Promise<void> {
    await this.db.query(
      `INSERT INTO greenfield_directory_documents (id, document, issued_at, expires_at, created_at)
       VALUES ($1,$2::jsonb,$3,$4,$5)`,
      [
        randomUUID(),
        JSON.stringify(document),
        document.issued_at,
        document.expires_at,
        new Date().toISOString(),
      ],
    )
  }

  async getLatestPublishedDocument(): Promise<DirectoryDocument | null> {
    const {rows} = await this.db.query<Row>(
      `SELECT document FROM greenfield_directory_documents ORDER BY issued_at DESC LIMIT 1`,
    )
    return rows[0] ? asJson<DirectoryDocument>(rows[0], 'document') : null
  }
}

/**
 * The failure an updateRecord caller should see. The service checks the
 * short-name holder first, but the check and the update are not atomic:
 * a concurrent registration or re-issue can take the name in between,
 * and then the unique constraint is the only guard left. node_id is the
 * primary key and is never in the patch, so a unique violation on a
 * patch carrying short_name is that race, and it must answer the same
 * 409 as the checked path and insertRecord, not a raw 23505 the HTTP
 * guard cannot map. Anything else surfaces as itself. Kept at the end
 * of the file so the update itself stays one query with one failure
 * mapping, and no earlier line in this store moves.
 */
function updateRecordFailure(
  error: unknown,
  patch: Partial<Omit<StoredDirectoryRecord, 'node_id'>>,
): unknown {
  return patch.short_name !== undefined && isUniqueViolation(error)
    ? new DirectoryError('SHORT_NAME_UNAVAILABLE', 'short_name is already held by another node')
    : error
}
