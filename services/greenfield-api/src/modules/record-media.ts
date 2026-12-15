import type {Kysely, Transaction} from 'kysely'
import type {Database} from '../database/types.js'
import {moduleError} from './module-errors.js'

/**
 * Governed Record Media v1 server DTO (2026-12-15). Ids only: no URL, no
 * filename, no storage key ever leaves through the governed list/detail
 * join. kind, dimensions, duration and derivative presence come from the
 * attachment row the server probed, never from bind input. A binding
 * whose asset is missing or no longer ready is simply not joined, so the
 * host renders its honest unavailable state instead of another asset.
 *
 * There is deliberately no progress field yet: account progress needs a
 * host-owned table and no migration number is safe today (187 is the
 * fenced tip, 188/189 are provisional on several open PRs). The field
 * arrives additively with that migration; nothing here invents one.
 */
export const GOVERNED_MEDIA_ROLE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
export const MAX_MEDIA_ROLES = 4

export type GovernedRecordMedia = {
  bindingId: string
  assetId: string
  role: string
  order: number
  kind: string
  contentType: string
  size: number
  width: number | null
  height: number | null
  durationSeconds: number | null
  hasThumbnail: boolean
  hasPreview: boolean
  caption?: string
}

export function validateMediaRoles(value: string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_MEDIA_ROLES
    || new Set(value).size !== value.length
    || value.some(role => typeof role !== 'string' || !GOVERNED_MEDIA_ROLE_PATTERN.test(role))) {
    throw moduleError('VALIDATION_FAILED', `mediaRoles must be 1-${MAX_MEDIA_ROLES} unique governed media roles`)
  }
  return value
}

/** Parses `mediaRoles=poster,video`; a present-but-empty value fails closed. */
export function parseMediaRolesParam(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw moduleError('VALIDATION_FAILED', 'Invalid mediaRoles')
  return validateMediaRoles(value.split(','))
}

type MediaDb = Kysely<Database> | Transaction<Database>

/**
 * One query for a whole page: bindings for the caller's own records in
 * the requested roles, joined to the ready attachment row. The caller
 * checks collection and media read grants before calling; owner scoping
 * here is the isolation boundary, so another account's binding can never
 * ride along on a shared record id.
 */
export async function governedMediaForRecords(
  db: MediaDb,
  input: {ownerAccountId: string; moduleIds: string[]; recordType: string; recordIds: string[]; roles: string[]},
): Promise<Map<string, GovernedRecordMedia[]>> {
  const byRecord = new Map<string, GovernedRecordMedia[]>()
  if (input.recordIds.length === 0) return byRecord
  const rows = await db.selectFrom('greenfield_module_record_media_bindings as binding')
    .innerJoin('attachments as asset', 'asset.attachment_id', 'binding.asset_id')
    .select([
      'binding.binding_id', 'binding.record_id', 'binding.asset_id', 'binding.role',
      'binding.order_index', 'binding.caption',
      'asset.kind', 'asset.mime_type', 'asset.byte_size', 'asset.width', 'asset.height',
      'asset.duration_seconds', 'asset.thumbnail_key', 'asset.preview_key',
    ])
    .where('binding.record_owner_account_id', '=', input.ownerAccountId)
    .where('binding.module_id', 'in', input.moduleIds)
    .where('binding.record_type', '=', input.recordType)
    .where('binding.record_id', 'in', input.recordIds)
    .where('binding.role', 'in', input.roles)
    .where('asset.status', '=', 'ready')
    .orderBy('binding.order_index')
    .execute()
  for (const row of rows) {
    const media = byRecord.get(row.record_id) ?? []
    media.push({
      bindingId: row.binding_id,
      assetId: row.asset_id,
      role: row.role!,
      order: row.order_index,
      kind: row.kind,
      contentType: row.mime_type,
      size: Number(row.byte_size),
      width: row.width,
      height: row.height,
      durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
      hasThumbnail: row.thumbnail_key !== null,
      hasPreview: row.preview_key !== null,
      caption: row.caption ?? undefined,
    })
    byRecord.set(row.record_id, media)
  }
  return byRecord
}

/**
 * The canonical media fields the legacy record.media binding response
 * gains additively. Null when the asset row is gone, so the binding
 * itself still lists exactly as before.
 */
export async function canonicalMediaFields(
  db: MediaDb,
  assetIds: string[],
): Promise<Map<string, Omit<GovernedRecordMedia, 'bindingId' | 'assetId' | 'role' | 'order' | 'caption'>>> {
  const byAsset = new Map<string, Omit<GovernedRecordMedia, 'bindingId' | 'assetId' | 'role' | 'order' | 'caption'>>()
  if (assetIds.length === 0) return byAsset
  const rows = await db.selectFrom('attachments')
    .select(['attachment_id', 'kind', 'mime_type', 'byte_size', 'width', 'height', 'duration_seconds', 'thumbnail_key', 'preview_key'])
    .where('attachment_id', 'in', [...new Set(assetIds)])
    .execute()
  for (const row of rows) {
    byAsset.set(row.attachment_id, {
      kind: row.kind,
      contentType: row.mime_type,
      size: Number(row.byte_size),
      width: row.width,
      height: row.height,
      durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
      hasThumbnail: row.thumbnail_key !== null,
      hasPreview: row.preview_key !== null,
    })
  }
  return byAsset
}
