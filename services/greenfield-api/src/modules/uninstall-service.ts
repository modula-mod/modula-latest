import {createHash} from 'node:crypto'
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
  manifest: {moduleId: string; moduleVersion: string; exportedAt: string; recordCount: number; truncated: false}
  outputHash: string
  body: string
}

/**
 * Export the account's own live module records and record a completed export
 * job, using the caller's database handle so the uninstall path can run this
 * inside the same transaction that enqueues the transition. Export bodies are
 * not stored server-side (the export-job table holds only a hash), so the body
 * is returned inline to the caller; the worker later verifies this completed
 * job before deleting anything. Deliberately does not require the module to be
 * enabled, current or production-trusted: this is the user's own data, read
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
  const rows = await db
    .selectFrom('greenfield_module_records')
    .selectAll()
    .where('account_id', '=', input.accountId)
    .where('module_id', 'in', [...moduleIdFamily(canonicalId)])
    .where('deleted_at', 'is', null)
    .orderBy('collection')
    .orderBy('record_id')
    .limit(MODULE_UNINSTALL_EXPORT_RECORD_LIMIT + 1)
    .execute()
  if (rows.length > MODULE_UNINSTALL_EXPORT_RECORD_LIMIT) {
    throw moduleError('VALIDATION_FAILED', `Export-then-delete is limited to ${MODULE_UNINSTALL_EXPORT_RECORD_LIMIT} records; nothing was exported or deleted`)
  }
  const manifest = {
    moduleId: canonicalId,
    moduleVersion: input.version,
    exportedAt: new Date().toISOString(),
    recordCount: rows.length,
    truncated: false as const,
  }
  const body = JSON.stringify({manifest, records: rows.map((row: any) => ({
    recordId: row.record_id,
    collection: row.collection,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    data: row.data,
  }))}, null, 2)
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

  async uninstall(accountId: string, moduleId: string, input: {choice?: GreenfieldModuleUninstallChoice; confirmDelete?: boolean; /** Set only by the route after the server-side step-up check; never from the request body. */ recentAuthVerified?: boolean; removeDependants?: boolean; idempotencyKey: string}) {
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
    const exportId = choice === 'exportThenDelete' ? uuidv7() : null
    let moduleExport: ModuleUninstallExport | null = null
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
        // Export inside the transition transaction: if the export fails
        // (for example over the record limit) nothing is enqueued, and the
        // worker only ever sees an exportId whose completed job committed
        // atomically with the uninstall.
        if (exportId) {
          moduleExport = await createModuleUninstallExport(trx, {
            exportId, accountId, moduleId: canonicalId,
            installationId: installed.installationId, version: preview.version,
          })
        }
        await new FeedService(trx as unknown as ModulaDb).removePinsForModule(accountId, canonicalId)
      },
    )
    return moduleExport ? {...transition, export: moduleExport} : transition
  }
}
