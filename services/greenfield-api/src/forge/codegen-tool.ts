/**
 * Forge tool generator + validator (design §1.6, §2.6, §3.6).
 *
 * A tool is a small capability that ATTACHES TO and ENHANCES a host —
 * never standalone. v1: MODULE hosts only. The tool manifest IS a
 * Standard 2.1.0 module manifest (`extensionProduct.kind: "tool"`); the
 * attach machinery is the existing Standard 2.0 extension-product /
 * fabric machinery — no parallel system is invented here.
 *
 * Templates (by execution shape): ai-assistant (model via ai.generate@1
 * `generateText`, pinned prompt templates, preview-then-confirm),
 * formatter (pure local transforms, no capability allowed), automation
 * (`background.action` on a host event, deduped on eventId).
 *
 * Deterministic everywhere: pure function of draft + pin (+ host surface).
 * Generation FAILS CLOSED without a host surface — the tool cannot emit
 * the host's full function ids without the host manifest.
 */
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {validateMpsFrontendArtifact} from '@modula/greenfield-product-standard'
import {
  createDefaultModuleSectionVersions,
  manifestChecksum,
  validateGreenfieldModuleManifest,
  classifyPermissionRisk,
  satisfiesSemverRange,
} from '@modula/greenfield-module-manifest'
import {
  mpsFamilyId,
  FORGE_STANDARD_VERSION,
  FORGE_PRODUCT_STANDARD,
  FORGE_PRODUCT_SCHEMA,
  FORGE_FRONTEND_SCHEMA_VERSION,
  FORGE_TEMPLATE_PIN,
  FORGE_TEMPLATE_SOURCE_COMMIT,
  FORGE_PUBLISHER_ID,
  FORGE_PUBLISHER_DISPLAY_NAME,
  FORGE_PUBLISHER_WEBSITE,
  FORGE_PACKAGE_LIMIT_BYTES,
  FORGE_FRONTEND_CONTRACT_LIMIT_BYTES,
  FORGE_SOURCE_REPOSITORY,
  sha256Hex,
  canonicalPackageBytes,
  bindManifestIntegrity,
  deepLinkFor,
  fail,
} from './codegen-shared.js'
import {
  familyBindingsFor,
  familyMemberFromDraft,
  navigationLinkItems,
  validateFamilyMemberSelf,
  type ForgeDraftInput,
  type ForgeDraftToolRule,
  type ForgeFamilyMember,
  type ForgeGeneratedContribution,
  type ForgeGeneratedFile,
  type ForgeValidationResult,
} from './codegen.js'

export const FORGE_TOOL_TEMPLATES = ['ai-assistant', 'formatter', 'automation'] as const

/** The 13 closed contribution kinds a tool may declare (design §1.6). */
export const TOOL_CONTRIBUTION_KINDS = [
  'view.section',
  'toolbar.action',
  'editor.command',
  'editor.attachment',
  'menu.item',
  'contextMenu.item',
  'settings.section',
  'home.section',
  'widget',
  'record.decorator',
  'search.provider',
  'composer.tool',
  'background.action',
] as const

export const TOOL_AI_OPERATION_KINDS = ['summarize', 'expand', 'rewrite', 'tag', 'translate'] as const
export const TOOL_FORMATTER_OPERATION_KINDS = ['title-case', 'markdown-cleanup', 'outline', 'sort-lines', 'dedupe-lines'] as const
export const TOOL_REWRITE_TONES = ['clearer', 'shorter', 'more formal'] as const

/** Closed ISO-639-1 list for translate operations (design §1.6). */
export const TOOL_TRANSLATE_LANGUAGES = [
  'en', 'ro', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'pl', 'uk', 'ru',
  'ja', 'zh', 'ko', 'ar', 'hi', 'sv', 'da', 'fi', 'no', 'cs', 'hu',
  'el', 'tr', 'he', 'th', 'vi', 'id', 'ms',
] as const

/** Host-capability id grammar (design §0 distribution grammar): lowercase
 * dotted contract id; the version rides separately as `id@version`. */
export const TOOL_HOST_CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9.]*$/
/** The only host capability in v1 (design §1.6). */
export const TOOL_V1_HOST_CAPABILITIES = ['ai.generate'] as const

/**
 * Pinned prompt templates for the ai-assistant template (design §1.6).
 * Fixed strings in codegen; the model only fills them at runtime through
 * the host's provider. `{targetLanguage}` is the single parameter slot
 * (translate only); `{tone}` is the rewrite slot (rewrite only).
 */
export const TOOL_AI_PROMPTS: Record<string, string> = {
  summarize:
    'Summarize the following note in 3-5 short bullet points. Keep the original meaning, do not invent facts, and do not add information that is not in the note.',
  expand:
    'Expand the following selected text into a fuller passage. Keep the original meaning and tone, do not invent facts, and stay on topic.',
  rewrite:
    'Rewrite the following selected text to be {tone}. Keep the original meaning, do not invent facts, and do not add information that is not in the text.',
  tag:
    'Suggest up to 5 short tags for the following note. Tags are single words or short phrases, lowercase, no punctuation. Return only the tags, one per line.',
  translate:
    'Translate the following text to {targetLanguage}. Keep the original meaning, tone and formatting. Do not add explanations or commentary.',
}

/** The normalised host a tool attaches to (design §2.6). */
export type ForgeHostSurface = {
  moduleId: string
  version: string
  /** extensionProduct.kind, 'module' when the host declares none. */
  kind: string
  familyId?: string
  collections: Array<{id: string; fields?: string[]}>
  /** id is the LOCAL function id; functionId is the host's full
   * (governed) id when the host declares one, else the local id. */
  functions: Array<{id: string; functionId: string}>
  extensionPoints: Array<{
    id: string
    contributionKinds: string[]
    requiredCapability?: string
    maxContributions?: number
  }>
  permissions: string[]
  routes: string[]
  /** Event types the host emits (contributions.events, direction emits). */
  events: string[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Build a host surface from a module manifest (published host or a
 * generated family-member host). Collections carry field lists only when
 * the host declares inline schemas; Vault Notes schemas are schemaRef
 * only, so its collections carry no field list. */
export function hostSurfaceFromManifest(manifest: Record<string, unknown>): ForgeHostSurface {
  const extensionProduct = asRecord(manifest.extensionProduct) ?? {}
  const contributions = asRecord(manifest.contributions) ?? {}
  const collections = asArray(contributions.schemas).flatMap(entry => {
    const rec = asRecord(entry)
    if (!rec) return []
    const id = asString(rec.collection)
    if (!id) return []
    const schema = asRecord(rec.schema)
    const properties = schema ? asRecord(schema.properties) : null
    const fields = properties ? Object.keys(properties) : undefined
    return [{id, ...(fields ? {fields} : {})}]
  })
  const functions = asArray(contributions.functions).flatMap(entry => {
    const rec = asRecord(entry)
    if (!rec) return []
    const id = asString(rec.id)
    if (!id) return []
    // Local id is the last dotted segment: both
    // `<host>.functions.<local>` (Vault Notes) and
    // `<host>.function.<local>` (Forge modules) end in the local id.
    const localId = id.split('.').at(-1) ?? id
    const functionId = asString(rec.functionId) ?? id
    return [{id: localId, functionId}]
  })
  const extensionPoints = asArray(extensionProduct.extensionPoints).flatMap(entry => {
    const rec = asRecord(entry)
    if (!rec) return []
    const id = asString(rec.id)
    const kinds = asArray(rec.contributionKinds).filter((k): k is string => typeof k === 'string')
    if (!id || kinds.length === 0) return []
    const requiredCapability = asString(rec.requiredCapability)
    const maxContributions = typeof rec.maxContributions === 'number' ? rec.maxContributions : undefined
    return [{id, contributionKinds: kinds, ...(requiredCapability ? {requiredCapability} : {}), ...(maxContributions !== undefined ? {maxContributions} : {})}]
  })
  const permissions = asArray(manifest.permissions).flatMap(entry => {
    const rec = asRecord(entry)
    const permission = rec ? asString(rec.permission) : typeof entry === 'string' ? entry : undefined
    return permission ? [permission] : []
  })
  const routes = asArray(contributions.routes).flatMap(entry => {
    const rec = asRecord(entry)
    const path = rec ? asString(rec.path) : undefined
    return path ? [path] : []
  })
  const events = asArray(contributions.events).flatMap(entry => {
    const rec = asRecord(entry)
    const eventType = rec ? asString(rec.eventType) : undefined
    const direction = rec ? asString(rec.direction) : undefined
    return eventType && direction === 'emits' ? [eventType] : []
  })
  const family = asRecord(manifest.family)
  return {
    moduleId: asString(manifest.moduleId) ?? '',
    version: asString(manifest.version) ?? '',
    kind: asString(extensionProduct.kind) ?? (manifest.manifestVersion === 2 ? 'module' : 'unknown'),
    ...(family && typeof family.id === 'string' ? {familyId: family.id} : {}),
    collections,
    functions,
    extensionPoints,
    permissions,
    routes,
    events,
  }
}

/** Build a host surface from a family member record (a generated host
 * module draft). The member carries no events — Forge modules declare
 * none — so automation rules against a family-member host fail closed
 * at validate time naming the gap. */
export function hostSurfaceFromMember(member: ForgeFamilyMember): ForgeHostSurface {
  return {
    moduleId: member.moduleId,
    version: member.version ?? '',
    kind: 'module',
    ...(member.family ? {familyId: member.family.id} : {}),
    collections: (member.collections ?? []).map(c => ({id: c.id, ...(c.fields ? {fields: c.fields} : {})})),
    functions: (member.functions ?? []).map(f => ({id: f.id, functionId: f.id})),
    extensionPoints: (member.extensionPoints ?? []).map(p => ({
      id: p.id,
      contributionKinds: [...p.contributionKinds],
      ...(p.requiredCapability ? {requiredCapability: p.requiredCapability} : {}),
      ...(p.maxContributions !== undefined ? {maxContributions: p.maxContributions} : {}),
    })),
    permissions: [...(member.permissions ?? [])],
    routes: [...(member.routes ?? [])],
    events: [],
  }
}

function hostFunctionFullId(host: ForgeHostSurface, localId: string): string | undefined {
  return host.functions.find(f => f.id === localId)?.functionId
}

function distinct<T>(values: T[]): T[] {
  return [...new Set(values)]
}

/** The derived namespaced contribution id forms (design §1.6). The draft
 * carries LOCAL ids; codegen emits `<toolId>.action.<local>` /
 * `<toolId>.view.<local>` — the validator requires ids to start with
 * `${moduleId}.`. */
export function toolContributionDerivedIds(
  toolId: string,
  contribution: {actionId?: string; functionId?: string; viewId?: string},
): {actionId?: string; functionId?: string; viewId?: string} {
  return {
    ...(contribution.actionId ? {actionId: `${toolId}.action.${contribution.actionId}`} : {}),
    ...(contribution.functionId ? {functionId: `${toolId}.function.${contribution.functionId}`} : {}),
    ...(contribution.viewId ? {viewId: `${toolId}.view.${contribution.viewId}`} : {}),
  }
}

/**
 * The tool's MPS `capabilities.requires[]` (design §2.4 grammar,
 * extended §2.6): `records:<host>.<collection>:read|write` entries from
 * the bindings plus `id@version` host-capability references.
 */
export function toolCapabilitiesRequires(
  input: ForgeDraftInput,
): string[] {
  const requires: string[] = []
  const seen = new Set<string>()
  for (const binding of input.bindings ?? []) {
    for (const capability of binding.capabilities) {
      const mode = capability === 'records.read' ? 'read' : capability === 'records.write' ? 'write' : null
      if (mode === null) continue
      const entry = `records:${binding.collection}:${mode}`
      if (!seen.has(entry)) {
        seen.add(entry)
        requires.push(entry)
      }
    }
  }
  for (const capability of input.hostCapabilities ?? []) {
    const entry = `${capability.id}@${capability.version}`
    if (!seen.has(entry)) {
      seen.add(entry)
      requires.push(entry)
    }
  }
  return requires
}

/**
 * The declarative product-ui frontend for a tool: mode
 * `host-contribution` — one view per contribution, no routes, no home
 * view, no own functions (design §1.6). `entry` is the first view id.
 */
function buildToolFrontendArtifact(
  input: ForgeDraftInput,
): Record<string, unknown> {
  const views: Record<string, unknown>[] = []
  const actions: Record<string, unknown>[] = []
  const frontendContributions: Record<string, unknown>[] = []
  const operations = input.operations ?? []
  for (const contribution of input.contributions ?? []) {
    const viewId = `view-${contribution.id.split('.').at(-1) ?? contribution.id}`
    const derived = toolContributionDerivedIds(input.moduleId, contribution)
    const actionId = derived.actionId
    const isBackground = contribution.kind === 'background.action'
    const operation = operations.find(o => o.contributionId === contribution.id)
    const children: Record<string, unknown>[] = [{type: 'text', text: contribution.title}]
    // A formatter operation is a local transform with no governed server
    // function behind it, so it gets no frontend action: the v1
    // function.invoke contract requires an exact declared function,
    // version, input bindings and success mapping, and inventing one here
    // would declare an executable button nothing can honestly run.
    // Formatting stays gated until a real governed function exists.
    if (operation && actionId && input.template !== 'formatter') {
      actions.push({
        id: actionId,
        family: 'capability.invoke',
        label: contribution.title,
        capability: 'ai.generate',
      })
      children.push({type: 'button', label: contribution.title, actionId})
    }
    views.push({
      id: viewId,
      kind: isBackground ? 'settings' : 'detail',
      root: {type: 'stack', children},
    })
    frontendContributions.push({id: contribution.id, target: contribution.extensionPoint})
  }
  return {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/frontend.schema.json',
    schema: 'modula.frontend.1.0',
    frontendSchemaVersion: FORGE_FRONTEND_SCHEMA_VERSION,
    mpsVersion: FORGE_PRODUCT_STANDARD,
    productId: input.moduleId,
    releaseVersion: input.version,
    mode: 'host-contribution',
    entry: views[0]?.id ?? 'view-main',
    hostRuntime: {versionRange: '>=1.0.0'},
    routes: [],
    views,
    navigation: {items: []},
    actions,
    contributions: frontendContributions,
    resources: [],
    settings: [],
    capabilities: {},
    platformRequirements: {},
    accessibility: {
      declaration: 'host-baseline-with-product-semantics',
      screenReader: true,
      scalableText: true,
      keyboardNavigation: true,
      reduceMotion: true,
    },
  }
}

/** The generated `src/operations.ts`: pinned prompts (ai-assistant),
 * pure transforms (formatter), or the rule engine (automation). The
 * model only fills the pinned prompts at runtime through the host's
 * provider — no model, no network, no credentials in codegen. */
function buildToolOperationsSource(input: ForgeDraftInput): string {
  const lines: string[] = []
  lines.push('// Generated by the Forge Universal Generator. Deterministic output — do not edit by hand.')
  lines.push('// The tool attaches to its host; every write goes through a host function.')
  lines.push('')
  if (input.template === 'ai-assistant') {
    lines.push('export const TOOL_PROMPTS = {')
    for (const operation of input.operations ?? []) {
      const prompt = TOOL_AI_PROMPTS[operation.kind] ?? ''
      const rendered = prompt
        .replace('{tone}', operation.tone ?? 'clearer')
        .replace('{targetLanguage}', operation.targetLanguage ?? 'en')
      lines.push(`  ${JSON.stringify(operation.id)}: ${JSON.stringify(rendered)},`)
    }
    lines.push('} as const')
    lines.push('')
    lines.push('export type AiOperationInput = {kind: string; text: string}')
    lines.push('export function promptFor(operationId: string): string {')
    lines.push('  const prompt = (TOOL_PROMPTS as Record<string, string>)[operationId]')
    lines.push('  if (prompt === undefined) throw new Error(`unknown ai operation: ${operationId}`)')
    lines.push('  return prompt')
    lines.push('}')
    lines.push('')
    lines.push('// The host invokes ai.generate@1 `generateText` with the pinned prompt,')
    lines.push('// shows the result as a preview, and writes only after the user confirms,')
    lines.push('// via the host function declared on the binding — never directly.')
  } else if (input.template === 'formatter') {
    lines.push('export function titleCase(text: string): string {')
    lines.push('  return text.replace(/\\b\\w/g, c => c.toUpperCase())')
    lines.push('}')
    lines.push('')
    lines.push('export function markdownCleanup(text: string): string {')
    lines.push("  return text.split('\\n').map(line => line.replace(/\\s+$/, '')).join('\\n').replace(/\\n{3,}/g, '\\n\\n')")
    lines.push('}')
    lines.push('')
    lines.push('export function outline(text: string): string {')
    lines.push("  return text.split('\\n').filter(line => /^#{1,6}\\s/.test(line)).join('\\n')")
    lines.push('}')
    lines.push('')
    lines.push('export function sortLines(text: string): string {')
    lines.push("  return text.split('\\n').sort((a, b) => a.localeCompare(b)).join('\\n')")
    lines.push('}')
    lines.push('')
    lines.push('export function dedupeLines(text: string): string {')
    lines.push("  return [...new Set(text.split('\\n'))].join('\\n')")
    lines.push('}')
    lines.push('')
    lines.push('export const FORMATTERS = {')
    for (const operation of input.operations ?? []) {
      const fn = ({ 'title-case': 'titleCase', 'markdown-cleanup': 'markdownCleanup', outline: 'outline', 'sort-lines': 'sortLines', 'dedupe-lines': 'dedupeLines' } as Record<string, string>)[operation.kind] ?? 'titleCase'
      lines.push(`  ${JSON.stringify(operation.id)}: ${fn},`)
    }
    lines.push('} as const')
    lines.push('')
    lines.push('// Pure local transforms — no capability, no network, no host call.')
  } else {
    lines.push('export type AutomationRule = {id: string; event: string; match: {field: string; pattern: string; kind: "keyword" | "equals"}; action: {functionId: string; args?: Record<string, string>}}')
    lines.push('')
    lines.push('export const RULES: AutomationRule[] = [')
    for (const rule of (input.rules ?? []) as ForgeDraftToolRule[]) {
      lines.push(`  ${JSON.stringify(rule)},`)
    }
    lines.push(']')
    lines.push('')
    lines.push('export function ruleMatches(rule: AutomationRule, record: Record<string, unknown>): boolean {')
    lines.push('  const value = record[rule.match.field]')
    lines.push('  if (typeof value !== "string") return false')
    lines.push('  if (rule.match.kind === "equals") return value === rule.match.pattern')
    lines.push('  return value.toLowerCase().includes(rule.match.pattern.toLowerCase())')
    lines.push('}')
    lines.push('')
    lines.push('// Every rule runs on a host event, deduped on eventId by the host,')
    lines.push('// and writes only through the host function the rule names.')
  }
  return lines.join('\n') + '\n'
}

/**
 * Generate a tool contribution. `opts.hostSurface` is REQUIRED — without
 * the host manifest the generator cannot emit the host's full function
 * ids or verify the extension points it contributes to.
 */
export function generateForgeTool(
  input: ForgeDraftInput,
  opts: {templatePin?: string; templateSourceCommit?: string; hostSurface?: ForgeHostSurface} = {},
): ForgeGeneratedContribution {
  const host = input.host
  if (!host) fail('FORGE_UNGENERATABLE', 'tool draft declares no host')
  if (host.moduleId === input.moduleId) fail('FORGE_UNGENERATABLE', 'a tool cannot host itself')
  const hostSurface = opts.hostSurface
  if (!hostSurface) fail('FORGE_UNGENERATABLE', 'tool generation requires the host surface — resolve the host from the family set or the registry first')
  if (hostSurface.moduleId !== host.moduleId) fail('FORGE_UNGENERATABLE', `host surface is for ${hostSurface.moduleId}, not the declared host ${host.moduleId}`)
  if (hostSurface.kind !== 'module') fail('FORGE_UNGENERATABLE', `v1 tool hosts are modules; ${host.moduleId} is a ${hostSurface.kind}`)
  if (!satisfiesSemverRange(hostSurface.version, host.versionRange)) {
    fail('FORGE_UNGENERATABLE', `host ${host.moduleId} version ${hostSurface.version} does not satisfy ${host.versionRange}`)
  }

  const templatePin = opts.templatePin ?? FORGE_TEMPLATE_PIN
  const templateSourceCommit = opts.templateSourceCommit ?? FORGE_TEMPLATE_SOURCE_COMMIT

  // Host-function ids the tool may invoke: the host's full (governed)
  // functionId where one exists, else the local id — verbatim from the
  // host manifest (design §1.6).
  const hostFunctions = distinct(
    (input.bindings ?? [])
      .filter(b => b.functionId !== undefined)
      .map(b => hostFunctionFullId(hostSurface, b.functionId as string) ?? (b.functionId as string)),
  )
  const automationFunctionIds = distinct(
    ((input.rules ?? []) as ForgeDraftToolRule[]).map(r => hostFunctionFullId(hostSurface, r.action.functionId) ?? r.action.functionId),
  )
  const allHostFunctions = distinct([...hostFunctions, ...automationFunctionIds])

  const requiredExtensionPoints = distinct((input.contributions ?? []).map(c => c.extensionPoint))
  const targetRequiredCapabilities = distinct(
    (input.bindings ?? []).flatMap(b => b.capabilities),
  )
  const extensionProductContributions = (input.contributions ?? []).map(contribution => {
    const derived = toolContributionDerivedIds(input.moduleId, contribution)
    const point = hostSurface.extensionPoints.find(p => p.id === contribution.extensionPoint)
    const isAi = input.template === 'ai-assistant'
    return {
      id: contribution.id,
      title: contribution.title,
      kind: contribution.kind,
      extensionPoint: contribution.extensionPoint,
      ...derived,
      ...(contribution.requiredCapability ? {requiredCapability: contribution.requiredCapability} : {}),
      ...(point?.requiredCapability ? {requiredCapability: point.requiredCapability} : {}),
      ...(isAi ? {availability: {requiredCapabilities: ['ai.generate']}} : {}),
      ...(contribution.priority !== undefined ? {priority: contribution.priority} : {}),
    }
  })

  const manifest: Record<string, unknown> = {
    manifestVersion: 2,
    moduleId: input.moduleId,
    name: input.name,
    description: input.description,
    version: input.version,
    standardVersion: FORGE_STANDARD_VERSION,
    sectionVersions: createDefaultModuleSectionVersions(),
    publisher: {
      publisherId: FORGE_PUBLISHER_ID,
      displayName: FORGE_PUBLISHER_DISPLAY_NAME,
      website: FORGE_PUBLISHER_WEBSITE,
    },
    source: {
      provider: 'github',
      repository: input.sourceRepository ?? FORGE_SOURCE_REPOSITORY,
      commit: templateSourceCommit,
      manifestPath: 'tool.manifest.json',
      releaseTag: `${input.moduleId}-v${input.version}`,
      releaseAssetName: `${input.moduleId}-${input.version}.tgz`,
    },
    license: {status: 'firstParty', evidenceIds: ['forge-generated-first-party']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['web', 'ios', 'android'],
    },
    permissions: input.permissions.map(({permission, reason}) => ({
      permission,
      reason,
      risk: classifyPermissionRisk(permission),
    })),
    dependencies: [],
    contributions: {
      schemas: [],
      routes: [],
      functions: [],
      ...(input.template === 'automation'
        ? {
            events: distinct(((input.rules ?? []) as ForgeDraftToolRule[]).map(r => r.event)).map(event => ({
              id: `${input.moduleId}.events.${event.replace(/[^a-zA-Z0-9]+/g, '-')}`,
              title: `Automation on ${event}`,
              eventType: event,
              direction: 'subscribes',
            })),
          }
        : {}),
    },
    family: input.family ? {id: input.family.id, displayName: input.family.displayName, role: 'member'} : undefined,
    familyBindings: familyBindingsFor(input),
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
      kind: 'tool',
      targets: [
        {
          productId: host.moduleId,
          versionRange: host.versionRange,
          requiredCapabilities: targetRequiredCapabilities,
          requiredExtensionPoints: requiredExtensionPoints,
        },
      ],
      extensionPoints: [],
      contributions: extensionProductContributions,
      retention: {
        defaultMode: 'KEEP_DATA',
        supportsUserChoice: true,
        metadataNamespace: input.moduleId,
      },
      graphPolicy: {maxDepth: 16, maxNodes: 256},
    },
    tool: {
      host: {moduleId: host.moduleId, versionRange: host.versionRange},
      hostCapabilities: (input.hostCapabilities ?? []).map(c => ({
        id: c.id,
        version: c.version,
        required: c.required,
        ...(c.fallback !== undefined ? {fallback: c.fallback} : {}),
      })),
      operations: (input.operations ?? []).map(o => ({
        id: o.id,
        kind: o.kind,
        contributionId: o.contributionId,
        input: o.input,
        output: o.output,
        ...(o.targetLanguage !== undefined ? {targetLanguage: o.targetLanguage} : {}),
        ...(o.tone !== undefined ? {tone: o.tone} : {}),
      })),
      hostFunctions: allHostFunctions,
    },
    integrity: {manifestSha256: '', releaseSha256: ''},
  }
  if (!input.family) delete manifest.family

  const frontendArtifact = buildToolFrontendArtifact(input)
  const frontendBytes = Buffer.from(`${canonicalJsonStringify(frontendArtifact)}\n`, 'utf8')
  const frontendSha256 = sha256Hex(frontendBytes)

  const productManifest: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    identity: {id: input.moduleId, kind: 'tool', version: input.version, displayName: {default: input.name}, slug: input.moduleId.split('.').at(-1), description: input.description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {
      provider: 'github',
      repository: input.sourceRepository ?? FORGE_SOURCE_REPOSITORY,
      commit: templateSourceCommit,
      manifestPath: 'modula.product.json',
    },
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {
      channel: 'development',
      builder: 'forge-codegen',
      provenance: {manifestSha256: manifestChecksum(manifest), frontendSha256, files: []},
    },
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['web', 'ios', 'android']},
    frontend: {
      mode: 'host-contribution',
      artifact: {
        path: 'frontend/frontend.manifest.json',
        mediaType: 'application/vnd.modula.frontend+json',
        sha256: frontendSha256,
        schemaVersion: FORGE_FRONTEND_SCHEMA_VERSION,
        entryView: frontendArtifact.entry as string,
      },
    },
    permissions: input.permissions.map(({permission, reason}) => ({
      id: permission,
      reason,
      category: 'records',
      required: true,
      risk: classifyPermissionRisk(permission),
    })),
    capabilities: {
      provides: [],
      requires: toolCapabilitiesRequires(input),
      requests: [],
      providerRoles: [],
    },
  }
  if (input.family) {
    productManifest.family = {
      id: mpsFamilyId(input.family.id),
      displayName: input.family.displayName,
      role: 'member',
    }
  }

  const packageJson: Record<string, unknown> = {
    name: input.moduleId,
    version: input.version,
    description: input.description,
    private: true,
    main: 'src/index.ts',
    scripts: {build: 'tsc -p tsconfig.json'},
  }
  const indexSource =
    '// Generated by the Forge Universal Generator. Deterministic output — do not edit by hand.\n' +
    `// Tool ${input.moduleId} attaches to host ${host.moduleId} (${host.versionRange}).\n` +
    `// Contributions are registered with the host at install time by the\n` +
    `// extension fabric; this module carries no own routes, views or functions.\n` +
    `export const TOOL_ID = ${JSON.stringify(input.moduleId)}\n` +
    `export const HOST_ID = ${JSON.stringify(host.moduleId)}\n`
  const operationsSource = buildToolOperationsSource(input)
  const files: ForgeGeneratedFile[] = [
    {path: 'src/index.ts', bytes: Buffer.from(indexSource, 'utf8'), sha256: ''},
    {path: 'src/operations.ts', bytes: Buffer.from(operationsSource, 'utf8'), sha256: ''},
  ]
  for (const file of files) file.sha256 = sha256Hex(file.bytes)
  ;((productManifest.release as Record<string, unknown>).provenance as Record<string, unknown>).files = files.map(f => ({path: f.path, sha256: f.sha256}))

  const packageBytes = canonicalPackageBytes(manifest, productManifest, packageJson)
  const packageSha256 = sha256Hex(packageBytes)
  if (packageBytes.length > FORGE_PACKAGE_LIMIT_BYTES) {
    fail('FORGE_UNGENERATABLE', `generated tool package exceeds ${FORGE_PACKAGE_LIMIT_BYTES} bytes`)
  }
  const boundManifest = bindManifestIntegrity(manifest, packageSha256)
  const productManifestBytes = Buffer.from(`${canonicalJsonStringify(productManifest)}\n`, 'utf8')

  return {
    manifest: boundManifest,
    productManifest,
    productManifestBytes,
    productManifestSha256: sha256Hex(productManifestBytes),
    frontendArtifact,
    frontendBytes,
    frontendSha256,
    packageJson,
    files,
    packageBytes,
    packageSha256,
    templatePin,
    templateSourceCommit,
    contributionType: 'tool',
  }
}

/**
 * Validate a generated tool (design §1.6 validator + §2.6 fabric
 * re-check). `opts.hostSurface` is the host the tool was generated
 * against; without it, host-dependent checks fail closed.
 *
 * 1. The live module-manifest validator accepts
 *    `extensionProduct.kind: "tool"`.
 * 2. Fabric rules re-checked against the host manifest: the host exposes
 *    each extension point, each kind is accepted by the point,
 *    `maxContributions` is not exceeded by the family set, the
 *    `versionRange` is satisfied by the host version.
 * 3. Host-capability grammar (`id@version`, `ai.generate` only in v1).
 * 4. Permission scope — every declared permission matches (a) verbatim
 *    `records:*` from the host manifest or (b) a bound point's
 *    `requiredCapability`.
 * 5. Size limits + determinism (regenerate + compare) + template
 *    survival (host, contributions, operations, host capabilities appear
 *    unchanged in the emitted manifest).
 * 6. Signature readiness (same hashes as the other types).
 */
export function validateGeneratedTool(
  input: ForgeDraftInput,
  generated: ForgeGeneratedContribution,
  opts: {hostSurface?: ForgeHostSurface; familySet?: ForgeFamilyMember[]} = {},
): ForgeValidationResult {
  const checks: Array<{id: string; name: string; passed: boolean; failures: string[]}> = []
  const check = (id: string, name: string, failures: string[]) => {
    checks.push({id, name, passed: failures.length === 0, failures})
  }
  const manifest = generated.manifest
  const hostSurface = opts.hostSurface
  const extensionProduct = (manifest.extensionProduct ?? {}) as Record<string, unknown>

  {
    const failures: string[] = []
    const moduleValidation = validateGreenfieldModuleManifest(manifest)
    if (!moduleValidation.valid) {
      failures.push(...moduleValidation.issues.map(i => `${i.path} ${i.code} ${i.message}`))
    }
    if (extensionProduct.kind !== 'tool') failures.push('extensionProduct.kind must be tool')
    if (manifest.standardVersion !== FORGE_STANDARD_VERSION) failures.push(`standardVersion must be ${FORGE_STANDARD_VERSION}`)
    if (manifest.manifestVersion !== 2) failures.push('tool manifestVersion must be 2')
    if (typeof manifest.tool !== 'object' || manifest.tool === null) failures.push('tool manifest must carry the tool block')
    check('mp02-contract', 'Module-manifest contract (Standard 2.1.0, kind tool)', failures)
  }
  {
    const failures: string[] = []
    if (!hostSurface) {
      failures.push('no host surface supplied — resolve the host from the family set or the registry')
    } else if (!input.host) {
      failures.push('tool draft declares no host')
    } else {
      if (hostSurface.moduleId !== input.host.moduleId) failures.push(`host surface is for ${hostSurface.moduleId}, not ${input.host.moduleId}`)
      if (hostSurface.kind !== 'module') failures.push(`v1 tool hosts are modules; ${input.host.moduleId} is a ${hostSurface.kind}`)
      if (hostSurface.version && !satisfiesSemverRange(hostSurface.version, input.host.versionRange)) {
        failures.push(`host version ${hostSurface.version} does not satisfy ${input.host.versionRange}`)
      }
      const targets = (extensionProduct.targets ?? []) as Array<Record<string, unknown>>
      const target = targets.find(t => t.productId === input.host?.moduleId)
      if (!target) {
        failures.push(`manifest targets no ${input.host.moduleId}`)
      } else {
        if (target.versionRange !== input.host.versionRange) failures.push('target versionRange does not match the draft host')
        for (const pointId of (target.requiredExtensionPoints ?? []) as string[]) {
          if (!hostSurface.extensionPoints.some(p => p.id === pointId)) failures.push(`host does not declare extension point ${pointId}`)
        }
      }
      const familySet = opts.familySet ?? []
      for (const contribution of input.contributions ?? []) {
        const point = hostSurface.extensionPoints.find(p => p.id === contribution.extensionPoint)
        if (!point) {
          failures.push(`host does not declare extension point ${contribution.extensionPoint}`)
          continue
        }
        if (!point.contributionKinds.includes(contribution.kind)) {
          failures.push(`point ${point.id} does not accept kind ${contribution.kind}`)
        }
        if (point.maxContributions !== undefined) {
          const familyContributionsToPoint = familySet
            .filter(m => m.contributionType === 'tool')
            .flatMap(m => m.contributions ?? [])
            .filter(c => c.extensionPoint === point.id).length
          const ownContributionsToPoint = (input.contributions ?? []).filter(c => c.extensionPoint === point.id).length
          if (familyContributionsToPoint > 0 && familyContributionsToPoint + ownContributionsToPoint > point.maxContributions) {
            failures.push(`point ${point.id} maxContributions ${point.maxContributions} exceeded by the family set`)
          }
        }
      }
      for (const binding of input.bindings ?? []) {
        if (binding.functionId !== undefined && !hostSurface.functions.some(f => f.id === binding.functionId)) {
          failures.push(`host does not declare function ${binding.functionId}`)
        }
      }
    }
    check('host-binding', 'Host binding resolves (fabric rules re-checked)', failures)
  }
  {
    const failures: string[] = []
    for (const capability of input.hostCapabilities ?? []) {
      if (!TOOL_HOST_CAPABILITY_ID_PATTERN.test(capability.id)) failures.push(`host capability id ${capability.id} is not a lowercase dotted contract id`)
      if (!(TOOL_V1_HOST_CAPABILITIES as readonly string[]).includes(capability.id)) {
        failures.push(`host capability ${capability.id} is not available in v1 (only ai.generate)`)
      }
      if (capability.version !== '1') failures.push(`host capability ${capability.id}@${capability.version} is not a v1 version`)
    }
    if (input.template === 'ai-assistant') {
      const ai = (input.hostCapabilities ?? []).find(c => c.id === 'ai.generate')
      if (!ai || ai.required !== true) failures.push('ai-assistant requires ai.generate@1 with required: true')
    }
    if ((input.template === 'formatter' || input.template === 'automation') && (input.hostCapabilities ?? []).length > 0) {
      failures.push(`${input.template} declares no host capability`)
    }
    check('host-capabilities', 'Host-capability grammar (ai.generate@1 only in v1)', failures)
  }
  {
    const failures: string[] = []
    const pointCapabilities = new Set<string>()
    for (const contribution of input.contributions ?? []) {
      const point = hostSurface?.extensionPoints.find(p => p.id === contribution.extensionPoint)
      if (point?.requiredCapability) pointCapabilities.add(point.requiredCapability)
      if (contribution.requiredCapability) pointCapabilities.add(contribution.requiredCapability)
    }
    for (const {permission} of input.permissions) {
      const inHost = hostSurface ? hostSurface.permissions.includes(permission) : false
      if (!inHost && !pointCapabilities.has(permission)) {
        failures.push(`permission ${permission} is outside the host scope`)
      }
      if (permission.endsWith(':delete')) failures.push(`permission ${permission} grants delete — tools never delete`)
      if (permission.startsWith('schemas:') || permission.startsWith('network:') || permission.includes('key') || permission.includes('credential')) {
        failures.push(`permission ${permission} is forbidden for tools`)
      }
    }
    check('permission-scheme', 'Permission scope (host-exposed ∩ tool-declared)', failures)
  }
  {
    // Automation rules: the event must be an event type the host
    // declares, the action function must be one the host declares,
    // and match.field must exist in the host's fields. The field
    // check runs against the union of all host collections'
    // fields — no event→collection map exists in any manifest —
    // and fails closed when the host declares no field list at
    // all (a schemaRef-only host).
    const failures: string[] = []
    if (input.template === 'automation') {
      const toolRules = (input.rules ?? []) as ForgeDraftToolRule[]
      const hostFields = new Set<string>()
      let hostDeclaresFields = false
      for (const collection of hostSurface?.collections ?? []) {
        if (collection.fields) {
          hostDeclaresFields = true
          for (const field of collection.fields) hostFields.add(field)
        }
      }
      for (const rule of toolRules) {
        if (hostSurface && !hostSurface.events.includes(rule.event)) {
          failures.push(`automation rule ${rule.id} event ${rule.event} is not an event type the host declares`)
        }
        if (!hostSurface) {
          failures.push(`automation rule ${rule.id} cannot be checked without a host surface`)
        } else if (!hostDeclaresFields) {
          failures.push(`automation rule ${rule.id} match.field ${rule.match.field} cannot be checked: the host declares no field lists`)
        } else if (!hostFields.has(rule.match.field)) {
          failures.push(`automation rule ${rule.id} match.field ${rule.match.field} is not a field of any host collection`)
        }
        if (hostSurface && !hostSurface.functions.some(f => f.id === rule.action.functionId)) {
          failures.push(`automation rule ${rule.id} action function ${rule.action.functionId} is not a function the host declares`)
        }
      }
    }
    check('automation-rules', 'Automation rules (event, field, action function)', failures)
  }
  {
    const failures: string[] = []
    const frontendSize = generated.frontendBytes ? generated.frontendBytes.length : 0
    if (generated.packageBytes.length > FORGE_PACKAGE_LIMIT_BYTES) failures.push(`package exceeds ${FORGE_PACKAGE_LIMIT_BYTES} bytes`)
    if (frontendSize > FORGE_FRONTEND_CONTRACT_LIMIT_BYTES) failures.push(`frontend exceeds ${FORGE_FRONTEND_CONTRACT_LIMIT_BYTES} bytes`)
    check('size-limits', 'Size limits', failures)
  }
  {
    const failures: string[] = []
    const toolBlock = (manifest.tool ?? {}) as Record<string, unknown>
    const toolHost = (toolBlock.host ?? {}) as Record<string, unknown>
    if (toolHost.moduleId !== input.host?.moduleId) failures.push('host moduleId did not survive')
    if (toolHost.versionRange !== input.host?.versionRange) failures.push('host versionRange did not survive')
    const manifestContributions = (extensionProduct.contributions ?? []) as Array<Record<string, unknown>>
    if (manifestContributions.length !== (input.contributions ?? []).length) failures.push('contributions did not survive')
    for (const contribution of input.contributions ?? []) {
      if (!manifestContributions.some(c => c.id === contribution.id && c.extensionPoint === contribution.extensionPoint && c.kind === contribution.kind)) {
        failures.push(`contribution ${contribution.id} did not survive`)
      }
    }
    const manifestOperations = (toolBlock.operations ?? []) as Array<Record<string, unknown>>
    for (const operation of input.operations ?? []) {
      if (!manifestOperations.some(o => o.id === operation.id && o.kind === operation.kind && o.contributionId === operation.contributionId)) {
        failures.push(`operation ${operation.id} did not survive`)
      }
    }
    for (const capability of input.hostCapabilities ?? []) {
      const manifestCapabilities = (toolBlock.hostCapabilities ?? []) as Array<Record<string, unknown>>
      if (!manifestCapabilities.some(c => c.id === capability.id && c.version === capability.version)) {
        failures.push(`host capability ${capability.id}@${capability.version} did not survive`)
      }
    }
    const operationsSource = generated.files.find(f => f.path === 'src/operations.ts')
    if (!operationsSource) {
      failures.push('src/operations.ts is missing')
    } else {
      const text = operationsSource.bytes.toString('utf8')
      if (input.template === 'ai-assistant') {
        for (const operation of input.operations ?? []) {
          if (!text.includes(JSON.stringify(operation.id))) failures.push(`operation ${operation.id} did not survive into src/operations.ts`)
        }
      }
      if (/fetch\s*\(|XMLHttpRequest|eval\s*\(|new Function\s*\(/.test(text)) {
        failures.push('src/operations.ts must not contain fetch, XHR, eval or Function')
      }
    }
    if (hostSurface) {
      const again = generateForgeTool(input, {templatePin: generated.templatePin, templateSourceCommit: generated.templateSourceCommit, hostSurface})
      if (again.packageSha256 !== generated.packageSha256) {
        failures.push(`package hash is not stable across generations (${generated.packageSha256} vs ${again.packageSha256})`)
      }
    }
    if (!/^[0-9a-f]{64}$/.test(generated.packageSha256)) failures.push('package SHA-256 is malformed')
    check('generated-module-tests', 'Generated-tool tests (survival, determinism)', failures)
  }
  {
    const failures: string[] = []
    const frontend = generated.frontendArtifact
    if (!frontend) {
      failures.push('tool has no frontend artifact')
    } else {
      if (frontend.mode !== 'host-contribution') failures.push('frontend mode must be host-contribution')
      const artifactMeta = ((generated.productManifest.frontend ?? {}) as Record<string, unknown>).artifact as Record<string, unknown> | undefined
      const frontendResult = validateMpsFrontendArtifact({
        bytes: generated.frontendBytes ?? Buffer.alloc(0),
        metadata: {
          path: String(artifactMeta?.path ?? ''),
          mediaType: 'application/vnd.modula.frontend+json',
          sha256: String(artifactMeta?.sha256 ?? ''),
          schemaVersion: String(artifactMeta?.schemaVersion ?? ''),
          entryView: artifactMeta?.entryView ? String(artifactMeta.entryView) : undefined,
        },
        productId: input.moduleId,
        version: input.version,
        mode: 'host-contribution',
      })
      for (const diagnostic of frontendResult.diagnostics) {
        failures.push(`frontend artifact: ${diagnostic.code}: ${diagnostic.message}`)
      }
    }
    check('frontend-contract', 'Frontend contract (host-contribution)', failures)
  }
  {
    const failures = validateFamilyMemberSelf(familyMemberFromDraft(input))
    check('family-links', 'Family links (self checks)', failures)
  }
  {
    const failures: string[] = []
    const packageBytes = canonicalPackageBytes(manifest, generated.productManifest, generated.packageJson)
    if (sha256Hex(packageBytes) !== generated.packageSha256) failures.push('package digest does not match packageSha256')
    if (manifestChecksum(manifest).length !== 64) failures.push('manifest checksum is malformed')
    check('signature-readiness', 'Signature readiness', failures)
  }
  return {passed: checks.every(c => c.passed), checks, packageSha256: generated.packageSha256}
}
