import {randomUUID} from 'node:crypto'
import {DirectoryError} from './errors.js'
import type {DirectoryDocument} from '@modula/greenfield-federation-delivery'
import type {
  CertificationRecord,
  DirectoryTransition,
  DirectoryTombstone,
  MasterRolloverRow,
  NodeRotationRow,
  RegistrationChallenge,
  RetirementRecord,
  StoredDirectoryRecord,
  TrustRootDocument,
  TrustRootRow,
} from './types.js'

/**
 * The minimal SQL surface the directory store needs. The package never
 * imports `pg` (or any driver) in TypeScript: callers supply an executor —
 * `createPgExecutor(pool)` for a `pg` Pool (proofs, standalone use), or
 * the Kysely adapter in services/greenfield-api/src/directory/store.ts
 * (production path, same connection pool as the rest of the API).
 */
export type SqlExecutor = {
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{rows: T[]; rowCount: number}>
}

export type NewTransition = Omit<DirectoryTransition, 'id' | 'created_at'> & {
  id?: string
  created_at?: string
}
export type NewRollover = Omit<MasterRolloverRow, 'id' | 'created_at'> & {
  id?: string
  created_at?: string
}
export type NewRotation = Omit<NodeRotationRow, 'id' | 'created_at'> & {
  id?: string
  created_at?: string
}

/**
 * Persistence for the D06 directory runtime (AC1). The service enforces
 * every rule; the store is dumb CRUD plus the uniqueness constraints the
 * database must hold (short_name, node_id, tombstone, rotation key).
 * Both implementations share this interface, so the pure tests run against
 * the memory store and the proof runs the same service against Postgres.
 */
export type DirectoryStore = {
  insertRecord(record: StoredDirectoryRecord): Promise<void>
  getRecordByNodeId(nodeId: string): Promise<StoredDirectoryRecord | null>
  getRecordByShortName(shortName: string): Promise<StoredDirectoryRecord | null>
  listRecords(): Promise<StoredDirectoryRecord[]>
  updateRecord(
    nodeId: string,
    patch: Partial<Omit<StoredDirectoryRecord, 'node_id'>>,
  ): Promise<StoredDirectoryRecord | null>
  deleteRecord(nodeId: string): Promise<void>
  countPending(): Promise<number>
  listOldestPending(limit: number): Promise<StoredDirectoryRecord[]>
  listExpiredPending(now: Date): Promise<StoredDirectoryRecord[]>

  insertTransition(transition: NewTransition): Promise<DirectoryTransition>
  listTransitions(nodeId: string): Promise<DirectoryTransition[]>

  insertTombstone(tombstone: DirectoryTombstone): Promise<void>
  getTombstone(nodeId: string): Promise<DirectoryTombstone | null>
  listTombstones(): Promise<DirectoryTombstone[]>

  upsertTrustRoot(root: TrustRootRow): Promise<void>
  listTrustRoots(): Promise<TrustRootRow[]>
  getTrustRoot(keyId: string): Promise<TrustRootRow | null>

  storeTrustRootDocument(document: TrustRootDocument): Promise<void>
  getLatestTrustRootDocument(): Promise<TrustRootDocument | null>

  insertRollover(rollover: NewRollover): Promise<MasterRolloverRow>
  listRollovers(): Promise<MasterRolloverRow[]>

  insertRotation(rotation: NewRotation): Promise<NodeRotationRow>
  listRotations(nodeId: string): Promise<NodeRotationRow[]>
  findRotation(nodeId: string, newKeyId: string): Promise<NodeRotationRow | null>

  insertChallenge(challenge: RegistrationChallenge): Promise<void>
  getChallenge(nonce: string): Promise<RegistrationChallenge | null>
  markChallengeUsed(nonce: string): Promise<void>
  deleteExpiredChallenges(now: Date): Promise<number>

  /** Records one submission attempt and returns the count for this identity in the last hour (U11 rate limit). */
  recordSubmission(operatorIdentity: string, at: Date): Promise<number>

  insertCertification(certification: CertificationRecord): Promise<void>
  getCertification(nodeId: string): Promise<CertificationRecord | null>

  insertRetirement(retirement: RetirementRecord): Promise<void>
  getRetirement(nodeId: string): Promise<RetirementRecord | null>

  storePublishedDocument(document: DirectoryDocument): Promise<void>
  getLatestPublishedDocument(): Promise<DirectoryDocument | null>
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * In-memory store. Used by the pure package tests and by local proofs
 * that need no database. Every read returns a deep copy, so callers can
 * never mutate stored state by aliasing — the same guarantee the Postgres
 * store gets from the round trip.
 */
export class MemoryDirectoryStore implements DirectoryStore {
  private readonly records = new Map<string, StoredDirectoryRecord>()
  private readonly transitions: DirectoryTransition[] = []
  private readonly tombstones = new Map<string, DirectoryTombstone>()
  private readonly trustRoots = new Map<string, TrustRootRow>()
  private trustRootDocuments: TrustRootDocument[] = []
  private readonly rollovers: MasterRolloverRow[] = []
  private readonly rotations: NodeRotationRow[] = []
  private readonly challenges = new Map<string, RegistrationChallenge>()
  private readonly submissions: Array<{operatorIdentity: string; at: string}> = []
  private readonly certifications = new Map<string, CertificationRecord>()
  private readonly retirements = new Map<string, RetirementRecord>()
  private publishedDocuments: DirectoryDocument[] = []

  async insertRecord(record: StoredDirectoryRecord): Promise<void> {
    for (const existing of this.records.values()) {
      if (existing.short_name === record.short_name && existing.node_id !== record.node_id) {
        const error = new Error(
          `duplicate key value violates unique constraint "greenfield_directory_records_short_name_key"`,
        ) as Error & {code: string}
        error.code = '23505'
        throw error
      }
    }
    this.records.set(record.node_id, clone(record))
  }

  async getRecordByNodeId(nodeId: string): Promise<StoredDirectoryRecord | null> {
    const record = this.records.get(nodeId)
    return record ? clone(record) : null
  }

  async getRecordByShortName(shortName: string): Promise<StoredDirectoryRecord | null> {
    for (const record of this.records.values()) {
      if (record.short_name === shortName) return clone(record)
    }
    return null
  }

  async listRecords(): Promise<StoredDirectoryRecord[]> {
    return [...this.records.values()].map(clone).sort((a, b) => a.node_id.localeCompare(b.node_id))
  }

  async updateRecord(
    nodeId: string,
    patch: Partial<Omit<StoredDirectoryRecord, 'node_id'>>,
  ): Promise<StoredDirectoryRecord | null> {
    const record = this.records.get(nodeId)
    if (!record) return null
    if (patch.short_name !== undefined) {
      for (const existing of this.records.values()) {
        if (existing.short_name === patch.short_name && existing.node_id !== nodeId) {
          // Same answer as the Postgres store when the unique constraint
          // catches a name taken between the service check and the
          // update: 409 SHORT_NAME_UNAVAILABLE, not a raw 23505.
          throw new DirectoryError('SHORT_NAME_UNAVAILABLE', 'short_name is already held by another node')
        }
      }
    }
    const updated = {...clone(record), ...clone(patch)}
    this.records.set(nodeId, updated)
    return clone(updated)
  }

  async deleteRecord(nodeId: string): Promise<void> {
    this.records.delete(nodeId)
  }

  async countPending(): Promise<number> {
    let count = 0
    for (const record of this.records.values()) if (record.status === 'pending') count += 1
    return count
  }

  async listOldestPending(limit: number): Promise<StoredDirectoryRecord[]> {
    return [...this.records.values()]
      .filter(record => record.status === 'pending')
      .sort((a, b) => a.registered_at.localeCompare(b.registered_at))
      .slice(0, limit)
      .map(clone)
  }

  async listExpiredPending(now: Date): Promise<StoredDirectoryRecord[]> {
    const nowMs = now.getTime()
    return [...this.records.values()]
      .filter(
        record =>
          record.status === 'pending' &&
          new Date(record.registered_at).getTime() + 7 * 24 * 60 * 60 * 1000 <= nowMs,
      )
      .map(clone)
  }

  async insertTransition(transition: NewTransition): Promise<DirectoryTransition> {
    const row: DirectoryTransition = {
      id: transition.id ?? randomUUID(),
      created_at: transition.created_at ?? new Date().toISOString(),
      ...transition,
    }
    this.transitions.push(clone(row))
    return clone(row)
  }

  async listTransitions(nodeId: string): Promise<DirectoryTransition[]> {
    return this.transitions
      .filter(row => row.node_id === nodeId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map(clone)
  }

  async insertTombstone(tombstone: DirectoryTombstone): Promise<void> {
    this.tombstones.set(tombstone.node_id, clone(tombstone))
  }

  async getTombstone(nodeId: string): Promise<DirectoryTombstone | null> {
    const row = this.tombstones.get(nodeId)
    return row ? clone(row) : null
  }

  async listTombstones(): Promise<DirectoryTombstone[]> {
    return [...this.tombstones.values()].map(clone).sort((a, b) => a.node_id.localeCompare(b.node_id))
  }

  async upsertTrustRoot(root: TrustRootRow): Promise<void> {
    this.trustRoots.set(root.key_id, clone(root))
  }

  async listTrustRoots(): Promise<TrustRootRow[]> {
    return [...this.trustRoots.values()].map(clone).sort((a, b) => a.key_id.localeCompare(b.key_id))
  }

  async getTrustRoot(keyId: string): Promise<TrustRootRow | null> {
    const row = this.trustRoots.get(keyId)
    return row ? clone(row) : null
  }

  async storeTrustRootDocument(document: TrustRootDocument): Promise<void> {
    this.trustRootDocuments.push(clone(document))
  }

  async getLatestTrustRootDocument(): Promise<TrustRootDocument | null> {
    const sorted = [...this.trustRootDocuments].sort((a, b) => b.issued_at.localeCompare(a.issued_at))
    return sorted[0] ? clone(sorted[0]) : null
  }

  async insertRollover(rollover: NewRollover): Promise<MasterRolloverRow> {
    const row: MasterRolloverRow = {
      id: rollover.id ?? randomUUID(),
      created_at: rollover.created_at ?? new Date().toISOString(),
      ...rollover,
    }
    this.rollovers.push(clone(row))
    return clone(row)
  }

  async listRollovers(): Promise<MasterRolloverRow[]> {
    return this.rollovers.map(clone).sort((a, b) => a.created_at.localeCompare(b.created_at))
  }

  async insertRotation(rotation: NewRotation): Promise<NodeRotationRow> {
    const row: NodeRotationRow = {
      id: rotation.id ?? randomUUID(),
      created_at: rotation.created_at ?? new Date().toISOString(),
      ...rotation,
    }
    this.rotations.push(clone(row))
    return clone(row)
  }

  async listRotations(nodeId: string): Promise<NodeRotationRow[]> {
    return this.rotations
      .filter(row => row.node_id === nodeId)
      .sort((a, b) => a.rotated_at.localeCompare(b.rotated_at))
      .map(clone)
  }

  async findRotation(nodeId: string, newKeyId: string): Promise<NodeRotationRow | null> {
    const row = this.rotations.find(item => item.node_id === nodeId && item.new_key_id === newKeyId)
    return row ? clone(row) : null
  }

  async insertChallenge(challenge: RegistrationChallenge): Promise<void> {
    this.challenges.set(challenge.nonce, clone(challenge))
  }

  async getChallenge(nonce: string): Promise<RegistrationChallenge | null> {
    const row = this.challenges.get(nonce)
    return row ? clone(row) : null
  }

  async markChallengeUsed(nonce: string): Promise<void> {
    const row = this.challenges.get(nonce)
    if (row) row.used = true
  }

  async deleteExpiredChallenges(now: Date): Promise<number> {
    let deleted = 0
    for (const [nonce, row] of this.challenges) {
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        this.challenges.delete(nonce)
        deleted += 1
      }
    }
    return deleted
  }

  async recordSubmission(operatorIdentity: string, at: Date): Promise<number> {
    this.submissions.push({operatorIdentity, at: at.toISOString()})
    const hourAgo = at.getTime() - 60 * 60 * 1000
    return this.submissions.filter(
      row => row.operatorIdentity === operatorIdentity && new Date(row.at).getTime() > hourAgo,
    ).length
  }

  async insertCertification(certification: CertificationRecord): Promise<void> {
    this.certifications.set(certification.node_id, clone(certification))
  }

  async getCertification(nodeId: string): Promise<CertificationRecord | null> {
    const row = this.certifications.get(nodeId)
    return row ? clone(row) : null
  }

  async insertRetirement(retirement: RetirementRecord): Promise<void> {
    this.retirements.set(retirement.node_id, clone(retirement))
  }

  async getRetirement(nodeId: string): Promise<RetirementRecord | null> {
    const row = this.retirements.get(nodeId)
    return row ? clone(row) : null
  }

  async storePublishedDocument(document: DirectoryDocument): Promise<void> {
    this.publishedDocuments.push(clone(document))
  }

  async getLatestPublishedDocument(): Promise<DirectoryDocument | null> {
    // Compare instants, not raw strings: a valid offset spelling such
    // as 12:00+02:00 is 10:00Z and must not outrank a newer 10:30Z
    // document (the signed spelling itself is never rewritten). The
    // Postgres store gets this from its TIMESTAMPTZ column. At the
    // same instant the last stored document wins. An unparseable
    // issued_at is returned rather than silently skipped, so the
    // service guard fails closed on store corruption.
    let latest: DirectoryDocument | null = null
    let latestIssued = Number.NEGATIVE_INFINITY
    for (const document of this.publishedDocuments) {
      const issued = Date.parse(document.issued_at)
      if (!Number.isFinite(issued)) return clone(document)
      if (!latest || issued >= latestIssued) {
        latest = document
        latestIssued = issued
      }
    }
    return latest ? clone(latest) : null
  }
}
