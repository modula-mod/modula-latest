import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

type ExtensionJobPayload = {
  executionId?: string
  accountId?: string
  extensionProductId?: string
  requestId?: string
}

/**
 * Projects extension jobs through the existing leased worker queue. Remote
 * execution remains Greenfield-gateway-only; this worker never receives note
 * content, provider credentials, or a raw user bearer.
 *
 * D3: Forge-generated plugin actions have no remote service registration by
 * design — a plugin is a declarative rule set baked into its generated
 * source, not a remote service. The local executor below runs the auto-tag
 * action (`apply-tags`) in-worker under the plugin's own scoped grant; any
 * other action falls through to the remote-service path and fails closed
 * with PROVIDER_NOT_CONFIGURED when none is registered, exactly as before.
 */
export async function handleExtensionJob(db: ModulaWorkerDb, payload: unknown): Promise<void> {
  const input = (payload ?? {}) as ExtensionJobPayload
  if (!input.executionId || !input.accountId || !input.extensionProductId) {
    throw Object.assign(new Error('Invalid extension.job.execute payload'), {code: 'VALIDATION_FAILED'})
  }
  const extensionDb = db as any
  const execution = await extensionDb
    .selectFrom('greenfield_extension_job_executions')
    .selectAll()
    .where('execution_id', '=', input.executionId)
    .where('account_id', '=', input.accountId)
    .executeTakeFirst()
  if (!execution || ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(execution.status)) return

  const now = new Date()
  await extensionDb
    .updateTable('greenfield_extension_job_executions')
    .set({status: 'RUNNING', attempt_count: execution.attempt_count + 1, started_at: execution.started_at ?? now, updated_at: now})
    .where('execution_id', '=', input.executionId)
    .where('account_id', '=', input.accountId)
    .execute()

  // D3: try the local plugin-action executor before the remote-service path.
  const local = await tryExecutePluginActionLocally(extensionDb, execution, input.accountId)
  if (local.handled) {
    const completedAt = new Date()
    await extensionDb
      .updateTable('greenfield_extension_job_executions')
      .set({
        status: local.ok ? 'SUCCEEDED' : 'FAILED',
        failure_code: local.ok ? null : (local.failureCode ?? 'PLUGIN_FAILED'),
        completed_at: completedAt,
        updated_at: completedAt,
      })
      .where('execution_id', '=', input.executionId)
      .where('account_id', '=', input.accountId)
      .execute()
    await appendAudit(db, {
      accountId: input.accountId,
      requestId: input.requestId ?? execution.request_id,
      executionId: input.executionId,
      extensionProductId: input.extensionProductId,
      failureCode: local.ok ? null : (local.failureCode ?? 'PLUGIN_FAILED'),
      result: local.ok ? 'succeeded' : 'failed',
    })
    return
  }

  const service = await db
    .selectFrom('greenfield_module_service_registrations')
    .select(['service_registration_id'])
    .where('account_id', '=', input.accountId)
    .where('installation_id', '=', execution.owner_installation_id)
    .where('status', '=', 'enabled')
    .where('health_state', 'in', ['healthy', 'degraded'])
    .executeTakeFirst()
  const attemptCount = execution.attempt_count + 1
  const failureCode = service ? 'ASYNC_SERVICE_DISPATCH_UNAVAILABLE' : 'PROVIDER_NOT_CONFIGURED'
  if (service && attemptCount < execution.maximum_attempts) {
    const retryAt = new Date(Date.now() + Math.min(30_000, 1_000 * 2 ** Math.max(0, attemptCount - 1)))
    await extensionDb
      .updateTable('greenfield_extension_job_executions')
      .set({status: 'RETRYING', failure_code: failureCode, available_at: retryAt, updated_at: new Date()})
      .where('execution_id', '=', input.executionId)
      .where('account_id', '=', input.accountId)
      .execute()
    throw Object.assign(new Error('Extension service dispatch is temporarily unavailable'), {code: failureCode})
  }
  const completedAt = new Date()
  await extensionDb
    .updateTable('greenfield_extension_job_executions')
    .set({status: 'FAILED', failure_code: failureCode, completed_at: completedAt, updated_at: completedAt})
    .where('execution_id', '=', input.executionId)
    .where('account_id', '=', input.accountId)
    .execute()
  await appendAudit(db, {
    accountId: input.accountId,
    requestId: input.requestId ?? execution.request_id,
    executionId: input.executionId,
    extensionProductId: input.extensionProductId,
    failureCode,
  })
}

async function appendAudit(db: ModulaWorkerDb, input: {accountId: string; requestId: string; executionId: string; extensionProductId: string; failureCode: string | null; result?: 'succeeded' | 'failed'}) {
  const id = `audit-${randomUUID()}`
  await db.insertInto('audit_events').values({
    id,
    audit_id: id,
    event_type: 'extension.job.completed',
    account_id: input.accountId,
    actor_id: null,
    action: 'extension.job.completed',
    resource_type: 'extensionJob',
    resource_id: input.executionId,
    result: input.result ?? 'failed',
    request_id: input.requestId,
    correlation_id: input.requestId,
    ip_classification: 'unknown',
    user_agent_classification: 'unknown',
    metadata_schema_version: 1,
    metadata: sql`${JSON.stringify({extensionProductId: input.extensionProductId, failureCode: input.failureCode})}::jsonb` as any,
    created_at: new Date(),
  }).execute()
}

type PluginActionLocalResult = {handled: boolean; ok?: boolean; failureCode?: string; detail?: string}

type TagRule = {
  id: string
  match: {field: string; pattern: string; kind: 'keyword' | 'regex' | 'equals'}
  tag: string
  stopOnMatch?: boolean
}

/**
 * D3 — local executor for the Forge auto-tag plugin action (`apply-tags`).
 * Only that action is handled here; every other action returns
 * `{handled: false}` and falls through to the remote-service path.
 *
 * The plugin's behaviour is declarative: the generated `src/index.ts`
 * carries `export const RULES: TagRule[]` and the `previewTags` matcher.
 * This executor mirrors that matcher exactly (same keyword/regex/equals
 * semantics, same stopOnMatch), reads the target record itself, merges the
 * computed tags into the record's `tags` field, and writes the row directly.
 * It never emits a `module.record.changed` event — the write is a plugin
 * side-effect, and emitting one would re-fire the hook on its own write.
 * A write whose tags are already present is an idempotent no-op.
 */
async function tryExecutePluginActionLocally(
  db: any,
  execution: {
    execution_id: string
    account_id: string
    owner_installation_id: string
    extension_product_id: string
    target_product_id: string
    action_id: string
    redacted_metadata: unknown
  },
  accountId: string,
): Promise<PluginActionLocalResult> {
  // The hook binding's actionId is namespaced (`${pluginId}.apply-tags` —
  // the manifest's interModuleActions + hook carry the qualified id), so
  // the execution row carries the qualified id too. Strip the plugin
  // prefix; a bare `apply-tags` is accepted as well.
  const localActionId = execution.action_id === 'apply-tags'
    ? 'apply-tags'
    : execution.action_id.startsWith(`${execution.extension_product_id}.`)
      ? execution.action_id.slice(execution.extension_product_id.length + 1)
      : null
  if (localActionId !== 'apply-tags') return {handled: false}
  const context = (execution.redacted_metadata ?? {}) as Record<string, unknown>
  const moduleId = typeof context.moduleId === 'string' && context.moduleId
    ? context.moduleId
    : (typeof execution.target_product_id === 'string' && execution.target_product_id ? execution.target_product_id : null)
  const collection = typeof context.collection === 'string' ? context.collection : null
  const recordId = typeof context.recordId === 'string' ? context.recordId : null
  if (!moduleId || !collection || !recordId) {
    return {handled: true, ok: false, failureCode: 'PLUGIN_ACTION_CONTEXT_MISSING', detail: 'apply-tags execution carries no record context'}
  }

  // The plugin's own grant, re-checked at execution time: a granted
  // `records.write` capability row for this plugin installation (written at
  // install from the scoped permission the install granted). Without it,
  // fail closed — never write.
  const grant = await db
    .selectFrom('greenfield_extension_capability_grants')
    .select('grant_id')
    .where('account_id', '=', accountId)
    .where('consumer_installation_id', '=', execution.owner_installation_id)
    .where('capability', '=', 'records.write')
    .where('state', '=', 'granted')
    .executeTakeFirst()
  if (!grant) {
    return {handled: true, ok: false, failureCode: 'PLUGIN_CAPABILITY_DENIED', detail: 'No granted records.write capability for this plugin installation'}
  }

  // The plugin release and its generated source artifact.
  const installation = await db
    .selectFrom('greenfield_extension_installations')
    .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
    .select(['greenfield_module_releases.release_id'])
    .where('greenfield_extension_installations.installation_id', '=', execution.owner_installation_id)
    .where('greenfield_extension_installations.account_id', '=', accountId)
    .executeTakeFirst()
  if (!installation) {
    return {handled: true, ok: false, failureCode: 'PLUGIN_NOT_FOUND', detail: 'Plugin installation not found'}
  }
  const artifact = await db
    .selectFrom('greenfield_release_artifacts as artifact')
    .innerJoin('greenfield_release_asset_blobs as blob', 'blob.sha256', 'artifact.sha256')
    .select(['blob.bytes'])
    .where('artifact.release_id', '=', installation.release_id)
    .where('artifact.kind', '=', 'asset')
    .where('artifact.filename', '=', 'src__index.ts')
    .executeTakeFirst()
  if (!artifact?.bytes) {
    return {handled: true, ok: false, failureCode: 'PLUGIN_SOURCE_MISSING', detail: 'Plugin generated source artifact not found'}
  }
  const source = Buffer.from(artifact.bytes as Buffer | Uint8Array).toString('utf8')
  const rules = extractTagRules(source)
  if (!rules) {
    return {handled: true, ok: false, failureCode: 'PLUGIN_RULES_UNPARSEABLE', detail: 'Could not extract the declarative RULES from the plugin source'}
  }

  return db.transaction().execute(async (trx: any) => {
    const record = await trx
      .selectFrom('greenfield_module_records')
      .select(['record_id', 'data', 'revision', 'search_text'])
      .where('account_id', '=', accountId)
      .where('module_id', '=', moduleId)
      .where('collection', '=', collection)
      .where('record_id', '=', recordId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!record) {
      return {handled: true, ok: false, failureCode: 'PLUGIN_RECORD_NOT_FOUND', detail: 'Target record not found'} as PluginActionLocalResult
    }
    const data = ((record.data ?? {}) as Record<string, unknown>)
    const newTags = previewTags(rules, data)
    if (newTags.length === 0) return {handled: true, ok: true, detail: 'no tags matched'} as PluginActionLocalResult
    const existing = existingTagList(data.tags)
    if (newTags.every(tag => existing.includes(tag))) {
      return {handled: true, ok: true, detail: 'tags already present (idempotent no-op)'} as PluginActionLocalResult
    }
    const merged = mergeTags(existing, newTags)
    const nextData = {...data, tags: merged}
    const searchText = await rebuildSearchText(trx, accountId, moduleId, collection, nextData, newTags, typeof record.search_text === 'string' ? record.search_text : null)
    const updated = await trx
      .updateTable('greenfield_module_records')
      .set({
        data: nextData,
        search_text: searchText,
        revision: record.revision + 1,
        updated_at: new Date(),
      })
      .where('record_id', '=', recordId)
      .where('account_id', '=', accountId)
      .where('module_id', '=', moduleId)
      .where('collection', '=', collection)
      .where('revision', '=', record.revision)
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows ?? 0) !== 1) {
      return {handled: true, ok: false, failureCode: 'PLUGIN_RECORD_REVISION_CONFLICT', detail: 'Target record changed while tagging'} as PluginActionLocalResult
    }
    return {handled: true, ok: true, detail: `tagged: ${newTags.join(', ')}`} as PluginActionLocalResult
  })
}

/** The declarative RULES const out of a generated auto-tag `src/index.ts`. */
function extractTagRules(source: string): TagRule[] | null {
  const marker = 'export const RULES: TagRule[] = '
  const start = source.indexOf(marker)
  if (start < 0) return null
  const open = source.indexOf('[', start + marker.length)
  if (open < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = open; index < source.length; index++) {
    const ch = source[index]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '[' || ch === '{') depth += 1
    else if (ch === ']' || ch === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          const parsed = JSON.parse(source.slice(open, index + 1)) as unknown
          if (!Array.isArray(parsed)) return null
          return parsed.filter((rule): rule is TagRule =>
            rule !== null && typeof rule === 'object'
            && typeof (rule as {tag?: unknown}).tag === 'string'
            && (rule as {match?: unknown}).match !== null && typeof (rule as {match?: unknown}).match === 'object')
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** Mirror of the generated plugin's `matchValue` + `previewTags`. */
function matchTagRule(value: unknown, rule: TagRule): boolean {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
  if (rule.match.kind === 'equals') return text === rule.match.pattern
  if (rule.match.kind === 'keyword') return text.toLowerCase().includes(rule.match.pattern.toLowerCase())
  try {
    return new RegExp(rule.match.pattern, 'iu').test(text)
  } catch {
    return false
  }
}

function previewTags(rules: TagRule[], record: Record<string, unknown>): string[] {
  const tags: string[] = []
  for (const rule of rules) {
    if (matchTagRule(record[rule.match.field], rule)) {
      if (!tags.includes(rule.tag)) tags.push(rule.tag)
      if (rule.stopOnMatch) break
    }
  }
  return tags
}

/**
 * The record's `tags` field is a comma-separated string in the generated
 * module schema (draft field type `string`), so the merged tags are stored
 * the same way. An array-shaped value is accepted defensively.
 */
function existingTagList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  if (typeof value === 'string') return value.split(',').map(part => part.trim()).filter(Boolean)
  return []
}

function mergeTags(existing: string[], next: string[]): string {
  const merged = [...existing]
  for (const tag of next) if (!merged.includes(tag)) merged.push(tag)
  return merged.join(', ')
}

/** Mirror of the record service's `buildSearchText` for the host collection. */
async function rebuildSearchText(
  trx: any,
  accountId: string,
  moduleId: string,
  collection: string,
  data: Record<string, unknown>,
  newTags: string[],
  fallback: string | null,
): Promise<string> {
  const hostRelease = await trx
    .selectFrom('greenfield_extension_installations')
    .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
    .select(['greenfield_module_releases.release_id'])
    .where('greenfield_extension_installations.account_id', '=', accountId)
    .where('greenfield_module_releases.module_id', '=', moduleId)
    .where('greenfield_extension_installations.status', 'not in', ['removed', 'uninstalled', 'notInstalled'])
    .executeTakeFirst()
  if (hostRelease) {
    const collectionRow = await trx
      .selectFrom('greenfield_module_record_collections')
      .select(['searchable_fields'])
      .where('release_id', '=', hostRelease.release_id)
      .where('collection', '=', collection)
      .executeTakeFirst()
    const searchableFields = Array.isArray(collectionRow?.searchable_fields)
      ? (collectionRow.searchable_fields as unknown[]).filter((field): field is string => typeof field === 'string')
      : []
    if (searchableFields.length > 0) {
      return searchableFields
        .map(field => data[field])
        .flatMap(value => (Array.isArray(value) ? value : [value]))
        .filter((value): value is string => typeof value === 'string')
        .join(' ')
        .slice(0, 20_000)
    }
  }
  // Fallback: keep the existing search text and append the newly added tags
  // that are not already in it.
  const existing = fallback ?? ''
  const missing = newTags.filter(tag => !existing.includes(tag))
  if (missing.length === 0) return existing
  return (existing ? `${existing} ${missing.join(' ')}` : missing.join(' ')).slice(0, 20_000)
}
