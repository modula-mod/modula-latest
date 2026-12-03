import {projectExtensionLifecycle} from './extension-fabric-projection.js'

export type PluginLifecycleAction = 'install' | 'enable' | 'disable' | 'configure' | 'uninstall'

export type InstalledPluginRow = {
  installationId: string
  pluginId: string
  status: string
  releaseId: string
  extensionVersionId: string
}

const NOT_INSTALLED_STATUSES = ['removed', 'uninstalled', 'notInstalled']
const ACTIVE_EDGE_STATES = ['resolved', 'enabled', 'disabled', 'incompatible']

/**
 * Plugin lifecycle transitions shared by the `plugin.*` catalogue jobs, the
 * `module.plugin.*` module jobs, and the host cascade in the module
 * disable/enable/uninstall handlers (D-PLUG-4).
 *
 * Every transition is idempotent — it reconciles the plugin installation to
 * the target state — so the API-side cascade enqueue and the worker-side host
 * cascade converge instead of fighting. A failing plugin never crashes the
 * caller: dispatch failures are recorded, lifecycle transitions skip
 * gracefully when the plugin is not installed.
 */
export async function installedPluginsForHost(
  db: unknown,
  input: {accountId: string; hostModuleId: string},
): Promise<InstalledPluginRow[]> {
  const workerDb = db as any
  const rows = await workerDb
    .selectFrom('greenfield_extension_installations')
    .innerJoin(
      'greenfield_module_releases',
      'greenfield_module_releases.extension_version_id',
      'greenfield_extension_installations.extension_version_id',
    )
    .innerJoin(
      'greenfield_extension_installation_edges',
      'greenfield_extension_installation_edges.source_installation_id',
      'greenfield_extension_installations.installation_id',
    )
    .select([
      'greenfield_extension_installations.installation_id as installationId',
      'greenfield_module_releases.module_id as pluginId',
      'greenfield_extension_installations.status',
      'greenfield_module_releases.release_id as releaseId',
      'greenfield_extension_installations.extension_version_id as extensionVersionId',
    ])
    .where('greenfield_extension_installations.account_id', '=', input.accountId)
    .where('greenfield_extension_installation_edges.account_id', '=', input.accountId)
    .where('greenfield_extension_installation_edges.target_product_id', '=', input.hostModuleId)
    .where('greenfield_module_releases.product_kind', '=', 'plugin')
    .where('greenfield_extension_installation_edges.state', 'in', ACTIVE_EDGE_STATES)
    .where('greenfield_extension_installations.status', 'not in', NOT_INSTALLED_STATUSES)
    .execute()
  return rows as InstalledPluginRow[]
}

/**
 * Apply one lifecycle transition to a plugin installation: reconcile its hook
 * subscriptions, project the runtime state, and move the installation status.
 * `configure` records the event only — it never changes runtime state.
 */
export async function applyPluginLifecycleTransition(
  db: unknown,
  input: {
    accountId: string
    pluginId: string
    installationId: string
    hostModuleId: string
    action: PluginLifecycleAction
    priorState?: string | null
  },
): Promise<'applied' | 'skipped'> {
  const workerDb = db as any
  const installed = await workerDb
    .selectFrom('greenfield_extension_installations')
    .select(['installation_id', 'status'])
    .where('installation_id', '=', input.installationId)
    .where('account_id', '=', input.accountId)
    .executeTakeFirst()
  if (!installed) return 'skipped'
  const now = new Date()
  if (input.action === 'configure') {
    await recordPluginLifecycleEvent(workerDb, {
      accountId: input.accountId,
      pluginId: input.pluginId,
      installationId: input.installationId,
      event: 'plugin.configure',
      detail: {hostModuleId: input.hostModuleId},
    })
    return 'applied'
  }
  const state =
    input.action === 'install'
      ? 'INSTALLED'
      : input.action === 'enable'
        ? 'ENABLED'
        : input.action === 'disable'
          ? 'DISABLED'
          : 'NOT_INSTALLED'
  const status =
    input.action === 'install'
      ? null
      : input.action === 'enable'
        ? 'enabled'
        : input.action === 'disable'
          ? 'disabled'
          : 'removed'
  await ensurePluginHookSubscriptions(workerDb, {
    accountId: input.accountId,
    pluginId: input.pluginId,
    installationId: input.installationId,
    action: input.action,
  })
  await projectExtensionLifecycle(workerDb, {
    installationId: input.installationId,
    accountId: input.accountId,
    productId: input.pluginId,
    state,
  })
  if (status) {
    await workerDb
      .updateTable('greenfield_extension_installations')
      .set({status, updated_at: now})
      .where('installation_id', '=', input.installationId)
      .execute()
  }
  if (input.action === 'disable') {
    // Prior state is how a later host enable knows whether to restore this
    // plugin. The restore only fires when this cascade event is still the
    // plugin's latest lifecycle event (a manual disable after the cascade
    // writes a newer event and wins).
    await recordPluginLifecycleEvent(workerDb, {
      accountId: input.accountId,
      pluginId: input.pluginId,
      installationId: input.installationId,
      event: 'plugin.cascade-disabled',
      detail: {hostModuleId: input.hostModuleId, priorState: input.priorState ?? installed.status},
    })
  }
  if (input.action === 'uninstall') {
    await workerDb
      .updateTable('greenfield_extension_installation_edges')
      .set({state: 'removed', updated_at: now})
      .where('account_id', '=', input.accountId)
      .where('source_installation_id', '=', input.installationId)
      .where('state', '!=', 'removed')
      .execute()
  }
  return 'applied'
}

/**
 * D-PLUG-4 host cascade. Disabling the host disables its plugins (recording
 * prior state); enabling the host restores only the plugins the cascade
 * disabled while they were enabled; uninstalling the host uninstalls them.
 */
export async function cascadeHostLifecycle(
  db: unknown,
  input: {accountId: string; hostModuleId: string; action: 'disable' | 'enable' | 'uninstall'},
): Promise<void> {
  const plugins = await installedPluginsForHost(db, input)
  for (const plugin of plugins) {
    if (input.action === 'disable') {
      await applyPluginLifecycleTransition(db, {
        accountId: input.accountId,
        pluginId: plugin.pluginId,
        installationId: plugin.installationId,
        hostModuleId: input.hostModuleId,
        action: 'disable',
        priorState: plugin.status,
      })
    } else if (input.action === 'enable') {
      const latest = await latestPluginLifecycleEvent(db as any, input.accountId, plugin.pluginId)
      const priorState = (latest?.detail as Record<string, unknown> | null)?.priorState
      if (latest?.event === 'plugin.cascade-disabled' && priorState === 'enabled' && plugin.status === 'disabled') {
        await applyPluginLifecycleTransition(db, {
          accountId: input.accountId,
          pluginId: plugin.pluginId,
          installationId: plugin.installationId,
          hostModuleId: input.hostModuleId,
          action: 'enable',
        })
      }
    } else {
      await applyPluginLifecycleTransition(db, {
        accountId: input.accountId,
        pluginId: plugin.pluginId,
        installationId: plugin.installationId,
        hostModuleId: input.hostModuleId,
        action: 'uninstall',
      })
    }
  }
}

async function latestPluginLifecycleEvent(
  workerDb: any,
  accountId: string,
  pluginId: string,
): Promise<{event: string; detail: unknown} | undefined> {
  return workerDb
    .selectFrom('greenfield_extension_lifecycle_events')
    .select(['event', 'detail'])
    .where('account_id', '=', accountId)
    .where('extension_id', '=', pluginId)
    .orderBy('created_at', 'desc')
    .orderBy('event_id', 'desc')
    .executeTakeFirst()
}

async function recordPluginLifecycleEvent(
  workerDb: any,
  input: {
    accountId: string
    pluginId: string
    installationId: string
    event: string
    detail: Record<string, unknown>
  },
): Promise<void> {
  await workerDb
    .insertInto('greenfield_extension_lifecycle_events')
    .values({
      event_id: `plugin-event:${input.installationId}:${input.event}:${Date.now()}`,
      account_id: input.accountId,
      extension_id: input.pluginId,
      event: input.event,
      from_status: null,
      to_status: null,
      detail: input.detail,
      created_at: new Date(),
    })
    .execute()
}

/**
 * Reconcile a plugin's hook subscriptions from its declaration in
 * `greenfield_plugins`. The API fabric materializes these at install; this
 * repair path covers installs that never went through the fabric (catalogue
 * path) and lifecycle jobs replayed after a missed install.
 */
async function ensurePluginHookSubscriptions(
  workerDb: any,
  input: {accountId: string; pluginId: string; installationId: string; action: PluginLifecycleAction},
): Promise<void> {
  const pluginRow = await workerDb
    .selectFrom('greenfield_plugins')
    .select(['plugin_id', 'extension_version_id', 'manifest'])
    .where('plugin_id', '=', input.pluginId)
    .executeTakeFirst()
  const manifest = (pluginRow?.manifest ?? {}) as {hooks?: Array<{hook: string; requiredCapability?: string}>}
  const hooks = Array.isArray(manifest.hooks) ? manifest.hooks : []
  if (!hooks.length) return
  const release = pluginRow?.extension_version_id
    ? await workerDb
      .selectFrom('greenfield_module_releases')
      .innerJoin('greenfield_module_versions', 'greenfield_module_versions.module_version_id', 'greenfield_module_releases.module_version_id')
      .select(['greenfield_module_releases.release_id as release_id', 'greenfield_module_versions.manifest as manifest'])
      .where('greenfield_module_releases.extension_version_id', '=', pluginRow.extension_version_id)
      .executeTakeFirst()
    : undefined
  // Same capability resolution as the install fabric: the binding's own
  // capability, else the host target's first required capability, else the
  // generic subscribe capability. Defaulting straight to 'events:subscribe'
  // would leave the subscription without a granted capability and every
  // later dispatch would fail PLUGIN_CAPABILITY_DENIED.
  const releaseManifest = (release?.manifest ?? {}) as {extensionProduct?: {targets?: Array<{requiredCapabilities?: string[]}>}}
  const targetRequiredCapability = releaseManifest.extensionProduct?.targets?.[0]?.requiredCapabilities?.[0] ?? null
  let hostProductId: string | null = null
  if (release) {
    const target = await workerDb
      .selectFrom('greenfield_extension_targets')
      .select('target_product_id')
      .where('release_id', '=', release.release_id)
      .executeTakeFirst()
    hostProductId = target?.target_product_id ?? null
  }
  if (!hostProductId) {
    const edge = await workerDb
      .selectFrom('greenfield_extension_installation_edges')
      .select('target_product_id')
      .where('account_id', '=', input.accountId)
      .where('source_installation_id', '=', input.installationId)
      .executeTakeFirst()
    hostProductId = edge?.target_product_id ?? null
  }
  if (!hostProductId) return
  const status =
    input.action === 'install' ? 'registered' : input.action === 'enable' ? 'enabled' : input.action === 'disable' ? 'disabled' : 'removed'
  const now = new Date()
  for (const binding of hooks) {
    const requiredCapability = binding.requiredCapability ?? targetRequiredCapability ?? 'events:subscribe'
    const subscriptionId = `extension-subscription:${input.installationId}:${hostProductId}:hook:${binding.hook}`
    await workerDb
      .insertInto('greenfield_extension_event_subscriptions')
      .values({
        subscription_id: subscriptionId,
        account_id: input.accountId,
        installation_id: input.installationId,
        extension_product_id: input.pluginId,
        target_product_id: hostProductId,
        event_type: binding.hook,
        event_version: 1,
        required_capability: requiredCapability,
        status,
        last_delivery_at: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc: any) =>
        oc.columns(['installation_id', 'target_product_id', 'event_type']).doUpdateSet({required_capability: requiredCapability, status, updated_at: now}),
      )
      .execute()
    const grant = await workerDb
      .selectFrom('greenfield_extension_capability_grants')
      .select('grant_id')
      .where('account_id', '=', input.accountId)
      .where('consumer_installation_id', '=', input.installationId)
      .where('capability', '=', requiredCapability)
      .where('state', '=', 'granted')
      .executeTakeFirst()
    await workerDb
      .insertInto('greenfield_event_subscriptions')
      .values({
        subscription_id: `domain-${subscriptionId}`,
        event_type: binding.hook,
        subscriber_id: subscriptionId,
        target_type: 'background-job',
        target_key: 'extension.event.dispatch',
        filters: {accountId: input.accountId, targetProductId: hostProductId},
        enabled: input.action === 'enable' && Boolean(grant),
        permitted_visibility: ['account', 'internal'],
        permitted_classifications: ['internal', 'private', 'sensitive'],
        subscriber_timeout_ms: 15_000,
        max_concurrency: 1,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc: any) =>
        oc.columns(['event_type', 'subscriber_id']).doUpdateSet({
          filters: {accountId: input.accountId, targetProductId: hostProductId},
          enabled: input.action === 'enable' && Boolean(grant),
          updated_at: now,
        }),
      )
      .execute()
  }
}
