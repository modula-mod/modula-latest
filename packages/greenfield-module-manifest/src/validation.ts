import {
  isSemver,
  isSemverRange,
  type GreenfieldModulePlatform,
  type GreenfieldModuleCompatibility,
} from './compatibility.js'
import {
  MODULA_MODULE_STANDARD_2_VERSION,
  MODULA_MODULE_STANDARD_VERSION,
  MODULA_EXTENSION_CONTRIBUTION_KINDS,
  MODULA_EXTENSION_PRODUCT_KINDS,
  MODULE_STANDARD_20_PERMISSION_CATEGORIES,
  MODULE_STANDARD_20_SECTION_NAMES,
} from '@modula/module-standard'
import {GREENFIELD_PLUGIN_HOOKS} from '@modula/greenfield-contracts'
import {CONTRIBUTION_GROUPS, GREENFIELD_PLUGIN_LIFECYCLE_EVENTS, flattenContributionIds, type GreenfieldModuleContributions} from './contributions.js'
import {BROWSER_EXTENSION_CONTRIBUTION_FIELDS, validateBrowserExtensionDeclaration} from './browser.js'
import {EFFECT_MAX_EFFECTS_PER_MODULE, validateEffectContributionEntry} from './effects.js'
import {hasTypedOnboardingItems, openingItemsFromGrouped, validateOnboardingItems, validateOpening} from './opening.js'
import {validateGreenfieldModuleBackend} from './backend.js'
import {validateGreenfieldModuleAi} from './ai.js'
import {canPublisherUseNamespace, isGreenfieldModuleId} from './identity.js'
import {isSha256, stableJson} from './integrity.js'
import {GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION, GREENFIELD_MODULE_MANIFEST_VERSION, type GreenfieldModuleManifest} from './manifest.js'
import {validateGreenfieldModuleMonetisation} from './monetisation.js'
import {validatePermissionRequest} from './permissions.js'
import {isGitHubRepository, isImmutableGitCommit, isMutableGitReference, isSafeManifestPath} from './source.js'

export type GreenfieldManifestValidationIssue = {
  path: string
  code: string
  message: string
}

export type GreenfieldManifestValidationResult = {
  valid: boolean
  manifest?: GreenfieldModuleManifest
  issues: GreenfieldManifestValidationIssue[]
}

const ROOT_KEYS = new Set([
  'manifestVersion',
  'moduleId',
  'name',
  'description',
  'version',
  'publisher',
  'source',
  'license',
  'trust',
  'compatibility',
  'permissions',
  'dependencies',
  'contributions',
  'lifecycle',
  'backend',
  'ai',
  'monetisation',
  'integrity',
  'extensions',
  'browser',
  'opening',
  'declarativeNetRequest',
  'hostPermissions',
  'standardVersion',
  'sectionVersions',
  'identity',
  'dependencyGraph',
  'serviceRegistry',
  'apiRegistry',
  'eventBus',
  'hookRegistry',
  'capabilityDiscovery',
  'healthModel',
  'diagnosticsModel',
  'metrics',
  'permissionModel',
  'jobRegistry',
  'storageModel',
  'widgetRegistry',
  'navigationRegistry',
  'uiContributions',
  'family',
  'familyBindings',
  'tool',
  'automationRegistry',
  'offline',
  'realtime',
  'versioning',
  'compatibilityMatrix',
  'marketplace',
  'engineReadiness',
  'exports',
  'imports',
  'synchronization',
  'integrations',
  'billing',
  'telemetry',
  'accessibility',
  'localization',
  'appearance',
  'onboarding',
  'extensionProduct',
])

const PLATFORMS = new Set<GreenfieldModulePlatform>(['ios', 'android', 'web', 'desktop', 'server'])

export function validateGreenfieldModuleManifest(
  input: unknown,
  options: {firstPartyPublisherIds?: string[]} = {},
): GreenfieldManifestValidationResult {
  const issues: GreenfieldManifestValidationIssue[] = []
  const add = (path: string, code: string, message: string) => issues.push({path, code, message})

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    add('$', 'MANIFEST_NOT_OBJECT', 'Manifest must be a JSON object')
    return {valid: false, issues}
  }

  const manifest = input as Record<string, any>
  for (const key of Object.keys(manifest)) {
    if (!ROOT_KEYS.has(key)) add(`$.${key}`, 'UNKNOWN_ROOT_PROPERTY', `Unknown critical root property ${key}`)
  }

  if (manifest.manifestVersion !== GREENFIELD_MODULE_MANIFEST_VERSION && manifest.manifestVersion !== GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION) {
    add('$.manifestVersion', 'UNSUPPORTED_MANIFEST_VERSION', 'Only Greenfield Module Manifest v1 and v2 are supported')
  }
  if (manifest.manifestVersion === GREENFIELD_MODULE_MANIFEST_VERSION && hasStandard20RootFields(manifest)) {
    add('$.standardVersion', 'STANDARD_2_REQUIRES_MANIFEST_V2', 'Standard 2.0 contract fields require Greenfield Module Manifest v2')
  }
  if (
    manifest.manifestVersion === GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION &&
    manifest.standardVersion !== MODULA_MODULE_STANDARD_2_VERSION &&
    manifest.standardVersion !== MODULA_MODULE_STANDARD_VERSION
  ) {
    add('$.standardVersion', 'UNSUPPORTED_STANDARD_VERSION', 'Greenfield Module Manifest v2 requires Modula Module Standard 2.0.0 or 2.1.0')
  }
  if (!isGreenfieldModuleId(manifest.moduleId)) {
    add('$.moduleId', 'INVALID_MODULE_ID', 'Module ID must be a lowercase reverse-domain identifier')
  }
  const firstParty =
    manifest.trust?.requestedLevel === 'firstParty' ||
    manifest.license?.status === 'firstParty' ||
    (options.firstPartyPublisherIds ?? ['modula', 'digital.modula']).includes(manifest.publisher?.publisherId)
  if (typeof manifest.moduleId === 'string' && !canPublisherUseNamespace(manifest.moduleId, firstParty)) {
    add('$.moduleId', 'RESERVED_NAMESPACE_MISUSE', 'Reserved namespaces require first-party publisher verification')
  }
  checkBoundedString(manifest.name, '$.name', 1, 120, add)
  checkBoundedString(manifest.description, '$.description', 1, 2000, add)
  if (!isSemver(manifest.version)) add('$.version', 'INVALID_SEMVER', 'Manifest version must be semantic version')

  if (!manifest.publisher || typeof manifest.publisher !== 'object') {
    add('$.publisher', 'MISSING_PUBLISHER', 'Manifest publisher is required')
  } else {
    checkBoundedString(manifest.publisher.publisherId, '$.publisher.publisherId', 1, 160, add)
    checkBoundedString(manifest.publisher.displayName, '$.publisher.displayName', 1, 120, add)
  }

  validateSource(manifest.source, add)
  validateLicense(manifest.license, add)
  validateCompatibility(manifest.compatibility, add)
  validatePermissions(manifest.permissions, {firstParty, community: manifest.trust?.requestedLevel !== 'firstParty'}, add)
  validateDependencies(manifest.dependencies, manifest.moduleId, add)
  validateContributions(manifest.contributions, manifest.moduleId, manifest.standardVersion, add)
  // The top-level `browser` section follows the same §3.1 rules as a
  // contribution entry's declaration fields (single implementation in
  // browser.ts) and, like the `browserExtensions` group, requires Standard
  // 2.1. Legacy aliases must agree with it when both are present.
  validateBrowserExtensionDeclaration(manifest.browser, '$.browser', add)
  if (manifest.browser !== undefined && manifest.standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add('$.browser', 'BROWSER_REQUIRE_STANDARD_2_1', `browser require Standard ${MODULA_MODULE_STANDARD_VERSION}`)
  }
  // The v1 grouped `opening` and the Standard 2 typed `onboarding.items[]`
  // are two serialisations of one element model (opening.ts is the single
  // source of truth for the §6 rules). Typed onboarding is a Standard 2.1
  // feature, like the `browser` section above.
  const declaredPermissions = (Array.isArray(manifest.permissions) ? manifest.permissions : [])
    .map((entry: any) => entry?.permission)
    .filter((permission: unknown): permission is string => typeof permission === 'string')
  const openingOptions = {
    manifestVersion: manifest.version,
    declaredPermissions,
    sectionVersion: manifest.sectionVersions?.onboarding,
  }
  validateOpening(manifest.opening, '$.opening', add, openingOptions)
  validateOnboardingItems(manifest.onboarding, '$.onboarding', add, openingOptions)
  if (manifest.onboarding !== undefined && hasTypedOnboardingItems(manifest.onboarding) && manifest.standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add('$.onboarding', 'OPENING_REQUIRE_STANDARD_2_1', `onboarding require Standard ${MODULA_MODULE_STANDARD_VERSION}`)
  }
  // When a manifest carries both serialisations they must agree: the typed
  // items must be exactly the grouped blocks in canonical order.
  if (manifest.opening !== undefined && manifest.onboarding !== undefined && hasTypedOnboardingItems(manifest.onboarding)) {
    const groupedItems = openingItemsFromGrouped(manifest.opening)
    const typedItems = (manifest.onboarding as any).items as unknown[]
    if (stableJson(groupedItems) !== stableJson(typedItems)) {
      add('$.onboarding', 'OPENING_SERIALISATION_MISMATCH', 'onboarding items must match the opening blocks (same elements, same content)')
    }
  }
  validateBrowserLegacyAliases(manifest, add)
  validateLifecycle(manifest.lifecycle, add)
  for (const issue of validateGreenfieldModuleBackend(manifest.backend, {moduleId: manifest.moduleId, publisherId: manifest.publisher?.publisherId})) {
    add(issue.path, issue.code, issue.message)
  }
  for (const issue of validateGreenfieldModuleAi(manifest.ai, {moduleId: manifest.moduleId})) {
    add(issue.path, issue.code, issue.message)
  }
  // Monetisation declaration (§2.1): optional, opt-in. The validator is
  // the single rule set Forge draft parsing and MPS ingest share.
  validateGreenfieldModuleMonetisation(manifest.monetisation, '$.monetisation', add)
  validateIntegrity(manifest.integrity, add)
  validateStandard20Extensions(manifest, add)

  return {valid: issues.length === 0, manifest: issues.length === 0 ? (manifest as GreenfieldModuleManifest) : undefined, issues}
}

function validateSource(source: any, add: (path: string, code: string, message: string) => void) {
  if (!source || typeof source !== 'object') {
    add('$.source', 'MISSING_SOURCE', 'Immutable GitHub source is required')
    return
  }
  if (source.provider !== 'github') add('$.source.provider', 'INVALID_SOURCE_PROVIDER', 'Only github source is supported')
  if (typeof source.repository !== 'string' || !isGitHubRepository(source.repository)) {
    add('$.source.repository', 'INVALID_REPOSITORY', 'GitHub source must be owner/repository')
  }
  if (typeof source.commit !== 'string' || !isImmutableGitCommit(source.commit) || isMutableGitReference(source.commit)) {
    add('$.source.commit', 'INVALID_SOURCE_COMMIT', 'Source commit must be a full immutable commit SHA')
  }
  if (typeof source.manifestPath !== 'string' || !isSafeManifestPath(source.manifestPath)) {
    add('$.source.manifestPath', 'INVALID_MANIFEST_PATH', 'Manifest path must be a safe relative JSON path')
  }
}

function validateLicense(license: any, add: (path: string, code: string, message: string) => void) {
  const statuses = new Set(['firstParty', 'verified', 'declared', 'founderOverride', 'unknown', 'denied'])
  if (!license || typeof license !== 'object') {
    add('$.license', 'MISSING_LICENSE', 'License evidence is required')
    return
  }
  if (!statuses.has(license.status)) add('$.license.status', 'INVALID_LICENSE_STATUS', 'Unsupported license status')
  if (!Array.isArray(license.evidenceIds) || license.evidenceIds.length > 50) {
    add('$.license.evidenceIds', 'INVALID_LICENSE_EVIDENCE', 'License evidence IDs must be a bounded array')
  }
}

function validateCompatibility(
  compatibility: GreenfieldModuleCompatibility | undefined,
  add: (path: string, code: string, message: string) => void,
) {
  if (!compatibility || typeof compatibility !== 'object') {
    add('$.compatibility', 'MISSING_COMPATIBILITY', 'Compatibility declaration is required')
    return
  }
  for (const key of ['minimumGreenfieldVersion', 'minimumModulaHostVersion'] as const) {
    if (!isSemver((compatibility as any)[key])) add(`$.compatibility.${key}`, 'INVALID_SEMVER', `${key} must be semantic version`)
  }
  for (const key of ['maximumGreenfieldVersion', 'maximumModulaHostVersion'] as const) {
    const value = (compatibility as any)[key]
    if (value !== undefined && !isSemver(value)) add(`$.compatibility.${key}`, 'INVALID_SEMVER', `${key} must be semantic version`)
  }
  if (!Array.isArray(compatibility.protocolVersions) || compatibility.protocolVersions.length < 1 || compatibility.protocolVersions.length > 20) {
    add('$.compatibility.protocolVersions', 'INVALID_PROTOCOLS', 'At least one bounded protocol version is required')
  }
  if (!Array.isArray(compatibility.platforms) || compatibility.platforms.length < 1 || compatibility.platforms.length > 4) {
    add('$.compatibility.platforms', 'INVALID_PLATFORMS', 'At least one bounded platform is required')
  } else {
    for (const platform of compatibility.platforms) {
      if (!PLATFORMS.has(platform)) add('$.compatibility.platforms', 'UNSUPPORTED_PLATFORM', `Unsupported platform ${platform}`)
    }
  }
}

function validatePermissions(
  permissions: any,
  options: {firstParty: boolean; community: boolean},
  add: (path: string, code: string, message: string) => void,
) {
  if (!Array.isArray(permissions) || permissions.length > 80) {
    add('$.permissions', 'INVALID_PERMISSIONS', 'Permissions must be a bounded array')
    return
  }
  permissions.forEach((permission, index) => {
    for (const message of validatePermissionRequest(permission, options)) {
      add(`$.permissions[${index}]`, 'INVALID_PERMISSION', message)
    }
  })
}

function validateDependencies(
  dependencies: any,
  moduleId: string,
  add: (path: string, code: string, message: string) => void,
) {
  if (dependencies === undefined) return
  if (!Array.isArray(dependencies) || dependencies.length > 40) {
    add('$.dependencies', 'INVALID_DEPENDENCIES', 'Dependencies must be a bounded array')
    return
  }
  dependencies.forEach((dependency, index) => {
    if (!isGreenfieldModuleId(dependency?.moduleId)) add(`$.dependencies[${index}].moduleId`, 'INVALID_MODULE_ID', 'Invalid dependency module ID')
    if (dependency?.moduleId === moduleId) add(`$.dependencies[${index}].moduleId`, 'SELF_DEPENDENCY', 'Module cannot depend on itself')
    if (!isSemverRange(dependency?.versionRange)) {
      add(`$.dependencies[${index}].versionRange`, 'INVALID_SEMVER_RANGE', 'Dependency version range must be semantic')
    }
    if (typeof dependency?.optional !== 'boolean') add(`$.dependencies[${index}].optional`, 'INVALID_OPTIONAL', 'Dependency optional flag is required')
  })
}

function validateContributions(
  contributions: GreenfieldModuleContributions | undefined,
  moduleId: string,
  standardVersion: unknown,
  add: (path: string, code: string, message: string) => void,
) {
  if (!contributions || typeof contributions !== 'object' || Array.isArray(contributions)) {
    add('$.contributions', 'MISSING_CONTRIBUTIONS', 'Contributions object is required')
    return
  }
  const ids = flattenContributionIds(contributions)
  if (ids.length > 200) add('$.contributions', 'TOO_MANY_CONTRIBUTIONS', 'Contribution arrays are bounded at 200 IDs')
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string' || !id.startsWith(`${moduleId}.`)) {
      add('$.contributions', 'CONTRIBUTION_OUTSIDE_NAMESPACE', `Contribution ${String(id)} must begin with ${moduleId}.`)
    }
    if (seen.has(id)) add('$.contributions', 'DUPLICATE_CONTRIBUTION_ID', `Duplicate contribution ID ${id}`)
    seen.add(id)
  }
  for (const group of CONTRIBUTION_GROUPS) {
    const entries = contributions[group]
    if (entries !== undefined && (!Array.isArray(entries) || entries.length > 50)) {
      add(`$.contributions.${group}`, 'INVALID_CONTRIBUTION_GROUP', `${group} must be a bounded array`)
    }
  }
  for (const route of contributions.routes ?? []) {
    if (!route.path?.startsWith(`/module/${moduleId}`)) add('$.contributions.routes', 'INVALID_ROUTE', 'Module routes must live under /module/{moduleId}')
  }
  for (const [index, fn] of (contributions.functions ?? []).entries()) {
    if (!('executionMode' in fn)) continue
    const path = `$.contributions.functions[${index}]`
    if (!isGovernedFunctionId(fn.functionId, moduleId)) add(`${path}.functionId`, 'INVALID_FUNCTION_ID', 'Governed function IDs must be local lowercase identifiers or namespaced under the module as {moduleId}.function.{localId}')
    if (!isSemver(fn.version)) add(`${path}.version`, 'INVALID_SEMVER', 'Governed function version must be semantic')
    if (!['host', 'server', 'remote', 'community'].includes(fn.executionMode)) add(`${path}.executionMode`, 'INVALID_EXECUTION_MODE', 'Unsupported governed function execution mode')
    validateInlineJsonSchema(fn.inputSchema, `${path}.inputSchema`, add)
    validateInlineJsonSchema(fn.outputSchema, `${path}.outputSchema`, add)
    validateStringArray(fn.requiredCapabilities, `${path}.requiredCapabilities`, 80, add)
    if (typeof fn.mutating !== 'boolean') add(`${path}.mutating`, 'INVALID_BOOLEAN', 'mutating must be boolean')
    if (fn.timeoutMs !== undefined && (!Number.isInteger(fn.timeoutMs) || fn.timeoutMs < 100 || fn.timeoutMs > 120_000)) {
      add(`${path}.timeoutMs`, 'INVALID_TIMEOUT', 'timeoutMs must be 100..120000')
    }
  }
  for (const [index, action] of (contributions.interModuleActions ?? []).entries()) {
    const path = `$.contributions.interModuleActions[${index}]`
    if (!/^[a-z][a-z0-9-]*$/.test(action.actionId)) add(`${path}.actionId`, 'INVALID_ACTION_ID', 'Inter-module action IDs must be local lowercase identifiers')
    if (!isSemver(action.version)) add(`${path}.version`, 'INVALID_SEMVER', 'Inter-module action version must be semantic')
    validateInlineJsonSchema(action.inputSchema, `${path}.inputSchema`, add)
    validateInlineJsonSchema(action.outputSchema, `${path}.outputSchema`, add)
    validateStringArray(action.requiredCapabilities, `${path}.requiredCapabilities`, 80, add)
    if (!Array.isArray(action.allowedSourceModules) || action.allowedSourceModules.length > 80) {
      add(`${path}.allowedSourceModules`, 'INVALID_SOURCE_POLICY', 'allowedSourceModules must be a bounded array')
    } else {
      action.allowedSourceModules.forEach((source, sourceIndex) => {
        if (!isGreenfieldModuleId(source)) add(`${path}.allowedSourceModules[${sourceIndex}]`, 'INVALID_MODULE_ID', 'Allowed source module must be a reverse-domain ID')
      })
    }
    if (!action.execution || !['record.create', 'function.invoke'].includes(action.execution.kind)) {
      add(`${path}.execution`, 'INVALID_ACTION_EXECUTION', 'Inter-module action execution must be record.create or function.invoke')
    }
    if (typeof action.mutating !== 'boolean') add(`${path}.mutating`, 'INVALID_BOOLEAN', 'mutating must be boolean')
  }
  validatePlugins(contributions.plugins, contributions.functions ?? [], contributions.interModuleActions ?? [], moduleId, add)
  validateFeeds(contributions.feeds, standardVersion, add)
  validateNewsroom(contributions.newsroom, standardVersion, add)
  validateBrowserExtensions(contributions.browserExtensions, moduleId, standardVersion, add)
  validateComposerPanels(contributions.composerPanels, standardVersion, add)
  validateEffects(contributions.effects, moduleId, standardVersion, add)
}

/**
 * A governed function id is either a local lowercase identifier (echo) or a
 * fully-qualified id namespaced under its own module
 * (digital.modula.vault-notes.function.note.create). The fully-qualified form
 * is what module frontends invoke, so validation must accept it; the local
 * segments after the `function.` marker follow the same lowercase rules.
 */
function isGovernedFunctionId(value: unknown, moduleId: string): boolean {
  if (typeof value !== 'string') return false
  if (/^[a-z][a-z0-9-]*$/.test(value)) return true
  const prefix = `${moduleId}.function.`
  if (!value.startsWith(prefix)) return false
  return value.slice(prefix.length).split('.').every(part => /^[a-z][a-z0-9-]+$/.test(part))
}

const PLUGIN_HOOKS = new Set<string>(GREENFIELD_PLUGIN_HOOKS)
const PLUGIN_LIFECYCLE_EVENTS = new Set<string>(GREENFIELD_PLUGIN_LIFECYCLE_EVENTS)

function validatePlugins(
  plugins: unknown,
  functions: Array<{functionId?: unknown; id?: unknown}>,
  actions: Array<{actionId?: unknown; id?: unknown}>,
  moduleId: string,
  add: (path: string, code: string, message: string) => void,
): void {
  if (plugins === undefined) return
  if (!Array.isArray(plugins)) return
  const declaredFunctions = new Set<string>()
  for (const fn of functions) {
    if (typeof fn.functionId === 'string') {
      declaredFunctions.add(fn.functionId.startsWith(`${moduleId}.`) ? fn.functionId : `${moduleId}.${fn.functionId}`)
    }
    if (typeof fn.id === 'string') declaredFunctions.add(fn.id)
  }
  const declaredActions = new Set<string>()
  for (const action of actions) {
    if (typeof action.actionId === 'string') declaredActions.add(`${moduleId}.${action.actionId}`)
    if (typeof action.id === 'string') declaredActions.add(action.id)
  }
  for (const [index, plugin] of plugins.entries()) {
    const path = `$.contributions.plugins[${index}]`
    if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) {
      add(path, 'INVALID_PLUGIN', 'Plugin contributions must be objects')
      continue
    }
    const entry = plugin as Record<string, unknown>
    if (typeof entry.pluginId !== 'string' || (entry.pluginId !== moduleId && !entry.pluginId.startsWith(`${moduleId}.`))) {
      add(`${path}.pluginId`, 'INVALID_PLUGIN_ID', 'pluginId must be the product id or namespaced under it')
    }
    if (!Array.isArray(entry.lifecycle)) {
      add(`${path}.lifecycle`, 'INVALID_PLUGIN_LIFECYCLE', 'Plugin lifecycle must be an array')
    } else {
      for (const event of entry.lifecycle) {
        if (!PLUGIN_LIFECYCLE_EVENTS.has(String(event))) {
          add(`${path}.lifecycle`, 'INVALID_PLUGIN_LIFECYCLE_EVENT', `Unknown plugin lifecycle event ${String(event)}`)
        }
      }
    }
    if (!Array.isArray(entry.hooks)) {
      add(`${path}.hooks`, 'INVALID_PLUGIN_HOOKS', 'Plugin hooks must be an array')
      continue
    }
    for (const [hookIndex, binding] of (entry.hooks as unknown[]).entries()) {
      const hookPath = `${path}.hooks[${hookIndex}]`
      if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
        add(hookPath, 'INVALID_PLUGIN_HOOK_BINDING', 'Plugin hook bindings must be objects')
        continue
      }
      const bound = binding as Record<string, unknown>
      if (typeof bound.hook !== 'string' || !PLUGIN_HOOKS.has(bound.hook)) {
        add(`${hookPath}.hook`, 'INVALID_PLUGIN_HOOK', `Unknown plugin hook ${String(bound.hook)}`)
      }
      const hasFunction = typeof bound.functionId === 'string'
      const hasAction = typeof bound.actionId === 'string'
      if (hasFunction === hasAction) {
        add(hookPath, 'INVALID_PLUGIN_HOOK_BINDING', 'A hook binding names exactly one functionId or actionId')
      }
      if (hasFunction && !declaredFunctions.has(bound.functionId as string)) {
        add(`${hookPath}.functionId`, 'UNKNOWN_PLUGIN_HOOK_FUNCTION', `Hook binding names a function the plugin does not declare: ${bound.functionId}`)
      }
      if (hasAction && !declaredActions.has(bound.actionId as string)) {
        add(`${hookPath}.actionId`, 'UNKNOWN_PLUGIN_HOOK_ACTION', `Hook binding names an action the plugin does not declare: ${bound.actionId}`)
      }
      if (bound.requiredCapability !== undefined && typeof bound.requiredCapability !== 'string') {
        add(`${hookPath}.requiredCapability`, 'INVALID_PLUGIN_HOOK_CAPABILITY', 'requiredCapability must be a string')
      }
    }
  }
}

const FEED_KINDS = new Set(['algorithmic', 'curated', 'topic', 'following', 'video'])
const FEED_MODES = new Set(['declarative', 'builtIn'])
const FEED_RANKINGS = new Set(['chrono', 'ranking-v1', 'ranking-v2'])
const FEED_SOURCE_TYPES = new Set(['posts', 'modules', 'reels', 'moliboos', 'games', 'news'])
const FEED_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const FEED_FIELDS = [
  'id',
  'title',
  'description',
  'platforms',
  'enabledByDefault',
  'feedId',
  'kind',
  'mode',
  'sources',
  'filters',
  'ranking',
  'icon',
  'featured',
]

function rejectUnknownFeedFields(
  value: Record<string, unknown>,
  path: string,
  allowed: string[],
  add: (path: string, code: string, message: string) => void,
): void {
  const permitted = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!permitted.has(key)) add(`${path}.${key}`, 'UNKNOWN_FEED_FIELD', `Unknown feed field ${key}`)
  }
}

function validateFeeds(
  feeds: unknown,
  standardVersion: unknown,
  add: (path: string, code: string, message: string) => void,
): void {
  if (feeds === undefined) return
  if (!Array.isArray(feeds)) return
  if (feeds.length === 0) return
  if (standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add(
      '$.contributions.feeds',
      'FEEDS_REQUIRE_STANDARD_2_1',
      `feeds require Standard ${MODULA_MODULE_STANDARD_VERSION}`,
    )
  }
  feeds.forEach((feed, index) => validateFeed(feed, `$.contributions.feeds[${index}]`, add))
  const seenFeedIds = new Set<string>()
  for (const [index, feed] of feeds.entries()) {
    const feedId = (feed as {feedId?: unknown} | null | undefined)?.feedId
    if (typeof feedId !== 'string') continue
    if (seenFeedIds.has(feedId)) {
      add(`$.contributions.feeds[${index}].feedId`, 'DUPLICATE_FEED_ID', `Duplicate feed ID ${feedId}`)
    }
    seenFeedIds.add(feedId)
  }
}

function validateFeed(feed: any, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!feed || typeof feed !== 'object' || Array.isArray(feed)) {
    add(path, 'INVALID_FEED', 'Feed contributions must be objects')
    return
  }
  rejectUnknownFeedFields(feed, path, FEED_FIELDS, add)
  if (typeof feed.feedId !== 'string' || feed.feedId.length > 80 || !FEED_ID_PATTERN.test(feed.feedId)) {
    add(`${path}.feedId`, 'INVALID_FEED_ID', 'feedId must be a lowercase slug (a-z, 0-9, hyphens)')
  }
  if (!FEED_KINDS.has(feed.kind)) {
    add(`${path}.kind`, 'INVALID_FEED_KIND', 'Feed kind must be algorithmic, curated, topic, following or video')
  }
  if (!FEED_MODES.has(feed.mode)) {
    add(`${path}.mode`, 'INVALID_FEED_MODE', 'Feed mode must be declarative or builtIn')
  }
  validateFeedSources(feed.sources, `${path}.sources`, add)
  validateFeedFilter(feed.filters, `${path}.filters`, add)
  validateFeedRanking(feed.ranking, feed.mode, `${path}.ranking`, add)
  if (feed.icon !== undefined) checkBoundedString(feed.icon, `${path}.icon`, 1, 200, add)
  if (feed.featured !== undefined && typeof feed.featured !== 'boolean') {
    add(`${path}.featured`, 'INVALID_BOOLEAN', 'featured must be boolean')
  }
}

function validateFeedSources(sources: unknown, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > 20) {
    add(path, 'INVALID_FEED_SOURCES', 'Feed sources must be a non-empty bounded array')
    return
  }
  sources.forEach((source, index) => validateFeedSource(source, `${path}[${index}]`, add))
}

function validateFeedSource(source: any, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    add(path, 'INVALID_FEED_SOURCE', 'Feed sources must be objects')
    return
  }
  if (!FEED_SOURCE_TYPES.has(source.type)) {
    add(`${path}.type`, 'INVALID_FEED_SOURCE_TYPE', 'Feed source type must be posts, modules, reels, moliboos, games or news')
    return
  }
  if (source.type === 'posts') {
    const selectors = ['authors', 'topic', 'feedTag'].filter(key => source[key] !== undefined)
    if (selectors.length !== 1) {
      add(path, 'INVALID_FEED_SOURCE', 'A posts source must declare exactly one of authors, topic or feedTag')
      return
    }
    rejectUnknownFeedFields(source, path, ['type', 'authors', 'topic', 'feedTag'], add)
    if (source.authors !== undefined) {
      if (source.authors === 'following' || source.authors === 'everyone') {
        // accepted author scopes
      } else if (Array.isArray(source.authors)) {
        validateStringArray(source.authors, `${path}.authors`, 100, add)
      } else {
        add(`${path}.authors`, 'INVALID_FEED_SOURCE', 'authors must be following, everyone or an array of actor ids')
      }
    }
    if (source.topic !== undefined) checkBoundedString(source.topic, `${path}.topic`, 1, 120, add)
    if (source.feedTag !== undefined) checkBoundedString(source.feedTag, `${path}.feedTag`, 1, 120, add)
    return
  }
  if (source.type === 'modules') {
    rejectUnknownFeedFields(source, path, ['type', 'kind'], add)
    if (source.kind !== undefined && !['new', 'updated', 'featured'].includes(source.kind)) {
      add(`${path}.kind`, 'INVALID_FEED_SOURCE', 'modules source kind must be new, updated or featured')
    }
    return
  }
  if (source.type === 'moliboos') {
    rejectUnknownFeedFields(source, path, ['type', 'kind'], add)
    if (source.kind !== undefined && !['moments', 'new'].includes(source.kind)) {
      add(`${path}.kind`, 'INVALID_FEED_SOURCE', 'moliboos source kind must be moments or new')
    }
    return
  }
  if (source.type === 'news') {
    // An ingested-RSS source: `sources` is the optional allowlist of feed
    // URLs (absent = every ingested source). Each entry must be an
    // http(s) URL — a news feed may only ever read the ingest table, so
    // there is no author/topic selector to validate here.
    rejectUnknownFeedFields(source, path, ['type', 'sources'], add)
    if (source.sources !== undefined) {
      if (!Array.isArray(source.sources)) {
        add(`${path}.sources`, 'INVALID_FEED_SOURCE', 'news source sources must be an array of feed URLs')
      } else {
        validateStringArray(source.sources, `${path}.sources`, 100, add)
        for (const [index, entry] of source.sources.entries()) {
          if (typeof entry !== 'string') continue
          let url: URL | null = null
          try {
            url = new URL(entry)
          } catch {
            // stays null: reported below
          }
          if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
            add(`${path}.sources[${index}]`, 'INVALID_FEED_SOURCE', 'news source sources must be http(s) feed URLs')
          }
        }
      }
    }
    return
  }
  rejectUnknownFeedFields(source, path, ['type'], add)
}

function validateFeedFilter(filters: any, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) {
    add(path, 'INVALID_FEED_FILTER', 'Feed filters must be an object')
    return
  }
  rejectUnknownFeedFields(
    filters,
    path,
    ['excludeBlockedMuted', 'mediaOnly', 'minLikeCount', 'languages', 'excludeAuthors', 'maxAgeHours'],
    add,
  )
  if (filters.excludeBlockedMuted !== true) {
    add(`${path}.excludeBlockedMuted`, 'INVALID_FEED_FILTER', 'excludeBlockedMuted is always on and must be true')
  }
  if (filters.mediaOnly !== undefined && typeof filters.mediaOnly !== 'boolean') {
    add(`${path}.mediaOnly`, 'INVALID_BOOLEAN', 'mediaOnly must be boolean')
  }
  if (
    filters.minLikeCount !== undefined &&
    (!Number.isInteger(filters.minLikeCount) || filters.minLikeCount < 0 || filters.minLikeCount > 1_000_000)
  ) {
    add(`${path}.minLikeCount`, 'INVALID_FEED_FILTER', 'minLikeCount must be an integer between 0 and 1000000')
  }
  if (filters.languages !== undefined) validateStringArray(filters.languages, `${path}.languages`, 50, add)
  if (filters.excludeAuthors !== undefined) validateStringArray(filters.excludeAuthors, `${path}.excludeAuthors`, 100, add)
  if (
    filters.maxAgeHours !== undefined &&
    (typeof filters.maxAgeHours !== 'number' ||
      !Number.isFinite(filters.maxAgeHours) ||
      filters.maxAgeHours <= 0 ||
      filters.maxAgeHours > 8760)
  ) {
    add(`${path}.maxAgeHours`, 'INVALID_FEED_FILTER', 'maxAgeHours must be a number between 0 and 8760')
  }
}

function validateFeedRanking(
  ranking: unknown,
  mode: unknown,
  path: string,
  add: (path: string, code: string, message: string) => void,
): void {
  if (typeof ranking === 'string') {
    if (!FEED_RANKINGS.has(ranking)) {
      add(path, 'INVALID_FEED_RANKING', 'Feed ranking must be chrono, ranking-v1 or ranking-v2')
    }
    return
  }
  if (ranking && typeof ranking === 'object' && !Array.isArray(ranking)) {
    rejectUnknownFeedFields(ranking as Record<string, unknown>, path, ['functionId'], add)
    const functionId = (ranking as any).functionId
    if (typeof functionId !== 'string' || !FEED_ID_PATTERN.test(functionId)) {
      add(`${path}.functionId`, 'INVALID_FEED_RANKING', 'Ranking functionId must be a local lowercase identifier')
    }
    if (mode !== 'builtIn') {
      add(path, 'INVALID_FEED_RANKING', 'Function ranking requires builtIn mode; declarative feeds use chrono, ranking-v1 or ranking-v2')
    }
    return
  }
  add(path, 'INVALID_FEED_RANKING', 'Feed ranking must be chrono, ranking-v1, ranking-v2 or a function reference')
}

function validateNewsroom(
  newsroom: unknown,
  standardVersion: unknown,
  add: (path: string, code: string, message: string) => void,
): void {
  if (newsroom === undefined) return
  if (!Array.isArray(newsroom)) return
  if (newsroom.length === 0) return
  if (standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add(
      '$.contributions.newsroom',
      'NEWSROOM_REQUIRE_STANDARD_2_1',
      `newsroom require Standard ${MODULA_MODULE_STANDARD_VERSION}`,
    )
  }
  newsroom.forEach((editor, index) => validateNewsroomEditor(editor, `$.contributions.newsroom[${index}]`, add))
  const seenEditorIds = new Set<string>()
  for (const [index, editor] of newsroom.entries()) {
    const editorId = (editor as {editorId?: unknown} | null | undefined)?.editorId
    if (typeof editorId !== 'string') continue
    if (seenEditorIds.has(editorId)) {
      add(`$.contributions.newsroom[${index}].editorId`, 'DUPLICATE_NEWSROOM_EDITOR_ID', `Duplicate newsroom editor ID ${editorId}`)
    }
    seenEditorIds.add(editorId)
  }
}

const NEWSROOM_KINDS = new Set(['announcement', 'release-note', 'paper'])
const NEWSROOM_AUDIENCES = new Set(['module-installers', 'everyone', 'test-group'])
const NEWSROOM_BLOCKS = new Set(['wordmark', 'headline', 'standfirst', 'story', 'summary', 'button'])
const NEWSROOM_EDITOR_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const NEWSROOM_FIELDS = [
  'id',
  'title',
  'description',
  'platforms',
  'enabledByDefault',
  'editorId',
  'kind',
  'audience',
  'blocks',
]

function rejectUnknownNewsroomFields(
  value: Record<string, unknown>,
  path: string,
  allowed: string[],
  add: (path: string, code: string, message: string) => void,
): void {
  const permitted = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!permitted.has(key)) add(`${path}.${key}`, 'UNKNOWN_NEWSROOM_FIELD', `Unknown newsroom field ${key}`)
  }
}

function validateNewsroomEditor(editor: any, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!editor || typeof editor !== 'object' || Array.isArray(editor)) {
    add(path, 'INVALID_NEWSROOM_EDITOR', 'Newsroom contributions must be objects')
    return
  }
  rejectUnknownNewsroomFields(editor, path, NEWSROOM_FIELDS, add)
  if (typeof editor.editorId !== 'string' || editor.editorId.length > 80 || !NEWSROOM_EDITOR_ID_PATTERN.test(editor.editorId)) {
    add(`${path}.editorId`, 'INVALID_NEWSROOM_EDITOR_ID', 'editorId must be a lowercase slug (a-z, 0-9, hyphens)')
  }
  if (!NEWSROOM_KINDS.has(editor.kind)) {
    add(`${path}.kind`, 'INVALID_NEWSROOM_KIND', 'Newsroom kind must be announcement, release-note or paper')
  }
  if (!NEWSROOM_AUDIENCES.has(editor.audience)) {
    add(`${path}.audience`, 'INVALID_NEWSROOM_AUDIENCE', 'Newsroom audience must be module-installers, everyone or test-group')
  }
  validateNewsroomBlocks(editor.blocks, `${path}.blocks`, add)
}

function validateNewsroomBlocks(blocks: unknown, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > 6) {
    add(path, 'INVALID_NEWSROOM_BLOCKS', 'Newsroom blocks must be a non-empty bounded array')
    return
  }
  const seen = new Set<string>()
  blocks.forEach((block, index) => {
    if (typeof block !== 'string' || !NEWSROOM_BLOCKS.has(block)) {
      add(`${path}[${index}]`, 'INVALID_NEWSROOM_BLOCK', 'Newsroom block must be wordmark, headline, standfirst, story, summary or button')
      return
    }
    if (seen.has(block)) {
      add(`${path}[${index}]`, 'DUPLICATE_NEWSROOM_BLOCK', `Duplicate newsroom block ${block}`)
    }
    seen.add(block)
  })
}

function validateBrowserExtensions(
  browserExtensions: unknown,
  moduleId: string,
  standardVersion: unknown,
  add: (path: string, code: string, message: string) => void,
): void {
  if (browserExtensions === undefined) return
  if (!Array.isArray(browserExtensions)) return
  if (browserExtensions.length === 0) return
  if (standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add(
      '$.contributions.browserExtensions',
      'BROWSER_EXTENSIONS_REQUIRE_STANDARD_2_1',
      `browserExtensions require Standard ${MODULA_MODULE_STANDARD_VERSION}`,
    )
  }
  browserExtensions.forEach((entry, index) => validateBrowserExtension(entry, `$.contributions.browserExtensions[${index}]`, moduleId, add))
  const seenExtensionIds = new Set<string>()
  for (const [index, entry] of browserExtensions.entries()) {
    const extensionId = (entry as {extensionId?: unknown} | null | undefined)?.extensionId
    if (typeof extensionId !== 'string') continue
    if (seenExtensionIds.has(extensionId)) {
      add(`$.contributions.browserExtensions[${index}].extensionId`, 'DUPLICATE_BROWSER_EXTENSION_ID', `Duplicate browser extension ID ${extensionId}`)
    }
    seenExtensionIds.add(extensionId)
  }
}

function validateEffects(
  effects: unknown,
  moduleId: string,
  standardVersion: unknown,
  add: (path: string, code: string, message: string) => void,
): void {
  if (effects === undefined) return
  if (!Array.isArray(effects)) return
  if (effects.length === 0) return
  if (standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add(
      '$.contributions.effects',
      'EFFECTS_REQUIRE_STANDARD_2_1',
      `effects require Standard ${MODULA_MODULE_STANDARD_VERSION}`,
    )
  }
  if (effects.length > EFFECT_MAX_EFFECTS_PER_MODULE) {
    add(
      '$.contributions.effects',
      'TOO_MANY_EFFECTS',
      `at most ${EFFECT_MAX_EFFECTS_PER_MODULE} effects per module`,
    )
  }
  effects.forEach((entry, index) => {
    for (const issue of validateEffectContributionEntry(entry, `$.contributions.effects[${index}]`, moduleId)) {
      add(`$.contributions.effects[${index}]`, 'INVALID_EFFECT', issue)
    }
  })
  const seenEffectIds = new Set<string>()
  for (const [index, entry] of effects.entries()) {
    const effectId = (entry as {effectId?: unknown} | null | undefined)?.effectId
    if (typeof effectId !== 'string') continue
    if (seenEffectIds.has(effectId)) {
      add(`$.contributions.effects[${index}].effectId`, 'DUPLICATE_EFFECT_ID', `Duplicate effect ID ${effectId}`)
    }
    seenEffectIds.add(effectId)
  }
}

function validateBrowserExtension(entry: any, path: string, moduleId: string, add: (path: string, code: string, message: string) => void): void {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    add(path, 'INVALID_BROWSER_EXTENSION', 'Browser extension contributions must be objects')
    return
  }
  for (const key of Object.keys(entry)) {
    if (!(BROWSER_EXTENSION_CONTRIBUTION_FIELDS as readonly string[]).includes(key)) {
      add(`${path}.${key}`, 'UNKNOWN_BROWSER_EXTENSION_FIELD', `Unknown browser extension field ${key}`)
    }
  }
  if (typeof entry.extensionId !== 'string' || entry.extensionId.length > 80 || !/^[a-z][a-z0-9-]*$/.test(entry.extensionId)) {
    add(`${path}.extensionId`, 'INVALID_BROWSER_EXTENSION_ID', 'extensionId must be a lowercase slug (a-z, 0-9, hyphens), at most 80 characters')
  }
  // The emitted contribution id is derived from moduleId + extensionId so
  // ids cannot collide across modules. Anything else fails closed.
  const derivedId = `${moduleId}.browser.${entry.extensionId}`
  if (typeof entry.id !== 'string' || entry.id !== derivedId) {
    add(`${path}.id`, 'INVALID_BROWSER_EXTENSION_ID', `Browser extension id must be ${derivedId}`)
  }
  if (typeof entry.title !== 'string' || entry.title.length < 1 || entry.title.length > 120) {
    add(`${path}.title`, 'INVALID_BROWSER_EXTENSION_TITLE', 'Browser extension title must be 1..120 characters')
  }
  if (entry.description !== undefined && (typeof entry.description !== 'string' || entry.description.length < 1 || entry.description.length > 1000)) {
    add(`${path}.description`, 'INVALID_BROWSER_EXTENSION_DESCRIPTION', 'Browser extension description must be 1..1000 characters')
  }
  if (entry.platforms !== undefined) {
    if (
      !Array.isArray(entry.platforms) ||
      entry.platforms.length < 1 ||
      entry.platforms.length > 5 ||
      entry.platforms.some((platform: unknown) => typeof platform !== 'string' || !PLATFORMS.has(platform as GreenfieldModulePlatform))
    ) {
      add(`${path}.platforms`, 'INVALID_BROWSER_EXTENSION_PLATFORMS', 'Browser extension platforms must be 1..5 of ios, android, web, desktop, server')
    }
  }
  if (entry.enabledByDefault !== undefined && typeof entry.enabledByDefault !== 'boolean') {
    add(`${path}.enabledByDefault`, 'INVALID_BROWSER_EXTENSION_ENABLED', 'Browser extension enabledByDefault must be a boolean')
  }
  // The entry's browser-declaration fields follow the same §3.1 rules as
  // the top-level `browser` section (single implementation in browser.ts).
  validateBrowserExtensionDeclaration(
    {
      matches: entry.matches,
      blockRules: entry.blockRules,
      css: entry.css,
      pageActions: entry.pageActions,
      reader: entry.reader,
    },
    path,
    add,
  )
}

function validateBrowserLegacyAliases(
  manifest: Record<string, any>,
  add: (path: string, code: string, message: string) => void,
): void {
  const browser = manifest.browser
  const legacyRules = manifest.declarativeNetRequest
  const legacyHosts = manifest.hostPermissions
  if (legacyRules !== undefined && !Array.isArray(legacyRules)) {
    add('$.declarativeNetRequest', 'INVALID_LEGACY_BROWSER_FIELD', 'declarativeNetRequest must be an array')
  }
  if (legacyHosts !== undefined && (!Array.isArray(legacyHosts) || legacyHosts.some((entry: unknown) => typeof entry !== 'string'))) {
    add('$.hostPermissions', 'INVALID_LEGACY_BROWSER_FIELD', 'hostPermissions must be an array of strings')
  }
  // When both the new section and a legacy field are present they must
  // agree, else the projection would have to choose silently. The
  // projection reads the `browser` section first; legacy-only manifests
  // keep projecting through the legacy path.
  if (browser && typeof browser === 'object' && !Array.isArray(browser)) {
    if (Array.isArray(legacyRules) && browser.blockRules !== undefined && Array.isArray(browser.blockRules)) {
      if (stableJson(legacyRules) !== stableJson(browser.blockRules)) {
        add('$.declarativeNetRequest', 'BROWSER_LEGACY_MISMATCH', 'declarativeNetRequest must agree with browser.blockRules')
      }
    }
    if (Array.isArray(legacyHosts) && browser.matches !== undefined && Array.isArray(browser.matches)) {
      if (JSON.stringify(legacyHosts) !== JSON.stringify(browser.matches)) {
        add('$.hostPermissions', 'BROWSER_LEGACY_MISMATCH', 'hostPermissions must agree with browser.matches')
      }
    }
  }
}
const COMPOSER_PANEL_SURFACES = new Set(['chat', 'comments', 'creation', 'stories'])
const COMPOSER_PANEL_CAPABILITIES = new Set(['composer.insertText', 'composer.insertMedia'])
const COMPOSER_PANEL_ITEM_KINDS = new Set(['text', 'media'])
const COMPOSER_PANEL_ITEM_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const COMPOSER_PANEL_FIELDS = [
  'id',
  'title',
  'description',
  'platforms',
  'enabledByDefault',
  'surface',
  'systemImage',
  'capabilities',
  'items',
]
const COMPOSER_PANEL_ITEM_FIELDS = ['id', 'title', 'kind', 'text', 'imageURL']

function validateComposerPanels(
  composerPanels: unknown,
  standardVersion: unknown,
  add: (path: string, code: string, message: string) => void,
): void {
  if (composerPanels === undefined) return
  if (!Array.isArray(composerPanels)) return
  if (composerPanels.length === 0) return
  if (standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add(
      '$.contributions.composerPanels',
      'COMPOSER_PANELS_REQUIRE_STANDARD_2_1',
      `composerPanels require Standard ${MODULA_MODULE_STANDARD_VERSION}`,
    )
  }
  composerPanels.forEach((panel, index) => validateComposerPanel(panel, `$.contributions.composerPanels[${index}]`, add))
  const seenPanelIds = new Set<string>()
  for (const [index, panel] of composerPanels.entries()) {
    const panelId = (panel as {id?: unknown} | null | undefined)?.id
    if (typeof panelId !== 'string') continue
    if (seenPanelIds.has(panelId)) {
      add(`$.contributions.composerPanels[${index}].id`, 'DUPLICATE_COMPOSER_PANEL_ID', `Duplicate composer panel ID ${panelId}`)
    }
    seenPanelIds.add(panelId)
  }
}

function rejectUnknownComposerPanelFields(
  value: Record<string, unknown>,
  path: string,
  allowed: string[],
  add: (path: string, code: string, message: string) => void,
): void {
  const permitted = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!permitted.has(key)) add(`${path}.${key}`, 'UNKNOWN_COMPOSER_PANEL_FIELD', `Unknown composer panel field ${key}`)
  }
}

function validateComposerPanel(panel: any, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!panel || typeof panel !== 'object' || Array.isArray(panel)) {
    add(path, 'INVALID_COMPOSER_PANEL', 'Composer panel contributions must be objects')
    return
  }
  rejectUnknownComposerPanelFields(panel, path, COMPOSER_PANEL_FIELDS, add)
  if (!COMPOSER_PANEL_SURFACES.has(panel.surface)) {
    add(`${path}.surface`, 'INVALID_COMPOSER_PANEL_SURFACE', 'Composer panel surface must be chat, comments, creation or stories')
  }
  if (panel.systemImage !== undefined && (typeof panel.systemImage !== 'string' || panel.systemImage.length === 0 || panel.systemImage.length > 80)) {
    add(`${path}.systemImage`, 'INVALID_COMPOSER_PANEL_SYSTEM_IMAGE', 'systemImage must be a non-empty SF Symbol name of at most 80 characters')
  }
  validateComposerPanelCapabilities(panel.capabilities, `${path}.capabilities`, add)
  validateComposerPanelItems(panel.items, `${path}.items`, add)
}

function validateComposerPanelCapabilities(
  capabilities: unknown,
  path: string,
  add: (path: string, code: string, message: string) => void,
): void {
  if (!Array.isArray(capabilities) || capabilities.length === 0 || capabilities.length > 2) {
    add(path, 'INVALID_COMPOSER_PANEL_CAPABILITIES', 'Composer panel capabilities must be a non-empty array of at most 2 insert capabilities')
    return
  }
  const seen = new Set<string>()
  capabilities.forEach((capability, index) => {
    if (typeof capability !== 'string' || !COMPOSER_PANEL_CAPABILITIES.has(capability)) {
      add(`${path}[${index}]`, 'INVALID_COMPOSER_PANEL_CAPABILITY', 'Composer panel capability must be composer.insertText or composer.insertMedia')
      return
    }
    if (seen.has(capability)) {
      add(`${path}[${index}]`, 'DUPLICATE_COMPOSER_PANEL_CAPABILITY', `Duplicate composer panel capability ${capability}`)
    }
    seen.add(capability)
  })
}

function validateComposerPanelItems(
  items: unknown,
  path: string,
  add: (path: string, code: string, message: string) => void,
): void {
  if (items === undefined) return
  if (!Array.isArray(items) || items.length > 50) {
    add(path, 'INVALID_COMPOSER_PANEL_ITEMS', 'Composer panel items must be a bounded array of at most 50 items')
    return
  }
  items.forEach((item, index) => validateComposerPanelItem(item, `${path}[${index}]`, add))
  const seen = new Set<string>()
  for (const [index, item] of items.entries()) {
    const itemId = (item as {id?: unknown} | null | undefined)?.id
    if (typeof itemId !== 'string') continue
    if (seen.has(itemId)) {
      add(`${path}[${index}].id`, 'DUPLICATE_COMPOSER_PANEL_ITEM_ID', `Duplicate composer panel item ID ${itemId}`)
    }
    seen.add(itemId)
  }
}

function validateComposerPanelItem(item: any, path: string, add: (path: string, code: string, message: string) => void): void {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    add(path, 'INVALID_COMPOSER_PANEL_ITEM', 'Composer panel items must be objects')
    return
  }
  rejectUnknownComposerPanelFields(item, path, COMPOSER_PANEL_ITEM_FIELDS, add)
  if (typeof item.id !== 'string' || item.id.length > 80 || !COMPOSER_PANEL_ITEM_ID_PATTERN.test(item.id)) {
    add(`${path}.id`, 'INVALID_COMPOSER_PANEL_ITEM_ID', 'Composer panel item id must be a lowercase slug (a-z, 0-9, hyphens)')
  }
  if (typeof item.title !== 'string' || item.title.length === 0 || item.title.length > 120) {
    add(`${path}.title`, 'INVALID_COMPOSER_PANEL_ITEM_TITLE', 'Composer panel item title must be a non-empty string of at most 120 characters')
  }
  if (!COMPOSER_PANEL_ITEM_KINDS.has(item.kind)) {
    add(`${path}.kind`, 'INVALID_COMPOSER_PANEL_ITEM_KIND', 'Composer panel item kind must be text or media')
    return
  }
  if (item.kind === 'text') {
    if (typeof item.text !== 'string' || item.text.length === 0 || item.text.length > 2000) {
      add(`${path}.text`, 'INVALID_COMPOSER_PANEL_ITEM_TEXT', 'Text items must carry non-empty text of at most 2000 characters')
    }
  }
  if (item.kind === 'media') {
    if (typeof item.imageURL !== 'string' || !/^https:\/\//.test(item.imageURL) || item.imageURL.length > 2000) {
      add(`${path}.imageURL`, 'INVALID_COMPOSER_PANEL_ITEM_IMAGE_URL', 'Media items must carry an https imageURL')
    }
  }
}

function validateInlineJsonSchema(value: any, path: string, add: (path: string, code: string, message: string) => void, depth = 0): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add(path, 'INVALID_JSON_SCHEMA', 'Inline JSON schema must be an object')
    return
  }
  if (depth > 16) {
    add(path, 'INVALID_JSON_SCHEMA', 'Inline JSON schema exceeds maximum depth')
    return
  }
  if (value.type !== undefined && !['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(value.type)) {
    add(`${path}.type`, 'INVALID_JSON_SCHEMA', 'Unsupported JSON schema type')
  }
  if (value.required !== undefined) validateStringArray(value.required, `${path}.required`, 100, add)
  if (value.properties !== undefined) {
    if (!value.properties || typeof value.properties !== 'object' || Array.isArray(value.properties) || Object.keys(value.properties).length > 100) {
      add(`${path}.properties`, 'INVALID_JSON_SCHEMA', 'Schema properties must be a bounded object')
    } else {
      for (const [key, child] of Object.entries(value.properties)) validateInlineJsonSchema(child, `${path}.properties.${key}`, add, depth + 1)
    }
  }
  if (value.items !== undefined) validateInlineJsonSchema(value.items, `${path}.items`, add, depth + 1)
}

function validateStringArray(value: unknown, path: string, maximum: number, add: (path: string, code: string, message: string) => void): void {
  if (!Array.isArray(value) || value.length > maximum || value.some(entry => typeof entry !== 'string' || !entry.trim())) {
    add(path, 'INVALID_STRING_ARRAY', 'Value must be a bounded array of non-empty strings')
  }
}

function validateLifecycle(lifecycle: any, add: (path: string, code: string, message: string) => void) {
  if (lifecycle === undefined) return
  const modes = new Set(['declarative', 'builtIn', 'backgroundJob', 'remoteHttp'])
  if (!modes.has(lifecycle.executionMode)) add('$.lifecycle.executionMode', 'INVALID_EXECUTION_MODE', 'Unsupported execution mode')
}

function validateIntegrity(integrity: any, add: (path: string, code: string, message: string) => void) {
  if (!integrity || typeof integrity !== 'object') {
    add('$.integrity', 'MISSING_INTEGRITY', 'Integrity checksums are required')
    return
  }
  if (!isSha256(integrity.manifestSha256)) add('$.integrity.manifestSha256', 'INVALID_SHA256', 'Manifest checksum must be SHA-256 hex')
  if (integrity.releaseSha256 !== undefined && !isSha256(integrity.releaseSha256)) {
    add('$.integrity.releaseSha256', 'INVALID_SHA256', 'Release checksum must be SHA-256 hex')
  }
}

const STANDARD_20_ROOT_FIELDS = new Set([
  'standardVersion',
  'sectionVersions',
  'identity',
  'dependencyGraph',
  'serviceRegistry',
  'apiRegistry',
  'eventBus',
  'hookRegistry',
  'capabilityDiscovery',
  'healthModel',
  'diagnosticsModel',
  'metrics',
  'permissionModel',
  'jobRegistry',
  'storageModel',
  'widgetRegistry',
  'navigationRegistry',
  'uiContributions',
  'automationRegistry',
  'offline',
  'realtime',
  'versioning',
  'compatibilityMatrix',
  'marketplace',
  'engineReadiness',
  'exports',
  'imports',
  'synchronization',
  'integrations',
  'billing',
  'telemetry',
  'accessibility',
  'localization',
  'appearance',
  'onboarding',
  'extensionProduct',
])

const VERSIONED_STANDARD_20_SECTIONS = [
  'identity',
  'serviceRegistry',
  'apiRegistry',
  'eventBus',
  'hookRegistry',
  'healthModel',
  'diagnosticsModel',
  'metrics',
  'jobRegistry',
  'storageModel',
  'widgetRegistry',
  'navigationRegistry',
  'uiContributions',
  'automationRegistry',
  'exports',
  'imports',
  'synchronization',
  'integrations',
  'billing',
  'telemetry',
  'accessibility',
  'localization',
  'appearance',
  'onboarding',
] as const

function hasStandard20RootFields(manifest: Record<string, any>): boolean {
  return Object.keys(manifest).some(key => STANDARD_20_ROOT_FIELDS.has(key))
}

function validateStandard20Extensions(manifest: Record<string, any>, add: (path: string, code: string, message: string) => void) {
  if (manifest.manifestVersion !== GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION) return
  validateSectionVersions(manifest.sectionVersions, add)
  validateDependencyGraph(manifest.dependencyGraph, manifest.moduleId, add)
  for (const section of VERSIONED_STANDARD_20_SECTIONS) {
    validateVersionedSection(manifest[section], `$.${section}`, add)
  }
  validateNamespacedItems(manifest.serviceRegistry, '$.serviceRegistry', manifest.moduleId, add)
  validateApiRegistry(manifest.apiRegistry, manifest.moduleId, add)
  validateNamespacedItems(manifest.eventBus, '$.eventBus', manifest.moduleId, add)
  validateHookRegistry(manifest.hookRegistry, manifest.moduleId, add)
  validateCapabilityDiscovery(manifest.capabilityDiscovery, add)
  validatePermissionModel(manifest.permissionModel, add)
  validateNamespacedItems(manifest.jobRegistry, '$.jobRegistry', manifest.moduleId, add)
  validateNamespacedItems(manifest.storageModel, '$.storageModel', manifest.moduleId, add)
  validateNamespacedItems(manifest.widgetRegistry, '$.widgetRegistry', manifest.moduleId, add)
  validateNamespacedItems(manifest.navigationRegistry, '$.navigationRegistry', manifest.moduleId, add)
  validateNamespacedItems(manifest.uiContributions, '$.uiContributions', manifest.moduleId, add)
  validateNamespacedItems(manifest.automationRegistry, '$.automationRegistry', manifest.moduleId, add)
  validateVersionedObject(manifest.offline, '$.offline', add)
  validateVersionedObject(manifest.realtime, '$.realtime', add)
  validateVersionedObject(manifest.versioning, '$.versioning', add)
  validateCompatibilityMatrix(manifest.compatibilityMatrix, add)
  validateVersionedObject(manifest.marketplace, '$.marketplace', add)
  validateEngineReadiness(manifest.engineReadiness, add)
  validateExtensionProduct(manifest.extensionProduct, manifest.moduleId, manifest.standardVersion, add)
}

const EXTENSION_PRODUCT_KINDS = new Set<string>(MODULA_EXTENSION_PRODUCT_KINDS)
const EXTENSION_CONTRIBUTION_KINDS = new Set<string>(MODULA_EXTENSION_CONTRIBUTION_KINDS)
const TARGET_REQUIRED_PRODUCT_KINDS = new Set(['addon', 'plugin', 'function', 'tool', 'widget'])
const SAFE_CONTRACT_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/

function validateExtensionProduct(
  value: any,
  moduleId: string,
  standardVersion: string,
  add: (path: string, code: string, message: string) => void,
) {
  if (value === undefined) return
  if (standardVersion !== MODULA_MODULE_STANDARD_VERSION) {
    add('$.extensionProduct', 'EXTENSION_PRODUCT_REQUIRES_STANDARD_2_1', `extensionProduct requires Standard ${MODULA_MODULE_STANDARD_VERSION}`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add('$.extensionProduct', 'INVALID_EXTENSION_PRODUCT', 'extensionProduct must be an object')
    return
  }
  rejectUnknown(value, '$.extensionProduct', ['version', 'kind', 'targets', 'extensionPoints', 'contributions', 'retention', 'graphPolicy'], add)
  if (!isSemver(value.version)) add('$.extensionProduct.version', 'INVALID_SEMVER', 'extensionProduct version must be semantic')
  const kind = String(value.kind)
  // GreenField migration 172 also supports standalone panels. A standalone
  // panel cannot request host extension capabilities through the adapter.
  if (kind === 'panel' && [value.targets, value.extensionPoints, value.contributions].some(rows => !Array.isArray(rows) || rows.length)) {
    add('$.extensionProduct', 'INVALID_PANEL_ADAPTER', 'Standalone panels cannot target or extend other products')
  }
  if (kind !== 'panel' && !EXTENSION_PRODUCT_KINDS.has(kind)) add('$.extensionProduct.kind', 'INVALID_EXTENSION_PRODUCT_KIND', 'Unsupported extension product kind')

  if (!Array.isArray(value.targets) || value.targets.length > 40) {
    add('$.extensionProduct.targets', 'INVALID_EXTENSION_TARGETS', 'targets must be a bounded array')
  } else {
    if (TARGET_REQUIRED_PRODUCT_KINDS.has(kind) && value.targets.length === 0) add('$.extensionProduct.targets', 'MISSING_EXTENSION_TARGET', `${kind} products require a target`)
    if (kind === 'plugin' && value.targets.length !== 1) add('$.extensionProduct.targets', 'PLUGIN_REQUIRES_SINGLE_TARGET', 'Plugin products target exactly one host product')
    if (kind === 'module' && value.targets.length > 0) add('$.extensionProduct.targets', 'MODULE_TARGETS_PRODUCT', 'Modules must remain independently usable')
    value.targets.forEach((target: any, index: number) => {
      const path = `$.extensionProduct.targets[${index}]`
      if (!target || typeof target !== 'object' || Array.isArray(target)) {
        add(path, 'INVALID_EXTENSION_TARGET', 'Extension targets must be objects')
        return
      }
      rejectUnknown(target, path, ['productId', 'versionRange', 'requiredCapabilities', 'requiredExtensionPoints'], add)
      if (!isGreenfieldModuleId(target.productId)) add(`${path}.productId`, 'INVALID_PRODUCT_ID', 'Target productId must be a reverse-domain ID')
      if (target.productId === moduleId) add(`${path}.productId`, 'SELF_EXTENSION_TARGET', 'A product cannot target itself')
      if (!isSemverRange(target.versionRange)) add(`${path}.versionRange`, 'INVALID_SEMVER_RANGE', 'Target versionRange must be semantic')
      validateContractIds(target.requiredCapabilities, `${path}.requiredCapabilities`, add)
      validateContractIds(target.requiredExtensionPoints, `${path}.requiredExtensionPoints`, add)
    })
  }

  if (!Array.isArray(value.extensionPoints) || value.extensionPoints.length > 200) {
    add('$.extensionProduct.extensionPoints', 'INVALID_EXTENSION_POINTS', 'extensionPoints must be a bounded array')
  } else {
    value.extensionPoints.forEach((point: any, index: number) => {
      const path = `$.extensionProduct.extensionPoints[${index}]`
      if (!point || typeof point !== 'object' || Array.isArray(point)) {
        add(path, 'INVALID_EXTENSION_POINT', 'Extension points must be objects')
        return
      }
      rejectUnknown(point, path, ['id', 'title', 'contributionKinds', 'requiredCapability', 'platforms', 'maxContributions'], add)
      if (typeof point.id !== 'string' || !point.id.startsWith(`${moduleId}.`)) add(`${path}.id`, 'EXTENSION_POINT_OUTSIDE_NAMESPACE', 'Extension points must use the product namespace')
      checkBoundedString(point.title, `${path}.title`, 1, 160, add)
      validateKinds(point.contributionKinds, `${path}.contributionKinds`, EXTENSION_CONTRIBUTION_KINDS, add)
      if (point.requiredCapability !== undefined) validateContractId(point.requiredCapability, `${path}.requiredCapability`, add)
      validatePlatforms(point.platforms, `${path}.platforms`, add)
      if (point.maxContributions !== undefined && (!Number.isInteger(point.maxContributions) || point.maxContributions < 1 || point.maxContributions > 100)) {
        add(`${path}.maxContributions`, 'INVALID_EXTENSION_POINT_LIMIT', 'maxContributions must be 1..100')
      }
    })
  }

  if (!Array.isArray(value.contributions) || value.contributions.length > 500) {
    add('$.extensionProduct.contributions', 'INVALID_EXTENSION_CONTRIBUTIONS', 'contributions must be a bounded array')
  } else {
    if (kind === 'module' && value.contributions.length > 0) add('$.extensionProduct.contributions', 'MODULE_CROSS_PRODUCT_CONTRIBUTION', 'Core module UI stays in its own registries')
    value.contributions.forEach((contribution: any, index: number) => validateExtensionContribution(contribution, index, moduleId, add))
  }

  if (!value.retention || typeof value.retention !== 'object' || Array.isArray(value.retention)) {
    add('$.extensionProduct.retention', 'INVALID_EXTENSION_RETENTION', 'retention is required')
  } else {
    rejectUnknown(value.retention, '$.extensionProduct.retention', ['defaultMode', 'supportsUserChoice', 'metadataNamespace'], add)
    if (!['KEEP_DATA', 'DELETE_DATA'].includes(value.retention.defaultMode)) add('$.extensionProduct.retention.defaultMode', 'INVALID_RETENTION_MODE', 'Retention must be KEEP_DATA or DELETE_DATA')
    if (typeof value.retention.supportsUserChoice !== 'boolean') add('$.extensionProduct.retention.supportsUserChoice', 'INVALID_BOOLEAN', 'supportsUserChoice must be boolean')
    if (value.retention.metadataNamespace !== undefined && value.retention.metadataNamespace !== moduleId) add('$.extensionProduct.retention.metadataNamespace', 'INVALID_METADATA_NAMESPACE', 'Metadata namespace must equal the owning product ID')
  }
  if (value.graphPolicy !== undefined) {
    if (!value.graphPolicy || typeof value.graphPolicy !== 'object' || Array.isArray(value.graphPolicy)) {
      add('$.extensionProduct.graphPolicy', 'INVALID_GRAPH_POLICY', 'graphPolicy must be an object')
    } else {
      rejectUnknown(value.graphPolicy, '$.extensionProduct.graphPolicy', ['maxDepth', 'maxNodes'], add)
      if (!Number.isInteger(value.graphPolicy.maxDepth) || value.graphPolicy.maxDepth < 1 || value.graphPolicy.maxDepth > 16) add('$.extensionProduct.graphPolicy.maxDepth', 'INVALID_GRAPH_DEPTH', 'maxDepth must be 1..16')
      if (!Number.isInteger(value.graphPolicy.maxNodes) || value.graphPolicy.maxNodes < 1 || value.graphPolicy.maxNodes > 256) add('$.extensionProduct.graphPolicy.maxNodes', 'INVALID_GRAPH_NODES', 'maxNodes must be 1..256')
    }
  }
}

function validateExtensionContribution(value: any, index: number, moduleId: string, add: (path: string, code: string, message: string) => void) {
  const path = `$.extensionProduct.contributions[${index}]`
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add(path, 'INVALID_EXTENSION_CONTRIBUTION', 'Extension contributions must be objects')
    return
  }
  rejectUnknown(value, path, ['id', 'title', 'kind', 'extensionPoint', 'actionId', 'functionId', 'viewId', 'widgetId', 'requiredCapability', 'availability', 'priority'], add)
  if (typeof value.id !== 'string' || !value.id.startsWith(`${moduleId}.`)) add(`${path}.id`, 'CONTRIBUTION_OUTSIDE_NAMESPACE', 'Contribution ID must use the extension namespace')
  checkBoundedString(value.title, `${path}.title`, 1, 160, add)
  if (!EXTENSION_CONTRIBUTION_KINDS.has(value.kind)) add(`${path}.kind`, 'INVALID_EXTENSION_CONTRIBUTION_KIND', 'Unsupported contribution kind')
  validateContractId(value.extensionPoint, `${path}.extensionPoint`, add)
  const contracts = ['actionId', 'functionId', 'viewId', 'widgetId'].filter(field => typeof value[field] === 'string')
  if (contracts.length === 0) add(path, 'MISSING_CONTRIBUTION_CONTRACT', 'A contribution must reference an action, function, view, or widget')
  for (const field of contracts) {
    if (!value[field].startsWith(`${moduleId}.`)) add(`${path}.${field}`, 'CONTRACT_OUTSIDE_NAMESPACE', 'Contribution contracts must use the extension namespace')
  }
  if (value.requiredCapability !== undefined) validateContractId(value.requiredCapability, `${path}.requiredCapability`, add)
  if (value.availability !== undefined) {
    if (!value.availability || typeof value.availability !== 'object' || Array.isArray(value.availability)) add(`${path}.availability`, 'INVALID_AVAILABILITY', 'availability must be an object')
    else {
      rejectUnknown(value.availability, `${path}.availability`, ['platforms', 'requiresOnline', 'requiredCapabilities'], add)
      validatePlatforms(value.availability.platforms, `${path}.availability.platforms`, add)
      validateContractIds(value.availability.requiredCapabilities, `${path}.availability.requiredCapabilities`, add)
    }
  }
}

function validateKinds(value: unknown, path: string, allowed: Set<string>, add: (path: string, code: string, message: string) => void) {
  if (!Array.isArray(value) || value.length < 1 || value.length > allowed.size) add(path, 'INVALID_CONTRIBUTION_KINDS', 'Contribution kinds must be a non-empty bounded array')
  else value.forEach((entry, index) => { if (!allowed.has(String(entry))) add(`${path}[${index}]`, 'INVALID_EXTENSION_CONTRIBUTION_KIND', 'Unsupported contribution kind') })
}

function validateContractIds(value: unknown, path: string, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 120) add(path, 'INVALID_CONTRACT_IDS', 'Contract IDs must be a bounded array')
  else value.forEach((entry, index) => validateContractId(entry, `${path}[${index}]`, add))
}

function validateContractId(value: unknown, path: string, add: (path: string, code: string, message: string) => void) {
  if (typeof value !== 'string' || !SAFE_CONTRACT_ID.test(value)) add(path, 'INVALID_CONTRACT_ID', 'Contract IDs must be lowercase dotted identifiers')
  if (typeof value === 'string' && value.includes('*')) add(path, 'WILDCARD_CONTRACT_DENIED', 'Wildcard contracts are prohibited')
}

function validatePlatforms(value: unknown, path: string, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 5) add(path, 'INVALID_PLATFORMS', 'Platforms must be a bounded array')
  else value.forEach((platform, index) => { if (!PLATFORMS.has(platform)) add(`${path}[${index}]`, 'UNSUPPORTED_PLATFORM', `Unsupported platform ${String(platform)}`) })
}

function rejectUnknown(value: Record<string, unknown>, path: string, allowed: string[], add: (path: string, code: string, message: string) => void) {
  const permitted = new Set(allowed)
  for (const key of Object.keys(value)) if (!permitted.has(key)) add(`${path}.${key}`, 'UNDECLARED_EXTENSION_FIELD', `Undeclared extension field ${key}`)
}

function validateSectionVersions(value: any, add: (path: string, code: string, message: string) => void) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add('$.sectionVersions', 'MISSING_SECTION_VERSIONS', 'Standard 2.0 manifests must independently version every section')
    return
  }
  for (const section of MODULE_STANDARD_20_SECTION_NAMES) {
    if (!isSemver(value[section])) add(`$.sectionVersions.${section}`, 'INVALID_SECTION_VERSION', `${section} must declare a semantic section version`)
  }
  for (const section of Object.keys(value)) {
    if (!MODULE_STANDARD_20_SECTION_NAMES.includes(section as any)) add(`$.sectionVersions.${section}`, 'UNKNOWN_SECTION_VERSION', `${section} is not a Standard 2.0 section`)
  }
}

function validateVersionedSection(value: any, path: string, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  validateVersionedObject(value, path, add)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  if (value.items !== undefined && (!Array.isArray(value.items) || value.items.length > 200)) {
    add(`${path}.items`, 'INVALID_SECTION_ITEMS', 'Versioned section items must be a bounded array')
  }
}

function validateVersionedObject(value: any, path: string, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add(path, 'INVALID_VERSIONED_SECTION', 'Standard 2.0 sections must be objects')
    return
  }
  if (!isSemver(value.version)) add(`${path}.version`, 'INVALID_SEMVER', 'Standard 2.0 section version must be semantic')
}

function validateDependencyGraph(value: any, moduleId: string, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add('$.dependencyGraph', 'INVALID_DEPENDENCY_GRAPH', 'dependencyGraph must be an object')
    return
  }
  if (!isSemver(value.version)) add('$.dependencyGraph.version', 'INVALID_SEMVER', 'dependencyGraph version must be semantic')
  for (const key of ['requires', 'optional', 'recommended'] as const) {
    validateDependencyRefs(value[key], `$.dependencyGraph.${key}`, moduleId, add)
  }
  for (const key of ['conflicts', 'replaces'] as const) {
    validateConflictRefs(value[key], `$.dependencyGraph.${key}`, moduleId, add)
  }
  if (value.provides !== undefined) {
    if (!Array.isArray(value.provides) || value.provides.length > 100) {
      add('$.dependencyGraph.provides', 'INVALID_PROVIDES', 'provides must be a bounded array')
    } else {
      value.provides.forEach((entry: any, index: number) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          add(`$.dependencyGraph.provides[${index}]`, 'INVALID_PROVIDE', 'provides entries must be objects')
          return
        }
        checkBoundedString(entry.id, `$.dependencyGraph.provides[${index}].id`, 1, 200, add)
        checkBoundedString(entry.title, `$.dependencyGraph.provides[${index}].title`, 1, 160, add)
        checkBoundedString(entry.kind, `$.dependencyGraph.provides[${index}].kind`, 1, 80, add)
        if (!isSemver(entry.version)) add(`$.dependencyGraph.provides[${index}].version`, 'INVALID_SEMVER', 'provided contracts must have semantic versions')
      })
    }
  }
}

function validateDependencyRefs(value: any, path: string, moduleId: string, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 100) {
    add(path, 'INVALID_DEPENDENCY_REFS', 'Dependency relation must be a bounded array')
    return
  }
  value.forEach((dependency: any, index: number) => {
    if (!dependency || typeof dependency !== 'object' || Array.isArray(dependency)) {
      add(`${path}[${index}]`, 'INVALID_DEPENDENCY_REF', 'Dependency entries must be objects')
      return
    }
    if (!dependency.moduleId && !dependency.provides) add(`${path}[${index}]`, 'MISSING_DEPENDENCY_TARGET', 'Dependency must target a moduleId or provided contract')
    if (dependency.moduleId !== undefined && !isGreenfieldModuleId(dependency.moduleId)) add(`${path}[${index}].moduleId`, 'INVALID_MODULE_ID', 'Invalid dependency module ID')
    if (dependency.moduleId === moduleId) add(`${path}[${index}].moduleId`, 'SELF_DEPENDENCY', 'Module cannot depend on itself')
    if (dependency.provides !== undefined) checkBoundedString(dependency.provides, `${path}[${index}].provides`, 1, 200, add)
    if (!isSemverRange(dependency.versionRange)) add(`${path}[${index}].versionRange`, 'INVALID_SEMVER_RANGE', 'Dependency version range must be semantic')
  })
}

function validateConflictRefs(value: any, path: string, moduleId: string, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 100) {
    add(path, 'INVALID_CONFLICT_REFS', 'Conflict relation must be a bounded array')
    return
  }
  value.forEach((dependency: any, index: number) => {
    if (!dependency || typeof dependency !== 'object' || Array.isArray(dependency)) {
      add(`${path}[${index}]`, 'INVALID_CONFLICT_REF', 'Conflict entries must be objects')
      return
    }
    if (!dependency.moduleId && !dependency.provides) add(`${path}[${index}]`, 'MISSING_CONFLICT_TARGET', 'Conflict must target a moduleId or provided contract')
    if (dependency.moduleId !== undefined && !isGreenfieldModuleId(dependency.moduleId)) add(`${path}[${index}].moduleId`, 'INVALID_MODULE_ID', 'Invalid conflict module ID')
    if (dependency.moduleId === moduleId) add(`${path}[${index}].moduleId`, 'SELF_CONFLICT', 'Module cannot conflict with itself')
    if (dependency.provides !== undefined) checkBoundedString(dependency.provides, `${path}[${index}].provides`, 1, 200, add)
    if (!isSemverRange(dependency.versionRange)) add(`${path}[${index}].versionRange`, 'INVALID_SEMVER_RANGE', 'Conflict version range must be semantic')
  })
}

function validateNamespacedItems(value: any, path: string, moduleId: string, add: (path: string, code: string, message: string) => void) {
  const items = value?.items
  if (!Array.isArray(items)) return
  items.forEach((item: any, index: number) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      add(`${path}.items[${index}]`, 'INVALID_REGISTRY_ITEM', 'Registry items must be objects')
      return
    }
    if (typeof item.id !== 'string' || !item.id.startsWith(`${moduleId}.`)) {
      add(`${path}.items[${index}].id`, 'ITEM_OUTSIDE_NAMESPACE', 'Registry item IDs must stay inside the module namespace')
    }
    if (item.version !== undefined && !isSemver(item.version)) add(`${path}.items[${index}].version`, 'INVALID_SEMVER', 'Registry item version must be semantic')
  })
}

function validateApiRegistry(value: any, moduleId: string, add: (path: string, code: string, message: string) => void) {
  validateNamespacedItems(value, '$.apiRegistry', moduleId, add)
  const items = value?.items
  if (!Array.isArray(items)) return
  items.forEach((item: any, index: number) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(item.method))) {
      add(`$.apiRegistry.items[${index}].method`, 'INVALID_API_METHOD', 'Module API methods must be standard HTTP verbs')
    }
    if (typeof item.path !== 'string' || !item.path.startsWith(`/api/modula/${moduleId}/`)) {
      add(`$.apiRegistry.items[${index}].path`, 'INVALID_MODULE_API_PATH', 'Module API paths must live under /api/modula/{moduleId}/')
    }
  })
}

function validateHookRegistry(value: any, moduleId: string, add: (path: string, code: string, message: string) => void) {
  validateNamespacedItems(value, '$.hookRegistry', moduleId, add)
  const items = value?.items
  if (!Array.isArray(items)) return
  items.forEach((item: any, index: number) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return
    if (!['before', 'after', 'around'].includes(String(item.phase))) add(`$.hookRegistry.items[${index}].phase`, 'INVALID_HOOK_PHASE', 'Hook phase must be before, after, or around')
    checkBoundedString(item.hook, `$.hookRegistry.items[${index}].hook`, 1, 160, add)
  })
}

function validateCapabilityDiscovery(value: any, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  validateVersionedObject(value, '$.capabilityDiscovery', add)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key.startsWith('supports') && typeof entry !== 'boolean') add(`$.capabilityDiscovery.${key}`, 'INVALID_CAPABILITY_FLAG', 'Capability discovery flags must be boolean')
  }
}

function validatePermissionModel(value: any, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  validateVersionedObject(value, '$.permissionModel', add)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  if (!value.categories || typeof value.categories !== 'object' || Array.isArray(value.categories)) {
    add('$.permissionModel.categories', 'INVALID_PERMISSION_CATEGORIES', 'permissionModel.categories must be an object')
    return
  }
  for (const [category, permissions] of Object.entries(value.categories)) {
    if (!MODULE_STANDARD_20_PERMISSION_CATEGORIES.includes(category as any)) {
      add(`$.permissionModel.categories.${category}`, 'UNKNOWN_PERMISSION_CATEGORY', 'Unknown Standard 2.0 permission category')
    }
    if (!Array.isArray(permissions) || permissions.length > 100) {
      add(`$.permissionModel.categories.${category}`, 'INVALID_PERMISSION_CATEGORY', 'Permission categories must be bounded arrays')
      continue
    }
    permissions.forEach((permission: any, index: number) => {
      if (!permission || typeof permission !== 'object' || Array.isArray(permission)) {
        add(`$.permissionModel.categories.${category}[${index}]`, 'INVALID_PERMISSION_DECLARATION', 'Permission declarations must be objects')
        return
      }
      checkBoundedString(permission.id, `$.permissionModel.categories.${category}[${index}].id`, 1, 200, add)
      checkBoundedString(permission.reason, `$.permissionModel.categories.${category}[${index}].reason`, 1, 400, add)
      if (typeof permission.id === 'string' && permission.id.includes('*')) add(`$.permissionModel.categories.${category}[${index}].id`, 'WILDCARD_PERMISSION_DENIED', 'Wildcard permissions are not allowed')
    })
  }
}

function validateCompatibilityMatrix(value: any, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  validateVersionedObject(value, '$.compatibilityMatrix', add)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  for (const key of ['modulaVersion', 'greenfieldVersion', 'moduleStandardVersion', 'runtimeVersion', 'backendRuntime', 'connectorRuntime', 'aiRuntime', 'engineRuntime'] as const) {
    if (value[key] !== undefined && !isSemverRange(value[key])) add(`$.compatibilityMatrix.${key}`, 'INVALID_SEMVER_RANGE', `${key} must be a semantic version range`)
  }
  if (value.platforms !== undefined) {
    if (!Array.isArray(value.platforms) || value.platforms.length < 1 || value.platforms.length > 10) {
      add('$.compatibilityMatrix.platforms', 'INVALID_PLATFORMS', 'compatibilityMatrix.platforms must be a bounded array')
    } else {
      value.platforms.forEach((platform: unknown, index: number) => {
        if (!PLATFORMS.has(platform as GreenfieldModulePlatform)) add(`$.compatibilityMatrix.platforms[${index}]`, 'UNSUPPORTED_PLATFORM', `Unsupported platform ${String(platform)}`)
      })
    }
  }
}

function validateEngineReadiness(value: any, add: (path: string, code: string, message: string) => void) {
  if (value === undefined) return
  validateVersionedObject(value, '$.engineReadiness', add)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  if (value.engines !== undefined && (!Array.isArray(value.engines) || value.engines.some((engine: unknown) => typeof engine !== 'string'))) {
    add('$.engineReadiness.engines', 'INVALID_ENGINES', 'engineReadiness.engines must be a string array')
  }
}

function checkBoundedString(
  value: unknown,
  path: string,
  min: number,
  max: number,
  add: (path: string, code: string, message: string) => void,
) {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    add(path, 'INVALID_STRING_LENGTH', `${path} must be a string between ${min} and ${max} characters`)
  }
}
