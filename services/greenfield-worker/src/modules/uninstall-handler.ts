import {createHash} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import type {ModulaWorkerDb} from '../database.js'
import {unregisterModuleContributions} from './contribution-registration-handler.js'
import {permanentModuleJob} from './module-job-errors.js'
import {removeStandard2Runtime, setStandard2RuntimeStatus} from './standard2-runtime-registration.js'
import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import {projectExtensionLifecycle} from './extension-fabric-projection.js'
import {cascadeHostLifecycle} from './plugin-host-cascade.js'

export async function handleModuleUninstall(db: ModulaWorkerDb, payload: unknown): Promise<void> {
  const p = payload as any
  if (!p.installationId) throw permanentModuleJob('VALIDATION_FAILED', 'Invalid module.uninstall payload')
  const installed = await db.selectFrom('greenfield_extension_installations').selectAll().where('installation_id', '=', p.installationId).executeTakeFirst()
  if (!installed) throw permanentModuleJob('VALIDATION_FAILED', 'Installation not found')
  const release = await db.selectFrom('greenfield_module_releases').select('release_id').where('extension_version_id', '=', installed.extension_version_id).executeTakeFirst()
  const choice = p.dataRetentionChoice === 'deleteData' || p.dataRetentionChoice === 'exportThenDelete' ? p.dataRetentionChoice : 'keepData'
  const moduleId = resolveCanonicalModuleId(p.moduleId ?? installed.extension_version_id.split('@')[0])
  const family = [...moduleIdFamily(moduleId)]
  const count = await db
    .selectFrom('greenfield_module_records')
    .select(({fn}) => fn.countAll<number>().as('count'))
    .where('account_id', '=', installed.account_id)
    .where('module_id', 'in', family)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  const ledgerResources = await db
    .selectFrom('greenfield_data_resources')
    .leftJoin('greenfield_data_retention_policies', 'greenfield_data_retention_policies.resource_id', 'greenfield_data_resources.resource_id')
    .select([
      'greenfield_data_resources.resource_id',
      'greenfield_data_retention_policies.legal_hold',
    ])
    .where('greenfield_data_resources.installation_id', '=', p.installationId)
    .execute()
  const bindingModes = new Map<string, string[]>()
  for (const resource of ledgerResources) {
    const bindings = await db
      .selectFrom('greenfield_data_storage_bindings')
      .select(['storage_mode'])
      .where('resource_id', '=', resource.resource_id)
      .where('state', '!=', 'RETIRED')
      .execute()
    bindingModes.set(resource.resource_id, bindings.map(binding => binding.storage_mode))
  }
  let verifiedExportId: string | null = null
  let verifiedRecordIds: string[] | null = null
  let recordCount = Number(count?.count ?? 0)
  const deletesData = choice === 'deleteData' || choice === 'exportThenDelete'
  await db.transaction().execute(async trx => {
    // Export-then-delete must never delete on trust, and the check belongs
    // INSIDE this transaction: the exact completed, client-acknowledged
    // uninstall export and the live records are locked FOR UPDATE, and the
    // live set must still hash to the exported set (ids, revisions,
    // timestamps, data) -- a same-count in-place update or a concurrent
    // insert is caught, and any refusal rolls the whole uninstall back.
    if (choice === 'exportThenDelete') {
      if (typeof p.exportId !== 'string' || !p.exportId) {
        throw permanentModuleJob('VALIDATION_FAILED', 'exportThenDelete uninstall has no exportId; refusing to delete unexported records')
      }
      const exportJob = await trx.selectFrom('greenfield_module_export_jobs').selectAll()
        .where('export_id', '=', p.exportId)
        .where('account_id', '=', installed.account_id)
        .where('module_id', '=', moduleId)
        .where('installation_id', '=', p.installationId)
        .where('state', '=', 'completed')
        .forUpdate()
        .executeTakeFirst()
      const manifest = (exportJob?.manifest ?? {}) as any
      if (!exportJob || manifest.purpose !== 'uninstall' || typeof manifest.recordSetHash !== 'string') {
        throw permanentModuleJob('VALIDATION_FAILED', 'exportThenDelete export job is missing or not completed; refusing to delete unexported records')
      }
      if (typeof manifest.acknowledgedAt !== 'string' || !manifest.acknowledgedAt) {
        throw permanentModuleJob('VALIDATION_FAILED', 'exportThenDelete export was never acknowledged as saved; refusing to delete unexported records')
      }
      const rows = await trx.selectFrom('greenfield_module_records').selectAll()
        .where('account_id', '=', installed.account_id)
        .where('module_id', 'in', family)
        .where('deleted_at', 'is', null)
        .orderBy('collection')
        .orderBy('record_id')
        .limit(1001)
        .forUpdate()
        .execute()
      if (rows.length !== exportJob.record_count || uninstallRecordSetHash(rows) !== manifest.recordSetHash) {
        throw permanentModuleJob('VALIDATION_FAILED', 'Module records changed after the uninstall export; refusing to delete unexported records')
      }
      verifiedExportId = exportJob.export_id
      verifiedRecordIds = rows.map(row => row.record_id)
      recordCount = rows.length
    }
    if (release) await unregisterModuleContributions(trx as any, release.release_id)
    await setStandard2RuntimeStatus(trx as any, {
      installationId: p.installationId,
      accountId: installed.account_id,
      moduleId,
      releaseId: release?.release_id ?? null,
      action: 'uninstall',
      status: 'removed',
      jobsPaused: true,
    })
    await projectExtensionLifecycle(trx as any, {
      installationId: p.installationId,
      accountId: installed.account_id,
      productId: moduleId,
      state: 'NOT_INSTALLED',
    })
    if (deletesData) {
      // Export-then-delete deletes exactly the verified exported ids, never a
      // broad sweep that could catch a record inserted after verification.
      if (verifiedRecordIds === null || verifiedRecordIds.length > 0) {
        let deletion = trx
          .updateTable('greenfield_module_records')
          .set({deleted_at: new Date(), updated_at: new Date()})
          .where('account_id', '=', installed.account_id)
          .where('module_id', 'in', family)
          .where('deleted_at', 'is', null)
        if (verifiedRecordIds !== null) deletion = deletion.where('record_id', 'in', verifiedRecordIds)
        await deletion.execute()
      }
    } else {
      await trx
        .updateTable('greenfield_module_records')
        .set({retained_after_uninstall: true, updated_at: new Date()})
        .where('account_id', '=', installed.account_id)
        .where('module_id', 'in', family)
        .where('deleted_at', 'is', null)
        .execute()
    }
    for (const resource of ledgerResources) {
      const modes = bindingModes.get(resource.resource_id) ?? []
      const greenfieldOnly = modes.length > 0 && modes.every(mode => mode === 'greenfield-records')
      const lifecycleState = deletesData && resource.legal_hold
        ? 'RETAINED'
        : deletesData && greenfieldOnly
          ? 'DELETED'
          : deletesData
            ? 'DELETE_PENDING'
            : 'RETAINED'
      await trx
        .updateTable('greenfield_data_resources')
        .set({
          lifecycle_state: lifecycleState,
          deleted_at: lifecycleState === 'DELETED' ? new Date() : null,
          updated_at: new Date(),
        })
        .where('resource_id', '=', resource.resource_id)
        .execute()
      await trx
        .updateTable('greenfield_data_storage_bindings')
        .set({state: 'RETIRED', retired_at: new Date(), updated_at: new Date()})
        .where('resource_id', '=', resource.resource_id)
        .execute()
      if (lifecycleState === 'DELETED') {
        await trx
          .updateTable('greenfield_data_resource_owners')
          .set({released_at: new Date()})
          .where('resource_id', '=', resource.resource_id)
          .where('released_at', 'is', null)
          .execute()
      }
    }
    await removeStandard2Runtime(trx as any, p.installationId)
    await trx
      .insertInto('greenfield_module_data_retention')
      .values({
        retention_id: `module-retention:${p.installationId}:${Date.now()}`,
        account_id: installed.account_id,
        module_id: moduleId,
        installation_id: p.installationId,
        choice,
        record_count: recordCount,
        export_id: verifiedExportId,
        completed_at: new Date(),
        created_at: new Date(),
      })
      .execute()
    await trx.updateTable('greenfield_extension_installations').set({status: 'removed', updated_at: new Date()}).where('installation_id', '=', p.installationId).execute()
    // D-PLUG-4: uninstalling the host uninstalls its plugins.
    await cascadeHostLifecycle(trx as any, {accountId: installed.account_id, hostModuleId: moduleId, action: 'uninstall'})
  })
}

/**
 * Identical tuple list and hash to moduleUninstallRecordSetHash in the API's
 * uninstall-service.ts (export side); the export-then-delete test exercises
 * both sides, so drift fails the suite.
 */
function uninstallRecordSetHash(rows: any[]): string {
  const records = rows.map((row: any) => ({
    recordId: row.record_id,
    moduleId: row.module_id,
    collection: row.collection,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    data: row.data,
  }))
  return createHash('sha256').update(canonicalJsonStringify(records), 'utf8').digest('hex')
}
