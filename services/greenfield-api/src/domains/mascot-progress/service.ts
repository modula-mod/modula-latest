import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {AuditRepository} from '../audit/repository.js'

export type MascotProgressDto = {
  progress: Record<string, unknown>
  version: number
  updatedAt: string
}

export type MascotProgressPatch = {
  progress?: unknown
  expectedVersion?: number
}

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

function cleanProgress(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('progress must be an object'), {code: 'VALIDATION_FAILED'})
  }
  const serialized = JSON.stringify(value)
  if (serialized.length > 32_768) {
    throw Object.assign(new Error('progress is too large'), {code: 'VALIDATION_FAILED'})
  }
  return value as Record<string, unknown>
}

function mapProgress(row: {progress: unknown; version: number; updated_at: Date}): MascotProgressDto {
  return {
    progress:
      row.progress && typeof row.progress === 'object' && !Array.isArray(row.progress)
        ? (row.progress as Record<string, unknown>)
        : {},
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  }
}

/**
 * M13: per-account Moliboo mascot progress (coins, streak, achievements,
 * owned wardrobe items). Mirrors BoardLayoutService exactly — one row per
 * account, optimistic-concurrency version, created on first read — so the
 * state follows the account across devices and never leaks to the next
 * account on the same device the way the old global on-device key did.
 * The progress payload is opaque client state (validated as a bounded
 * JSON object); the game-authoritative care state stays in the Moliboo
 * game service.
 */
export class MascotProgressService {
  constructor(private readonly db: ModulaDb) {}

  async get(accountId: string): Promise<MascotProgressDto> {
    let row = await this.db
      .selectFrom('greenfield_mascot_progress')
      .selectAll()
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!row) {
      await this.db
        .insertInto('greenfield_mascot_progress')
        .values({account_id: accountId, progress: jsonb({}), version: 1, updated_at: new Date()})
        .execute()
      row = await this.db
        .selectFrom('greenfield_mascot_progress')
        .selectAll()
        .where('account_id', '=', accountId)
        .executeTakeFirstOrThrow()
    }
    return mapProgress(row)
  }

  async patch(accountId: string, patch: MascotProgressPatch): Promise<MascotProgressDto> {
    const current = await this.get(accountId)
    if (patch.expectedVersion !== undefined && patch.expectedVersion !== current.version) {
      throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
    }
    const progress = patch.progress === undefined ? current.progress : cleanProgress(patch.progress)
    const now = new Date()
    const updated = await this.db
      .updateTable('greenfield_mascot_progress')
      .set({progress: jsonb(progress), version: current.version + 1, updated_at: now})
      .where('account_id', '=', accountId)
      .where('version', '=', current.version)
      .executeTakeFirst()
    if (!Number(updated.numUpdatedRows)) throw Object.assign(new Error('Version conflict'), {code: 'CONFLICT'})
    await new AuditRepository(this.db).append(
      'mascot.progress.updated',
      {version: current.version + 1},
      {type: 'greenfield_mascot_progress', id: accountId, actorId: null},
    )
    return this.get(accountId)
  }
}
