import type {GreenfieldModulePlatform} from './compatibility.js'
import type {GreenfieldJsonSchema, GreenfieldGovernedFunctionExecutionMode, GreenfieldPluginHookBinding} from '@modula/greenfield-contracts'
import type {
  GreenfieldBrowserExtensionPageAction,
  GreenfieldBrowserExtensionReaderTweaks,
} from './browser.js'
import type {EffectCategory, EffectSpec, EffectSurface} from './effects.js'

export type GreenfieldModuleContributionBase = {
  id: string
  title: string
  description?: string
  platforms?: GreenfieldModulePlatform[]
  enabledByDefault?: boolean
}

export type GreenfieldModuleRouteContribution = GreenfieldModuleContributionBase & {
  path: string
  routeKind: 'module' | 'detail' | 'settings'
}

export type GreenfieldModuleProfileTabContribution = GreenfieldModuleContributionBase & {
  ownerOnly: boolean
  disabledByDefault: boolean
}

export type GreenfieldModuleBoardContribution = GreenfieldModuleContributionBase & {
  surface: 'launcher' | 'summary' | 'panel'
}

export type GreenfieldModuleSettingsContribution = GreenfieldModuleContributionBase & {
  schemaRef: string
  scope: 'account' | 'installation' | 'team'
}

export type GreenfieldModuleSchemaContribution = GreenfieldModuleContributionBase & {
  schemaRef: string
  collection: string
  defaultVisibility: 'private' | 'teams' | 'followers' | 'public' | 'system'
}

export type GreenfieldModuleToolContribution = GreenfieldModuleContributionBase & {
  toolId: string
  functionId?: string
  surfaces: string[]
}

export type GreenfieldModuleLegacyFunctionContribution = GreenfieldModuleContributionBase & {
  functionId: string
  mode: 'declarative' | 'builtIn' | 'backgroundJob' | 'remoteHttp'
  inputSchemaRef: string
  outputSchemaRef: string
  executionRequired: boolean
}

export type GreenfieldModuleGovernedFunctionContribution = GreenfieldModuleContributionBase & {
  functionId: string
  version: string
  inputSchema: GreenfieldJsonSchema
  outputSchema: GreenfieldJsonSchema
  requiredCapabilities: string[]
  executionMode: GreenfieldGovernedFunctionExecutionMode
  mutating: boolean
  timeoutMs?: number
  executionRequired: true
}

export type GreenfieldModuleFunctionContribution =
  | GreenfieldModuleLegacyFunctionContribution
  | GreenfieldModuleGovernedFunctionContribution

export type GreenfieldModuleInterModuleActionContribution = GreenfieldModuleContributionBase & {
  actionId: string
  version: string
  inputSchema: GreenfieldJsonSchema
  outputSchema: GreenfieldJsonSchema
  requiredCapabilities: string[]
  allowedSourceModules: string[]
  execution:
    | {kind: 'record.create'; collection: string}
    | {kind: 'function.invoke'; functionId: string; functionVersion: string}
  mutating: boolean
  executionRequired: true
}

export type GreenfieldModuleWidgetContribution = GreenfieldModuleContributionBase & {
  widgetId: string
  surface: 'profile' | 'board' | 'module'
}

export type GreenfieldPluginLifecycleEvent = 'install' | 'enable' | 'disable' | 'configure' | 'uninstall'

export const GREENFIELD_PLUGIN_LIFECYCLE_EVENTS: readonly GreenfieldPluginLifecycleEvent[] = [
  'install',
  'enable',
  'disable',
  'configure',
  'uninstall',
] as const

export type GreenfieldModulePluginContribution = GreenfieldModuleContributionBase & {
  pluginId: string
  lifecycle: GreenfieldPluginLifecycleEvent[]
  hooks: GreenfieldPluginHookBinding[]
  executionRequired: boolean
}

export type GreenfieldModuleConnectorContribution = GreenfieldModuleContributionBase & {
  connectorId: string
  provider: string
  executionRequired: boolean
}

export type GreenfieldModuleJobContribution = GreenfieldModuleContributionBase & {
  jobType: string
  mode: 'builtIn' | 'backgroundJob'
}

export type GreenfieldModuleEventContribution = GreenfieldModuleContributionBase & {
  eventType: string
  direction: 'emits' | 'subscribes'
}

export type GreenfieldModuleFeedKind = 'algorithmic' | 'curated' | 'topic' | 'following' | 'video'
export type GreenfieldModuleFeedMode = 'declarative' | 'builtIn'
export type GreenfieldModuleFeedRanking = 'chrono' | 'ranking-v1' | 'ranking-v2' | {functionId: string}

export type FeedSource =
  | {type: 'posts'; authors?: 'following' | 'everyone' | string[]}
  | {type: 'posts'; topic: string}
  | {type: 'posts'; feedTag: string}
  | {type: 'modules'; kind?: 'new' | 'updated' | 'featured'}
  | {type: 'reels'}
  | {type: 'moliboos'; kind?: 'moments' | 'new'}
  | {type: 'games'}
  | {type: 'news'; sources?: string[]}

export type FeedFilter = {
  excludeBlockedMuted: boolean
  mediaOnly?: boolean
  minLikeCount?: number
  languages?: string[]
  excludeAuthors?: string[]
  maxAgeHours?: number
}

export type GreenfieldModuleFeedContribution = GreenfieldModuleContributionBase & {
  feedId: string
  kind: GreenfieldModuleFeedKind
  mode: GreenfieldModuleFeedMode
  sources: FeedSource[]
  filters: FeedFilter
  ranking: GreenfieldModuleFeedRanking
  icon?: string
  featured?: boolean
}

export type GreenfieldModuleNewsroomKind = 'announcement' | 'release-note' | 'paper'
export type GreenfieldModuleNewsroomAudience = 'module-installers' | 'everyone' | 'test-group'
// The six Newsroom blocks (Newsroom design §3): wordmark is always first and
// not editable, footer is shell chrome and never a declared block.
export type GreenfieldModuleNewsroomBlock = 'wordmark' | 'headline' | 'standfirst' | 'story' | 'summary' | 'button'

export type GreenfieldModuleNewsroomContribution = GreenfieldModuleContributionBase & {
  editorId: string
  kind: GreenfieldModuleNewsroomKind
  audience: GreenfieldModuleNewsroomAudience
  blocks: GreenfieldModuleNewsroomBlock[]
}

/**
 * A browser extension declared by a module (Standard 2.1, mirroring
 * `newsroom`). The entry carries the same browser-declaration fields as the
 * top-level `browser` manifest section (matches, blockRules, css,
 * pageActions, reader); publisherName / summary are module-level and live
 * on the `browser` section, not on an entry. `id` is derived:
 * `${moduleId}.browser.${extensionId}`.
 */
export type GreenfieldModuleBrowserExtensionContribution = GreenfieldModuleContributionBase & {
  extensionId: string
  matches: string[]
  blockRules?: unknown[]
  css?: string
  pageActions?: GreenfieldBrowserExtensionPageAction[]
  reader?: GreenfieldBrowserExtensionReaderTweaks
}

/**
 * An effect declared by a module (P9 Stage 1, Standard 2.1). The entry
 * carries the effect identity, category and the declarative spec (see
 * effects.ts — data only, never executable code). `id` is derived:
 * `${moduleId}.effect.${effectId}`.
 */
export type GreenfieldModuleEffectContribution = GreenfieldModuleContributionBase & {
  effectId: string
  category: EffectCategory
  spec: EffectSpec
  previewAssetUrl?: string
  surfaces?: EffectSurface[]
}
export type GreenfieldModuleComposerPanelSurface = 'chat' | 'comments' | 'creation' | 'stories'

export type GreenfieldModuleComposerPanelCapability = 'composer.insertText' | 'composer.insertMedia'

export type GreenfieldModuleComposerPanelItemKind = 'text' | 'media'

export type GreenfieldModuleComposerPanelItem = {
  id: string
  title: string
  kind: GreenfieldModuleComposerPanelItemKind
  /** `.text` only: the literal text the host inserts on pick. */
  text?: string
  /** `.media` only: https URL the host inserts (as a media pick) on pick. */
  imageURL?: string
}

// A composer panel tab (D1/D2/D3/D5): host-mediated declarative rendering.
// The module declares the tab and its pickable items; the host renders the
// grid and applies the pick. The tab never gets raw composer access and
// never ships executable code. System A (module contributions) owns panel
// tabs; the fabric's `composer.tool` kind is NOT a panel-tab path (S6).
export type GreenfieldModuleComposerPanelContribution = GreenfieldModuleContributionBase & {
  /** Composer surface this tab targets. Chat first (D5); other surfaces opt in later. */
  surface: GreenfieldModuleComposerPanelSurface
  /** SF Symbol name for the tab icon; host falls back when empty/unknown. */
  systemImage?: string
  /** Insert-only capabilities (D3). Any other value is rejected at validation. */
  capabilities: GreenfieldModuleComposerPanelCapability[]
  /** Pickable items the host renders. May be empty (empty grid, never fake items). */
  items?: GreenfieldModuleComposerPanelItem[]
}

export type GreenfieldModuleContributions = {
  routes?: GreenfieldModuleRouteContribution[]
  profileTabs?: GreenfieldModuleProfileTabContribution[]
  boardSurfaces?: GreenfieldModuleBoardContribution[]
  settings?: GreenfieldModuleSettingsContribution[]
  schemas?: GreenfieldModuleSchemaContribution[]
  tools?: GreenfieldModuleToolContribution[]
  functions?: GreenfieldModuleFunctionContribution[]
  interModuleActions?: GreenfieldModuleInterModuleActionContribution[]
  widgets?: GreenfieldModuleWidgetContribution[]
  plugins?: GreenfieldModulePluginContribution[]
  connectors?: GreenfieldModuleConnectorContribution[]
  jobs?: GreenfieldModuleJobContribution[]
  events?: GreenfieldModuleEventContribution[]
  feeds?: GreenfieldModuleFeedContribution[]
  newsroom?: GreenfieldModuleNewsroomContribution[]
  browserExtensions?: GreenfieldModuleBrowserExtensionContribution[]
  composerPanels?: GreenfieldModuleComposerPanelContribution[]
  effects?: GreenfieldModuleEffectContribution[]
}

export const CONTRIBUTION_GROUPS = [
  'routes',
  'profileTabs',
  'boardSurfaces',
  'settings',
  'schemas',
  'tools',
  'functions',
  'interModuleActions',
  'widgets',
  'plugins',
  'connectors',
  'jobs',
  'events',
  'feeds',
  'newsroom',
  'browserExtensions',
  'composerPanels',
  'effects',
] as const

export type GreenfieldModuleContributionGroup = (typeof CONTRIBUTION_GROUPS)[number]

export function flattenContributionIds(contributions: GreenfieldModuleContributions): string[] {
  const ids: string[] = []
  for (const group of CONTRIBUTION_GROUPS) {
    for (const contribution of contributions[group] ?? []) {
      ids.push(contribution.id)
    }
  }
  return ids
}

export function contributionCounts(contributions: GreenfieldModuleContributions): Record<GreenfieldModuleContributionGroup, number> {
  return Object.fromEntries(CONTRIBUTION_GROUPS.map(group => [group, contributions[group]?.length ?? 0])) as Record<
    GreenfieldModuleContributionGroup,
    number
  >
}

/**
 * The plugin contribution(s) a manifest declares in its `plugins` group. A
 * standalone plugin product declares itself; a host module declares its
 * bundled plugins. Either way the contribution is the plugin declaration.
 */
export function pluginContributionsForManifest(manifest: {
  contributions?: Pick<GreenfieldModuleContributions, 'plugins'>
}): GreenfieldModulePluginContribution[] {
  return manifest.contributions?.plugins ?? []
}

export function pluginContributionForManifest(
  manifest: {contributions?: Pick<GreenfieldModuleContributions, 'plugins'>},
  pluginId: string,
): GreenfieldModulePluginContribution | undefined {
  return pluginContributionsForManifest(manifest).find(plugin => plugin.pluginId === pluginId)
}

/** Hook bindings declared by a manifest's `plugins` group, optionally for one plugin. */
export function pluginHooksForManifest(
  manifest: {contributions?: Pick<GreenfieldModuleContributions, 'plugins'>},
  pluginId?: string,
): GreenfieldPluginHookBinding[] {
  const plugins = pluginId
    ? [pluginContributionForManifest(manifest, pluginId)].filter(
        (plugin): plugin is GreenfieldModulePluginContribution => Boolean(plugin),
      )
    : pluginContributionsForManifest(manifest)
  return plugins.flatMap(plugin => plugin.hooks ?? [])
}
