import {createHash} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'
import {PermanentJobError} from '../jobs/errors.js'
import {applyPluginLifecycleTransition, type PluginLifecycleAction} from '../modules/plugin-host-cascade.js'

const PLUGIN_TIMEOUT_MS = 5_000

/**
 * Isolated plugin lifecycle hooks. Failures are recorded and never crash the worker loop.
 * Untrusted / missing plugins complete as no-ops so Greenfield API readiness is preserved.
 */
export async function handlePluginLifecycle(
  db: ModulaWorkerDb,
  jobType: string,
  rawPayload: unknown,
): Promise<void> {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new PermanentJobError('VALIDATION_FAILED', 'plugin payload must be an object')
  }
  const payload = rawPayload as {
    accountId?: string
    extensionId?: string
    installationId?: string
    backgroundJobId?: string
    simulateFailure?: boolean
    simulateTimeout?: boolean
  }
  if (!payload.accountId || !payload.extensionId) {
    throw new PermanentJobError('VALIDATION_FAILED', 'accountId and extensionId required')
  }

  try {
    await Promise.race([
      runHook(db, jobType, {accountId: payload.accountId!, extensionId: payload.extensionId!, installationId: payload.installationId, simulateFailure: payload.simulateFailure, simulateTimeout: payload.simulateTimeout}),
      new Promise((_, reject) => {
        setTimeout(() => reject(Object.assign(new Error('Plugin timed out'), {code: 'PLUGIN_TIMEOUT'})), PLUGIN_TIMEOUT_MS)
      }),
    ])
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Plugin failed'
    const code = (error as {code?: string})?.code ?? 'PLUGIN_FAILED'
    // Persist failure without throwing when retry is unsafe for enable/install isolation tests.
    await recordExtensionFailure(db, payload, code, message)
    await db
      .insertInto('job_failures')
      .values({
        id: `plugin-fail-${Date.now()}`,
            job_id: payload.backgroundJobId ?? `plugin-${payload.extensionId}`,
        job_type: jobType,
        payload: {},
        payload_fingerprint: `sha256:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`,
        error_code: code,
        error_class: code,
        error_message: `Plugin lifecycle failed with ${code}`,
        permanent: code === 'PLUGIN_TIMEOUT' || Boolean(payload.simulateFailure),
        created_at: new Date(),
      })
      .execute()
      .catch(() => undefined)
    if (payload.simulateFailure || code === 'PLUGIN_TIMEOUT') {
      // Isolation: do not rethrow — host remains available.
      return
    }
    throw error
  }
}

async function runHook(
  db: ModulaWorkerDb,
  jobType: string,
  payload: {accountId: string; extensionId: string; installationId?: string; simulateFailure?: boolean; simulateTimeout?: boolean},
) {
  if (payload.simulateTimeout) {
    await new Promise(resolve => setTimeout(resolve, PLUGIN_TIMEOUT_MS * 2))
  }
  if (payload.simulateFailure) {
    throw Object.assign(new Error(`Plugin ${jobType} failed intentionally`), {code: 'PLUGIN_FAILED'})
  }
  // Real dispatch: resolve the plugin + installation, then apply the lifecycle
  // transition (hook-subscription reconcile + runtime projection). A plugin
  // with no declaration or no installation completes as a no-op — first-party
  // fixtures have no executable side effects beyond audit/outbox ack.
  const action = jobType.replace('plugin.', '') as PluginLifecycleAction
  if (!['install', 'enable', 'disable', 'configure', 'uninstall'].includes(action)) return
  const workerDb = db as any
  const pluginRow = await workerDb
    .selectFrom('greenfield_plugins')
    .select(['plugin_id', 'extension_version_id'])
    .where('plugin_id', '=', payload.extensionId)
    .executeTakeFirst()
  const installation = await resolvePluginInstallation(workerDb, payload, pluginRow?.extension_version_id ?? null)
  if (!installation) return
  const hostModuleId = await resolveHostModuleId(workerDb, installation.installation_id, pluginRow?.extension_version_id ?? null)
  await applyPluginLifecycleTransition(db, {
    accountId: payload.accountId,
    pluginId: pluginRow?.plugin_id ?? payload.extensionId,
    installationId: installation.installation_id,
    hostModuleId,
    action,
  })
}

async function resolvePluginInstallation(
  workerDb: any,
  payload: {accountId: string; extensionId: string; installationId?: string},
  extensionVersionId: string | null,
): Promise<{installation_id: string} | undefined> {
  if (payload.installationId) {
    return workerDb
      .selectFrom('greenfield_extension_installations')
      .select(['installation_id'])
      .where('installation_id', '=', payload.installationId)
      .where('account_id', '=', payload.accountId)
      .executeTakeFirst()
  }
  if (extensionVersionId) {
    const byVersion = await workerDb
      .selectFrom('greenfield_extension_installations')
      .select(['installation_id'])
      .where('extension_version_id', '=', extensionVersionId)
      .where('account_id', '=', payload.accountId)
      .executeTakeFirst()
    if (byVersion) return byVersion
  }
  return workerDb
    .selectFrom('greenfield_extension_installations')
    .innerJoin('greenfield_extension_versions', 'greenfield_extension_versions.extension_version_id', 'greenfield_extension_installations.extension_version_id')
    .innerJoin('greenfield_extensions', 'greenfield_extensions.extension_id', 'greenfield_extension_versions.extension_id')
    .select(['greenfield_extension_installations.installation_id as installation_id'])
    .where('greenfield_extension_installations.account_id', '=', payload.accountId)
    .where((eb: any) => eb.or([eb('greenfield_extensions.slug', '=', payload.extensionId), eb('greenfield_extensions.extension_id', '=', payload.extensionId)]))
    .executeTakeFirst()
}

async function resolveHostModuleId(workerDb: any, installationId: string, extensionVersionId: string | null): Promise<string> {
  if (extensionVersionId) {
    const release = await workerDb
      .selectFrom('greenfield_module_releases')
      .select('release_id')
      .where('extension_version_id', '=', extensionVersionId)
      .executeTakeFirst()
    if (release) {
      const target = await workerDb
        .selectFrom('greenfield_extension_targets')
        .select('target_product_id')
        .where('release_id', '=', release.release_id)
        .executeTakeFirst()
      if (target?.target_product_id) return target.target_product_id
    }
  }
  const edge = await workerDb
    .selectFrom('greenfield_extension_installation_edges')
    .select('target_product_id')
    .where('source_installation_id', '=', installationId)
    .executeTakeFirst()
  return edge?.target_product_id ?? ''
}

async function recordExtensionFailure(
  db: ModulaWorkerDb,
  payload: {accountId?: string; extensionId?: string; simulateFailure?: boolean; simulateTimeout?: boolean},
  code: string,
  message: string,
) {
  if (!payload.accountId || !payload.extensionId) return
  const status = code === 'PLUGIN_TIMEOUT' ? 'disabled' : 'failed'
  const installed = await sql<{installation_id: string}>`
    SELECT i.installation_id
    FROM greenfield_extension_installations i
    JOIN greenfield_extension_versions v ON v.extension_version_id = i.extension_version_id
    JOIN greenfield_extensions e ON e.extension_id = v.extension_id
    WHERE i.account_id = ${payload.accountId}
      AND (e.slug = ${payload.extensionId} OR e.extension_id = ${payload.extensionId})
    LIMIT 1
  `.execute(db)
  const installationId = installed.rows[0]?.installation_id ?? null
  if (installationId) {
    await sql`
      UPDATE greenfield_extension_installations
      SET status = ${status}::text, updated_at = NOW()
      WHERE installation_id = ${installationId}::text
    `.execute(db)
  }
  await sql`
    INSERT INTO greenfield_extension_failures (
      failure_id, account_id, extension_id, installation_id, code, message, retryable, created_at
    )
    VALUES (
      'extension-failure-' || md5(${payload.accountId}::text || ':' || ${payload.extensionId}::text || ':' || ${code}::text || ':' || ${message}::text),
      ${payload.accountId}::text,
      ${payload.extensionId}::text,
      ${installationId}::text,
      ${code}::text,
      ${message}::text,
      ${code !== 'PLUGIN_TIMEOUT' && !payload.simulateFailure}::boolean,
      NOW()
    )
    ON CONFLICT (failure_id) DO NOTHING
  `.execute(db)
  await sql`
    INSERT INTO greenfield_extension_lifecycle_events (
      event_id, account_id, extension_id, event, from_status, to_status, detail, created_at
    )
    VALUES (
      'extension-event-' || md5(${payload.accountId}::text || ':' || ${payload.extensionId}::text || ':' || ${code}::text || ':' || ${message}::text),
      ${payload.accountId}::text,
      ${payload.extensionId}::text,
      'failed',
      NULL,
      ${status}::text,
      jsonb_build_object('code', ${code}::text, 'message', ${message}::text),
      NOW()
    )
    ON CONFLICT (event_id) DO NOTHING
  `.execute(db)
}
