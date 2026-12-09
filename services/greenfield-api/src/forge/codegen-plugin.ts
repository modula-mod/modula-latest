/**
 * Forge plugin generator (universal generator, v6).
 *
 * A plugin is server-side TypeScript that extends a module: it runs on
 * the module's hooks and, for mutating work, declares one governed
 * inter-module ACTION per template (deduped on eventId by the host).
 * Side-effect-free functions are emitted by codegen and never declared
 * in the draft, so a draft cannot smuggle in an arbitrary function.
 *
 * Auto-tag hard rules, enforced at parse time and re-checked here:
 * only side-effect-free function bindings may ride `record.afterWrite`
 * without dedupe; a mutating write MUST be an ACTION binding deduped on
 * eventId; generated plugins ship their bindings marked
 * `declared`/`declared-unproven` and never claim a live binding
 * (inter-module action dispatch end-to-end is unproven in the server).
 *
 * Deterministic: pure function of the draft + pin. No model, no
 * network, no randomness, no timestamps.
 */
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  classifyPermissionRisk,
  createDefaultModuleSectionVersions,
  validateGreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {
  mpsFamilyId,
  FORGE_PRODUCT_SCHEMA,
  FORGE_PRODUCT_STANDARD,
  FORGE_PUBLISHER_DISPLAY_NAME,
  FORGE_PUBLISHER_ID,
  FORGE_PUBLISHER_WEBSITE,
  FORGE_SOURCE_REPOSITORY,
  FORGE_STANDARD_VERSION,
  FORGE_TEMPLATE_PIN,
  FORGE_TEMPLATE_SOURCE_COMMIT,
  bindManifestIntegrity,
  canonicalPackageBytes,
  contributionManifestDigest,
  sha256Hex,
} from './codegen-shared.js'
import {
  capabilitiesFor,
  familyBindingsFor,
  familyMemberFromDraft,
  navigationLinkItems,
  validateFamilyMemberSelf,
  type ForgeDraftInput,
  type ForgeGeneratedContribution,
  type ForgeGeneratedFile,
  type ForgeValidationResult,
} from './codegen.js'

const SHA256 = /^[0-9a-f]{64}$/

/** 'apply-tags' -> 'Apply Tags' (manifest titles for emitted functions/actions). */
function titleCase(localId: string): string {
  return localId.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ')
}

const PLUGIN_TEMPLATE_ACTIONS: Record<string, {actionId: string | null; functions: string[]}> = {
  'auto-tag': {actionId: 'apply-tags', functions: ['preview-tags', 'dry-run-tags', 'suggest-tags', 'validate-rules']},
  'audit-trail': {actionId: 'append-audit', functions: ['preview-audit']},
  'duplicate-guard': {actionId: 'handle-duplicate', functions: ['check-duplicate']},
  digest: {actionId: null, functions: ['compose-digest']},
  archive: {actionId: 'archive-records', functions: ['preview-archive']},
}

function productManifestFor(input: ForgeDraftInput, manifestSha256: string, files: ForgeGeneratedFile[]): Record<string, unknown> {
  const {moduleId, version, name, description} = input
  const product: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    identity: {id: moduleId, kind: 'plugin', version, displayName: {default: name}, slug: moduleId.split('.').at(-1), description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: input.sourceRepository ?? 'modula-mod/modula-latest', commit: FORGE_TEMPLATE_SOURCE_COMMIT, manifestPath: 'plugin.manifest.json'},
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {channel: 'development', builder: 'forge-codegen', provenance: {manifestSha256, files: files.map(file => ({path: file.path, sha256: file.sha256, sizeBytes: file.bytes.length}))}},
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['server']},
    permissions: input.permissions.map(({permission, reason}) => ({id: permission, reason, category: 'records', required: true})),
    capabilities: capabilitiesFor(input),
  }
  if (input.family) {
    product.family = {
      id: mpsFamilyId(input.family.id),
      displayName: input.family.displayName,
      role: 'member',
    }
  }
  return product
}

function renderPluginSource(input: ForgeDraftInput): string {
  const {moduleId, name} = input
  const template = input.template
  const target = input.target!
  const meta = PLUGIN_TEMPLATE_ACTIONS[template]!
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated plugin: ${moduleId} (${template}).`)
  lines.push(` *`)
  lines.push(` * Server-side TypeScript. Forge codegen output — do not hand-edit.`)
  lines.push(` * The plugin is a pure function of the draft + template pin ${FORGE_TEMPLATE_PIN}.`)
  lines.push(` *`)
  lines.push(` * Bindings ship as declared / declared-unproven: inter-module`)
  lines.push(` * action dispatch end-to-end is unproven in the server, so this`)
  lines.push(` * plugin never claims a live binding.`)
  lines.push(` */`)
  lines.push(`import type {ForgePluginContext} from './types.js'`)
  lines.push(``)
  lines.push(`export const PLUGIN_ID = ${JSON.stringify(moduleId)} as const`)
  lines.push(`export const PLUGIN_NAME = ${JSON.stringify(name)} as const`)
  lines.push(`export const TARGET_MODULE_ID = ${JSON.stringify(target.moduleId)} as const`)
  lines.push(`export const TARGET_COLLECTION = ${JSON.stringify(target.collection)} as const`)
  lines.push(`export const TARGET_VERSION_RANGE = ${JSON.stringify(target.versionRange)} as const`)
  lines.push(``)
  if (template === 'auto-tag') {
    const rules = input.rules ?? []
    lines.push(`export type TagRule = {id: string; match: {field: string; pattern: string; kind: 'keyword' | 'regex' | 'equals'}; tag: string; stopOnMatch?: boolean}`)
    lines.push(``)
    lines.push(`export const RULES: TagRule[] = ${JSON.stringify(rules, null, 2)}`)
    lines.push(``)
    lines.push(`function matchValue(value: unknown, rule: TagRule): boolean {`)
    lines.push(`  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)`)
    lines.push(`  if (rule.match.kind === 'equals') return text === rule.match.pattern`)
    lines.push(`  if (rule.match.kind === 'keyword') return text.toLowerCase().includes(rule.match.pattern.toLowerCase())`)
    lines.push(`  try { return new RegExp(rule.match.pattern, 'iu').test(text) } catch { return false }`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/** Side-effect-free: which tags apply to this record. */`)
    lines.push(`export function previewTags(record: Record<string, unknown>): string[] {`)
    lines.push(`  const tags: string[] = []`)
    lines.push(`  for (const rule of RULES) {`)
    lines.push(`    if (matchValue(record[rule.match.field], rule)) {`)
    lines.push(`      if (!tags.includes(rule.tag)) tags.push(rule.tag)`)
    lines.push(`      if (rule.stopOnMatch) break`)
    lines.push(`    }`)
    lines.push(`  }`)
    lines.push(`  return tags`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/** Side-effect-free dry run: tags per record, no writes. */`)
    lines.push(`export function dryRunTags(records: Array<Record<string, unknown>>): Array<{id: unknown; tags: string[]}> {`)
    lines.push(`  return records.map((record) => ({id: record.id, tags: previewTags(record)}))`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/** Side-effect-free: the first matching rule's tag, or null. */`)
    lines.push(`export function suggestTags(record: Record<string, unknown>): string | null {`)
    lines.push(`  const tags = previewTags(record)`)
    lines.push(`  return tags[0] ?? null`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/** Side-effect-free: every rule's pattern compiles. */`)
    lines.push(`export function validateRules(): Array<{id: string; valid: boolean; error?: string}> {`)
    lines.push(`  return RULES.map((rule) => {`)
    lines.push(`    if (rule.match.kind !== 'regex') return {id: rule.id, valid: true}`)
    lines.push(`    try { new RegExp(rule.match.pattern, 'iu'); return {id: rule.id, valid: true} } catch (err) { return {id: rule.id, valid: false, error: err instanceof Error ? err.message : 'Invalid pattern'} }`)
    lines.push(`  })`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/**`)
    lines.push(` * The governed mutating action. The host dedupes on eventId:`)
    lines.push(` * the same write event never tags twice. Only this action`)
    lines.push(` * writes; the functions above are side-effect-free.`)
    lines.push(` */`)
    lines.push(`export async function applyTags(ctx: ForgePluginContext, event: {eventId: string; record: Record<string, unknown>}): Promise<{tags: string[]; deduped: boolean}> {`)
    lines.push(`  if (await ctx.hasProcessed(event.eventId)) return {tags: [], deduped: true}`)
    lines.push(`  const tags = previewTags(event.record)`)
    lines.push(`  if (tags.length > 0) await ctx.updateRecord(TARGET_MODULE_ID, TARGET_COLLECTION, event.record.id, {tags})`)
    lines.push(`  await ctx.markProcessed(event.eventId)`)
    lines.push(`  return {tags, deduped: false}`)
    lines.push(`}`)
  } else if (template === 'audit-trail') {
    const audited = input.audited ?? {collections: [target.collection], events: ['create', 'update', 'delete']}
    lines.push(`export const AUDITED_COLLECTIONS = ${JSON.stringify(audited.collections)} as const`)
    lines.push(`export const AUDITED_EVENTS = ${JSON.stringify(audited.events)} as const`)
    lines.push(``)
    lines.push(`export type AuditEntry = {eventId: string; collection: string; recordId: unknown; event: string; at: string; actor: string; changes: Record<string, {from: unknown; to: unknown}>}`)
    lines.push(``)
    lines.push(`/** Side-effect-free: the audit entry for a write event. */`)
    lines.push(`export function previewAudit(event: {eventId: string; event: string; record: Record<string, unknown>; previous?: Record<string, unknown>; actor?: string}): AuditEntry | null {`)
    lines.push(`  if (!AUDITED_EVENTS.includes(event.event as never)) return null`)
    lines.push(`  const changes: AuditEntry['changes'] = {}`)
    lines.push(`  const keys = new Set([...Object.keys(event.record), ...Object.keys(event.previous ?? {})])`)
    lines.push(`  for (const key of keys) {`)
    lines.push(`    const from = event.previous?.[key]`)
    lines.push(`    const to = event.record[key]`)
    lines.push(`    if (JSON.stringify(from) !== JSON.stringify(to)) changes[key] = {from, to}`)
    lines.push(`  }`)
    lines.push(`  return {eventId: event.eventId, collection: TARGET_COLLECTION, recordId: event.record.id, event: event.event, at: new Date().toISOString(), actor: event.actor ?? 'system', changes}`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/** The governed mutating action: append the audit entry, deduped on eventId. */`)
    lines.push(`export async function appendAudit(ctx: ForgePluginContext, event: {eventId: string; event: string; record: Record<string, unknown>; previous?: Record<string, unknown>; actor?: string}): Promise<{appended: boolean; deduped: boolean}> {`)
    lines.push(`  if (await ctx.hasProcessed(event.eventId)) return {appended: false, deduped: true}`)
    lines.push(`  const entry = previewAudit(event)`)
    lines.push(`  if (entry) await ctx.appendAudit(TARGET_MODULE_ID, entry)`)
    lines.push(`  await ctx.markProcessed(event.eventId)`)
    lines.push(`  return {appended: entry !== null, deduped: false}`)
    lines.push(`}`)
  } else if (template === 'duplicate-guard') {
    const keyFields = input.keyFields ?? []
    lines.push(`export const KEY_FIELDS = ${JSON.stringify(keyFields)} as const`)
    lines.push(`export const ON_DUPLICATE = ${JSON.stringify(input.onDuplicate ?? 'flag')} as const`)
    lines.push(``)
    lines.push(`/** Side-effect-free: does this record duplicate an existing one on the key fields? */`)
    lines.push(`export function checkDuplicate(record: Record<string, unknown>, existing: Array<Record<string, unknown>>): {duplicate: boolean; matches: Array<Record<string, unknown>>} {`)
    lines.push(`  const matches = existing.filter((candidate) => KEY_FIELDS.every((field) => candidate[field] !== undefined && candidate[field] !== '' && candidate[field] === record[field]))`)
    lines.push(`  return {duplicate: matches.length > 0, matches}`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/** The governed mutating action: block or flag the duplicate, deduped on eventId. */`)
    lines.push(`export async function handleDuplicate(ctx: ForgePluginContext, event: {eventId: string; record: Record<string, unknown>}): Promise<{duplicate: boolean; action: 'blocked' | 'flagged' | 'allowed'; deduped: boolean}> {`)
    lines.push(`  if (await ctx.hasProcessed(event.eventId)) return {duplicate: false, action: 'allowed', deduped: true}`)
    lines.push(`  const existing = await ctx.listRecords(TARGET_MODULE_ID, TARGET_COLLECTION, {})`)
    lines.push(`  const {duplicate} = checkDuplicate(event.record, existing)`)
    lines.push(`  if (!duplicate) { await ctx.markProcessed(event.eventId); return {duplicate: false, action: 'allowed', deduped: false} }`)
    lines.push(`  if (ON_DUPLICATE === 'block') {`)
    lines.push(`    await ctx.deleteRecord(TARGET_MODULE_ID, TARGET_COLLECTION, event.record.id)`)
    lines.push(`    await ctx.markProcessed(event.eventId)`)
    lines.push(`    return {duplicate: true, action: 'blocked', deduped: false}`)
    lines.push(`  }`)
    lines.push(`  await ctx.updateRecord(TARGET_MODULE_ID, TARGET_COLLECTION, event.record.id, {duplicateOf: true})`)
    lines.push(`  await ctx.markProcessed(event.eventId)`)
    lines.push(`  return {duplicate: true, action: 'flagged', deduped: false}`)
    lines.push(`}`)
  } else if (template === 'digest') {
    const digest = input.digest!
    lines.push(`export const DIGEST_COLLECTIONS = ${JSON.stringify(digest.collections)} as const`)
    lines.push(`export const DIGEST_WINDOW = ${JSON.stringify(digest.window)} as const`)
    lines.push(`export const DIGEST_INCLUDE_COUNTS = ${digest.includeCounts} as const`)
    lines.push(``)
    lines.push(`/** Side-effect-free: compose the digest text for a set of records. */`)
    lines.push(`export function composeDigest(recordsByCollection: Record<string, Array<Record<string, unknown>>>): string {`)
    lines.push(`  const lines: string[] = []`)
    lines.push(`  for (const collection of DIGEST_COLLECTIONS) {`)
    lines.push(`    const records = recordsByCollection[collection] ?? []`)
    lines.push(`    lines.push(\`## \${collection}\`)`)
    lines.push(`    if (DIGEST_INCLUDE_COUNTS) lines.push(\`\${records.length} records\`)`)
    lines.push(`    for (const record of records.slice(0, 20)) lines.push(\`- \${String(record.title ?? record.id)}\`)`)
    lines.push(`  }`)
    lines.push(`  return lines.join('\\n')`)
    lines.push(`}`)
  } else {
    // archive
    const archive = input.archive!
    lines.push(`export const ARCHIVE_COLLECTION = ${JSON.stringify(archive.collection)} as const`)
    lines.push(`export const ARCHIVE_TARGET = ${JSON.stringify(archive.archiveCollection)} as const`)
    lines.push(`export const ARCHIVE_RULE = ${JSON.stringify(archive.rule)} as const`)
    lines.push(``)
    lines.push(`/** Side-effect-free: which records does the archive rule select? */`)
    lines.push(`export function previewArchive(records: Array<Record<string, unknown>>): Array<Record<string, unknown>> {`)
    lines.push(`  const now = Date.now()`)
    lines.push(`  return records.filter((record) => {`)
    lines.push(`    if (ARCHIVE_RULE.olderThanDays !== undefined) {`)
    lines.push(`      const at = new Date(String(record[ARCHIVE_RULE.field] ?? '')).getTime()`)
    lines.push(`      if (Number.isNaN(at)) return false`)
    lines.push(`      return now - at > ARCHIVE_RULE.olderThanDays * 24 * 60 * 60 * 1000`)
    lines.push(`    }`)
    lines.push(`    if (ARCHIVE_RULE.equals !== undefined) return String(record[ARCHIVE_RULE.field] ?? '') === ARCHIVE_RULE.equals`)
    lines.push(`    return false`)
    lines.push(`  })`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`/** The governed mutating action: move the selected records, deduped on eventId. */`)
    lines.push(`export async function archiveRecords(ctx: ForgePluginContext, event: {eventId: string; records: Array<Record<string, unknown>>}): Promise<{archived: number; deduped: boolean}> {`)
    lines.push(`  if (await ctx.hasProcessed(event.eventId)) return {archived: 0, deduped: true}`)
    lines.push(`  const selected = previewArchive(event.records)`)
    lines.push(`  for (const record of selected) {`)
    lines.push(`    await ctx.createRecord(TARGET_MODULE_ID, ARCHIVE_TARGET, record)`)
    lines.push(`    await ctx.deleteRecord(TARGET_MODULE_ID, ARCHIVE_COLLECTION, record.id)`)
    lines.push(`  }`)
    lines.push(`  await ctx.markProcessed(event.eventId)`)
    lines.push(`  return {archived: selected.length, deduped: false}`)
    lines.push(`}`)
  }
  lines.push(``)
  lines.push(`export const HOOKS = ${JSON.stringify(input.hooks ?? [], null, 2)}`)
  lines.push(``)
  lines.push(`/** The bindings this plugin declares. Never a claim of a live binding. */`)
  lines.push(`export const BINDINGS = ${JSON.stringify((input.bindings ?? []).map(binding => ({...binding, status: 'declared'})), null, 2)}`)
  lines.push(``)
  lines.push(`export const BINDING_STATUS = 'declared-unproven' as const`)
  return lines.join('\n')
}

function renderPluginTypes(): string {
  return [
    `/**`,
    ` * The host context a generated plugin receives. The host owns`,
    ` * dedupe (hasProcessed / markProcessed, keyed on eventId) and the`,
    ` * record store; the plugin only ever acts through this context.`,
    ` */`,
    `export type ForgePluginContext = {`,
    `  hasProcessed(eventId: string): Promise<boolean>`,
    `  markProcessed(eventId: string): Promise<void>`,
    `  listRecords(moduleId: string, collection: string, query: Record<string, unknown>): Promise<Array<Record<string, unknown>>>`,
    `  updateRecord(moduleId: string, collection: string, recordId: unknown, patch: Record<string, unknown>): Promise<void>`,
    `  createRecord(moduleId: string, collection: string, record: Record<string, unknown>): Promise<void>`,
    `  deleteRecord(moduleId: string, collection: string, recordId: unknown): Promise<void>`,
    `  appendAudit(moduleId: string, entry: Record<string, unknown>): Promise<void>`,
    `}`,
    ``,
  ].join('\n')
}

export function generateForgePlugin(input: ForgeDraftInput): ForgeGeneratedContribution {
  const {moduleId, version, name, description} = input
  const template = input.template
  const meta = PLUGIN_TEMPLATE_ACTIONS[template]!
  const target = input.target!
  const sourceRepository = input.sourceRepository ?? FORGE_SOURCE_REPOSITORY
  const releaseTag = `${moduleId}-v${version}`
  // The target's required capabilities are the union of the binding
  // capabilities (the plugin's authority against its host); a plugin
  // with no bindings still needs to read its target to do anything.
  const targetCapabilities = [...new Set((input.bindings ?? []).flatMap(binding => binding.capabilities))]
  const requiredCapabilities = targetCapabilities.length > 0 ? targetCapabilities : ['records.read']
  // Side-effect-free functions, emitted by codegen, declared here in the
  // Standard 2.0 contributions.functions shape (mirrors generateForgeModule).
  const functions = meta.functions.map(fn => ({
    id: `${moduleId}.function.${fn}`,
    title: titleCase(fn),
    functionId: fn,
    version,
    inputSchema: {type: 'object'},
    outputSchema: {type: 'object'},
    requiredCapabilities: ['records.read'],
    executionMode: 'server',
    mutating: false,
    executionRequired: false,
  }))
  // The one mutating action, declared as a Standard 2.0 inter-module
  // action (mirrors the hand-built auto-tag plugin manifest). Execution
  // kind must be 'function.invoke' or 'record.create' per the live
  // validator — the action is invoked as a function by the host dispatch.
  const action = meta.actionId !== null ? {
    id: `${moduleId}.actions.${meta.actionId}`,
    actionId: meta.actionId,
    title: titleCase(meta.actionId),
    version,
    inputSchema: {
      type: 'object',
      properties: {
        eventId: {type: 'string'},
        collection: {type: 'string'},
        recordId: {type: 'string'},
        revision: {type: 'number'},
      },
      required: ['eventId', 'collection', 'recordId'],
    },
    outputSchema: {type: 'object', properties: {recordId: {type: 'string'}}},
    requiredCapabilities,
    allowedSourceModules: [target.moduleId],
    execution: {kind: 'function.invoke', collection: '{event.collection}', recordId: '{event.recordId}'},
    mutating: true,
    executionRequired: true,
  } : null
  // Hook bindings in the Standard 2.0 contributions.plugins shape: the
  // hook names exactly one functionId or actionId, namespaced under the
  // plugin id (the live validator resolves them against the declared
  // functions/actions above).
  const hooks = (input.hooks ?? []).map(hook => ({
    hook: hook.hook,
    ...(hook.functionId !== undefined ? {functionId: `${moduleId}.${hook.functionId}`} : {}),
    ...(hook.actionId !== undefined ? {actionId: `${moduleId}.${hook.actionId}`} : {}),
    ...(hook.requiredCapability !== undefined ? {requiredCapability: hook.requiredCapability} : {}),
  }))
  // Full Standard 2.1.0 module manifest (mirrors generateForgeModule and
  // the hand-built auto-tag plugin manifest): the module-shaped import
  // path parses this with the live manifest validator, so every root key
  // must be a known one — plugin specifics live in contributions
  // (functions / interModuleActions / plugins), the target in
  // extensionProduct.targets, links in navigationRegistry, bindings in
  // familyBindings. Template configs (rules, audited, keyFields, digest,
  // archive) are baked into src/index.ts by renderPluginSource, not
  // carried as manifest keys.
  const manifest: Record<string, unknown> = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name,
    description,
    version,
    standardVersion: FORGE_STANDARD_VERSION,
    sectionVersions: createDefaultModuleSectionVersions(),
    publisher: {publisherId: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: sourceRepository, commit: FORGE_TEMPLATE_SOURCE_COMMIT, manifestPath: 'plugin.manifest.json', releaseTag, releaseAssetName: `${moduleId}-${version}.tgz`},
    license: {status: 'firstParty', evidenceIds: ['forge-generated-first-party']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {minimumGreenfieldVersion: '0.1.0', minimumModulaHostVersion: '0.1.0', protocolVersions: ['greenfield.v1'], platforms: ['server', 'web', 'ios', 'android']},
    permissions: input.permissions.map(({permission, reason}) => ({permission, reason, risk: classifyPermissionRisk(permission)})),
    dependencies: [],
    contributions: {
      functions,
      ...(action ? {interModuleActions: [action]} : {}),
      plugins: [{
        id: `${moduleId}.plugin.${template}`,
        pluginId: moduleId,
        title: name,
        lifecycle: ['install', 'enable', 'disable', 'configure', 'uninstall'],
        executionRequired: true,
        hooks,
      }],
    },
    ...(input.family ? {family: {...input.family}} : {}),
    ...(input.bindings?.length ? {familyBindings: familyBindingsFor(input)} : {}),
    dependencyGraph: {version: '2.0.0', requires: [], optional: [], recommended: [], conflicts: [], replaces: [], provides: []},
    capabilityDiscovery: {version: '2.0.0'},
    serviceRegistry: {version: '2.0.0', items: []},
    apiRegistry: {version: '2.0.0', items: []},
    hookRegistry: {version: '2.0.0', items: []},
    permissionModel: {version: '2.0.0', categories: {}},
    jobRegistry: {version: '2.0.0', items: []},
    storageModel: {version: '2.0.0', items: []},
    widgetRegistry: {version: '2.0.0', items: []},
    navigationRegistry: {version: '2.0.0', items: navigationLinkItems(input)},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    extensionProduct: {
      version: '2.0.0',
      kind: 'plugin',
      targets: [{productId: target.moduleId, versionRange: target.versionRange, requiredCapabilities, requiredExtensionPoints: []}],
      extensionPoints: [],
      contributions: [],
      retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true, metadataNamespace: moduleId},
      graphPolicy: {maxDepth: 16, maxNodes: 256},
    },
    integrity: {manifestSha256: '', releaseSha256: ''},
  }
  const manifestSha256 = contributionManifestDigest(manifest)
  const source = renderPluginSource(input)
  const sourceBytes = Buffer.from(source, 'utf8')
  const typesBytes = Buffer.from(renderPluginTypes(), 'utf8')
  const files: ForgeGeneratedFile[] = [
    {path: 'src/index.ts', bytes: sourceBytes, sha256: sha256Hex(sourceBytes)},
    {path: 'src/types.ts', bytes: typesBytes, sha256: sha256Hex(typesBytes)},
  ]
  const packageJson: Record<string, unknown> = {
    name: `@modula-mod/${moduleId.split('.').at(-1)}`,
    version,
    private: true,
    description,
    main: 'src/index.ts',
    license: 'MIT',
    modula: {manifest: './plugin.manifest.json'},
  }
  const productManifest = productManifestFor(input, manifestSha256, files)
  const productManifestBytes = Buffer.from(`${JSON.stringify(productManifest, null, 2)}\n`, 'utf8')
  const productManifestSha256 = sha256Hex(productManifestBytes)
  const packageBytes = canonicalPackageBytes(manifest, productManifest, packageJson)
  const packageSha256 = sha256Hex(packageBytes)
  const boundManifest = bindManifestIntegrity(manifest, packageSha256)
  return {
    manifest: boundManifest,
    productManifest,
    productManifestBytes,
    productManifestSha256,
    frontendArtifact: null,
    frontendBytes: null,
    frontendSha256: null,
    packageJson,
    files,
    packageBytes,
    packageSha256,
    templatePin: FORGE_TEMPLATE_PIN,
    templateSourceCommit: FORGE_TEMPLATE_SOURCE_COMMIT,
    contributionType: 'plugin',
  }
}

export function validateGeneratedPlugin(input: ForgeDraftInput, generated: ForgeGeneratedContribution): ForgeValidationResult {
  const checks: Array<{id: string; name: string; passed: boolean; failures: string[]}> = []
  const check = (id: string, name: string, failures: string[]) => {
    checks.push({id, name, passed: failures.length === 0, failures})
  }
  {
    const failures: string[] = []
    if (generated.manifest.manifestVersion !== GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION) failures.push('Plugin manifestVersion must be 2 (Standard 2.1.0 module manifest)')
    if (generated.manifest.moduleId !== input.moduleId) failures.push('Plugin manifest moduleId does not match the draft')
    // The generated manifest must pass the live module-manifest validator:
    // the module-shaped import path parses it with exactly this validator.
    const live = validateGreenfieldModuleManifest(generated.manifest)
    for (const issue of live.issues) failures.push(`${issue.code} at ${issue.path}: ${issue.message}`)
    const extensionProduct = generated.manifest.extensionProduct as {kind?: unknown; targets?: Array<{productId?: unknown; versionRange?: unknown}>} | undefined
    if (extensionProduct?.kind !== 'plugin') failures.push('Plugin manifest extensionProduct.kind must be plugin')
    const targetEntry = extensionProduct?.targets?.[0]
    if (targetEntry?.productId !== input.target?.moduleId || targetEntry?.versionRange !== input.target?.versionRange) {
      failures.push('Plugin manifest extensionProduct target does not match the draft')
    }
    const contributions = generated.manifest.contributions as {functions?: Array<{functionId?: unknown}>; interModuleActions?: Array<{actionId?: unknown}>; plugins?: Array<{pluginId?: unknown; hooks?: Array<{hook?: unknown; functionId?: unknown; actionId?: unknown}>}>} | undefined
    const meta = PLUGIN_TEMPLATE_ACTIONS[input.template]!
    const action = contributions?.interModuleActions?.[0]
    if (meta.actionId !== null && action?.actionId !== meta.actionId) {
      failures.push(`Plugin manifest action must be '${meta.actionId}' for the ${input.template} template`)
    }
    if (meta.actionId === null && (contributions?.interModuleActions?.length ?? 0) !== 0) {
      failures.push(`Plugin manifest must not declare a mutating action for the ${input.template} template`)
    }
    if (JSON.stringify((contributions?.functions ?? []).map(fn => fn.functionId)) !== JSON.stringify(meta.functions)) {
      failures.push('Plugin manifest functions do not match the template\'s side-effect-free functions')
    }
    const pluginEntry = contributions?.plugins?.[0]
    if (pluginEntry?.pluginId !== input.moduleId) failures.push('Plugin manifest contributions.plugins[0].pluginId must be the plugin id')
    if ((pluginEntry?.hooks?.length ?? 0) !== (input.hooks ?? []).length) failures.push('Plugin manifest hooks do not match the draft hooks')
    if ((input.bindings?.length ?? 0) > 0 && !Array.isArray(generated.manifest.familyBindings)) {
      failures.push('Plugin manifest must carry familyBindings for its declared bindings')
    }
    // Auto-tag hard rule, re-checked on the emitted artifact: a function
    // binding must never name the mutating action.
    for (const hook of (input.hooks ?? [])) {
      if (hook.functionId !== undefined && hook.functionId === meta.actionId) {
        failures.push(`Hook ${hook.hook} binds function '${hook.functionId}', which is the mutating action — a mutating write must ride the ACTION binding`)
      }
      if (hook.functionId !== undefined && !meta.functions.includes(hook.functionId)) {
        failures.push(`Hook ${hook.hook} binds function '${hook.functionId}', which the ${input.template} template does not emit`)
      }
    }
    check('plugin-manifest', 'Plugin manifest shape', failures)
  }
  {
    const failures: string[] = []
    const product = generated.productManifest
    if (product.productStandard !== FORGE_PRODUCT_STANDARD) failures.push(`productStandard must be ${FORGE_PRODUCT_STANDARD}`)
    if (product.schema !== FORGE_PRODUCT_SCHEMA) failures.push(`product schema must be ${FORGE_PRODUCT_SCHEMA}`)
    if ((product.identity as {kind?: unknown} | undefined)?.kind !== 'plugin') failures.push('Product manifest identity kind must be plugin')
    if (JSON.stringify((product.capabilities as Record<string, unknown> | undefined)?.requires ?? null) !== JSON.stringify(capabilitiesFor(input).requires)) {
      failures.push('Product manifest capabilities.requires does not match the draft bindings')
    }
    for (const {permission} of input.permissions) {
      if (permission.startsWith('network:')) failures.push(`Network permission '${permission}' is not allowed in a generated plugin`)
    }
    check('plugin-product', 'MPS 1.0 product contract', failures)
  }
  {
    const failures: string[] = []
    const source = generated.files.find(file => file.path === 'src/index.ts')
    if (!source) {
      failures.push('Plugin source src/index.ts is missing')
    } else {
      const text = source.bytes.toString('utf8')
      if (!text.includes('BINDING_STATUS = \'declared-unproven\'')) {
        failures.push('Plugin source must mark its bindings declared-unproven')
      }
      // Only templates with a mutating action dedupe on eventId; the
      // digest template is job-triggered and side-effect-free.
      if (PLUGIN_TEMPLATE_ACTIONS[input.template]!.actionId !== null && !text.includes('hasProcessed(event.eventId)')) {
        failures.push('Plugin mutating actions must dedupe on eventId')
      }
      if (input.template === 'auto-tag' && !text.includes('previewTags')) failures.push('Auto-tag plugin source must include previewTags')
      if (input.template === 'audit-trail' && !text.includes('previewAudit')) failures.push('Audit-trail plugin source must include previewAudit')
      if (input.template === 'duplicate-guard' && !text.includes('checkDuplicate')) failures.push('Duplicate-guard plugin source must include checkDuplicate')
      if (input.template === 'digest' && !text.includes('composeDigest')) failures.push('Digest plugin source must include composeDigest')
      if (input.template === 'archive' && !text.includes('previewArchive')) failures.push('Archive plugin source must include previewArchive')
      if (/fetch\s*\(|XMLHttpRequest|eval\s*\(|new Function\(/.test(text)) {
        failures.push('Plugin source must not contain fetch, XMLHttpRequest, eval or Function')
      }
    }
    const again = generateForgePlugin(input)
    if (again.packageSha256 !== generated.packageSha256) {
      failures.push(`Package hash is not stable across generations (${generated.packageSha256} vs ${again.packageSha256})`)
    }
    if (!SHA256.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    check('plugin-generated-tests', 'Generated-plugin tests (source survival, determinism)', failures)
  }
  {
    const failures = validateFamilyMemberSelf(familyMemberFromDraft(input))
    check('family-links', 'Family links (self checks)', failures)
  }
  return {passed: checks.every(c => c.passed), checks, packageSha256: generated.packageSha256}
}
