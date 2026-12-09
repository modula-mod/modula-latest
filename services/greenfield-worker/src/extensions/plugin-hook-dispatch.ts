import {createHash, randomUUID} from 'node:crypto'
import type {ModulaWorkerDb} from '../database.js'
import {PermanentJobError} from '../jobs/errors.js'

const PLUGIN_HOOK_TIMEOUT_MS = 5_000

type PluginHookPayload = {
  accountId?: string
  pluginId?: string
  installationId?: string
  hostModuleId?: string
  hook?: string
  event?: Record<string, unknown>
  binding?: {hook?: string; functionId?: string; actionId?: string; requiredCapability?: string}
  backgroundJobId?: string
}

/**
 * Execute one plugin hook binding (D-PLUG-2). Dispatch is async via outbox
 * jobs with a 5 s timeout; failures are recorded in
 * `greenfield_extension_failures` + lifecycle events and never crash the
 * worker loop or the host.
 *
 * Gates (re-checked here, mirroring the API-side dispatch): the hook
 * subscription must be enabled, the plugin projection must be ENABLED, and
 * the subscription's capability must be granted. A binding executes through
 * the existing governed paths only: a function binding enqueues the
 * `function.invoke` job (worker allowlist-gated), an action binding enqueues
 * an `extension.job.execute` execution (fails closed without a service
 * registration, recorded — existing fabric behaviour).
 */
export async function handlePluginHookDispatch(
  db: ModulaWorkerDb,
  jobType: string,
  rawPayload: unknown,
): Promise<void> {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new PermanentJobError('VALIDATION_FAILED', 'plugin hook payload must be an object')
  }
  const payload = rawPayload as PluginHookPayload
  if (!payload.accountId || !payload.pluginId || !payload.installationId || !payload.hook || !payload.binding) {
    throw new PermanentJobError('VALIDATION_FAILED', 'accountId, pluginId, installationId, hook and binding required')
  }
  try {
    await Promise.race([
      dispatchHook(db, payload as ResolvedPluginHookPayload),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(Object.assign(new Error('Plugin hook timed out'), {code: 'PLUGIN_TIMEOUT'})), PLUGIN_HOOK_TIMEOUT_MS)
      }),
    ])
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Plugin hook failed'
    const code = (error as {code?: string})?.code ?? 'PLUGIN_FAILED'
    await recordHookFailure(db, payload, code, message).catch(() => undefined)
    // Isolation: a failing plugin never crashes the worker loop.
    return
  }
}

type ResolvedPluginHookPayload = {
  accountId: string
  pluginId: string
  installationId: string
  hostModuleId?: string
  hook: string
  event?: Record<string, unknown>
  binding: NonNullable<PluginHookPayload['binding']>
  backgroundJobId?: string
}

async function dispatchHook(db: ModulaWorkerDb, payload: ResolvedPluginHookPayload): Promise<void> {
  const workerDb = db as any
  const binding = payload.binding
  if (binding.hook !== payload.hook) {
    throw Object.assign(new Error('Plugin hook binding does not match the dispatched hook'), {code: 'PLUGIN_BINDING_INVALID'})
  }
  const subscription = await workerDb
    .selectFrom('greenfield_extension_event_subscriptions')
    .select(['subscription_id', 'required_capability', 'status'])
    .where('account_id', '=', payload.accountId)
    .where('installation_id', '=', payload.installationId)
    .where('event_type', '=', payload.hook)
    .executeTakeFirst()
  if (!subscription || subscription.status !== 'enabled') {
    throw Object.assign(new Error('Plugin hook subscription is not enabled'), {code: 'PLUGIN_SUBSCRIPTION_DISABLED'})
  }
  const projection = await workerDb
    .selectFrom('greenfield_extension_runtime_projection')
    .select('state')
    .where('account_id', '=', payload.accountId)
    .where('installation_id', '=', payload.installationId)
    .executeTakeFirst()
  if (!projection || projection.state !== 'ENABLED') {
    throw Object.assign(new Error('Plugin is not enabled'), {code: 'PLUGIN_NOT_ENABLED'})
  }
  const grant = await workerDb
    .selectFrom('greenfield_extension_capability_grants')
    .select('grant_id')
    .where('account_id', '=', payload.accountId)
    .where('consumer_installation_id', '=', payload.installationId)
    .where('capability', '=', subscription.required_capability)
    .where('state', '=', 'granted')
    .executeTakeFirst()
  if (!grant) {
    throw Object.assign(new Error(`No granted capability for ${subscription.required_capability}`), {code: 'PLUGIN_CAPABILITY_DENIED'})
  }
  const event = (payload.event ?? {}) as Record<string, unknown>
  const eventId =
    typeof event.eventId === 'string'
      ? event.eventId
      : `plugin-hook:${createHash('sha256').update(JSON.stringify({pluginId: payload.pluginId, hook: payload.hook, event})).digest('hex').slice(0, 32)}`
  const now = new Date()
  if (binding.functionId) {
    const jobId = randomUUID()
    // greenfield_functions is keyed by the LOCAL function id (the
    // contribution-registration handler inserts manifest.functionId, not the
    // namespaced binding id); the greenfield_function_jobs FK requires the
    // local id. The namespaced id stays in the job input for observability,
    // and the worker allowlist case guards on input.pluginId.
    const localFunctionId = binding.functionId.startsWith(`${payload.pluginId}.`)
      ? binding.functionId.slice(payload.pluginId.length + 1)
      : binding.functionId
    const input = {hook: payload.hook, pluginId: payload.pluginId, functionId: binding.functionId, ...event}
    await workerDb.transaction().execute(async (trx: any) => {
      await trx
        .insertInto('greenfield_function_jobs')
        .values({
          job_id: jobId,
          account_id: payload.accountId,
          function_id: localFunctionId,
          status: 'queued',
          input,
          output: null,
          error_message: null,
          created_at: now,
          started_at: null,
          completed_at: null,
          expires_at: new Date(now.getTime() + 65_000),
        })
        .execute()
      await trx
        .insertInto('background_jobs')
        .values({
          id: `job-${jobId}`,
          job_type: 'function.invoke',
          payload: {jobId, accountId: payload.accountId, functionId: localFunctionId, input, timeoutMs: PLUGIN_HOOK_TIMEOUT_MS},
          status: 'QUEUED',
          action: 'function.invoke',
          trace_id: eventId,
          priority: 100,
          available_at: now,
          lease_owner: null,
          lease_expires_at: null,
          attempt_count: 0,
          maximum_attempts: 3,
          last_error: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
        })
        .onConflict((oc: any) => oc.column('id').doNothing())
        .execute()
    })
    return
  }
  if (binding.actionId) {
    const executionId = `plugin-hook:${createHash('sha256').update(`${eventId}:${payload.installationId}:${payload.hook}`).digest('hex').slice(0, 40)}`
    await workerDb.transaction().execute(async (trx: any) => {
      await trx
        .insertInto('greenfield_extension_job_executions')
        .values({
          execution_id: executionId,
          job_registration_id: null,
          account_id: payload.accountId,
          owner_installation_id: payload.installationId,
          extension_product_id: payload.pluginId,
          target_product_id: payload.hostModuleId ?? '',
          action_id: binding.actionId,
          status: 'QUEUED',
          attempt_count: 0,
          maximum_attempts: 3,
          idempotency_key: eventId,
          request_id: eventId,
          failure_code: null,
          input_hash: createHash('sha256').update(JSON.stringify({eventId, hook: payload.hook})).digest('hex'),
          // D3: the event context the local plugin-action executor needs to
          // find the record. Identifiers only — no record content; the
          // executor reads the record itself under the plugin's scoped grant.
          redacted_metadata: {
            eventId,
            hook: payload.hook,
            moduleId: typeof event.moduleId === 'string' ? event.moduleId : null,
            collection: typeof event.collection === 'string' ? event.collection : null,
            recordId: typeof event.recordId === 'string' ? event.recordId : null,
            revision: typeof event.revision === 'number' ? event.revision : null,
            operation: typeof event.operation === 'string' ? event.operation : null,
          },
          available_at: now,
          started_at: null,
          completed_at: null,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc: any) => oc.columns(['owner_installation_id', 'idempotency_key']).doNothing())
        .execute()
      await trx
        .insertInto('background_jobs')
        .values({
          id: `job-${executionId}`,
          job_type: 'extension.job.execute',
          payload: {executionId, accountId: payload.accountId, extensionProductId: payload.pluginId, requestId: eventId},
          status: 'QUEUED',
          action: 'extension.job.execute',
          trace_id: eventId,
          priority: 100,
          available_at: now,
          lease_owner: null,
          lease_expires_at: null,
          attempt_count: 0,
          maximum_attempts: 3,
          last_error: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
        })
        .onConflict((oc: any) => oc.column('id').doNothing())
        .execute()
    })
    return
  }
  throw Object.assign(new Error('Plugin hook binding names no execution'), {code: 'PLUGIN_BINDING_INVALID'})
}

async function recordHookFailure(db: ModulaWorkerDb, payload: PluginHookPayload, code: string, message: string): Promise<void> {
  const workerDb = db as any
  await workerDb
    .insertInto('greenfield_extension_failures')
    .values({
      failure_id: randomUUID(),
      account_id: payload.accountId,
      extension_id: payload.pluginId,
      installation_id: payload.installationId ?? null,
      code,
      message,
      retryable: false,
      created_at: new Date(),
    })
    .execute()
  await workerDb
    .insertInto('greenfield_extension_lifecycle_events')
    .values({
      event_id: randomUUID(),
      account_id: payload.accountId,
      extension_id: payload.pluginId,
      event: 'failed',
      from_status: null,
      to_status: 'failed',
      detail: {code, message, hook: payload.hook},
      created_at: new Date(),
    })
    .execute()
  await workerDb
    .insertInto('job_failures')
    .values({
      id: `plugin-hook-fail-${Date.now()}`,
      job_id: payload.backgroundJobId ?? `plugin-hook-${payload.pluginId}`,
      job_type: 'plugin.hook',
      payload: {},
      payload_fingerprint: `sha256:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`,
      error_code: code,
      error_class: code,
      error_message: `Plugin hook failed with ${code}`,
      permanent: true,
      created_at: new Date(),
    })
    .execute()
    .catch(() => undefined)
}
