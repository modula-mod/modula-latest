import {createHash} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {GreenfieldEventBus} from '../events/index.js'
import {uuidv7} from '../lib/uuidv7.js'
import {moduleError} from './module-errors.js'
import {collectionPermission, GreenfieldModuleRuntimeAccessService} from './runtime-access.js'
import {GreenfieldModuleViewService} from './view-service.js'
import {isRecordsOwnDefinition} from '../product-standard/rn-records-own.js'

type ExportFormat = 'json' | 'markdown' | 'plain-text' | 'zip'

export class GreenfieldModuleExportService {
  private readonly access: GreenfieldModuleRuntimeAccessService
  private readonly views: GreenfieldModuleViewService

  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
  ) {
    this.access = new GreenfieldModuleRuntimeAccessService(db, config)
    this.views = new GreenfieldModuleViewService(db, config)
  }

  async create(accountId: string, moduleId: string, input: {format?: string} = {}) {
    const format = normalizeFormat(input.format)
    const context = await this.access.resolve(accountId, moduleId, {requireEnabled: true})
    const collections = await this.views.collectionsForRelease(context)
    for (const collection of collections) this.access.enforceCapability(context, collectionPermission(moduleId, collection.collection, 'read'))

    // Complete export: page through every matching row in bounded
    // batches on a stable (collection, record_id) keyset instead of the
    // old single 1,000-row read, which silently truncated larger
    // collections while presenting the result as a complete export.
    // The loop only ends on a short batch, so a returned export is
    // complete by construction and the manifest says so.
    // records.own@1 exports also include soft-deleted records (marked
    // with deletedAt): the contract's complete export covers active and
    // soft-deleted rows. Other products keep the historical
    // active-only shape.
    const includeDeleted = collections.some(isRecordsOwnDefinition)
    type ExportRow = {
      record_id: string
      collection: string
      revision: number
      created_at: Date
      updated_at: Date
      deleted_at: Date | null
      data: unknown
    }
    const rows: ExportRow[] = []
    let cursor: {collection: string; recordId: string} | null = null
    for (;;) {
      let query = this.db
        .selectFrom('greenfield_module_records')
        .selectAll()
        .where('account_id', '=', accountId)
        .where('module_id', '=', moduleId)
      if (!includeDeleted) query = query.where('deleted_at', 'is', null) as typeof query
      if (cursor) {
        const at = cursor
        query = query.where(eb => eb.or([
          eb('collection', '>', at.collection),
          eb.and([eb('collection', '=', at.collection), eb('record_id', '>', at.recordId)]),
        ])) as typeof query
      }
      const batch = await query.orderBy('collection').orderBy('record_id').limit(500).execute()
      rows.push(...(batch as unknown as ExportRow[]))
      if (batch.length < 500) break
      const last = batch[batch.length - 1]!
      cursor = {collection: last.collection, recordId: last.record_id}
    }
    const deletedCount = rows.filter(row => row.deleted_at !== null).length
    const manifest = {
      moduleId,
      moduleVersion: context.version,
      standardVersion: standardVersion(context.manifest),
      dataSchemaVersion: dataSchemaVersion(context.manifest),
      exportedAt: new Date().toISOString(),
      recordCount: rows.length,
      activeRecordCount: rows.length - deletedCount,
      deletedRecordCount: deletedCount,
      complete: true,
    }
    const body = renderExport(format, manifest, rows.map(row => ({
      recordId: row.record_id,
      collection: row.collection,
      revision: row.revision,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      ...(row.deleted_at ? {deletedAt: row.deleted_at.toISOString()} : {}),
      data: row.data,
    })))
    const outputHash = sha256(typeof body === 'string' ? body : canonicalJsonStringify(body))
    const exportId = uuidv7()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_module_export_jobs')
        .values({
          export_id: exportId,
          account_id: accountId,
          module_id: moduleId,
          installation_id: context.installationId,
          format,
          state: 'completed',
          manifest,
          record_count: rows.length,
          output_ref: `sha256:${outputHash}`,
          failure_code: null,
          created_by: accountId,
          created_at: now,
          updated_at: now,
          completed_at: now,
        })
        .execute()
      await new GreenfieldEventBus(trx).publish({
        eventType: `${moduleId.split('.').at(-1) ?? moduleId}.note.exported`,
        aggregateType: 'noteExport',
        aggregateId: exportId,
        aggregateVersion: 1,
        accountId,
        visibility: 'account',
        classification: 'sensitive',
        idempotencyKey: `module-export:${exportId}`,
        payload: {exportId, moduleId, format, recordCount: rows.length, outputHash},
        metadata: {source: 'greenfield.module-export'},
      })
    })
    return {exportId, format, manifest, outputHash, body}
  }
}

function normalizeFormat(value: unknown): ExportFormat {
  if (value === 'json' || value === 'markdown' || value === 'plain-text' || value === 'zip') return value
  throw moduleError('VALIDATION_FAILED', 'Unsupported export format')
}

function renderExport(format: ExportFormat, manifest: Record<string, unknown>, rows: Array<Record<string, unknown>>) {
  if (format === 'json') return JSON.stringify({manifest, records: rows}, null, 2)
  if (format === 'markdown') return rows.map(row => {
    const data = record(row.data)
    return `# ${stringField(data.title) ?? row.recordId}\n\n${stringField(data.plainTextProjection) ?? ''}\n`
  }).join('\n---\n')
  if (format === 'plain-text') return rows.map(row => {
    const data = record(row.data)
    return `${stringField(data.title) ?? row.recordId}\n${stringField(data.plainTextProjection) ?? ''}`
  }).join('\n\n')
  return {
    'manifest.json': JSON.stringify(manifest, null, 2),
    'records.json': JSON.stringify(rows, null, 2),
  }
}

function standardVersion(manifest: {extensions?: Record<string, unknown>}) {
  return stringField(record(record(manifest.extensions).standard).standardVersion) ?? 'unknown'
}

function dataSchemaVersion(manifest: {extensions?: Record<string, unknown>}) {
  return stringField(record(record(manifest.extensions).standard).dataSchemaVersion) ?? 'unknown'
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
