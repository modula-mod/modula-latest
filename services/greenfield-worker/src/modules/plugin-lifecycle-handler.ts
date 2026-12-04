import type {WorkerConfig} from '../config.js'
import type {ModulaWorkerDb} from '../database.js'
import {permanentModuleJob} from './module-job-errors.js'
import {applyPluginLifecycleTransition, type PluginLifecycleAction} from './plugin-host-cascade.js'

const PLUGIN_ACTIONS = new Set(['install', 'enable', 'disable', 'configure', 'uninstall'])

/**
 * Module-declared plugin lifecycle (D-PLUG-4). The runner passes the job type
 * through; the handler resolves the plugins the host module declares in its
 * release manifest (`contributions.plugins` — bundled plugins, or the plugin's
 * own self-declaration) and applies the lifecycle transition to each installed
 * one: hook-subscription reconcile + runtime projection. Community execution
 * stays gated. A plugin with no installation is skipped, never failed.
 */
export async function handleModulePluginLifecycle(db: ModulaWorkerDb, config: WorkerConfig, payload: unknown): Promise<void> {
  const p = payload as any
  if (!p?.installationId && !p?.moduleId) throw permanentModuleJob('VALIDATION_FAILED', 'Invalid module plugin lifecycle payload')
  if (!config.moduleCommunityExecutionEnabled && p.trustLevel && p.trustLevel !== 'firstParty') {
    throw permanentModuleJob('VALIDATION_FAILED', 'Community plugin execution is disabled')
  }
  const action = String(p.jobType ?? p.action ?? '').replace('module.plugin.', '')
  if (!PLUGIN_ACTIONS.has(action)) return
  const workerDb = db as any
  const host = await workerDb
    .selectFrom('greenfield_extension_installations')
    .select(['installation_id', 'account_id', 'extension_version_id'])
    .where('installation_id', '=', p.installationId)
    .executeTakeFirst()
  if (!host) return
  const release = await workerDb
    .selectFrom('greenfield_module_releases')
    .innerJoin('greenfield_module_versions', 'greenfield_module_versions.module_version_id', 'greenfield_module_releases.module_version_id')
    .select(['greenfield_module_versions.manifest'])
    .where('greenfield_module_releases.extension_version_id', '=', host.extension_version_id)
    .executeTakeFirst()
  const manifest = (release?.manifest ?? {}) as {contributions?: {plugins?: Array<{pluginId: string}>}}
  const declared = manifest.contributions?.plugins ?? []
  for (const plugin of declared) {
    const installation = await workerDb
      .selectFrom('greenfield_extension_installations')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
      .select(['greenfield_extension_installations.installation_id as installation_id'])
      .where('greenfield_extension_installations.account_id', '=', host.account_id)
      .where('greenfield_module_releases.module_id', '=', plugin.pluginId)
      .executeTakeFirst()
    if (!installation) continue
    await applyPluginLifecycleTransition(db, {
      accountId: host.account_id,
      pluginId: plugin.pluginId,
      installationId: installation.installation_id,
      hostModuleId: p.moduleId ?? '',
      action: action as PluginLifecycleAction,
    })
  }
}
