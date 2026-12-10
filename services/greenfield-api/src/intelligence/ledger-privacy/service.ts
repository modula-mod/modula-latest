/**
 * Mission erasure tombstones (migration 179).
 *
 * Owner only, terminal missions only, idempotent. The mission row is locked
 * FOR UPDATE while ownership, terminal status and any existing tombstone
 * are checked, and read paths take the same row FOR SHARE before reading
 * tombstones, so an erasure and a read can never interleave into a leak:
 * either the read finishes first, or the tombstone is already visible.
 * Terminal is irreversible in the state machine and in PostgreSQL, so a
 * tombstoned mission can never run again and grow new content.
 *
 * Foreign and missing missions are one 404. The client sets nothing: scope
 * is mission_payloads and reason is user_erasure; the schema retention
 * reason has no producer, no sweep and no invented period. No Ledger row
 * is updated or deleted, and no new Ledger event is appended either: the
 * tombstone itself is the record, and appending to a Ledger whose payloads
 * are being redacted would add nothing accountable.
 */
import {isTerminalMissionStatus} from '@modula/intelligence-contracts'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'
import type {LedgerTombstone} from './redact.js'

export class LedgerPrivacyError extends Error {
  readonly code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT'
  readonly reasonCode: string
  constructor(code: LedgerPrivacyError['code'], reasonCode: string, message: string) {
    super(message)
    this.name = 'LedgerPrivacyError'
    this.code = code
    this.reasonCode = reasonCode
  }
}

export type ErasureStatus = {
  missionId: string
  redacted: boolean
  tombstone: LedgerTombstone | null
  /** Said plainly on the wire: v1 is logical redaction, not deletion. */
  physicalErasure: 'not_performed'
}

export class IntelligenceLedgerPrivacyService {
  constructor(private readonly db: ModulaDb) {}

  async erase(accountId: string, missionId: string, body: unknown): Promise<ErasureStatus> {
    requireEmptyBody(body)
    return this.db.transaction().execute(async trx => {
      const mission = await trx.selectFrom('intelligence_missions').selectAll()
        .where('mission_id', '=', missionId).forUpdate().executeTakeFirst()
      if (!mission || mission.owner_account_id !== accountId) {
        throw new LedgerPrivacyError('NOT_FOUND', 'MISSION_NOT_FOUND', 'Mission not found')
      }
      const existing = await trx.selectFrom('intelligence_ledger_tombstones').selectAll()
        .where('mission_id', '=', missionId).where('scope', '=', 'mission_payloads')
        .executeTakeFirst()
      if (existing) return status(missionId, toTombstone(existing))
      if (!isTerminalMissionStatus(mission.status)) {
        throw new LedgerPrivacyError('CONFLICT', 'MISSION_NOT_TERMINAL',
          'Only a terminal mission can be erased; cancel it first')
      }
      const row = {
        tombstone_id: uuidv7(),
        mission_id: missionId,
        owner_account_id: accountId,
        scope: 'mission_payloads' as const,
        reason: 'user_erasure' as const,
        created_at: new Date(),
      }
      await trx.insertInto('intelligence_ledger_tombstones').values(row).execute()
      return status(missionId, toTombstone(row))
    })
  }

  async erasure(accountId: string, missionId: string): Promise<ErasureStatus> {
    return this.db.transaction().execute(async trx => {
      const mission = await trx.selectFrom('intelligence_missions').select(['owner_account_id'])
        .where('mission_id', '=', missionId).forShare().executeTakeFirst()
      if (!mission || mission.owner_account_id !== accountId) {
        throw new LedgerPrivacyError('NOT_FOUND', 'MISSION_NOT_FOUND', 'Mission not found')
      }
      const row = await trx.selectFrom('intelligence_ledger_tombstones').selectAll()
        .where('mission_id', '=', missionId).where('scope', '=', 'mission_payloads')
        .executeTakeFirst()
      return status(missionId, row ? toTombstone(row) : null)
    })
  }
}

function status(missionId: string, tombstone: LedgerTombstone | null): ErasureStatus {
  return {missionId, redacted: tombstone !== null, tombstone, physicalErasure: 'not_performed'}
}

export function toTombstone(row: {
  tombstone_id: string; mission_id: string; scope: 'mission_payloads'
  reason: 'user_erasure' | 'retention'; created_at: Date
}): LedgerTombstone {
  return {
    id: row.tombstone_id, missionId: row.mission_id, scope: row.scope,
    reason: row.reason, createdAt: row.created_at.toISOString(),
  }
}

/** Closed shape in code: no field at all, so no client-set scope or reason. */
function requireEmptyBody(body: unknown): void {
  if (body === undefined || body === null) return
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
    throw new LedgerPrivacyError('VALIDATION_FAILED', 'UNKNOWN_FIELD',
      'Erasure takes no fields; scope and reason are not client-set')
  }
}
