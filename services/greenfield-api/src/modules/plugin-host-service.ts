import {randomUUID} from 'node:crypto'
import {GREENFIELD_PLUGIN_HOOKS, type GreenfieldPluginHookBinding} from '@modula/greenfield-contracts'
import {pluginHooksForManifest} from '@modula/greenfield-module-manifest'
import {isCapabilityGranted} from './extension-fabric-service.js'
import type {ModulaDb} from '../database/client.js'
import {AuditRepository} from '../domains/audit/repository.js'
import {OutboxRepository} from '../domains/outbox/repository.js'
import {moduleError} from './module-errors.js'

export type PluginHostListItem = {
  pluginId: string
  version: string
  releaseId: string
  installationId: string
  status: string
  projectionState: string | null
  hostVersionRange: string
  hooks: GreenfieldPluginHookBinding[]
  lifecycle: string[]
  requiredCapabilities: string[]
}

export type PluginHookDispatchResult = {
  hook: string
  dispatched: Array<{pluginId: string; installationId: string; binding: GreenfieldPluginHookBinding}>
  skipped: Array<{pluginId: string; reason: string}>
}

/**
 * Plugin host service (D-PLUG-2 / D-PLUG-3 / D-PLUG-4).
 *
 * A plugin is an `extensionProduct` of kind `plugin` targeting exactly one host
 * module. Plugins never execute code: their behaviour is hook bindings to
 * governed functions / inter-module actions, dispatched async via outbox jobs.
 * This service resolves installed plugins for a host, enforces the
 * permission-subset rule at dispatch, and fans a hook out to one `plugin.hook`
 * outbox job per bound plugin. The worker executes the binding through the
 * existing governed paths (function.invoke / extension.job.execute) under a
 * 5 s timeout, with failures recorded and never crashing the host.
 */
export class GreenfieldPluginHostService {
  constructor(private readonly db: ModulaDb) {}

  /** Installed plugin products targeting a host, with lifecycle state. */
  async listPluginsForHost(accountId: string, hostModuleId: string): Promise<PluginHostListItem[]> {
    const rows = await this.db
      .selectFrom('greenfield_extension_installations')
      .innerJoin(
        'greenfield_module_releases',
        'greenfield_module_releases.extension_version_id',
        'greenfield_extension_installations.extension_version_id',
      )
      .innerJoin(
        'greenfield_extension_targets',
        'greenfield_extension_targets.release_id',
        'greenfield_module_releases.release_id',
      )
      .innerJoin(
        'greenfield_module_versions',
        'greenfield_module_versions.module_version_id',
        'greenfield_module_releases.module_version_id',
      )
      .leftJoin(
        'greenfield_extension_runtime_projection',
        'greenfield_extension_runtime_projection.installation_id',
        'greenfield_extension_installations.installation_id',
      )
      .select([
        'greenfield_module_releases.module_id as pluginId',
        'greenfield_module_releases.version',
        'greenfield_module_releases.release_id as releaseId',
        'greenfield_extension_installations.installation_id as installationId',
        'greenfield_extension_installations.status',
        'greenfield_extension_runtime_projection.state as projectionState',
        'greenfield_extension_targets.version_range as hostVersionRange',
        'greenfield_extension_targets.required_capabilities as requiredCapabilities',
        'greenfield_module_versions.manifest',
      ])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_module_releases.product_kind', '=', 'plugin')
      .where('greenfield_extension_targets.target_product_id', '=', hostModuleId)
      .where('greenfield_extension_installations.status', 'not in', ['removed', 'uninstalled', 'notInstalled'])
      .orderBy('greenfield_module_releases.module_id')
      .execute()
    return rows.map(row => {
      const manifest = (row.manifest ?? {}) as Parameters<typeof pluginHooksForManifest>[0]
      const declaration = (manifest.contributions?.plugins ?? []).find(plugin => plugin.pluginId === row.pluginId)
      return {
        pluginId: row.pluginId,
        version: row.version,
        releaseId: row.releaseId,
        installationId: row.installationId,
        status: row.status,
        projectionState: (row as {projectionState?: string | null}).projectionState ?? null,
        hostVersionRange: row.hostVersionRange,
        hooks: pluginHooksForManifest(manifest, row.pluginId),
        lifecycle: declaration?.lifecycle ?? [],
        requiredCapabilities: arrayOfStrings(row.requiredCapabilities),
      }
    })
  }

  /**
   * Fan a hook out to every installed, enabled plugin bound to it. Each
   * dispatch is one `plugin.hook` outbox job; the worker re-checks the gates
   * before executing the binding. A plugin whose host grants do not cover its
   * required capabilities is skipped and the skip is recorded, never executed.
   */
  async dispatchHook(
    accountId: string,
    hostModuleId: string,
    hook: string,
    event: Record<string, unknown>,
  ): Promise<PluginHookDispatchResult> {
    if (!(GREENFIELD_PLUGIN_HOOKS as readonly string[]).includes(hook)) {
      throw moduleError('VALIDATION_FAILED', `Unknown plugin hook ${hook}`)
    }
    const host = await this.hostInstallation(accountId, hostModuleId)
    if (!host) throw moduleError('CONFLICT', `Plugin host ${hostModuleId} is not installed`)
    const hostGranted = new Set(host.grantedPermissions)
    const plugins = await this.listPluginsForHost(accountId, hostModuleId)
    const dispatched: PluginHookDispatchResult['dispatched'] = []
    const skipped: PluginHookDispatchResult['skipped'] = []
    for (const plugin of plugins) {
      const binding = plugin.hooks.find(entry => entry.hook === hook)
      if (!binding) continue
      const required = [
        ...(binding.requiredCapability ? [binding.requiredCapability] : []),
        ...plugin.requiredCapabilities,
      ]
      // D3: the host grants scoped `records:module.<host>.<collection>:read|write`
      // permissions, never a bare `records.write`. A required bare capability
      // is covered when the host granted the matching scoped permission for
      // itself (the plugin's own grant row is re-checked by the worker).
      const missing = required.filter(capability => !isCapabilityGranted(hostGranted, capability, hostModuleId))
      if (missing.length) {
        await this.recordDispatchSkip(accountId, plugin, 'PLUGIN_PERMISSION_DENIED', `Host has not granted: ${missing.join(', ')}`)
        skipped.push({pluginId: plugin.pluginId, reason: `Host has not granted: ${missing.join(', ')}`})
        continue
      }
      if (plugin.projectionState !== 'ENABLED' || plugin.status !== 'enabled') {
        await this.recordDispatchSkip(accountId, plugin, 'PLUGIN_NOT_ENABLED', `Plugin is ${plugin.status}/${plugin.projectionState ?? 'no projection'}`)
        skipped.push({pluginId: plugin.pluginId, reason: `Plugin is not enabled (${plugin.status})`})
        continue
      }
      const subscription = await this.db
        .selectFrom('greenfield_extension_event_subscriptions')
        .select(['subscription_id', 'required_capability', 'status'])
        .where('account_id', '=', accountId)
        .where('installation_id', '=', plugin.installationId)
        .where('target_product_id', '=', hostModuleId)
        .where('event_type', '=', hook)
        .executeTakeFirst()
      if (!subscription || subscription.status !== 'enabled') {
        await this.recordDispatchSkip(accountId, plugin, 'PLUGIN_SUBSCRIPTION_DISABLED', 'Hook subscription is not enabled')
        skipped.push({pluginId: plugin.pluginId, reason: 'Hook subscription is not enabled'})
        continue
      }
      const grant = await this.db
        .selectFrom('greenfield_extension_capability_grants')
        .select('grant_id')
        .where('account_id', '=', accountId)
        .where('consumer_installation_id', '=', plugin.installationId)
        .where('capability', '=', subscription.required_capability)
        .where('state', '=', 'granted')
        .executeTakeFirst()
      if (!grant) {
        await this.recordDispatchSkip(accountId, plugin, 'PLUGIN_CAPABILITY_DENIED', `No granted capability for ${subscription.required_capability}`)
        skipped.push({pluginId: plugin.pluginId, reason: `No granted capability for ${subscription.required_capability}`})
        continue
      }
      await this.db.transaction().execute(async trx => {
        await new OutboxRepository(trx).enqueue(trx, {
          eventType: 'plugin.hook',
          aggregateType: 'plugin',
          aggregateId: plugin.pluginId,
          payload: {accountId, pluginId: plugin.pluginId, installationId: plugin.installationId, hostModuleId, hook, event, binding},
        })
        await new AuditRepository(trx).append('plugin.hook.dispatch', {pluginId: plugin.pluginId, hook}, {
          type: 'plugin',
          id: plugin.pluginId,
          actorId: null,
        })
      })
      dispatched.push({pluginId: plugin.pluginId, installationId: plugin.installationId, binding})
    }
    return {hook, dispatched, skipped}
  }

  /**
   * Enqueue a `module.plugin.*` lifecycle job for one installed plugin. This
   * is the live entry point for the worker's module plugin lifecycle handler
   * (bundled/self-declared plugins). Enabling through here still enforces
   * D-PLUG-4: the host must be enabled.
   */
  async requestPluginLifecycle(
    accountId: string,
    pluginId: string,
    action: 'install' | 'enable' | 'disable' | 'uninstall',
  ): Promise<{installationId: string | null}> {
    const plugins = await this.db
      .selectFrom('greenfield_extension_installations')
      .innerJoin(
        'greenfield_module_releases',
        'greenfield_module_releases.extension_version_id',
        'greenfield_extension_installations.extension_version_id',
      )
      .select(['greenfield_extension_installations.installation_id'])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_module_releases.module_id', '=', pluginId)
      .where('greenfield_module_releases.product_kind', '=', 'plugin')
      .executeTakeFirst()
    if (!plugins) return {installationId: null}
    if (action === 'enable') {
      const target = await this.db
        .selectFrom('greenfield_extension_targets')
        .innerJoin(
          'greenfield_module_releases',
          'greenfield_module_releases.release_id',
          'greenfield_extension_targets.release_id',
        )
        .select(['greenfield_extension_targets.target_product_id'])
        .where('greenfield_module_releases.module_id', '=', pluginId)
        .executeTakeFirst()
      if (target) {
        const host = await this.hostInstallation(accountId, target.target_product_id)
        const hostEnabled = host
          ? await this.db
            .selectFrom('greenfield_extension_installations')
            .select('status')
            .where('installation_id', '=', host.installation_id)
            .executeTakeFirst()
          : undefined
        if (!host || hostEnabled?.status !== 'enabled') {
          throw moduleError('CONFLICT', `Plugin ${pluginId} cannot be enabled while its host ${target.target_product_id} is not enabled`)
        }
      }
    }
    const eventTypes = {
      install: 'module.plugin.install',
      enable: 'module.plugin.enable',
      disable: 'module.plugin.disable',
      uninstall: 'module.plugin.uninstall',
    } as const
    await this.db.transaction().execute(async trx => {
      await new OutboxRepository(trx).enqueue(trx, {
        eventType: eventTypes[action],
        aggregateType: 'module',
        aggregateId: pluginId,
        payload: {installationId: plugins.installation_id, moduleId: pluginId, accountId},
      })
    })
    return {installationId: plugins.installation_id}
  }

  private async hostInstallation(accountId: string, hostModuleId: string) {
    const installed = await this.db
      .selectFrom('greenfield_extension_installations')
      .innerJoin(
        'greenfield_module_releases',
        'greenfield_module_releases.extension_version_id',
        'greenfield_extension_installations.extension_version_id',
      )
      .select(['greenfield_extension_installations.installation_id', 'greenfield_module_releases.release_id'])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_module_releases.module_id', '=', hostModuleId)
      .where('greenfield_extension_installations.status', 'not in', ['removed', 'uninstalled', 'notInstalled'])
      .executeTakeFirst()
    if (!installed) return null
    const review = await this.db
      .selectFrom('greenfield_module_permission_reviews')
      .select(['granted_permissions'])
      .where('account_id', '=', accountId)
      .where('installation_id', '=', installed.installation_id)
      .where('release_id', '=', installed.release_id)
      .orderBy('reviewed_at', 'desc')
      .orderBy('review_id', 'desc')
      .executeTakeFirst()
    return {...installed, grantedPermissions: arrayOfStrings(review?.granted_permissions)}
  }

  private async recordDispatchSkip(
    accountId: string,
    plugin: PluginHostListItem,
    code: string,
    message: string,
  ): Promise<void> {
    // A skip is a gate outcome, not a plugin failure: it is audit-logged
    // as a lifecycle event only and never written to
    // greenfield_extension_failures (that table is for real dispatch failures).
    await this.db
      .insertInto('greenfield_extension_lifecycle_events')
      .values({
        event_id: randomUUID(),
        account_id: accountId,
        extension_id: plugin.pluginId,
        event: 'skipped',
        from_status: null,
        to_status: plugin.status,
        detail: {code, message},
        created_at: new Date(),
      })
      .execute()
  }
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}
