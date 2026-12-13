import {createHash} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import type {AppConfig} from '../config/index.js'
import {uuidv7} from '../lib/uuidv7.js'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from './module-errors.js'
import {FeedService} from '../domains/feeds/service.js'
import {GreenfieldModuleDependencyResolver} from './dependency-resolver.js'
import {GreenfieldModuleInstallationService} from './installation-service.js'
import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import {GreenfieldExtensionFabricService} from './extension-fabric-service.js'

export type GreenfieldModuleUninstallChoice = 'keepData' | 'exportThenDelete' | 'deleteData' | 'cancel'

/** Inline uninstall exports are bounded exactly like the module export route. */
export const MODULE_UNINSTALL_EXPORT_RECORD_LIMIT = 1000

export type ModuleUninstallExport = {
  exportId: string
  format: 'json'
  manifest: {moduleId: string; moduleVersion: string; exportedAt: string; recordCount: number; truncated: false; purpose: 'uninstall'; scope: 'records-only'; recordSetHash: string; acknowledgementRequired: true}
  outputHash: string
  body: string
}

/**
 * Export the account's own live module records and record a completed export
 * job. Export bodies are not stored server-side (the export-job table holds only
 * hashes), so the body is returned inline to the caller and NOTHING is
 * enqueued yet: a lost response loses nothing, the installation is untouched
 * and the client simply exports again. Deletion is only enqueued after the
 * client acknowledges it saved this exact export (see
 * acknowledgeModuleUninstallExport), and the worker re-verifies the
 * acknowledged record-set hash inside its deletion transaction.
 * Deliberately does not require the module to be enabled, current or production-trusted: this is the user's own data, read
 * after the route's step-up check, and a disabled or superseded installation
 * must still be exportable. Records only: media bytes, revisions and settings
 * are not included, matching the existing module export. Over the record limit
 * it fails closed rather than truncating.
 */
export async function createModuleUninstallExport(db: any, input: {
  exportId: string
  accountId: string
  moduleId: string
  installationId: string
  version: string
}): Promise<ModuleUninstallExport> {
  const canonicalId = resolveCanonicalModuleId(input.moduleId)
  const rows = await liveModuleRecords(db, input.accountId, canonicalId)
  if (rows.length > MODULE_UNINSTALL_EXPORT_RECORD_LIMIT) {
    throw moduleError('VALIDATION_FAILED', `Export-then-delete is limited to ${MODULE_UNINSTALL_EXPORT_RECORD_LIMIT} records; nothing was exported or deleted`)
  }
  const records = exportedRecords(rows)
  const manifest = {
    moduleId: canonicalId,
    moduleVersion: input.version,
    exportedAt: new Date().toISOString(),
    recordCount: rows.length,
    truncated: false as const,
    purpose: 'uninstall' as const,
    scope: 'records-only' as const,
    recordSetHash: moduleUninstallRecordSetHash(records),
    acknowledgementRequired: true as const,
  }
  const body = JSON.stringify({manifest, records}, null, 2)
  const outputHash = createHash('sha256').update(body, 'utf8').digest('hex')
  const now = new Date()
  await db.insertInto('greenfield_module_export_jobs').values({
    export_id: input.exportId,
    account_id: input.accountId,
    module_id: canonicalId,
    installation_id: input.installationId,
    format: 'json',
    state: 'completed',
    manifest,
    record_count: rows.length,
    output_ref: `sha256:${outputHash}`,
    failure_code: null,
    created_by: input.accountId,
    created_at: now,
    updated_at: now,
    completed_at: now,
  }).execute()
  return {exportId: input.exportId, format: 'json', manifest, outputHash, body}
}

function liveModuleRecords(db: any, accountId: string, canonicalId: string, lock = false) {
  const query = db
    .selectFrom('greenfield_module_records')
    .selectAll()
    .where('account_id', '=', accountId)
    .where('module_id', 'in', [...moduleIdFamily(canonicalId)])
    .where('deleted_at', 'is', null)
    .orderBy('collection')
    .orderBy('record_id')
    .limit(MODULE_UNINSTALL_EXPORT_RECORD_LIMIT + 1)
  return (lock ? query.forUpdate() : query).execute()
}

function exportedRecords(rows: any[]) {
  return rows.map((row: any) => ({
    recordId: row.record_id,
    moduleId: row.module_id,
    collection: row.collection,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    data: row.data,
  }))
}

/**
 * Hash of the exact exported record set (ids, revisions, timestamps and data,
 * canonically serialised), so a same-count in-place update is detected, not
 * just an insert or delete. The worker reconstructs the identical tuple list
 * in uninstall-handler.ts; the export-then-delete test exercises both sides.
 */
export function moduleUninstallRecordSetHash(records: unknown): string {
  return createHash('sha256').update(canonicalJsonStringify(records), 'utf8').digest('hex')
}

/**
 * Phase two of export-then-delete: the client says it saved the export body.
 * Runs inside the uninstall transition transaction. The job must be the exact
 * completed uninstall export for this account/module/installation, not
 * already acknowledged, and the live records (locked FOR UPDATE) must still
 * hash to the exported set; otherwise nothing is enqueued and the client must
 * export again. The acknowledgement is persisted in the job manifest so the
 * worker can refuse any deletion that was never acknowledged.
 */
export async function acknowledgeModuleUninstallExport(db: any, input: {
  exportId: string
  accountId: string
  moduleId: string
  installationId: string
}): Promise<string> {
  const canonicalId = resolveCanonicalModuleId(input.moduleId)
  const job = await db.selectFrom('greenfield_module_export_jobs').selectAll()
    .where('export_id', '=', input.exportId)
    .where('account_id', '=', input.accountId)
    .where('module_id', '=', canonicalId)
    .where('installation_id', '=', input.installationId)
    .where('state', '=', 'completed')
    .forUpdate()
    .executeTakeFirst()
  const manifest = (job?.manifest ?? {}) as any
  if (!job || manifest.purpose !== 'uninstall' || typeof manifest.recordSetHash !== 'string') {
    throw moduleError('VALIDATION_FAILED', 'Uninstall export is missing or not completed; export again before deleting')
  }
  if (manifest.acknowledgedAt) {
    throw moduleError('CONFLICT', 'Uninstall export was already acknowledged; export again before deleting')
  }
  const rows = await liveModuleRecords(db, input.accountId, canonicalId, true)
  if (rows.length !== job.record_count || moduleUninstallRecordSetHash(exportedRecords(rows)) !== manifest.recordSetHash) {
    throw moduleError('CONFLICT', 'Module records changed after the uninstall export; export again before deleting')
  }
  const now = new Date()
  await db.updateTable('greenfield_module_export_jobs')
    .set({manifest: {...manifest, acknowledgedAt: now.toISOString()}, updated_at: now})
    .where('export_id', '=', job.export_id)
    .execute()
  return job.export_id
}

export class GreenfieldModuleUninstallService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
  ) {}

  async preview(accountId: string, moduleId: string) {
    const canonicalId = resolveCanonicalModuleId(moduleId)
    const installed = await new GreenfieldModuleInstallationService(this.db, this.config).getInstalled(accountId, canonicalId)
    if (!installed) throw moduleError('NOT_FOUND', 'Module installation not found')
    const dependants = await new GreenfieldModuleDependencyResolver(this.db).activeDependants(accountId, canonicalId)
    const extensionDependants = await new GreenfieldExtensionFabricService(this.db).activeDependants(accountId, canonicalId)
    const contributions = await this.db
      .selectFrom('greenfield_module_contributions')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.release_id', 'greenfield_module_contributions.release_id')
      .select(['contribution_type', 'contribution_key'])
      .where('greenfield_module_releases.module_id', 'in', [...moduleIdFamily(canonicalId)])
      .where('greenfield_module_releases.version', '=', installed.version)
      .execute()
    const recordCounts = await this.db
      .selectFrom('greenfield_module_records')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('account_id', '=', accountId)
      .where('module_id', 'in', [...moduleIdFamily(canonicalId)])
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return {
      moduleId: canonicalId,
      version: installed.version,
      dependantModules: dependants,
      dependantExtensions: extensionDependants,
      activeJobs: [],
      registeredContributions: contributions,
      recordCounts: Number(recordCounts?.count ?? 0),
      settings: await this.db.selectFrom('greenfield_module_installation_settings').selectAll().where('installation_id', '=', installed.installationId).executeTakeFirst(),
      dataRetentionChoices: ['keepData', 'exportThenDelete', 'deleteData', 'cancel'],
      defaultChoice: 'keepData',
    }
  }

  async uninstall(accountId: string, moduleId: string, input: {choice?: GreenfieldModuleUninstallChoice; confirmDelete?: boolean; /** Set only by the route after the server-side step-up check; never from the request body. */ recentAuthVerified?: boolean; removeDependants?: boolean; idempotencyKey: string; /** Phase two: the export the client saved. */ exportId?: string; /** Phase two: true only after the client saved the export body. */ exportAcknowledged?: boolean}) {
    const canonicalId = resolveCanonicalModuleId(moduleId)
    const choice = input.choice ?? 'keepData'
    if (choice === 'cancel') return {cancelled: true}
    // Validate a data deletion before anything is enqueued (including dependants).
    // exportThenDelete deletes the same records after export, so it takes the same gate.
    if ((choice === 'deleteData' || choice === 'exportThenDelete') && (!input.confirmDelete || !input.recentAuthVerified)) {
      throw moduleError('VALIDATION_FAILED', 'Deleting module records requires recent authentication and explicit confirmation')
    }
    const preview = await this.preview(accountId, canonicalId)
    if (choice === 'exportThenDelete' && (preview.dependantModules.length > 0 || preview.dependantExtensions.length > 0)) {
      // A cascade would delete dependants' records with no export for them.
      throw moduleError('CONFLICT', 'Export-then-delete cannot cascade to dependant products; export and remove dependants separately first')
    }
    if (choice === 'exportThenDelete' && !input.exportId) {
      // Phase one: export only. Nothing is enqueued and the installation is
      // untouched, so a lost response is recoverable by exporting again.
      // Deletion requires a second call carrying this exportId plus
      // exportAcknowledged, after the client has saved the body.
      if (input.exportAcknowledged) {
        throw moduleError('VALIDATION_FAILED', 'exportAcknowledged requires the exportId that was saved')
      }
      const installed = await new GreenfieldModuleInstallationService(this.db, this.config).getInstalled(accountId, canonicalId)
      if (!installed) throw moduleError('NOT_FOUND', 'Module installation not found')
      const moduleExport = await createModuleUninstallExport(this.db, {
        exportId: uuidv7(), accountId, moduleId: canonicalId,
        installationId: installed.installationId, version: preview.version,
      })
      return {
        installationId: installed.installationId, moduleId: canonicalId, status: installed.status,
        phase: 'export_ready', deletionEnqueued: false, acknowledgementRequired: true, export: moduleExport,
      }
    }
    if (choice === 'exportThenDelete' && !input.exportAcknowledged) {
      throw moduleError('VALIDATION_FAILED', 'Export-then-delete requires exportAcknowledged after saving the export body')
    }
    if (preview.dependantModules.length > 0 || preview.dependantExtensions.length > 0) {
      if (!input.removeDependants) throw moduleError('CONFLICT', 'Active dependant products must be removed with the target or cancelled')
      const installations = new GreenfieldModuleInstallationService(this.db, this.config)
      const dependantProductIds = Array.from(new Set([
        ...preview.dependantModules.map(dependant => dependant.module_id),
        ...preview.dependantExtensions.map(dependant => dependant.productId),
      ])).reverse()
      for (const dependantProductId of dependantProductIds) {
        await installations.enqueueTransition(
          accountId,
          dependantProductId,
          'uninstalling',
          'extension.uninstall.requested',
          'module.uninstall',
          `${input.idempotencyKey}:dependant:${dependantProductId}`,
          {dataRetentionChoice: choice, dependencyCascadeFrom: canonicalId},
          // A cascade uninstall removes the dependant's pins too (same
          // invariant as the target below); extension product ids match no
          // pins, so this is a no-op for non-module dependants.
          async trx => {
            await new FeedService(trx as unknown as ModulaDb).removePinsForModule(accountId, resolveCanonicalModuleId(dependantProductId))
          },
        )
      }
    }
    const exportId = choice === 'exportThenDelete' ? input.exportId! : null
    const transition = await new GreenfieldModuleInstallationService(this.db, this.config).enqueueTransition(
      accountId,
      canonicalId,
      'uninstalling',
      'module.uninstall.requested',
      'module.uninstall',
      input.idempotencyKey,
      {dataRetentionChoice: choice, exportOffered: choice !== 'keepData', ...(exportId ? {exportId} : {})},
      // Feed pins are removed atomically with the uninstall transition
      // (design §2.3): the prepare hook runs inside enqueueTransition's
      // transaction, so pins are removed exactly when the uninstall is
      // enqueued — never orphaned on success, never lost on failure.
      async (trx, installed) => {
        // Acknowledge inside the transition transaction: the saved export is
        // re-verified against the locked live records, so the worker only
        // ever sees an acknowledged exportId committed atomically with the
        // uninstall. A mismatch enqueues nothing.
        if (exportId) {
          await acknowledgeModuleUninstallExport(trx, {
            exportId, accountId, moduleId: canonicalId, installationId: installed.installationId,
          })
        }
        await new FeedService(trx as unknown as ModulaDb).removePinsForModule(accountId, canonicalId)
      },
    )
    return exportId ? {...transition, phase: 'deletion_enqueued', deletionEnqueued: true, exportId} : transition
  }
}
