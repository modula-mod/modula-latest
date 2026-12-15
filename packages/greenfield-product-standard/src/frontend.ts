import {createHash} from 'node:crypto'
import {
  PRODUCT_UI_PRIMITIVES,
  formatHostCapabilityReference,
  parseHostCapabilityReference,
  validateProductUiNode,
  type HostCapabilityRequirement,
} from '@modula/greenfield-module-ui-contracts'
import {isSemver} from '@modula/greenfield-module-manifest'
import {ingestError, type IngestDiagnostic} from './diagnostics.js'

const COMPONENTS = new Set([
  'section', 'text', 'label', 'metadata', 'badge', 'image', 'icon', 'divider', 'stack', 'row', 'grid', 'scroll',
  'recordList', 'recordRow', 'field', 'button', 'menu', 'search', 'filter', 'sort', 'tabs', 'picker', 'toolbar',
  'emptyState', 'errorState', 'loadingState', 'media', 'progress',
  'utilityTimer', 'utilityCalculator', 'utilityConverter',
  ...PRODUCT_UI_PRIMITIVES,
])
// Vault-compat (MPS PR #11, standalone modula-product-standard c8d8721):
// record.toggle + media.attach/open/detach are generic bound actions.
// Required by Vault Notes 2.1.0-rc.6 (togglePin/toggleFavourite, attach/open/detachNoteMedia).
const ACTIONS = new Set([
  'route.open', 'record.create', 'record.read', 'record.update', 'record.delete', 'record.restore', 'record.purge', 'record.query', 'record.toggle',
  'media.attach', 'media.open', 'media.detach', 'function.invoke',
  'service.invoke', 'extension.invoke', 'capability.invoke', 'settings.update', 'share', 'dismiss',
])
const VIEW_KINDS = new Set(['collection', 'detail', 'form', 'dashboard', 'settings', 'emptyState'])
// Vault-compat (MPS PR #11, standalone modula-product-standard c8d8721):
// record.revisions / record.revision / record.media bindings.
// Required by Vault Notes 2.1.0-rc.6 (revision browser, media bindings).
const DATA_SOURCES = new Set(['record.query', 'record.detail', 'record.revisions', 'record.revision', 'record.media', 'settings', 'installation', 'capability', 'job'])
// Vault-compat (MPS PR #11, standalone modula-product-standard c8d8721):
// text.slug@1 is a bounded input transform alongside richText.plainText@1.
// Required by Vault Notes 2.1.0-rc.6 (createTag/updateTag name -> normalizedName).
const TRANSFORMS = new Set(['richText.plainText@1', 'text.slug@1'])
const FORBIDDEN_FIELDS = new Set([
  'script', 'rawjs', 'rawhtml', 'html', 'jsx', 'tsx', 'css', 'style', 'remotebundle', 'remoteentry',
  'customcomponentname', 'webview', 'unsafewebview', 'networkurl', 'eval',
])
// Shell-owned utilities: packages declare a kind and bounded options only.
// No formula, factor, code, action, binding or child tree is accepted; the
// native host owns arithmetic, conversion tables and private state.
const UTILITY_CAPABILITIES: Record<string, string> = {
  utilityTimer: 'ui.utilityTimer@1',
  utilityCalculator: 'ui.utilityCalculator@1',
  utilityConverter: 'ui.utilityConverter@1',
}
// Utility ids are private-state keys on device, so they are unique across
// the whole frontend (roots, states and fallbacks), never per view, and
// the total is small: 16 utilities x 3 state keys stays inside the host's
// 64-key state file. A utility is never a per-record template: one
// declaration would render one state-sharing instance per record. The
// native parser enforces this exact contract again (fail closed).
const MAX_UTILITIES = 16
// Exact parity with native UtilityPanelLogic.converterCategories: the
// shell owns every table (exact definitions, no currency or other
// changing rate), a package chooses only a category name.
export const UTILITY_CONVERTER_CATEGORIES = [
  'length', 'mass', 'temperature', 'volume', 'area', 'speed',
  'time', 'data', 'pressure', 'energy', 'power', 'angle',
] as const
const UTILITY_TEMPLATE_TYPES = new Set(['recordList', 'list'])
type UtilityRegistry = {ids: Set<string>; count: number}
const ROUTE_PATTERN = /^\/$|^\/(?:[a-z0-9-]+|:[a-z][a-zA-Z0-9]*)(?:\/(?:[a-z0-9-]+|:[a-z][a-zA-Z0-9]*))*\/?$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const SAFE_PATH_PATTERN = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)[A-Za-z0-9._/-]+$/

export type MpsFrontendArtifactMetadata = {
  path: string
  mediaType: 'application/vnd.modula.frontend+json'
  sha256: string
  schemaVersion: string
  entryView?: string
}

export type MpsFrontendArtifact = {
  schema: 'modula.frontend.1.0'
  frontendSchemaVersion: '1.0.0'
  mpsVersion: '1.0-RC' | '1.0'
  productId: string
  releaseVersion: string
  mode: 'declarative' | 'host-contribution'
  entry?: string
  hostRuntime: {versionRange: string}
  routes?: Array<{path: string; viewId?: string; redirectTo?: string; presentation?: string}>
  views?: Array<Record<string, unknown> & {id: string; kind: string; title: unknown; root: Record<string, unknown>}>
  navigation?: Record<string, unknown>
  actions?: Array<Record<string, unknown> & {id: string; family: string; label: unknown}>
  contributions?: Array<Record<string, unknown> & {id: string; target: string}>
  resources?: Array<{id: string; path: string; mediaType: string; sha256: string; alt?: unknown}>
  settings?: {viewId: string}
  capabilities?: {
    required?: (string | HostCapabilityRequirement)[]
    optional?: (string | HostCapabilityRequirement)[]
  }
  platformRequirements?: Record<string, unknown>
  accessibility: Record<string, unknown>
}

export type MpsFrontendValidation = {
  ok: boolean
  artifact?: MpsFrontendArtifact
  sha256: string
  diagnostics: IngestDiagnostic[]
}

export function validateMpsFrontendArtifact(input: {
  bytes: string | Buffer
  metadata: MpsFrontendArtifactMetadata
  productId: string
  version: string
  mode: 'declarative' | 'host-contribution'
}): MpsFrontendValidation {
  const diagnostics: IngestDiagnostic[] = []
  const bytes = typeof input.bytes === 'string' ? Buffer.from(input.bytes) : input.bytes
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (bytes.byteLength > 1_048_576) diagnostics.push(error('MPS-FRONTEND-101', '', 'Frontend artifact exceeds the 1 MiB MPS limit.'))
  if (sha256 !== input.metadata.sha256) diagnostics.push(error('MPS-FRONTEND-013', 'sha256', 'Frontend artifact hash does not match release metadata.'))
  if (!SAFE_PATH_PATTERN.test(input.metadata.path)) diagnostics.push(error('MPS-FRONTEND-011', 'path', 'Frontend artifact path is unsafe.'))
  if (input.metadata.mediaType !== 'application/vnd.modula.frontend+json') diagnostics.push(error('MPS-FRONTEND-012', 'mediaType', 'Frontend artifact media type is unsupported.'))
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch (cause) {
    diagnostics.push(error('MPS-FRONTEND-100', '', `Frontend artifact is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`))
    return {ok: false, sha256, diagnostics}
  }
  inspectForbiddenFields(parsed, '', diagnostics)
  if (!isRecord(parsed)) {
    diagnostics.push(error('MPS-FRONTEND-100', '', 'Frontend artifact root must be an object.'))
    return {ok: false, sha256, diagnostics}
  }
  const artifact = parsed as unknown as MpsFrontendArtifact
  const allowedRoot = new Set(['$schema', 'schema', 'frontendSchemaVersion', 'mpsVersion', 'productId', 'releaseVersion', 'mode', 'entry', 'hostRuntime', 'routes', 'views', 'navigation', 'actions', 'contributions', 'resources', 'settings', 'capabilities', 'platformRequirements', 'accessibility'])
  for (const key of Object.keys(parsed)) if (!allowedRoot.has(key)) diagnostics.push(error('MPS-FRONTEND-100', key, `Unknown frontend artifact field ${key}.`))
  if (artifact.schema !== 'modula.frontend.1.0' || artifact.frontendSchemaVersion !== '1.0.0') diagnostics.push(error('MPS-FRONTEND-100', 'frontendSchemaVersion', 'Unsupported frontend schema version.'))
  if (artifact.mpsVersion !== '1.0-RC' && artifact.mpsVersion !== '1.0') diagnostics.push(error('MPS-FRONTEND-100', 'mpsVersion', 'Unsupported MPS version.'))
  if (artifact.productId !== input.productId || artifact.releaseVersion !== input.version) diagnostics.push(error('MPS-FRONTEND-014', 'identity', 'Frontend artifact identity does not match the product release.'))
  if (artifact.mode !== input.mode) diagnostics.push(error('MPS-FRONTEND-015', 'mode', 'Frontend artifact mode does not match the product manifest.'))
  if (!isRecord(artifact.hostRuntime) || typeof artifact.hostRuntime.versionRange !== 'string' || !artifact.hostRuntime.versionRange) diagnostics.push(error('MPS-FRONTEND-100', 'hostRuntime', 'Frontend artifact requires host runtime compatibility.'))
  if (!isRecord(artifact.accessibility)
    || artifact.accessibility.declaration !== 'host-baseline-with-product-semantics'
    || artifact.accessibility.screenReader !== true
    || artifact.accessibility.scalableText !== true
    || artifact.accessibility.keyboardNavigation !== true
    || artifact.accessibility.reduceMotion !== true) {
    diagnostics.push(error('MPS-FRONTEND-ACCESSIBILITY-010', 'accessibility', 'Frontend artifact must declare the complete host accessibility baseline.'))
  }
  const views = Array.isArray(artifact.views) ? artifact.views : []
  const routes = Array.isArray(artifact.routes) ? artifact.routes : []
  const actions = Array.isArray(artifact.actions) ? artifact.actions : []
  const contributions = Array.isArray(artifact.contributions) ? artifact.contributions : []
  const resources = Array.isArray(artifact.resources) ? artifact.resources : []
  if (views.length > 96 || routes.length > 96 || actions.length > 192 || resources.length > 128) diagnostics.push(error('MPS-FRONTEND-102', '', 'Frontend artifact exceeds structural limits.'))
  const viewIds = uniqueIds(views, 'views', diagnostics)
  const actionIds = uniqueIds(actions, 'actions', diagnostics)
  const resourceIds = uniqueIds(resources, 'resources', diagnostics)
  const fieldIds = new Set<string>()
  for (const view of views) {
    collectFieldIds(view.root, fieldIds)
    if (isRecord(view.states)) for (const component of Object.values(view.states)) collectFieldIds(component, fieldIds)
  }
  uniqueIds(contributions, 'contributions', diagnostics)
  const routePaths = new Set<string>()
  for (const [index, route] of routes.entries()) {
    if (!isRecord(route) || typeof route.path !== 'string' || !ROUTE_PATTERN.test(route.path)) diagnostics.push(error('MPS-FRONTEND-103', `routes/${index}`, 'Frontend route is invalid.'))
    if (typeof route.path === 'string' && routePaths.has(route.path)) diagnostics.push(error('MPS-FRONTEND-103', `routes/${index}/path`, 'Frontend route is duplicated.'))
    if (typeof route.path === 'string') routePaths.add(route.path)
    if (route.viewId && !viewIds.has(route.viewId)) diagnostics.push(error('MPS-FRONTEND-104', `routes/${index}/viewId`, 'Frontend route references an unknown view.'))
  }
  const capabilities = validateCapabilities(artifact.capabilities, diagnostics)
  const declaredCapabilities = capabilities.declared
  const routeParamNames = new Set<string>()
  for (const route of routePaths) for (const name of routeParameters(route)) routeParamNames.add(name)
  const utilities: UtilityRegistry = {ids: new Set(), count: 0}
  for (const [index, view] of views.entries()) {
    if (!VIEW_KINDS.has(String(view.kind))) diagnostics.push(error('MPS-FRONTEND-105', `views/${index}/kind`, 'Frontend view kind is unsupported.'))
    const bindings = Array.isArray(view.bindings) ? view.bindings.filter(isRecord) : []
    const media: MediaViewContext = {
      bindings: new Map(),
      required: capabilities.required,
      optional: capabilities.optional,
      governed: declaredCapabilities.has(MEDIA_RECORD_IMAGE_CAPABILITY) || declaredCapabilities.has(MEDIA_PLAYBACK_CAPABILITY),
      playback: {count: 0},
    }
    for (const [bindingIndex, binding] of bindings.entries()) {
      if (!DATA_SOURCES.has(String(binding.source))) diagnostics.push(error('MPS-FRONTEND-106', `views/${index}/bindings/${bindingIndex}`, 'Frontend data binding source is unsupported.'))
      const mediaRoles = inspectRecordQuery(binding.query, String(binding.source), routeParamNames, `views/${index}/bindings/${bindingIndex}/query`, diagnostics)
      if (typeof binding.id === 'string') {
        // A duplicated id is ambiguous, so governed media can never
        // resolve through it (null), however the legacy host treats it.
        media.bindings.set(binding.id, media.bindings.has(binding.id) ? null : {source: String(binding.source), mediaRoles})
      }
    }
    inspectComponent(view.root, `views/${index}/root`, actionIds, resourceIds, declaredCapabilities, diagnostics, {nodes: 0}, 1, utilities, false, media, false)
    if (isRecord(view.states)) for (const [state, component] of Object.entries(view.states)) inspectComponent(component, `views/${index}/states/${state}`, actionIds, resourceIds, declaredCapabilities, diagnostics, {nodes: 0}, 1, utilities, false, media, false)
  }
  for (const [index, action] of actions.entries()) {
    if (!ACTIONS.has(String(action.family))) diagnostics.push(error('MPS-FRONTEND-107', `actions/${index}/family`, 'Frontend action family is unsupported.'))
    if (action.family === 'route.open' && (typeof action.route !== 'string' || !routePaths.has(action.route))) diagnostics.push(error('MPS-FRONTEND-108', `actions/${index}/route`, 'route.open requires a declared product route.'))
    if (String(action.family).startsWith('record.')) {
      if (typeof action.recordType !== 'string' || !action.recordType) diagnostics.push(error('MPS-FRONTEND-109', `actions/${index}/recordType`, 'Record actions require a record type.'))
    }
    if (action.family === 'record.purge' && action.confirm !== true) diagnostics.push(error('MPS-FRONTEND-136', `actions/${index}/confirm`, 'record.purge requires explicit destructive confirmation.'))
    if (action.family === 'function.invoke') {
      inspectFunctionInvoke(action, `actions/${index}`, artifact.productId, fieldIds, routePaths, diagnostics)
    }
    if (action.mediaAttach !== undefined) inspectMediaAttach(action, `actions/${index}`, diagnostics)
    inspectActionInput(action.input, fieldIds, `actions/${index}/input`, diagnostics)
  }
  for (const [index, resource] of resources.entries()) {
    if (!SAFE_PATH_PATTERN.test(resource.path) || !SHA256_PATTERN.test(resource.sha256)) diagnostics.push(error('MPS-FRONTEND-111', `resources/${index}`, 'Frontend resource path or hash is invalid.'))
  }
  if (artifact.mode === 'declarative') {
    if (!artifact.entry || !viewIds.has(artifact.entry)) diagnostics.push(error('MPS-FRONTEND-107', 'entry', 'Declarative frontend entry view is missing.'))
    if (!routes.length || !views.length) diagnostics.push(error('MPS-FRONTEND-107', '', 'Declarative frontend requires routes and views.'))
  }
  if (artifact.mode === 'host-contribution' && contributions.length === 0) diagnostics.push(error('MPS-FRONTEND-112', 'contributions', 'Host-contribution frontend requires a contribution.'))
  if (input.metadata.entryView !== artifact.entry) diagnostics.push(error('MPS-FRONTEND-016', 'entry', 'Frontend entry metadata does not match the artifact.'))
  return {ok: diagnostics.length === 0, artifact: diagnostics.length === 0 ? artifact : undefined, sha256, diagnostics}
}

// Governed function.invoke contract v1 (2026-12-14). A legacy action
// carried at most a flat functionId: no exact version, no bounded way to
// build the input, no bounded way to use the result, so a host calling the
// governed endpoint from it would be guessing. New packages must declare
// the whole nested contract below; already-installed frontends are never
// re-validated when served, so their legacy buttons keep parsing and stay
// disabled in the host rather than breaking. The native parser enforces
// this exact contract again (fail closed). One diagnostic code, specific
// paths and messages, mirroring the utility-panel contract.
const FUNCTION_INVOKE_CODE = 'MPS-FRONTEND-FUNCTION-001'
const FUNCTION_ACTION_KEYS = new Set(['id', 'family', 'label', 'icon', 'confirm', 'destructive', 'functionInvoke'])
const FUNCTION_PROPERTY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
const FUNCTION_ABSENT_SOURCES = new Set(['formField', 'recordId', 'routeParam'])

function inspectFunctionInvoke(
  action: Record<string, unknown>,
  path: string,
  productId: string,
  fieldIds: Set<string>,
  routePaths: Set<string>,
  diagnostics: IngestDiagnostic[],
): void {
  const fail = (at: string, message: string) => diagnostics.push(error(FUNCTION_INVOKE_CODE, at, message))
  for (const key of Object.keys(action)) {
    if (!FUNCTION_ACTION_KEYS.has(key)) fail(`${path}/${key}`, `function.invoke action field ${key} is not part of contract v1; declare everything under functionInvoke.`)
  }
  for (const key of ['confirm', 'destructive'] as const) {
    if (action[key] !== undefined && typeof action[key] !== 'boolean') fail(`${path}/${key}`, `function.invoke ${key} must be a boolean.`)
  }
  if (action.icon !== undefined
    && (typeof action.icon !== 'string' || action.icon.length < 1 || action.icon.length > 80
      || /^(?:https?:|data:|javascript:)/i.test(action.icon))) {
    fail(`${path}/icon`, 'function.invoke icon must be a bounded host icon name, never a URL.')
  }
  const contract = action.functionInvoke
  if (!isRecord(contract)) {
    fail(`${path}/functionInvoke`, 'function.invoke requires the explicit v1 functionInvoke contract; legacy flat actions are not executable.')
    return
  }
  const at = `${path}/functionInvoke`
  if (!exactKeys(contract, ['contractVersion', 'functionId', 'functionVersion', 'inputBindings', 'onSuccess'])) {
    fail(at, 'functionInvoke must declare exactly contractVersion, functionId, functionVersion, inputBindings and onSuccess.')
    return
  }
  if (contract.contractVersion !== '1') fail(`${at}/contractVersion`, 'functionInvoke contractVersion must be "1".')
  if (!isGovernedFunctionId(contract.functionId, productId)) {
    fail(`${at}/functionId`, 'functionId must be a local lowercase identifier or namespaced under this product as {productId}.function.{localId}.')
  }
  if (typeof contract.functionVersion !== 'string' || !isSemver(contract.functionVersion)) {
    fail(`${at}/functionVersion`, 'functionVersion must be one exact semantic version, never a range.')
  }
  const routeParamNames = new Set<string>()
  for (const route of routePaths) for (const name of routeParameters(route)) routeParamNames.add(name)
  inspectFunctionInputBindings(contract.inputBindings, `${at}/inputBindings`, fieldIds, routeParamNames, fail)
  inspectFunctionOnSuccess(contract.onSuccess, `${at}/onSuccess`, routePaths, routeParamNames, fail)
}

type FunctionFail = (at: string, message: string) => void

function inspectFunctionInputBindings(
  value: unknown,
  path: string,
  fieldIds: Set<string>,
  routeParamNames: Set<string>,
  fail: FunctionFail,
): void {
  if (!Array.isArray(value) || value.length > 24) {
    fail(path, 'inputBindings must be an explicit array of at most 24 bindings.')
    return
  }
  const targets = new Set<string>()
  for (const [index, binding] of value.entries()) {
    const at = `${path}/${index}`
    if (!isRecord(binding) || !onlyKeys(binding, ['target', 'source', 'required'])
      || !('target' in binding) || !('source' in binding)) {
      fail(at, 'An input binding declares exactly target, source and optionally required.')
      continue
    }
    if (!isFunctionProperty(binding.target)) {
      fail(`${at}/target`, 'An input target is one top-level property name; paths and nesting are forbidden.')
    } else if (targets.has(binding.target)) {
      fail(`${at}/target`, `Duplicate input target ${binding.target}.`)
    } else {
      targets.add(binding.target)
    }
    if (binding.required !== undefined && typeof binding.required !== 'boolean') {
      fail(`${at}/required`, 'required must be a boolean.')
    }
    const kind = inspectFunctionSource(binding.source, `${at}/source`, fieldIds, routeParamNames, fail, false)
    if (binding.required === false && kind !== null && !FUNCTION_ABSENT_SOURCES.has(kind)) {
      fail(`${at}/required`, 'Only formField, recordId and routeParam sources can be absent, so only they may be optional.')
    }
  }
}

/** Returns the source kind when it is a recognised one, else null. */
function inspectFunctionSource(
  value: unknown,
  path: string,
  fieldIds: Set<string>,
  routeParamNames: Set<string>,
  fail: FunctionFail,
  forRouteParameter: boolean,
): string | null {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    fail(path, 'A binding source must declare its kind.')
    return null
  }
  const kinds = forRouteParameter
    ? ['outputField', 'recordId', 'routeParam']
    : ['formField', 'recordId', 'routeParam', 'literal', 'idempotencyKey', 'localDate']
  if (!kinds.includes(value.kind)) {
    fail(`${path}/kind`, `Binding source ${value.kind} is not allowlisted; expressions, paths and code are forbidden.`)
    return null
  }
  switch (value.kind) {
    case 'formField':
      if (!exactKeys(value, ['kind', 'fieldId']) || typeof value.fieldId !== 'string' || !fieldIds.has(value.fieldId)) {
        fail(path, 'A formField source names exactly one field declared by this artifact.')
      }
      break
    case 'routeParam':
      if (!exactKeys(value, ['kind', 'name']) || typeof value.name !== 'string' || !routeParamNames.has(value.name)) {
        fail(path, 'A routeParam source names exactly one parameter of a route declared by this artifact.')
      }
      break
    case 'literal':
      if (!exactKeys(value, ['kind', 'value']) || !isBoundedScalar(value.value)) {
        fail(path, 'A literal source is one bounded scalar; structured input comes from a form field.')
      }
      break
    case 'outputField':
      if (!exactKeys(value, ['kind', 'field']) || !isFunctionProperty(value.field)) {
        fail(path, 'An outputField source is one top-level output property; paths are forbidden.')
      }
      break
    default:
      if (!exactKeys(value, ['kind'])) fail(path, `A ${value.kind} source declares nothing beyond its kind.`)
  }
  return value.kind
}

function inspectFunctionOnSuccess(
  value: unknown,
  path: string,
  routePaths: Set<string>,
  routeParamNames: Set<string>,
  fail: FunctionFail,
): void {
  if (!isRecord(value) || typeof value.kind !== 'string'
    || !['refresh', 'stay', 'dismiss', 'route.open'].includes(value.kind)) {
    fail(path, 'onSuccess must be exactly one of refresh, stay, dismiss or route.open.')
    return
  }
  if (value.message !== undefined
    && (typeof value.message !== 'string' || value.message.length < 1 || value.message.length > 120
      // eslint-disable-next-line no-control-regex -- a declared message is plain text
      || /[\u0000-\u001f\u007f]/.test(value.message))) {
    fail(`${path}/message`, 'A success message is a literal string of 1-120 characters with no control characters.')
  }
  if (value.kind !== 'route.open') {
    if (!onlyKeys(value, ['kind', 'message'])) fail(path, `onSuccess ${value.kind} declares only its kind and optionally a message.`)
    return
  }
  if (!onlyKeys(value, ['kind', 'route', 'routeParams', 'message']) || !('route' in value) || !('routeParams' in value)) {
    fail(path, 'onSuccess route.open declares route, routeParams and optionally a message.')
    return
  }
  if (typeof value.route !== 'string' || !routePaths.has(value.route)) {
    fail(`${path}/route`, 'onSuccess route.open requires a route declared by this artifact.')
    return
  }
  const expected = routeParameters(value.route)
  if (!Array.isArray(value.routeParams) || value.routeParams.length !== expected.length) {
    fail(`${path}/routeParams`, 'routeParams must cover exactly the parameters of the declared route.')
    return
  }
  const seen = new Set<string>()
  for (const [index, parameter] of value.routeParams.entries()) {
    const at = `${path}/routeParams/${index}`
    if (!isRecord(parameter) || !exactKeys(parameter, ['name', 'source'])
      || typeof parameter.name !== 'string' || !expected.includes(parameter.name) || seen.has(parameter.name)) {
      fail(at, 'Each route parameter is declared once, by the name the route gives it.')
      continue
    }
    seen.add(parameter.name)
    inspectFunctionSource(parameter.source, `${at}/source`, new Set(), routeParamNames, fail, true)
  }
}

function routeParameters(route: string): string[] {
  return [...route.matchAll(/:([a-z][a-zA-Z0-9]*)/g)].map(match => match[1]!)
}

function isFunctionProperty(value: unknown): value is string {
  return typeof value === 'string' && FUNCTION_PROPERTY_PATTERN.test(value)
    && value !== 'constructor' && value !== 'prototype'
}

function isBoundedScalar(value: unknown): boolean {
  return value === null || typeof value === 'boolean'
    || (typeof value === 'string' && value.length <= 500)
    || (typeof value === 'number' && Number.isFinite(value))
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && onlyKeys(value, keys)
}

/** Mirror of the manifest validator's governed function id rules, plus a
 * length bound: the frontend may invoke only its own product's functions. */
function isGovernedFunctionId(value: unknown, productId: string): boolean {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) return false
  if (/^[a-z][a-z0-9-]*$/.test(value)) return true
  const prefix = `${productId}.function.`
  if (!value.startsWith(prefix)) return false
  return value.slice(prefix.length).split('.').every(part => /^[a-z][a-z0-9-]+$/.test(part))
}

function collectFieldIds(value: unknown, ids: Set<string>): void {
  if (!isRecord(value)) return
  if (value.type === 'field' && isRecord(value.field) && typeof value.field.id === 'string') ids.add(value.field.id)
  if (Array.isArray(value.children)) value.children.forEach(child => collectFieldIds(child, ids))
  if (value.fallback !== undefined) collectFieldIds(value.fallback, ids)
}

// Governed Record Media v1 (2026-12-15), styled exactly like
// function.invoke v1: a nested versioned object, exhaustive keys, one
// diagnostic code, fail closed, no defaults invented by either side. A
// package never names a URL, host, path, asset id or code; it names a
// binding, a role and bounded presentation. The server supplies ids and
// the host builds every request from its configured origin. The native
// parser enforces this exact contract again. Account progress and
// continue-watching declarations are part of the contract shape, but
// their server table/endpoints are gated on a migration number (188/189
// are provisional on several open PRs and 187 is the fenced tip), so the
// record route refuses a continueWatching request explicitly rather
// than pretending to serve it; see docs/modules/governed-record-media-v1.md.
const MEDIA_CODE = 'MPS-FRONTEND-MEDIA-001'
const MEDIA_RECORD_IMAGE_CAPABILITY = 'media.recordImage@1'
const MEDIA_PLAYBACK_CAPABILITY = 'media.playback@1'
const MEDIA_ROLE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const MEDIA_QUERY_KEYS = ['mediaRoles', 'sort', 'direction', 'continueWatching'] as const
// Children of these render once per record, so one declared player there
// would be a feed of players. (Grid repetition is a native-parity audit:
// a grid is also a plain layout container, so the server does not guess.)
const MEDIA_RECORD_TEMPLATE_TYPES = new Set(['recordList', 'list', 'recordRow'])

type MediaViewContext = {
  bindings: Map<string, {source: string; mediaRoles: string[]} | null>
  required: Set<string>
  optional: Set<string>
  governed: boolean
  playback: {count: number}
}

/**
 * Validates a binding query and returns its declared mediaRoles (empty
 * when none). Legacy queries keep their exact old rules; the governed
 * extension (mediaRoles / sort / direction / continueWatching, or a
 * routeParam filter value) is strict: at most 6 top-level-field filters,
 * scalar equality or {"routeParam": <declared parameter>}, never an
 * expression. The server re-checks every field against the collection
 * definition (filterable/sortable/typed) on each request.
 */
function inspectRecordQuery(
  value: unknown,
  source: string,
  routeParamNames: Set<string>,
  path: string,
  diagnostics: IngestDiagnostic[],
): string[] {
  if (value === undefined) return []
  const fail = (at: string, message: string) => diagnostics.push(error(MEDIA_CODE, at, message))
  if (!isRecord(value)) {
    diagnostics.push(error('MPS-FRONTEND-138', path, 'Record query must be an object.'))
    return []
  }
  if (value.recordState !== undefined && value.recordState !== 'active' && value.recordState !== 'deleted') {
    diagnostics.push(error('MPS-FRONTEND-138', `${path}/recordState`, 'Record state must be active or deleted.'))
  }
  const governed = MEDIA_QUERY_KEYS.some(key => value[key] !== undefined)
    || (isRecord(value.filters) && Object.values(value.filters).some(child => isRecord(child) && 'routeParam' in child))
  let mediaRoles: string[] = []
  if (value.mediaRoles !== undefined) {
    if (source !== 'record.query' && source !== 'record.detail') {
      fail(`${path}/mediaRoles`, 'mediaRoles is only declared on a record.query or record.detail binding.')
    } else if (!Array.isArray(value.mediaRoles) || value.mediaRoles.length < 1 || value.mediaRoles.length > 4
      || new Set(value.mediaRoles).size !== value.mediaRoles.length
      || value.mediaRoles.some(role => typeof role !== 'string' || !MEDIA_ROLE_PATTERN.test(role))) {
      fail(`${path}/mediaRoles`, 'mediaRoles must be 1-4 unique governed media roles.')
    } else {
      mediaRoles = value.mediaRoles as string[]
    }
  }
  for (const key of ['sort', 'direction', 'continueWatching'] as const) {
    if (value[key] !== undefined && source !== 'record.query') {
      fail(`${path}/${key}`, `${key} is only declared on a record.query binding.`)
    }
  }
  if (value.sort !== undefined && !isFunctionProperty(value.sort)) {
    fail(`${path}/sort`, 'sort is one top-level record field name; paths are forbidden.')
  }
  if (value.direction !== undefined && value.direction !== 'asc' && value.direction !== 'desc') {
    fail(`${path}/direction`, 'direction must be asc or desc.')
  }
  // limit is a legacy query field, so the 1-100 bound applies only when
  // the governed extension is declared; a legacy limit (any value, on
  // any binding) keeps its exact old rules.
  if (governed && value.limit !== undefined && (typeof value.limit !== 'number' || !Number.isInteger(value.limit) || value.limit < 1 || value.limit > 100)) {
    fail(`${path}/limit`, 'limit must be an integer from 1 to 100.')
  }
  if (value.continueWatching !== undefined) {
    if (value.continueWatching !== true) fail(`${path}/continueWatching`, 'continueWatching is only ever declared as true.')
    else if (value.sort !== undefined || value.direction !== undefined) {
      fail(`${path}/continueWatching`, 'continueWatching is newest progress first; it cannot also declare a sort.')
    } else if (mediaRoles.length === 0) {
      fail(`${path}/continueWatching`, 'continueWatching must declare the mediaRoles it renders.')
    }
  }
  if (value.filters !== undefined) {
    if (governed) {
      if (!isRecord(value.filters) || Object.keys(value.filters).length > 6) {
        fail(`${path}/filters`, 'A governed query declares at most 6 filters.')
      } else for (const [key, child] of Object.entries(value.filters)) {
        if (!isFunctionProperty(key)) {
          fail(`${path}/filters/${key}`, 'A governed filter names one top-level record field; paths are forbidden.')
        } else if (isRecord(child)) {
          if (!exactKeys(child, ['routeParam']) || typeof child.routeParam !== 'string' || !routeParamNames.has(child.routeParam)) {
            fail(`${path}/filters/${key}`, 'A governed filter object is exactly {"routeParam": <parameter of a declared route>}.')
          }
        } else if (!isBoundedScalar(child)) {
          fail(`${path}/filters/${key}`, 'A governed filter is one bounded scalar or a routeParam; expressions are forbidden.')
        }
      }
    } else if (!isRecord(value.filters) || Object.keys(value.filters).length > 24) diagnostics.push(error('MPS-FRONTEND-138', `${path}/filters`, 'Record query filters exceed bounded literal semantics.'))
    else for (const [key, child] of Object.entries(value.filters)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_.]{0,159}$/.test(key) || !(child === null || ['string', 'number', 'boolean'].includes(typeof child))) {
        diagnostics.push(error('MPS-FRONTEND-138', `${path}/filters/${key}`, 'Record query filters must use safe scalar literals.'))
      }
    }
  }
  return mediaRoles
}

function inspectRecordMedia(
  value: Record<string, unknown>,
  path: string,
  media: MediaViewContext,
  resources: Set<string>,
  inRecordTemplate: boolean,
  diagnostics: IngestDiagnostic[],
): void {
  const fail = (at: string, message: string) => diagnostics.push(error(MEDIA_CODE, at, message))
  const type = value.type as string
  if (type !== 'image' && type !== 'media') {
    if (value.recordMedia !== undefined) fail(`${path}/recordMedia`, 'recordMedia is only declared on an image or media node.')
    return
  }
  if (value.recordMedia === undefined) {
    if (value.capability === MEDIA_RECORD_IMAGE_CAPABILITY || value.capability === MEDIA_PLAYBACK_CAPABILITY) {
      fail(`${path}/recordMedia`, 'A governed media capability requires the explicit v1 recordMedia contract.')
    }
    // Governed media is never mixed with arbitrary fetching. A plain
    // image/media node is not innocent: the legacy host fetches record
    // url/imageUrl/coverUrl/thumbnailUrl/previewUrl fields without the
    // node naming them, and an innocuous valuePath is the same door. So
    // in an artifact declaring either capability, a node without
    // recordMedia is legal only as exactly a verified package resource
    // image. Artifacts that declare no governed media capability are
    // not changed by this contract at all.
    if (media.governed) {
      const verifiedResource = type === 'image'
        && exactKeys(value, ['type', 'resource'])
        && typeof value.resource === 'string'
        && resources.has(value.resource)
      if (!verifiedResource) {
        fail(path, type === 'image'
          ? 'In a governed-media artifact an image is exactly the v1 recordMedia contract or a verified package resource (type and resource only); no url, valuePath, plain or other media source.'
          : 'In a governed-media artifact a media node is exactly the v1 recordMedia contract; no url, valuePath, resource, plain or other media source.')
      }
    }
    return
  }
  const capability = type === 'image' ? MEDIA_RECORD_IMAGE_CAPABILITY : MEDIA_PLAYBACK_CAPABILITY
  if (value.capability !== capability) {
    fail(`${path}/capability`, `A ${type} recordMedia node declares capability ${capability} exactly.`)
  }
  const required = media.required.has(capability)
  const optional = media.optional.has(capability)
  if (!required && !optional) fail(`${path}/capability`, `Capability ${capability} must be declared required or optional by the frontend artifact.`)
  const keys = optional ? ['type', 'capability', 'recordMedia', 'fallback'] : ['type', 'capability', 'recordMedia']
  if (!exactKeys(value, keys)) {
    fail(path, optional
      ? 'An optional governed media node declares exactly type, capability, recordMedia and a fallback; no other media source.'
      : 'A governed media node declares exactly type, capability and recordMedia; no resource, url, valuePath, children or fallback.')
  }
  if (type === 'media') {
    if (inRecordTemplate) fail(path, 'A media.playback@1 node is never declared inside a repeating record template (recordList, list or recordRow) in v1; one declaration there renders a feed of players, which is a later contract.')
    media.playback.count += 1
    if (media.playback.count > 1) fail(path, 'At most one media.playback@1 node per view in v1; a feed of players is a later contract.')
  }
  const contract = value.recordMedia
  const at = `${path}/recordMedia`
  if (!isRecord(contract)) {
    fail(at, 'recordMedia must be the explicit v1 contract object.')
    return
  }
  const expected = type === 'image'
    ? ['contractVersion', 'binding', 'role', 'variant', 'aspect', 'altField']
    : ['contractVersion', 'binding', 'role', 'posterRole', 'presentation', 'autoplay', 'loop', 'miniPlayer', 'pictureInPicture', 'progress', 'titleField']
  if (!exactKeys(contract, expected)) {
    fail(at, `recordMedia must declare exactly ${expected.join(', ')}.`)
    return
  }
  if (contract.contractVersion !== '1') fail(`${at}/contractVersion`, 'recordMedia contractVersion must be "1".')
  const binding = typeof contract.binding === 'string' ? media.bindings.get(contract.binding) : undefined
  if (!binding || (binding.source !== 'record.query' && binding.source !== 'record.detail')) {
    fail(`${at}/binding`, 'recordMedia binding must be a record.query or record.detail binding declared once in the same view.')
  }
  for (const key of type === 'image' ? ['role'] : ['role', 'posterRole']) {
    const role = contract[key]
    if (typeof role !== 'string' || !MEDIA_ROLE_PATTERN.test(role)) {
      fail(`${at}/${key}`, `${key} must be a governed media role.`)
    } else if (binding && !binding.mediaRoles.includes(role)) {
      fail(`${at}/${key}`, `${key} ${role} is not covered by the binding query mediaRoles, so the server would never join it.`)
    }
  }
  if (type === 'image') {
    if (contract.variant !== 'thumbnail' && contract.variant !== 'preview') fail(`${at}/variant`, 'variant must be thumbnail or preview; lists never load an original.')
    if (!['portrait', 'landscape', 'square', 'natural'].includes(contract.aspect as string)) fail(`${at}/aspect`, 'aspect must be portrait, landscape, square or natural; the host owns ratios and crop.')
    if (!isFunctionProperty(contract.altField)) fail(`${at}/altField`, 'altField is one top-level record field name; paths are forbidden.')
    return
  }
  if (contract.presentation !== 'inline' && contract.presentation !== 'fullscreen') fail(`${at}/presentation`, 'presentation must be inline or fullscreen.')
  if (contract.autoplay !== 'never' && contract.autoplay !== 'muted') fail(`${at}/autoplay`, 'autoplay must be never or muted.')
  if (contract.autoplay === 'muted' && contract.presentation !== 'inline') fail(`${at}/autoplay`, 'Muted autoplay is only declared for inline presentation.')
  for (const key of ['loop', 'miniPlayer', 'pictureInPicture'] as const) {
    if (typeof contract[key] !== 'boolean') fail(`${at}/${key}`, `${key} must be a boolean.`)
  }
  if (!['none', 'device', 'account'].includes(contract.progress as string)) fail(`${at}/progress`, 'progress must be none, device or account.')
  if (!isFunctionProperty(contract.titleField)) fail(`${at}/titleField`, 'titleField is one top-level record field name; paths are forbidden.')
}

function inspectMediaAttach(
  action: Record<string, unknown>,
  path: string,
  diagnostics: IngestDiagnostic[],
): void {
  const fail = (at: string, message: string) => diagnostics.push(error(MEDIA_CODE, at, message))
  if (action.family !== 'media.attach') {
    fail(`${path}/mediaAttach`, 'mediaAttach is only declared on a media.attach action.')
    return
  }
  for (const key of Object.keys(action)) {
    if (!['id', 'family', 'label', 'icon', 'recordType', 'mediaAttach'].includes(key)) {
      fail(`${path}/${key}`, `Governed media.attach action field ${key} is not part of contract v1; declare everything under mediaAttach.`)
    }
  }
  if (typeof action.recordType !== 'string' || !action.recordType) fail(`${path}/recordType`, 'Governed media.attach requires a record type.')
  if (action.icon !== undefined
    && (typeof action.icon !== 'string' || action.icon.length < 1 || action.icon.length > 80
      || /^(?:https?:|data:|javascript:)/i.test(action.icon))) {
    fail(`${path}/icon`, 'media.attach icon must be a bounded host icon name, never a URL.')
  }
  const contract = action.mediaAttach
  const at = `${path}/mediaAttach`
  if (!isRecord(contract) || !exactKeys(contract, ['contractVersion', 'role', 'accept', 'cardinality', 'source'])) {
    fail(at, 'mediaAttach must declare exactly contractVersion, role, accept, cardinality and source.')
    return
  }
  if (contract.contractVersion !== '1') fail(`${at}/contractVersion`, 'mediaAttach contractVersion must be "1".')
  if (typeof contract.role !== 'string' || !MEDIA_ROLE_PATTERN.test(contract.role)) fail(`${at}/role`, 'role must be a governed media role.')
  if (!['image', 'video', 'audio', 'file'].includes(contract.accept as string)) fail(`${at}/accept`, 'accept must be image, video, audio or file.')
  if (contract.cardinality !== 'one' && contract.cardinality !== 'many') fail(`${at}/cardinality`, 'cardinality must be one or many.')
  if (!['files', 'photos', 'photosOrFiles'].includes(contract.source as string)) {
    fail(`${at}/source`, 'source must be files, photos or photosOrFiles.')
  } else if (contract.source !== 'files' && contract.accept !== 'image' && contract.accept !== 'video') {
    fail(`${at}/source`, 'The photo library is only a source for image or video.')
  }
}

function inspectActionInput(value: unknown, fields: Set<string>, path: string, diagnostics: IngestDiagnostic[]): void {
  if (value === undefined) return
  if (!isRecord(value)) {
    diagnostics.push(error('MPS-FRONTEND-139', path, 'Action input shaping must be an object.'))
    return
  }
  if (value.defaults !== undefined && (!isRecord(value.defaults) || Object.keys(value.defaults).length > 32 || !boundedLiteral(value.defaults, 0))) {
    diagnostics.push(error('MPS-FRONTEND-139', `${path}/defaults`, 'Action defaults exceed bounded literal semantics.'))
  }
  if (value.transforms !== undefined) {
    if (!Array.isArray(value.transforms) || value.transforms.length > 16) diagnostics.push(error('MPS-FRONTEND-139', `${path}/transforms`, 'Action transforms exceed bounded semantics.'))
    else for (const [index, transform] of value.transforms.entries()) {
      if (!isRecord(transform) || !TRANSFORMS.has(String(transform.transform)) || typeof transform.target !== 'string' || typeof transform.source !== 'string') {
        diagnostics.push(error('MPS-FRONTEND-139', `${path}/transforms/${index}`, 'Action transform is unsupported.'))
      } else if (!fields.has(transform.source)) {
        diagnostics.push(error('MPS-FRONTEND-137', `${path}/transforms/${index}/source`, `Input transform references unknown field ${transform.source}.`))
      }
    }
  }
}

function boundedLiteral(value: unknown, depth: number): boolean {
  if (depth > 12) return false
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return true
  if (Array.isArray(value)) return value.length <= 128 && value.every(child => boundedLiteral(child, depth + 1))
  if (!isRecord(value) || Object.keys(value).length > 64) return false
  return Object.entries(value).every(([key, child]) => /^[a-zA-Z][a-zA-Z0-9_.-]{0,159}$/.test(key) && boundedLiteral(child, depth + 1))
}

function uniqueIds(values: unknown[], path: string, diagnostics: IngestDiagnostic[]): Set<string> {
  const ids = new Set<string>()
  for (const [index, value] of values.entries()) {
    if (!isRecord(value) || typeof value.id !== 'string' || !value.id) {
      diagnostics.push(error('MPS-FRONTEND-100', `${path}/${index}/id`, 'Frontend declaration requires an identifier.'))
      continue
    }
    if (ids.has(value.id)) diagnostics.push(error('MPS-FRONTEND-113', `${path}/${index}/id`, `Duplicate frontend identifier ${value.id}.`))
    ids.add(value.id)
  }
  return ids
}

function inspectForbiddenFields(value: unknown, path: string, diagnostics: IngestDiagnostic[]): void {
  if (Array.isArray(value)) return value.forEach((child, index) => inspectForbiddenFields(child, `${path}/${index}`, diagnostics))
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_FIELDS.has(key.toLowerCase())) diagnostics.push(error('MPS-FRONTEND-SECURITY-001', `${path}/${key}`, `Executable or unbounded frontend field ${key} is forbidden.`))
    inspectForbiddenFields(child, `${path}/${key}`, diagnostics)
  }
}

function inspectComponent(value: unknown, path: string, actions: Set<string>, resources: Set<string>, capabilities: Set<string>, diagnostics: IngestDiagnostic[], counter: {nodes: number}, depth: number, utilities: UtilityRegistry, inTemplate: boolean, media: MediaViewContext, inRecordTemplate: boolean): void {
  counter.nodes += 1
  if (depth > 24 || counter.nodes > 2_048) {
    diagnostics.push(error('MPS-FRONTEND-114', path, 'Frontend component tree exceeds safety limits.'))
    return
  }
  // Type is never coerced: ["utilityConverter"] stringifies to a listed
  // name, which would route past the strict per-kind utility checks below
  // (and native rejects a non-string type on device).
  if (!isRecord(value) || typeof value.type !== 'string' || !COMPONENTS.has(value.type)) {
    diagnostics.push(error('MPS-FRONTEND-115', path, 'Frontend component is unknown.'))
    return
  }
  const componentType = value.type
  inspectRecordMedia(value, path, media, resources, inRecordTemplate, diagnostics)
  if ((PRODUCT_UI_PRIMITIVES as readonly string[]).includes(componentType)) {
    const validation = validateProductUiNode(value)
    for (const issue of validation.issues) diagnostics.push(error('MPS-FRONTEND-SEMANTIC-001', `${path}${issue.path.slice(1)}`, `${issue.code}: ${issue.message}`))
    const requirement = parseHostCapabilityReference(value.capability as HostCapabilityRequirement)
    if (requirement && !capabilities.has(formatHostCapabilityReference(requirement))) {
      diagnostics.push(error('MPS-FRONTEND-SEMANTIC-002', `${path}/capability`, 'Semantic component capability must be declared by the frontend artifact.'))
    }
  }
  const utilityCapability = UTILITY_CAPABILITIES[componentType]
  if (utilityCapability) {
    utilities.count += 1
    const allowed = new Set(['id', 'type', 'text', 'accessibility', 'presets', 'category'])
    const presets = value.presets
    const a11y = value.accessibility
    const bad = Object.keys(value).some(key => !allowed.has(key))
      || inTemplate
      || utilities.count > MAX_UTILITIES
      || typeof value.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value.id)
      || (typeof value.id === 'string' && utilities.ids.has(value.id))
      || !capabilities.has(utilityCapability)
      || (value.text !== undefined
        && (typeof value.text !== 'string' || value.text.length < 1 || value.text.length > 120))
      || (a11y !== undefined && (!isRecord(a11y)
        || Object.keys(a11y).some(key => key !== 'label' && key !== 'role')
        || (a11y.label !== undefined && (typeof a11y.label !== 'string' || a11y.label.length < 1 || a11y.label.length > 200))
        || (a11y.role !== undefined && (typeof a11y.role !== 'string' || a11y.role.length < 1 || a11y.role.length > 32))))
      || (value.type === 'utilityTimer' && presets !== undefined
        && (!Array.isArray(presets) || presets.length < 1 || presets.length > 8
          || new Set(presets).size !== presets.length
          || presets.some(item => typeof item !== 'number' || !Number.isInteger(item) || item < 1 || item > 86400)))
      || (value.type === 'utilityConverter' && (typeof value.category !== 'string' || !(UTILITY_CONVERTER_CATEGORIES as readonly string[]).includes(value.category)))
      || (value.type !== 'utilityTimer' && presets !== undefined)
      || (value.type !== 'utilityConverter' && value.category !== undefined)
    if (typeof value.id === 'string') utilities.ids.add(value.id)
    if (bad) diagnostics.push(error('MPS-FRONTEND-UTILITY-001', path, 'Utility panel declaration is invalid or undeclared.'))
  }
  if (typeof value.action === 'string' && !actions.has(value.action)) diagnostics.push(error('MPS-FRONTEND-116', `${path}/action`, 'Frontend component references an unknown action.'))
  for (const key of ['actionId', 'submitActionId', 'restoreActionId', 'rowActionId', 'moveActionId']) {
    if (typeof value[key] === 'string' && !actions.has(value[key])) diagnostics.push(error('MPS-FRONTEND-116', `${path}/${key}`, 'Frontend component references an unknown action.'))
  }
  if (Array.isArray(value.actionIds)) for (const [index, action] of value.actionIds.entries()) {
    if (typeof action === 'string' && !actions.has(action)) diagnostics.push(error('MPS-FRONTEND-116', `${path}/actionIds/${index}`, 'Frontend component references an unknown action.'))
  }
  if (typeof value.resource === 'string' && !resources.has(value.resource)) diagnostics.push(error('MPS-FRONTEND-117', `${path}/resource`, 'Frontend component references an unknown resource.'))
  if (typeof value.icon === 'string' && /^(?:https?:|data:|javascript:)/i.test(value.icon)) diagnostics.push(error('MPS-FRONTEND-SECURITY-002', `${path}/icon`, 'Remote and executable icon URLs are forbidden.'))
  if (Array.isArray(value.children)) value.children.forEach((child, index) => inspectComponent(child, `${path}/children/${index}`, actions, resources, capabilities, diagnostics, counter, depth + 1, utilities, inTemplate || UTILITY_TEMPLATE_TYPES.has(componentType), media, inRecordTemplate || MEDIA_RECORD_TEMPLATE_TYPES.has(componentType)))
  if (value.fallback !== undefined) inspectComponent(value.fallback, `${path}/fallback`, actions, resources, capabilities, diagnostics, counter, depth + 1, utilities, inTemplate, media, inRecordTemplate)
}

function validateCapabilities(
  input: MpsFrontendArtifact['capabilities'],
  diagnostics: IngestDiagnostic[],
): {declared: Set<string>; required: Set<string>; optional: Set<string>} {
  const declared = new Set<string>()
  const byKind = {required: new Set<string>(), optional: new Set<string>()}
  for (const [kind, values] of [['required', input?.required ?? []], ['optional', input?.optional ?? []]] as const) {
    if (!Array.isArray(values) || values.length > 80) {
      diagnostics.push(error('MPS-FRONTEND-110', `capabilities/${kind}`, 'Frontend capabilities must be a bounded array.'))
      continue
    }
    for (const [index, value] of values.entries()) {
      const requirement = parseHostCapabilityReference(value)
      if (!requirement) {
        diagnostics.push(error('MPS-FRONTEND-110', `capabilities/${kind}/${index}`, 'Frontend capability must be a versioned semantic reference.'))
        continue
      }
      if (kind === 'required' && requirement.fallback) diagnostics.push(error('MPS-FRONTEND-110', `capabilities/${kind}/${index}/fallback`, 'Required capabilities cannot declare a fallback.'))
      const key = formatHostCapabilityReference(requirement)
      if (declared.has(key)) diagnostics.push(error('MPS-FRONTEND-110', `capabilities/${kind}/${index}`, `Duplicate frontend capability ${key}.`))
      declared.add(key)
      byKind[kind].add(key)
    }
  }
  return {declared, required: byKind.required, optional: byKind.optional}
}

function error(code: string, path: string, message: string): IngestDiagnostic {
  return ingestError(code, path, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
